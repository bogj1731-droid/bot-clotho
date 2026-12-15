import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BudgetError, BudgetService } from "../src/hub/budget.js";
import { mainSql, yearSql } from "../src/storage/migrations/006-budget.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const BASE_MS = Date.parse("2026-01-05T04:00:00.000Z"); // 2026-01-05 12:00 Asia/Shanghai

async function createHarness(t, { policy = {}, now = BASE_MS } = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), "t01-budget-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  storage.transaction((db) => db.exec(mainSql));
  t.after(async () => {
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  const clock = { now };
  const service = new BudgetService(storage, {
    now: () => clock.now,
    timeZone: "Asia/Shanghai",
    getPolicy: () => (typeof policy === "function" ? policy() : policy),
  });
  return { storage, service, clock };
}

function value(result) {
  assert.equal(result.ok, true, result.message);
  return result.value;
}

function failure(result, code) {
  assert.equal(result.ok, false, `预期失败 ${code}，实际成功`);
  assert.equal(result.code, code);
  return result;
}

test("006 迁移可重复执行且不回退已注册迁移表", async (t) => {
  const { storage } = await createHarness(t);
  const versions = storage.main
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => row.version);
  // 迁移 013（空间场景）、014（资源）、015（输入媒体）、016（生成媒体）、017（记忆 v1）为后续批次新增；
  // 这里只同步“已注册迁移表”的最终真实版本，不改 006 的幂等语义。
  assert.deepEqual(versions, [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20,
  ]);

  storage.transaction((db) => db.exec(mainSql));
  const columns = storage.main
    .prepare("PRAGMA table_info(budget_requests)")
    .all()
    .map((row) => row.name);
  for (const name of [
    "request_id",
    "turn_id",
    "action_id",
    "route_id",
    "bucket",
    "period_key",
    "currency",
    "reserved_micros",
    "actual_micros",
    "reserved_tokens",
    "actual_tokens",
    "status",
    "debug_session_id",
    "ignore_cost",
    "usage_json",
  ]) {
    assert.ok(columns.includes(name), `缺少列 ${name}`);
  }
  assert.equal(yearSql, "SELECT 1;");
});

test("预算 10、两路各 7：只有一个取得提交权并调用一次", async (t) => {
  const { service } = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 10 },
  });
  let calls = 0;
  let releaseFirst;
  let markStarted;
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });

  const first = service.run(
    { requestId: "req-a", bucket: "passive", reservedMicros: 7 },
    async () => {
      calls += 1;
      markStarted();
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      return { content: "a" };
    },
  );
  await started;

  await assert.rejects(
    service.run({ requestId: "req-b", bucket: "passive", reservedMicros: 7 }, async () => {
      calls += 1;
      return { content: "b" };
    }),
    (error) => error instanceof BudgetError && error.code === "BUDGET_EXCEEDED",
  );
  assert.equal(calls, 1);

  releaseFirst();
  assert.deepEqual(await first, { content: "a" });

  const recordA = value(await service.get("req-a"));
  assert.equal(recordA.status, "uncertain");
  assert.equal(recordA.reservedMicros, 7);
  assert.equal(recordA.actualMicros, null);

  failure(await service.get("req-b"), "REQUEST_NOT_FOUND");
  const summary = value(await service.summary());
  assert.equal(summary.usedMicros, 7);
  assert.equal(summary.requests, 1);
});

test("同 requestId 幂等：不重复预占、提交或结算，冲突参数拒绝", async (t) => {
  const { service } = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 10 },
  });

  const first = value(
    await service.reserve({
      requestId: "req-1",
      bucket: "passive",
      reservedMicros: 5,
      turnId: "turn-1",
    }),
  );
  const again = value(
    await service.reserve({
      requestId: "req-1",
      bucket: "passive",
      reservedMicros: 5,
      turnId: "turn-1",
    }),
  );
  assert.equal(again.createdAt, first.createdAt);
  assert.equal(again.updatedAt, first.updatedAt);
  failure(
    await service.reserve({ requestId: "req-1", bucket: "passive", reservedMicros: 6 }),
    "REQUEST_CONFLICT",
  );

  const submitted = value(await service.markSubmitted("req-1"));
  assert.equal(submitted.status, "submitted");
  assert.equal(typeof submitted.submittedAt, "number");
  failure(await service.markSubmitted("req-1"), "REQUEST_ALREADY_SUBMITTED");

  const settled = value(
    await service.settle("req-1", {
      actualMicros: 4,
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    }),
  );
  assert.equal(settled.status, "settled");
  assert.equal(settled.actualMicros, 4);
  assert.equal(settled.reservedMicros, null);
  assert.equal(settled.actualTokens, 3);
  assert.deepEqual(settled.usage, {
    prompt_tokens: 2,
    completion_tokens: 1,
    total_tokens: 3,
  });

  const replayed = value(await service.settle("req-1", { actualMicros: 999 }));
  assert.equal(replayed.actualMicros, 4);
  assert.equal(replayed.updatedAt, settled.updatedAt);

  const summary = value(await service.summary());
  assert.equal(summary.usedMicros, 4);
  assert.equal(summary.settledMicros, 4);
  assert.equal(summary.heldMicros, 0);
});

