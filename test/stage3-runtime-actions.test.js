import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ActionService } from "../src/hub/actions.js";
import { routeKey } from "../src/core/keys.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage3-runtime/RUNTIME/tmp", import.meta.url),
);
mkdirSync(TMP_ROOT, { recursive: true });

const BASE_MS = Date.parse("2026-01-05T04:00:00.000Z");

function route(conversationId) {
  return {
    platform: "qq",
    namespace: "onebot",
    botAccountId: "10001",
    conversationType: "private",
    conversationId,
  };
}

async function harness(t, { maxConcurrent = 2, verify } = {}) {
  const root = mkdtempSync(path.join(TMP_ROOT, "actions-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const clock = { now: BASE_MS };
  const debug = {
    current: true,
    effectiveConfig: (config) => config,
    isCurrent() {
      return this.current;
    },
    ignoreCostFor() {
      return false;
    },
  };
  const actions = new ActionService({
    storage,
    now: () => clock.now,
    getConfig: () => ({ generation: { maxConcurrent } }),
    debug,
    logger: { warn() {} },
    ...verify,
  });
  t.after(async () => {
    actions.close();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { actions, storage, clock, debug };
}

async function offer(actions, id, { kind = "direct", routeId = "20002", ...rest } = {}) {
  const result = await actions.offer({
    route: route(routeId),
    kind,
    dedupeKey: `dedupe-${id}`,
    input: { text: id },
    ...rest,
  });
  assert.equal(result.ok, true, result.message);
  return result.value.candidate.candidateId;
}

async function waitFor(predicate, message) {
  for (let index = 0; index < 100; index += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

test("offer 固定优先级、bucket、dedupe 与 TTL 边界", async (t) => {
  const { actions, clock } = await harness(t);

  const proactive = await offer(actions, "proactive", { kind: "proactive" });
  const support = await offer(actions, "support", { kind: "support" });
  const supportView = await actions.get(support);
  const proactiveView = await actions.get(proactive);
  assert.equal(supportView.value.priority, 100);
  assert.equal(proactiveView.value.priority, 20);
  assert.equal(supportView.value.bucket, "support");
  assert.equal(proactiveView.value.bucket, "proactive");

  const ticked = await actions.tick();
  assert.deepEqual(
    ticked.value.candidates.map((candidate) => candidate.kind),
    ["support", "proactive"],
  );

  const duplicate = await actions.offer({
    route: route("20002"),
    kind: "support",
    dedupeKey: "dedupe-support",
    input: { text: "again" },
  });
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.value.created, false);

  const conflict = await actions.offer({
    route: route("20003"),
    kind: "support",
    dedupeKey: "dedupe-support",
    input: { text: "other route" },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "DEDUPE_CONFLICT");

  const wrongPriority = await actions.offer({
    route: route("20004"),
    kind: "direct",
    dedupeKey: "wrong-priority",
    priority: 100,
  });
  assert.equal(wrongPriority.ok, false);
  assert.equal(wrongPriority.code, "PRIORITY_FIXED");

  const later = await offer(actions, "later", { notBefore: clock.now + 60_000 });
  const early = await actions.tick();
  assert.ok(!early.value.candidates.some((candidate) => candidate.candidateId === later));
  clock.now += 60_000;
  const due = await actions.tick();
  assert.ok(due.value.candidates.some((candidate) => candidate.candidateId === later));

  const expiring = await offer(actions, "expiring", {
    notBefore: clock.now,
    expiresAt: clock.now + 10,
  });
  clock.now += 20;
  const afterExpiry = await actions.tick();
  assert.equal(afterExpiry.value.expired, 1);
  assert.equal((await actions.get(expiring)).value.status, "expired");
});

test("run：每 route 1、全局 2、abort 未 settle 仍占槽，settle 后释放", async (t) => {
  const { actions } = await harness(t, { maxConcurrent: 2 });
  const idA = await offer(actions, "a", { routeId: "20001" });
  const idA2 = await offer(actions, "a2", { routeId: "20001" });
  const idB = await offer(actions, "b", { routeId: "20002" });
  const idC = await offer(actions, "c", { routeId: "20003" });

  let releaseA;
  let releaseB;
  let aborted = false;
  const runA = actions.run(idA, (context) =>
    new Promise((resolve) => {
      releaseA = () => resolve({ status: "sent" });
      context.signal.addEventListener("abort", () => {
        aborted = true;
      });
    }),
  );
  await waitFor(async () => (await actions.status()).value.active.length === 1, "A 未开始");

  const sameRoute = await actions.run(idA2, async () => ({ status: "sent" }));
  assert.equal(sameRoute.ok, false);
  assert.equal(sameRoute.code, "CONCURRENCY_LIMIT");

  const runB = actions.run(idB, () =>
    new Promise((resolve) => {
      releaseB = () => resolve({ status: "sent" });
    }),
  );
  await waitFor(async () => (await actions.status()).value.active.length === 2, "B 未开始");

  const third = await actions.run(idC, async () => ({ status: "sent" }));
  assert.equal(third.ok, false);
  assert.equal(third.code, "CONCURRENCY_LIMIT");

  const cancelled = await actions.cancel(idA);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.value.slotReleased, false);
  await waitFor(() => aborted, "取消信号未送达");
  assert.equal((await actions.get(idA)).value.status, "running");
  const blockedWhileUnsettled = await actions.run(idC, async () => ({ status: "sent" }));
  assert.equal(blockedWhileUnsettled.code, "CONCURRENCY_LIMIT");

  releaseA();
  releaseB();
  const settledA = await runA;
  const settledB = await runB;
  assert.equal(settledA.value.candidate.status, "completed");
  assert.equal(settledB.value.candidate.status, "completed");
  const afterSettle = await actions.run(idC, async () => ({ status: "sent" }));
  assert.equal(afterSettle.ok, true, afterSettle.message);
  assert.equal(afterSettle.value.candidate.status, "completed");
});

test("来源与 debug 失效在 beforeStart 拒绝，执行器不产生副作用", async (t) => {
  let sourceCalls = 0;
  const { actions, debug } = await harness(t, {
    verify: {
      verifySources: async () => {
        sourceCalls += 1;
        return { ok: false, code: "SOURCE_INVALID", message: "来源已删除" };
      },
    },
  });
  const id = await offer(actions, "stale-source", { sourceKeys: ["src_deleted"] });
  let executed = 0;
  const result = await actions.run(id, async () => {
    executed += 1;
    return { status: "sent" };
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.outcome.status, "cancelled");
  assert.equal(result.value.outcome.code, "SOURCE_INVALID");
  assert.equal(sourceCalls, 1);
  assert.equal(executed, 0);

  const debugHarness = await harness(t, { verify: {} });
  const token = {
    sessionId: "dbg_1",
    version: 1,
    routeId: routeKey(route("20009")),
  };
  const debugId = await offer(debugHarness.actions, "debug-off", {
    routeId: "20009",
    debugToken: token,
  });
  debugHarness.debug.current = false;
  executed = 0;
  const late = await debugHarness.actions.run(debugId, async () => {
    executed += 1;
    return { status: "sent" };
  });
  assert.equal(late.value.outcome.status, "cancelled");
  assert.equal(late.value.outcome.code, "DEBUG_SESSION_INVALID");
  assert.equal(executed, 0);
});

test("debug 撤销按 scope 取消 pending，不影响其他 route", async (t) => {
  const { actions } = await harness(t);
  const idA = await offer(actions, "scope-a", { routeId: "30001" });
  const idB = await offer(actions, "scope-b", { routeId: "30002" });
  const result = await actions.cancelForDebug({
    sessionId: "dbg_scope",
    scope: { type: "route", routeIds: [routeKey(route("30001"))] },
  });
  assert.equal(result.ok, true);
  assert.equal(result.value.cancelled, 1);
  assert.equal((await actions.get(idA)).value.status, "cancelled");
  assert.equal((await actions.get(idB)).value.status, "pending");
});
