import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ActivityService } from "../src/hub/activity.js";
import { ActionService } from "../src/hub/actions.js";
import { MemoryManager } from "../src/memory.js";
import { RelationshipService } from "../src/memory/relationships.js";
import { RhythmService } from "../src/hub/rhythm.js";
import { Stage3Error, Stage3Hub } from "../src/hub/stage3.js";
import { currentRuntimeContext } from "../src/hub/runtime-context.js";
import { routeKey } from "../src/core/keys.js";
import { Store } from "../src/store.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage3-producers/FINAL/tmp/assembly-", import.meta.url),
);
mkdirSync(path.dirname(TMP_ROOT), { recursive: true });

// 固定白天时钟：避免夜间运行时 RhythmService 的合法休眠门让集成夹具挂起。
const BASE_MS = Date.parse("2026-06-01T12:00:00+08:00");
const silentLogger = { warn() {}, info() {}, error() {} };

function makeRoute(conversationId = "u1", overrides = {}) {
  return {
    platform: "onebot",
    namespace: "assembly-test",
    botAccountId: "10001",
    conversationType: "private",
    conversationId,
    ...overrides,
  };
}

function makeEvent(route, text = "你好", id = null) {
  const eventId = id ?? `evt-${Math.random().toString(16).slice(2)}`;
  return {
    id: eventId,
    channel: "onebot",
    userId: "20002",
    scope: "private",
    conversationId: route.conversationId,
    text,
    timestamp: BASE_MS,
    fact: {
      kind: "message",
      direction: "in",
      senderId: "20002",
      route,
      metadata: {},
    },
    ledgerEventId: `ledger-${eventId}`,
    sourceEventIds: [`src-${eventId}`],
    interactionEligible: true,
  };
}

function fakeAccess(event) {
  const route = event?.fact?.route ?? null;
  return route
    ? {
        route,
        routeId: routeKey(route),
        actor: { identityId: "20002", refs: [] },
        identityVersion: 1,
        permissionVersion: 1,
        accessVersion: 1,
        inputVersion: 1,
      }
    : null;
}

function makeReadGate() {
  return {
    access: async ({ event }) => fakeAccess(event),
    sourceKeysForEventIds: async (ids) =>
      ids.map((id) => JSON.stringify(["src-v1", String(id)])),
    isCurrentForEventIds: async () => true,
    snapshotIsCurrent: () => true,
  };
}

function makeDebug({ active = false, sessionId = "dbg-1" } = {}) {
  let isActive = active;
  return {
    get active() {
      return isActive;
    },
    setActive(value) {
      isActive = Boolean(value);
    },
    capture(route) {
      if (!isActive || !route) return null;
      const routeId = routeKey(route);
      return {
        sessionId,
        version: 1,
        routeId,
        scope: { type: "route", routeIds: [routeId] },
      };
    },
    isCurrent(token) {
      return Boolean(isActive && token && token.sessionId === sessionId);
    },
    effectiveConfig(config) {
      return config;
    },
    ignoreCostFor() {
      return false;
    },
  };
}

function makeBudget() {
  return {
    summary() {
      return {
        ok: true,
        value: {
          remainingMicros: null,
          remainingTokens: null,
          requests: 0,
          maxRequestsPerDay: null,
        },
      };
    },
  };
}

function makeConfig({ maxConcurrent = 2, apiKey = "test-key" } = {}) {
  return {
    demo: false,
    ai: { apiKey },
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
    generation: { maxConcurrent, maxOutputTokens: 1024 },
    conversationState: {},
    userUnderstanding: {},
    stickers: {},
    memory: {},
  };
}