test("已受理取消保留 uncertain 占额；recover 只收口未提交记录", async (t) => {
  let policy = { currency: "CNY", dailyLimitMicros: 10 };
  const { service } = await createHarness(t, { policy: () => policy });

  value(await service.reserve({ requestId: "accepted", reservedMicros: 7 }));
  value(await service.markSubmitted("accepted"));
  const cancelled = value(await service.settle("accepted", {}));
  assert.equal(cancelled.status, "uncertain");
  assert.equal(cancelled.reservedMicros, 7);
  assert.equal(cancelled.actualMicros, null);

  value(await service.reserve({ requestId: "never-sent", reservedMicros: 3 }));
  let recovered = value(await service.recover());
  assert.deepEqual(recovered, { released: 1, markedUncertain: 0 });
  assert.equal(value(await service.get("never-sent")).status, "released");

  value(await service.reserve({ requestId: "in-flight", reservedMicros: 0 }));
  value(await service.markSubmitted("in-flight"));
  recovered = value(await service.recover());
  assert.deepEqual(recovered, { released: 0, markedUncertain: 1 });
  assert.equal(value(await service.get("in-flight")).status, "uncertain");

  recovered = value(await service.recover());
  assert.deepEqual(recovered, { released: 0, markedUncertain: 0 });

  const accepted = value(await service.get("accepted"));
  assert.equal(accepted.status, "uncertain");
  assert.equal(accepted.reservedMicros, 7);
  const summary = value(await service.summary());
  assert.equal(summary.usedMicros, 7);
  assert.equal(summary.byStatus.uncertain, 2);

  policy = { currency: "CNY", dailyLimitMicros: 5 };
  const lowered = value(await service.summary());
  assert.equal(lowered.usedMicros, 7);
  assert.equal(value(await service.get("accepted")).reservedMicros, 7);
  failure(
    await service.reserve({ requestId: "after-lowering", reservedMicros: 1 }),
    "BUDGET_EXCEEDED",
  );
});

test("跨午夜结算仍归属启动日 periodKey", async (t) => {
  const { service, clock } = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 20 },
  });

  clock.now = Date.parse("2026-01-05T15:59:59.000Z"); // 2026-01-05 23:59:59 +08
  const reserved = value(await service.reserve({ requestId: "midnight-1", reservedMicros: 2 }));
  assert.equal(reserved.periodKey, "2026-01-05");
  value(await service.markSubmitted("midnight-1"));

  clock.now = Date.parse("2026-01-05T16:00:01.000Z"); // 2026-01-06 00:00:01 +08
  const settled = value(await service.settle("midnight-1", { actualMicros: 2 }));
  assert.equal(settled.periodKey, "2026-01-05");

  const oldPeriod = value(await service.summary({ periodKey: "2026-01-05" }));
  assert.equal(oldPeriod.usedMicros, 2);
  const newPeriod = value(await service.summary());
  assert.equal(newPeriod.periodKey, "2026-01-06");
  assert.equal(newPeriod.usedMicros, 0);

  const next = value(await service.reserve({ requestId: "midnight-2", reservedMicros: 2 }));
  assert.equal(next.periodKey, "2026-01-06");
});

