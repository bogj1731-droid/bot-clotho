import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { routeKey } from "../src/core/keys.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
// 合成数据库只写本任务目录，避免触碰真实 data/ 与仓库外路径。
const taskDir = path.resolve(
  testDir,
  "../.harness/runs/20261107-services/T02",
);
await mkdir(taskDir, { recursive: true });

const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "synthetic",
  botAccountId: "bot-synthetic",
  conversationType: "private",
  conversationId: "user-synthetic",
});
const ROUTE_ID = routeKey(ROUTE);

function insertRoute(storage, route = ROUTE) {
  const id = routeKey(route);
  storage.main
    .prepare(
      `INSERT INTO routes (
         id, platform, namespace, bot_account_id, kind, external_id, enabled
       ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      id,
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );
  return id;
}

async function createContext(t) {
  const root = await mkdtemp(path.join(taskDir, "tmp-delivery-"));
  const storages = [];
  const open = async () => {
    const storage = new SqliteStorage(root);
    await storage.init();
    storages.push(storage);
    return storage;
  };

  const storage = await open();
  insertRoute(storage);
  const repo = new DeliveryRepository(storage);

  t.after(async () => {
    for (const item of [...storages].reverse()) {
      try {
        await item.close();
      } catch {
        // 测试清理不掩盖原始失败。
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    storage,
    repo,
    routeId: ROUTE_ID,
    async reopen() {
      const next = await open();
      return { storage: next, repo: new DeliveryRepository(next) };
    },
  };
}

function unitRows(storage, planId) {
  return storage.main
    .prepare(
      `SELECT id, ordinal, status, kind, payload_json, platform_message_id
         FROM delivery_units
        WHERE plan_id = ?
        ORDER BY ordinal`,
    )
    .all(planId);
}

function attemptRows(storage, unitId) {
  return storage.main
    .prepare(
      `SELECT unit_id, attempt_no, started_at, finished_at, status, error_code
         FROM delivery_attempts
        WHERE unit_id = ?
        ORDER BY attempt_no`,
    )
    .all(unitId);
}

function textUnits(...texts) {
  return texts.map((text) => ({ kind: "text", payload: { text } }));
}

test("createPlan 持久化有序单元，重复planId幂等且拒绝不同内容", async (t) => {
  const { storage, repo, routeId } = await createContext(t);
  const units = [
    { kind: "text", payload: { text: "第一段正文", replyDelayMs: 12 } },
    { kind: "sticker", payload: { text: "", sticker: "sticker-1" } },
  ];

  const created = await repo.createPlan({
    routeId,
    planId: "plan-fixed",
    sourceEventIds: ["event-a", "event-b"],
    units,
  });
  assert.equal(created.ok, true);
  const { planId, unitIds } = created.value;
  assert.equal(planId, "plan-fixed");
  assert.equal(unitIds.length, 2);
  assert.equal(new Set(unitIds).size, 2);

  const planRow = storage.main
    .prepare("SELECT * FROM delivery_plans WHERE id = ?")
    .get(planId);
  assert.equal(planRow.route_id, routeId);
  assert.equal(planRow.status, "pending");
  const turnRow = storage.main
    .prepare("SELECT * FROM turns WHERE id = ?")
    .get(planRow.turn_id);
  assert.deepEqual(JSON.parse(turnRow.source_ids_json), [
    "event-a",
    "event-b",
  ]);
  assert.ok(
    !turnRow.source_ids_json.includes("第一段正文"),
    "turn 只保存来源引用，不能复制正文",
  );

  const rows = unitRows(storage, planId);
  assert.deepEqual(rows.map((row) => row.ordinal), [0, 1]);
  assert.deepEqual(rows.map((row) => row.status), ["pending", "pending"]);
  assert.deepEqual(rows.map((row) => row.kind), ["text", "sticker"]);
  assert.equal(JSON.parse(rows[0].payload_json).text, "第一段正文");

  const unit = await repo.getUnit(unitIds[0]);
  assert.equal(unit.ok, true);
  assert.deepEqual(unit.value, {
    unitId: unitIds[0],
    planId,
    routeId,
    status: "pending",
    kind: "text",
    payload: { text: "第一段正文", replyDelayMs: 12 },
    platformMessageId: null,
  });
  assert.deepEqual(await repo.getUnit("missing-unit"), { ok: true, value: null });

  const again = await repo.createPlan({
    routeId,
    planId,
    sourceEventIds: ["event-a", "event-b"],
    units,
  });
  assert.equal(again.ok, true);
  assert.deepEqual(again.value.unitIds, unitIds);
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM delivery_units").get()
      .count,
    2,
  );

  const conflict = await repo.createPlan({
    routeId,
    planId,
    units: [{ kind: "text", payload: { text: "不同正文" } }],
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "PLAN_CONFLICT");
  assert.equal(
    JSON.parse(unitRows(storage, planId)[0].payload_json).text,
    "第一段正文",
  );

  const missingRoute = await repo.createPlan({
    routeId: "route-missing",
    units: [],
  });
  assert.equal(missingRoute.ok, false);
  assert.equal(missingRoute.code, "ROUTE_NOT_FOUND");
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM delivery_plans").get()
      .count,
    1,
  );
});

test("begin 只允许pending且同事务写attempt，cancelPending只取消未开始单元", async (t) => {
  const { storage, repo, routeId } = await createContext(t);
  const created = await repo.createPlan({
    routeId,
    units: textUnits("一", "二", "三"),
  });
  assert.equal(created.ok, true);
  const { planId, unitIds } = created.value;
  const [first, second] = unitIds;

  const begun = await repo.begin(first);
  assert.equal(begun.ok, true);
  assert.equal(begun.value.unitId, first);
  assert.equal(begun.value.attemptNo, 1);
  assert.equal(typeof begun.value.attemptId, "string");

  let rows = unitRows(storage, planId);
  assert.deepEqual(rows.map((row) => row.status), [
    "sending",
    "pending",
    "pending",
  ]);
  let attempts = attemptRows(storage, first);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].status, "started");
  assert.equal(attempts[0].finished_at, null);
  assert.ok(Number.isSafeInteger(attempts[0].started_at));

  const restart = await repo.begin(first);
  assert.equal(restart.ok, false);
  assert.equal(restart.code, "UNIT_NOT_PENDING");
  assert.equal(attemptRows(storage, first).length, 1);

  const cancelled = await repo.cancelPending(planId);
  assert.deepEqual(cancelled, { ok: true, value: { cancelled: 2 } });
  rows = unitRows(storage, planId);
  assert.deepEqual(rows.map((row) => row.status), [
    "sending",
    "cancelled",
    "cancelled",
  ]);
  assert.equal((await repo.cancelPending(planId)).value.cancelled, 0);

  const cancelledBegin = await repo.begin(second);
  assert.equal(cancelledBegin.ok, false);
  assert.equal(cancelledBegin.code, "UNIT_NOT_PENDING");
  assert.equal(attemptRows(storage, second).length, 0);

  const missing = await repo.begin("missing-unit");
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "UNIT_NOT_FOUND");
});

test("sent/failed/unknown/cancelled 事实正确且回执不可覆盖", async (t) => {
  const { storage, repo, routeId } = await createContext(t);
  const created = await repo.createPlan({
    routeId,
    units: textUnits("已发送段", "待确认段", "明确失败段", "取消段"),
  });
  assert.equal(created.ok, true);
  const { planId, unitIds } = created.value;
  const [sentUnit, unknownUnit, failedUnit, cancelledUnit] = unitIds;

  for (const unitId of [sentUnit, unknownUnit, failedUnit]) {
    assert.equal((await repo.begin(unitId)).ok, true);
  }
  assert.equal(
    (await repo.recordSent(sentUnit, { platformMessageId: "platform-sent" })).ok,
    true,
  );
  assert.equal(
    (await repo.recordFailure(unknownUnit, { code: "TIMEOUT" })).ok,
    true,
  );
  assert.equal(
    (
      await repo.recordFailure(failedUnit, {
        code: "PLATFORM_REJECTED",
        confirmedNotExecuted: true,
      })
    ).ok,
    true,
  );
  assert.deepEqual((await repo.cancelPending(planId)).value, { cancelled: 1 });

  const rows = unitRows(storage, planId);
  assert.deepEqual(rows.map((row) => row.status), [
    "sent",
    "unknown",
    "failed",
    "cancelled",
  ]);
  const sentAttempt = attemptRows(storage, sentUnit);
  const unknownAttempt = attemptRows(storage, unknownUnit);
  const failedAttempt = attemptRows(storage, failedUnit);
  assert.equal(sentAttempt.length, 1);
  assert.equal(sentAttempt[0].status, "sent");
  assert.equal(sentAttempt[0].error_code, null);
  assert.ok(Number.isSafeInteger(sentAttempt[0].finished_at));
  assert.equal(unknownAttempt[0].status, "unknown");
  assert.equal(unknownAttempt[0].error_code, "TIMEOUT");
  assert.equal(failedAttempt[0].status, "failed");
  assert.equal(failedAttempt[0].error_code, "PLATFORM_REJECTED");
  assert.equal(attemptRows(storage, cancelledUnit).length, 0);

  const idempotent = await repo.recordSent(sentUnit, {
    platformMessageId: "platform-sent",
  });
  assert.equal(idempotent.ok, true);

  const conflict = await repo.recordSent(sentUnit, {
    platformMessageId: "platform-other",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "RECEIPT_CONFLICT");
  assert.equal(
    storage.main
      .prepare("SELECT platform_message_id FROM delivery_units WHERE id = ?")
      .get(sentUnit).platform_message_id,
    "platform-sent",
  );

  const sentFailure = await repo.recordFailure(sentUnit, { code: "TIMEOUT" });
  assert.equal(sentFailure.ok, false);
  assert.equal(sentFailure.code, "SENT_UNIT_CONFLICT");

  // unknown 晚到明确成功：允许补记 sent，但不触发任何新发送。
  const late = await repo.recordSent(unknownUnit, {
    platformMessageId: "platform-late",
  });
  assert.equal(late.ok, true);
  assert.equal(late.value.status, "sent");
  const lateRow = unitRows(storage, planId)[1];
  assert.equal(lateRow.status, "sent");
  assert.equal(lateRow.platform_message_id, "platform-late");
  assert.equal(attemptRows(storage, unknownUnit)[0].status, "sent");
  assert.equal(attemptRows(storage, unknownUnit).length, 1);

  assert.equal(
    (
      await repo.recordFailure(failedUnit, {
        code: "PLATFORM_REJECTED",
        confirmedNotExecuted: true,
      })
    ).ok,
    true,
  );
  const failedUncertain = await repo.recordFailure(failedUnit, {
    code: "TIMEOUT",
  });
  assert.equal(failedUncertain.ok, false);
  assert.equal(failedUncertain.code, "RECEIPT_CONFLICT");
});

test("recover 把sending与未完成attempt标unknown，重启后重放不启动新发送", async (t) => {
  const { storage, repo, routeId, reopen } = await createContext(t);
  const created = await repo.createPlan({
    routeId,
    units: textUnits("中断段", "已确认unknown段"),
  });
  assert.equal(created.ok, true);
  const { planId, unitIds } = created.value;
  const [first, second] = unitIds;

  assert.equal((await repo.begin(first)).ok, true);
  assert.equal((await repo.begin(second)).ok, true);
  assert.equal(
    (await repo.recordFailure(second, { code: "TIMEOUT" })).ok,
    true,
  );
  const attemptsBefore = storage.main
    .prepare("SELECT COUNT(*) AS count FROM delivery_attempts")
    .get().count;
  assert.equal(attemptsBefore, 2);

  const recovered = await repo.recover();
  assert.deepEqual(recovered, { ok: true, value: { unknown: 1 } });
  let rows = unitRows(storage, planId);
  assert.deepEqual(rows.map((row) => row.status), ["unknown", "unknown"]);
  const firstAttempt = attemptRows(storage, first)[0];
  assert.equal(firstAttempt.status, "unknown");
  assert.ok(Number.isSafeInteger(firstAttempt.finished_at));
  assert.equal(attemptRows(storage, second)[0].status, "unknown");

  assert.deepEqual(await repo.recover(), { ok: true, value: { unknown: 0 } });

  // 模拟进程重启：关闭并重开同一合成数据根。
  await storage.close();
  const reopened = await reopen();
  const replay = await reopened.repo.begin(first);
  assert.equal(replay.ok, false);
  assert.equal(replay.code, "UNIT_NOT_PENDING");
  assert.equal(
    reopened.storage.main
      .prepare("SELECT COUNT(*) AS count FROM delivery_attempts")
      .get().count,
    2,
  );
  assert.deepEqual((await reopened.repo.recover()).value, { unknown: 0 });

  const jobs = reopened.storage.main
    .prepare(
      "SELECT payload_json FROM outbox_jobs WHERE kind = 'delivery_audit'",
    )
    .all();
  assert.ok(jobs.length >= 1);
  for (const job of jobs) {
    assert.ok(!job.payload_json.includes("正文"));
  }
});

test("flushAudit 年库审计只引用unit，先落年库且重复补写幂等", async (t) => {
  const { storage, repo, routeId } = await createContext(t);
  const BODY_MARKER = "审计不应复制的正文";
  const created = await repo.createPlan({
    routeId,
    units: textUnits(
      `${BODY_MARKER}-sent`,
      `${BODY_MARKER}-failed`,
      `${BODY_MARKER}-unknown`,
    ),
  });
  assert.equal(created.ok, true);
  const { unitIds } = created.value;
  const [sentUnit, failedUnit, unknownUnit] = unitIds;

  for (const unitId of unitIds) {
    assert.equal((await repo.begin(unitId)).ok, true);
  }
  assert.equal(
    (await repo.recordSent(sentUnit, { platformMessageId: "platform-audit-1" }))
      .ok,
    true,
  );
  assert.equal(
    (
      await repo.recordFailure(failedUnit, {
        code: "REJECTED",
        confirmedNotExecuted: true,
      })
    ).ok,
    true,
  );
  assert.equal(
    (await repo.recordFailure(unknownUnit, { code: "TIMEOUT" })).ok,
    true,
  );

  const jobs = storage.main
    .prepare(
      "SELECT * FROM outbox_jobs WHERE kind = 'delivery_audit' ORDER BY rowid",
    )
    .all();
  assert.equal(jobs.length, 3);
  const expectedByYear = new Map();
  for (const job of jobs) {
    assert.ok(!job.payload_json.includes(BODY_MARKER));
    const payload = JSON.parse(job.payload_json);
    const year = new Date(payload.at).getUTCFullYear();
    expectedByYear.set(year, (expectedByYear.get(year) ?? 0) + 1);
  }

  assert.deepEqual(await repo.flushAudit(), {
    ok: true,
    value: { flushed: 3 },
  });

  const audits = [];
  for (const [year, count] of expectedByYear) {
    const rows = storage
      .year(year)
      .prepare("SELECT * FROM event_audit ORDER BY seq")
      .all();
    assert.equal(rows.length, count);
    audits.push(...rows);
  }
  assert.equal(audits.length, 3);
  assert.deepEqual(
    new Set(audits.map((row) => row.event_id)),
    new Set([sentUnit, failedUnit, unknownUnit]),
  );
  assert.deepEqual(
    new Set(audits.map((row) => row.operation_key)),
    new Set(jobs.map((job) => job.source_key)),
  );
  for (const audit of audits) {
    const payload = JSON.parse(audit.payload_json);
    assert.deepEqual(
      Object.keys(payload).sort(),
      ["at", "platformMessageId", "routeId", "status", "unitId"].sort(),
    );
    assert.equal(payload.unitId, audit.event_id);
    assert.equal(payload.routeId, routeId);
    assert.ok(!audit.payload_json.includes(BODY_MARKER));
    assert.ok(
      ["delivery_sent", "delivery_failed", "delivery_unknown"].includes(
        audit.kind,
      ),
    );
  }

  const outbox = storage.main
    .prepare("SELECT state, attempts FROM outbox_jobs")
    .all();
  assert.ok(outbox.every((row) => row.state === "done" && row.attempts === 1));

  assert.deepEqual(await repo.flushAudit(), {
    ok: true,
    value: { flushed: 0 },
  });

  // 模拟“年库已写、主库未标完成”的崩溃窗口：重试不得产生重复审计。
  storage.main
    .prepare(
      "UPDATE outbox_jobs SET state = 'pending', attempts = 0 WHERE source_key = ?",
    )
    .run(jobs[0].source_key);
  assert.deepEqual(await repo.flushAudit(), {
    ok: true,
    value: { flushed: 1 },
  });
  let auditCount = 0;
  for (const year of expectedByYear.keys()) {
    auditCount += storage
      .year(year)
      .prepare("SELECT COUNT(*) AS count FROM event_audit")
      .get().count;
  }
  assert.equal(auditCount, 3);
  assert.equal(
    storage.main
      .prepare("SELECT state FROM outbox_jobs WHERE source_key = ?")
      .get(jobs[0].source_key).state,
    "done",
  );
});