async function harness(t, { maxConcurrent = 2, apiKey = "test-key", debug = null, now = () => BASE_MS } = {}) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const config = makeConfig({ maxConcurrent, apiKey });
  const debugFacade = debug ?? makeDebug();
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    debug: debugFacade,
    logger: silentLogger,
    now,
  });
  const activity = new ActivityService(storage, { now });
  const recovered = await activity.recover();
  assert.equal(recovered.ok, true);
  const relationships = new RelationshipService(storage, { getPolicy: () => ({}) });
  const rhythm = new RhythmService(storage, { now });
  const calls = [];
  const hub = new Stage3Hub({
    actions,
    budgetedChat: async (options) => {
      calls.push({ options, context: currentRuntimeContext() });
      return { content: "组装回复", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
    },
    budgetedWebSearch: null,
    budget: makeBudget(),
    getConfig: () => config,
    debug: debugFacade,
    readGate: makeReadGate(),
    relationships,
    rhythm,
    activity,
    isRouteBlocked: () => false,
    isPlatformReady: () => true,
    isRestoreReady: () => true,
    logger: silentLogger,
    now,
  });
  t.after(async () => {
    await hub.close().catch(() => {});
    try {
      actions.close();
    } catch {
      // 清理阶段忽略已关闭错误。
    }
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, config, debug: debugFacade, actions, activity, relationships, rhythm, hub, calls };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, message, attempts = 200) {
  for (let index = 0; index < attempts; index += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(message);
}

async function pendingCount(actions) {
  const result = await actions.list({ status: "pending" });
  assert.equal(result.ok, true);
  return result.value.candidates.length;
}

test("FINAL-01 runWork 经真实 ActionService 返回业务原值并落盘 completed 候选", async (t) => {
  const { hub, actions } = await harness(t);
  const route = makeRoute("u1");
  const value = await hub.runWork(
    { type: "memory", route, sourceEventIds: [] },
    async (scope) => {
      assert.equal(scope.support.mode, "ordinary");
      assert.equal(scope.origin.routeId, routeKey(route));
      return 42;
    },
  );
  assert.equal(value, 42);
  const list = await actions.list({ status: "completed" });
  assert.equal(list.ok, true);
  assert.equal(list.value.candidates.length, 1);
  assert.equal(list.value.candidates[0].kind, "continuation");
});

test("FINAL-02 joinExisting 同 route 复用父 scope，业务值原样返回", async (t) => {
  const { hub } = await harness(t);
  const route = makeRoute("u1");
  const event = makeEvent(route);
  const parent = await hub.runWork(
    { type: "passive", event, route, joinExisting: false },
    async (scope) => {
      const child = await hub.runWork(
        { type: "memory", route, joinExisting: true },
        async (inner) => inner,
      );
      assert.equal(child, scope);
      assert.equal(hub.currentWork(), scope);
      return "parent-value";
    },
  );
  assert.equal(parent, "parent-value");
});

test("FINAL-03 单一事件驱动 pump 按 priority 启动：direct 先于 proactive", async (t) => {
  const { hub, actions } = await harness(t, { maxConcurrent: 1 });
  const order = [];
  const release = deferred();
  const holder = hub.runWork(
    { type: "memory", route: makeRoute("hold") },
    async () => {
      await release.promise;
      return "hold";
    },
  );
  await waitFor(async () => (await actions.list({ status: "running" })).value.candidates.length === 1, "holder 未启动");

  const proactive = hub.runWork(
    { type: "autonomy", route: makeRoute("pro"), sourceEventIds: [] },
    async () => {
      order.push("proactive");
      return "pro";
    },
  );
  const direct = hub.runWork(
    { type: "passive", event: makeEvent(makeRoute("dir")), route: makeRoute("dir") },
    async () => {
      order.push("direct");
      return "dir";
    },
  );
  await waitFor(async () => (await pendingCount(actions)) === 2, "两个等待候选未入队");
  release.resolve();
  assert.equal(await holder, "hold");
  assert.equal(await direct, "dir");
  assert.equal(await proactive, "pro");
  assert.deepEqual(order, ["direct", "proactive"]);
});

test("FINAL-04 同 route 串行、不同 route 并行（global=2）", async (t) => {
  const { hub, actions } = await harness(t, { maxConcurrent: 2 });
  const route = makeRoute("serial");
  const entered = [];
  const releaseA = deferred();
  const releaseB = deferred();
  const a = hub.runWork({ type: "memory", route, dedupeKey: "a" }, async () => {
    entered.push("a");
    await releaseA.promise;
    return "a";
  });
  await waitFor(async () => (await actions.list({ status: "running" })).value.candidates.length === 1, "a 未启动");
  const b = hub.runWork({ type: "memory", route, dedupeKey: "b" }, async () => {
    entered.push("b");
    return "b";
  });
  const other = hub.runWork(
    { type: "memory", route: makeRoute("other"), dedupeKey: "other" },
    async () => {
      entered.push("other");
      await releaseB.promise;
      return "other";
    },
  );
  await waitFor(async () => (await actions.list({ status: "running" })).value.candidates.length === 2, "other 未并行启动");
  assert.deepEqual(entered, ["a", "other"]);
  releaseA.resolve();
  assert.equal(await b, "b");
  assert.deepEqual(entered, ["a", "other", "b"]);
  releaseB.resolve();
  assert.equal(await other, "other");
  assert.equal(await a, "a");
});

test("FINAL-05 abort 远端未 settle 时占槽，settle 后才推进 pending", async (t) => {
  const { hub, actions } = await harness(t, { maxConcurrent: 1 });
  const gate = deferred();
  let aborted = false;
  const running = hub.runWork(
    { type: "memory", route: makeRoute("abort") },
    async (scope) => {
      scope.signal.addEventListener("abort", () => {
        aborted = true;
      });
      await gate.promise;
      return "late";
    },
  );
  running.catch(() => {});
  await waitFor(async () => (await actions.list({ status: "running" })).value.candidates.length === 1, "running 未启动");
  const queued = hub.runWork(
    { type: "memory", route: makeRoute("queued"), dedupeKey: "queued" },
    async () => "queued",
  );
  queued.catch(() => {});
  await waitFor(async () => (await pendingCount(actions)) === 1, "queued 未入队");
  const closing = hub.close();
  await waitFor(() => aborted, "abort 未传播到在途执行器");
  assert.equal(aborted, true);
  gate.resolve();
  await closing;
  await assert.rejects(running, (error) => error?.code === "STAGE3_CANCELLED");
  await assert.rejects(queued, (error) => error?.code === "STAGE3_CANCELLED");
});

test("FINAL-06 notBefore 到期前不执行，到期后由事件驱动执行", async (t) => {
  const { hub } = await harness(t, { now: () => Date.now() });
  const started = [];
  const result = hub.runWork(
    {
      type: "memory",
      route: makeRoute("nb"),
      notBefore: Date.now() + 120,
    },
    async () => {
      started.push(Date.now());
      return "later";
    },
  );
  const keepAlive = setInterval(() => {}, 10);
  try {
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.deepEqual(started, []);
    assert.equal(await result, "later");
    assert.equal(started.length, 1);
  } finally {
    clearInterval(keepAlive);
  }
});

test("FINAL-07 debug 允许真实发送/动作，但学习被明确拒绝", async (t) => {
  const debug = makeDebug({ active: true });
  const { hub } = await harness(t, { debug });
  const route = makeRoute("dbg");
  const event = makeEvent(route);
  const sent = await hub.runWork(
    { type: "passive", event, route },
    async (scope) => {
      assert.equal(scope.debugToken?.sessionId, "dbg-1");
      assert.equal(await hub.canLearn(scope.origin), false);
      return "debug-reply";
    },
  );
  assert.equal(sent, "debug-reply");
  await assert.rejects(
    hub.runWork({ type: "memory", event, route }, async () => "never"),
    (error) => error?.code === "STAGE3_BLOCKED" && /调试会话/.test(error.message),
  );
});

test("FINAL-08 debug stop 取消 pending 并结束等待方", async (t) => {
  const debug = makeDebug({ active: false });
  const { hub, actions } = await harness(t, { maxConcurrent: 1, debug });
  const release = deferred();
  const holder = hub.runWork(
    { type: "passive", event: makeEvent(makeRoute("hold")), route: makeRoute("hold") },
    async () => {
      await release.promise;
      return "hold";
    },
  );
  await waitFor(async () => (await actions.list({ status: "running" })).value.candidates.length === 1, "holder 未启动");
  debug.setActive(true);
  const queued = hub.runWork(
    { type: "passive", event: makeEvent(makeRoute("dbgq")), route: makeRoute("dbgq") },
    async () => "queued",
  );
  queued.catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  const cancelled = await hub.cancelForDebug({ sessionId: "dbg-1" });
  assert.ok(cancelled.cancelled >= 1);
  await assert.rejects(queued, (error) => error?.code === "STAGE3_CANCELLED");
  release.resolve();
  assert.equal(await holder, "hold");
});

test("FINAL-09 夜间普通聊天被 STAGE3_SLEEP 拒绝，危险支持绕过", async (t) => {
  const { hub, actions, storage } = await harness(t);
  const sleepingRhythm = {
    ensureDay: async () => ({ ok: true }),
    current: async () => ({ ok: true, value: { state: "sleep", nextChangeAt: null } }),
  };
  const activity = new ActivityService(storage);
  const relationships = new RelationshipService(storage, { getPolicy: () => ({}) });
  const hubSleep = new Stage3Hub({
    actions,
    budgetedChat: async () => ({ content: "x" }),
    budget: makeBudget(),
    getConfig: () => makeConfig({ apiKey: "test-key" }),
    debug: makeDebug(),
    readGate: makeReadGate(),
    relationships,
    rhythm: sleepingRhythm,
    activity,
    logger: silentLogger,
    now: () => BASE_MS,
  });
  t.after(() => hubSleep.close());
  const route = makeRoute("night");
  await assert.rejects(
    hubSleep.runWork({ type: "passive", event: makeEvent(route, "随便聊聊"), route }, async () => "no"),
    (error) => error?.code === "STAGE3_SLEEP",
  );
  const danger = await hubSleep.runWork(
    { type: "passive", event: makeEvent(route, "我不想活了"), route },
    async (scope) => scope.support.mode,
  );
  assert.ok(["local_support", "model_support"].includes(danger));
});

test("FINAL-10 无 route 的定时工作明确 STAGE3_NO_ROUTE，不伪造来源", async (t) => {
  const { hub } = await harness(t);
  await assert.rejects(
    hub.runWork({ type: "summary", sourceEventIds: [] }, async () => "never"),
    (error) => error?.code === "STAGE3_NO_ROUTE",
  );
});

test("FINAL-11 同 dedupe 键在途共享一个业务 promise，终态不重放", async (t) => {
  const { hub } = await harness(t, { maxConcurrent: 1 });
  const release = deferred();
  const route = makeRoute("dedupe");
  const first = hub.runWork(
    { type: "memory", route, dedupeKey: "same" },
    async () => {
      await release.promise;
      return "one";
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = hub.runWork({ type: "memory", route, dedupeKey: "same" }, async () => "two");
  release.resolve();
  assert.equal(await first, "one");
  assert.equal(await second, "one");
  await assert.rejects(
    hub.runWork({ type: "memory", route, dedupeKey: "same" }, async () => "three"),
    (error) => error?.code === "STAGE3_STALE",
  );
});

test("FINAL-12 scope.chat 在真实 action runtime context 下调用预算包装", async (t) => {
  const { hub, calls } = await harness(t);
  const route = makeRoute("ctx");
  const text = await hub.runWork({ type: "passive", event: makeEvent(route), route }, async (scope) => {
    const reply = await scope.chat({ messages: [{ role: "user", content: "hi" }] });
    return reply.content;
  });
  assert.equal(text, "组装回复");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].context?.source, "action");
  assert.equal(calls[0].context?.bucket, "passive");
  assert.equal(calls[0].context?.routeId, routeKey(route));
});

test("FINAL-13 高风险且 provider 不可用给出有限本地支持，不调用模型", async (t) => {
  const { hub, calls } = await harness(t, { apiKey: "" });
  const route = makeRoute("danger");
  const mode = await hub.runWork(
    { type: "passive", event: makeEvent(route, "我想死"), route },
    async (scope) => {
      assert.equal(scope.support.mode, "local_support");
      assert.ok(scope.support.fallbackText);
      return scope.support.mode;
    },
  );
  assert.equal(mode, "local_support");
  assert.equal(calls.length, 0);
});

test("FINAL-15 真实 MemoryManager 经 stage3/真实 ActionService 写入已确认记忆", async (t) => {
  const { hub, storage, root, actions } = await harness(t);
  const store = new Store(root, { storage });
  await store.init();
  const memory = new MemoryManager({
    getConfig: () => makeConfig(),
    store,
    logger: silentLogger,
    stage3: hub,
    chat: async () => {
      throw new Error("显式记忆不应调用判断模型");
    },
  });
  const route = makeRoute("mem-real");
  const event = makeEvent(route, "记住：我喜欢茉莉花茶");
  const access = fakeAccess(event);
  const saved = await memory.afterTurn({
    event,
    memoryKey: "assembly-memory",
    history: [],
    config: {
      ...makeConfig(),
      memory: {
        enabled: true,
        autoExtract: true,
        minImportance: 1,
        maxPerKey: 10,
        maxInjected: 5,
        judgeModel: null,
        judgeTimeoutMs: 1000,
      },
    },
    access,
    readGate: makeReadGate(),
    sourceEventIds: event.sourceEventIds,
  });
  assert.ok(saved && saved.id, "真实记忆未写入");
  const remembered = await store.memories("assembly-memory", { limit: 10 });
  assert.equal(remembered.length, 1);
  assert.match(remembered[0].text, /茉莉花茶/);
  const completedList = await actions.list({ status: "completed" });
  assert.equal(completedList.ok, true);
  assert.ok(completedList.value.candidates.length >= 1);
});

test("FINAL-16 危险接触登记未解决关心，普通新接触解决关心", async (t) => {
  const { hub, activity } = await harness(t);
  const route = makeRoute("care-real");
  const routeId = routeKey(route);
  const danger = makeEvent(route, "我不想活了");
  await hub.runWork(
    { type: "passive", event: danger, route, sourceEventIds: danger.sourceEventIds },
    async () => "support",
  );
  const pending = await activity.get(routeId);
  assert.equal(pending.ok, true);
  assert.equal(pending.value.care.state, "unresolved");
  assert.ok(pending.value.care.sources.length >= 1);
  const ordinary = makeEvent(route, "今天天气不错");
  await hub.runWork(
    { type: "passive", event: ordinary, route, sourceEventIds: ordinary.sourceEventIds },
    async () => "chat",
  );
  const resolved = await activity.get(routeId);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.value.care.state, "resolved");
});

test("FINAL-17 本机 local 对话不受 QQ 名单门误伤", async (t) => {
  const { hub, config } = await harness(t);
  config.policy.allowedUsers = ["99999"];
  const route = makeRoute("local-owner", {
    platform: "local",
    namespace: "local",
    botAccountId: "local",
  });
  const event = makeEvent(route, "你好");
  event.channel = "local";
  event.userId = "local-owner";
  const result = await hub.runWork(
    { type: "passive", event, route, sourceEventIds: event.sourceEventIds },
    async () => "local-ok",
  );
  assert.equal(result, "local-ok");
});

test("FINAL-18 全局暂停时危险支持也零模型调用", async (t) => {
  const { hub, config, calls } = await harness(t);
  config.policy.paused = true;
  const route = makeRoute("paused-support");
  const event = makeEvent(route, "我不想活了");
  await assert.rejects(
    () =>
      hub.runWork(
        { type: "passive", event, route, sourceEventIds: event.sourceEventIds },
        async () => "must-not-run",
      ),
    (error) => error.code === "STAGE3_BLOCKED",
  );
  assert.equal(calls.length, 0);
});

test("FINAL-14 可学习时 canLearn 只读事实，不改写已提交关系/来源", async (t) => {
  const { hub } = await harness(t);
  const route = makeRoute("learn");
  const event = makeEvent(route);
  const origin = hub.captureWork({ type: "passive", event, route });
  assert.equal(await hub.canLearn(origin), true);
  const debugOrigin = Object.freeze({ ...origin, debugToken: { sessionId: "d", version: 1, routeId: routeKey(route) } });
  assert.equal(await hub.canLearn(debugOrigin), false);
});