test("重启后从 SQLite 恢复用量，不清零已结算费用", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "t01-budget-restart-"));
  let storage;
  try {
    storage = new SqliteStorage(root, { dataDir: "data" });
    await storage.init();
    storage.transaction((db) => db.exec(mainSql));
    const createService = () =>
      new BudgetService(storage, {
        now: () => BASE_MS,
        timeZone: "Asia/Shanghai",
        getPolicy: () => ({ currency: "CNY", dailyLimitMicros: 10 }),
      });

    const first = createService();
    value(await first.reserve({ requestId: "persist", reservedMicros: 5 }));
    value(await first.markSubmitted("persist"));
    value(await first.settle("persist", { actualMicros: 3 }));
    await storage.close();
    storage = null;

    storage = new SqliteStorage(root, { dataDir: "data" });
    await storage.init();
    const second = createService();
    const summary = value(await second.summary());
    assert.equal(summary.usedMicros, 3);
    assert.equal(summary.settledMicros, 3);
    const record = value(await second.get("persist"));
    assert.equal(record.status, "settled");
    assert.equal(record.actualMicros, 3);
  } finally {
    if (storage) await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test("支持预留、未知价格、token/请求限额与币种一致性", async (t) => {
  const { service } = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 100, supportReserveMicros: 30 },
  });
  failure(
    await service.reserve({ requestId: "ordinary-80", reservedMicros: 80 }),
    "BUDGET_EXCEEDED",
  );
  value(await service.reserve({ requestId: "ordinary-70", reservedMicros: 70 }));
  value(
    await service.reserve({ requestId: "support-30", bucket: "support", reservedMicros: 30 }),
  );
  failure(
    await service.reserve({ requestId: "support-extra", bucket: "support", reservedMicros: 1 }),
    "BUDGET_EXCEEDED",
  );
  failure(
    await service.reserve({ requestId: "no-price", reservedMicros: null }),
    "PRICE_UNKNOWN",
  );

  value(await service.markSubmitted("ordinary-70"));
  const overspentRecord = value(
    await service.settle("ordinary-70", { actualMicros: 80 }),
  );
  assert.equal(overspentRecord.actualMicros, 80);
  const overspent = value(await service.summary());
  assert.equal(overspent.usedMicros, 110);
  assert.equal(overspent.remainingMicros, -10);
  failure(
    await service.reserve({ requestId: "after-over", reservedMicros: 1 }),
    "BUDGET_EXCEEDED",
  );

  const tokenHarness = await createHarness(t, { policy: { maxTokensPerDay: 100 } });
  failure(await tokenHarness.service.reserve({ requestId: "no-token" }), "TOKENS_UNKNOWN");
  value(
    await tokenHarness.service.reserve({ requestId: "token-100", reservedTokens: 100 }),
  );
  failure(
    await tokenHarness.service.reserve({ requestId: "token-extra", reservedTokens: 1 }),
    "TOKEN_LIMIT_EXCEEDED",
  );

  const supportHarness = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 100, supportReserveMicros: 30 },
  });
  value(
    await supportHarness.service.reserve({
      requestId: "support-30-used",
      bucket: "support",
      reservedMicros: 30,
    }),
  );
  value(
    await supportHarness.service.reserve({ requestId: "ordinary-70-full", reservedMicros: 70 }),
  );
  failure(
    await supportHarness.service.reserve({ requestId: "ordinary-71", reservedMicros: 1 }),
    "BUDGET_EXCEEDED",
  );
  failure(
    await supportHarness.service.reserve({
      requestId: "support-more",
      bucket: "support",
      reservedMicros: 1,
    }),
    "BUDGET_EXCEEDED",
  );

  const requestHarness = await createHarness(t, { policy: { maxRequestsPerDay: 1 } });
  value(await requestHarness.service.reserve({ requestId: "only-one" }));
  failure(
    await requestHarness.service.reserve({ requestId: "second" }),
    "REQUEST_LIMIT_EXCEEDED",
  );
  value(await requestHarness.service.settle("only-one", { confirmedNotAccepted: true }));
  value(await requestHarness.service.reserve({ requestId: "replacement" }));

  const currencyHarness = await createHarness(t, { policy: {} });
  value(
    await currencyHarness.service.reserve({
      requestId: "cny",
      reservedMicros: 1,
      currency: "CNY",
    }),
  );
  failure(
    await currencyHarness.service.reserve({
      requestId: "usd",
      reservedMicros: 1,
      currency: "USD",
    }),
    "CURRENCY_MISMATCH",
  );
  failure(
    await currencyHarness.service.reserve({ requestId: "none", reservedMicros: 1 }),
    "CURRENCY_REQUIRED",
  );

  const noCurrencyHarness = await createHarness(t, { policy: {} });
  const tokenOnly = value(
    await noCurrencyHarness.service.reserve({ requestId: "token-only", reservedTokens: 3 }),
  );
  assert.equal(tokenOnly.currency, null);
  failure(
    await noCurrencyHarness.service.settle("token-only", { actualMicros: 2 }),
    "CURRENCY_REQUIRED",
  );
  const tokenSettled = value(
    await noCurrencyHarness.service.settle("token-only", { actualTokens: 2 }),
  );
  assert.equal(tokenSettled.status, "uncertain");
  assert.equal(tokenSettled.actualTokens, 2);
  assert.equal(tokenSettled.reservedTokens, null);
});

test("ignoreCost 只豁免本地限额，仍记账并占用实际额度", async (t) => {
  const { service } = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 10 },
  });

  const reserved = value(
    await service.reserve({
      requestId: "debug-1",
      reservedMicros: null,
      reservedTokens: null,
      ignoreCost: true,
      debugSessionId: "dbg-42",
    }),
  );
  assert.equal(reserved.ignoreCost, true);
  assert.equal(reserved.reservedMicros, null);
  assert.equal(reserved.debugSessionId, "dbg-42");

  value(await service.markSubmitted("debug-1"));
  const settled = value(
    await service.settle("debug-1", { actualMicros: 8, actualTokens: 5 }),
  );
  assert.equal(settled.status, "settled");
  assert.equal(settled.actualMicros, 8);

  failure(
    await service.reserve({ requestId: "normal-3", reservedMicros: 3 }),
    "BUDGET_EXCEEDED",
  );
  const summary = value(await service.summary());
  assert.equal(summary.usedMicros, 8);
  assert.equal(summary.unknownMoneyCount, 0);
});

test("run 保留原始返回/异常，默认不伪造费用，预算失败不调用", async (t) => {
  const { service } = await createHarness(t, {
    policy: { currency: "CNY", dailyLimitMicros: 100 },
  });

  const payload = {
    content: "hello",
    usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
  };
  const returned = await service.run(
    { requestId: "run-default", reservedMicros: 10 },
    async () => payload,
  );
  assert.equal(returned, payload);
  const defaultRecord = value(await service.get("run-default"));
  assert.equal(defaultRecord.status, "uncertain");
  assert.equal(defaultRecord.reservedMicros, 10);
  assert.equal(defaultRecord.actualMicros, null);
  assert.equal(defaultRecord.actualTokens, 5);
  assert.deepEqual(defaultRecord.usage, payload.usage);

  const afterDefault = value(await service.summary());
  assert.equal(afterDefault.usedTokens, 5);
  assert.equal(afterDefault.unknownTokenCount, 0);

  let settlementRecord;
  const custom = await service.run(
    { requestId: "run-custom", reservedMicros: 10 },
    async () => ({ content: "custom" }),
    {
      settlement: (result, record) => {
        settlementRecord = record;
        return { actualMicros: 6, actualTokens: 2, usage: { total_tokens: 2 } };
      },
    },
  );
  assert.deepEqual(custom, { content: "custom" });
  assert.equal(settlementRecord.status, "submitted");
  const customRecord = value(await service.get("run-custom"));
  assert.equal(customRecord.status, "settled");
  assert.equal(customRecord.actualMicros, 6);

  const noKey = new Error("missing key");
  noKey.code = "NO_API_KEY";
  await assert.rejects(
    service.run({ requestId: "run-nokey", reservedMicros: 10 }, async () => {
      throw noKey;
    }),
    (error) => error === noKey,
  );
  assert.equal(value(await service.get("run-nokey")).status, "released");

  const network = new Error("socket hang up");
  network.code = "NETWORK_ERROR";
  await assert.rejects(
    service.run({ requestId: "run-network", reservedMicros: 10 }, async () => {
      throw network;
    }),
    (error) => error === network,
  );
  const uncertain = value(await service.get("run-network"));
  assert.equal(uncertain.status, "uncertain");
  assert.equal(uncertain.reservedMicros, 10);

  let overCalls = 0;
  await assert.rejects(
    service.run({ requestId: "run-over", reservedMicros: 100 }, async () => {
      overCalls += 1;
      return { content: "over" };
    }),
    (error) => error instanceof BudgetError && error.code === "BUDGET_EXCEEDED",
  );
  assert.equal(overCalls, 0);

  const malformedPayload = { content: "ok", usage: "not-an-object" };
  const malformed = await service.run(
    { requestId: "run-bad-usage", reservedMicros: 10 },
    async () => malformedPayload,
  );
  assert.equal(malformed, malformedPayload);
  const badUsageRecord = value(await service.get("run-bad-usage"));
  assert.equal(badUsageRecord.status, "uncertain");
  assert.equal(badUsageRecord.usage, null);
  assert.equal(badUsageRecord.actualTokens, null);

  failure(
    await service.settle("run-bad-usage", {
      confirmedNotAccepted: true,
      usage: { total_tokens: 1 },
    }),
    "CONFLICTING_SETTLEMENT",
  );
});
