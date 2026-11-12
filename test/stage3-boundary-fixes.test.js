import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ActivityService } from "../src/hub/activity.js";
import { ActionService } from "../src/hub/actions.js";
import { RelationshipService } from "../src/memory/relationships.js";
import { RhythmService } from "../src/hub/rhythm.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { currentRuntimeContext } from "../src/hub/runtime-context.js";
import {
  canCollectEvent,
  canInteractEvent,
  listRestrictedSupportSource,
} from "../src/hub/runtime-policy.js";
import { classifySupport } from "../src/hub/support.js";
import { routeKey } from "../src/core/keys.js";
import { createReplyFlow } from "../src/index.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import {
  applyRelationshipSplit,
  provableSplitSourceKeys,
} from "../src/hub/identity-relationships.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage3-producers/FIXES/tmp/boundary-", import.meta.url),
);
mkdirSync(path.dirname(TMP_ROOT), { recursive: true });

// 固定白天时钟：夜间运行不应把合法的休息时段误判为发送挂起。
const BASE_MS = Date.parse("2026-06-01T12:00:00+08:00");
const silentLogger = { warn() {}, info() {}, error() {} };

function makeRoute(conversationId = "u1", overrides = {}) {
  return {
    platform: "onebot",
    namespace: "boundary-test",
    botAccountId: "10001",
    conversationType: "private",
    conversationId,
    ...overrides,
  };
}

function makeEvent(route, text = "你好", { id = null, userId = "20002" } = {}) {
  const eventId = id ?? `evt-${Math.random().toString(16).slice(2)}`;
  return {
    id: eventId,
    channel: "onebot",
    userId,
    scope: route.conversationType,
    conversationId: route.conversationId,
    text,
    timestamp: BASE_MS,
    fact: {
      kind: "message",
      direction: "in",
      senderId: userId,
      route,
      metadata: {},
    },
    ledgerEventId: `ledger-${eventId}`,
    sourceEventIds: [`src-${eventId}`],
    interactionEligible: true,
  };
}

function makeConfig({ maxConcurrent = 2 } = {}) {
  return {
    demo: false,
    ai: { apiKey: "test-key" },
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
    generation: { maxConcurrent, maxOutputTokens: 1024 },
    conversationState: {},
    userUnderstanding: {},
    stickers: {},
    memory: {},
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, { timeout = 2000, interval = 10 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  throw new Error("waitFor timeout");
}

async function harness(t, { maxConcurrent = 2 } = {}) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const config = makeConfig({ maxConcurrent });
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    debug: {
      active: false,
      capture: () => null,
      isCurrent: () => false,
      effectiveConfig: (value) => value,
      ignoreCostFor: () => false,
    },
    logger: silentLogger,
    now: () => BASE_MS,
  });
  const activity = new ActivityService(storage, { now: () => BASE_MS });
  assert.equal((await activity.recover()).ok, true);
  const relationships = new RelationshipService(storage, { getPolicy: () => ({}) });
  const rhythm = new RhythmService(storage, { now: () => BASE_MS });
  const calls = [];
  const hub = new Stage3Hub({
    actions,
    budgetedChat: async (options) => {
      calls.push({ options, context: currentRuntimeContext() });
      return { content: "模型回复", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
    },
    budgetedWebSearch: null,
    budget: makeBudget(),
    getConfig: () => config,
    readGate: makeReadGate(),
    relationships,
    rhythm,
    activity,
    isRouteBlocked: () => false,
    isPlatformReady: () => true,
    isRestoreReady: () => true,
    logger: silentLogger,
    now: () => BASE_MS,
  });
  t.after(async () => {
    await hub.close().catch(() => {});
    try {
      actions.close();
    } catch {
      // ignore
    }
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, config, actions, activity, relationships, rhythm, hub, calls };
}

function makeFlow({ config, hub, adapter, state, engineOverrides = {} }) {
  const engine = {
    handle: async (event) =>
      hub.runWork(
        {
          type: "passive",
          event,
          route: event.fact.route,
          sourceEventIds: event.sourceEventIds ?? [],
          joinExisting: true,
        },
        async (scope) => {
          state.handleScopes.push(scope);
          const local = scope.support?.mode === "local_support";
          return {
            text: local ? "先离开危险物品，联系身边能马上到的人。" : `回复:${event.text}`,
            ...(local ? { stage3Support: "local" } : {}),
            turn: { stale: false, access: null, sourceSnapshot: null },
          };
        },
      ),
    beforeDelivery: async () => true,
    commitDeliveredTurn: async (reply) => {
      state.commits.push(reply.text);
      return true;
    },
    ...engineOverrides,
  };
  return createReplyFlow({
    getConfig: () => config,
    engine,
    delivery: {
      enqueue: async (_key, { run }) => run(),
    },
    typing: { start: () => () => {} },
    activity: { noteBot: async () => {}, clear: async () => {} },
    logger: silentLogger,
    runPassive: (event, work) =>
      hub.runWork(
        {
          type: "passive",
          event,
          route: event.fact.route,
          sourceEventIds: event.sourceEventIds ?? [],
          collectionAllowed: canCollectEvent(config, event),
        },
        work,
      ),
  });
}

test("F2 同 route 占用时不重复调用 ActionService.run，其他 route 不被饿死", async (t) => {
  const { actions, hub } = await harness(t);
  const routeA = makeRoute("route-a");
  const routeB = makeRoute("route-b");
  const holdA = deferred();

  const first = hub.runWork(
    { type: "memory", route: routeA, dedupeKey: "route-a-first" },
    async () => {
      await holdA.promise;
      return "first";
    },
  );
  await waitFor(async () => {
    const running = await actions.list({ status: "running" });
    return running.value.candidates.length === 1;
  });
  const running = await actions.list({ status: "running" });
  const holderId = running.value.candidates[0].candidateId;

  const originalRun = actions.run.bind(actions);
  const attempts = [];
  actions.run = async (candidateId, ...rest) => {
    if (String(candidateId) !== String(holderId)) {
      attempts.push(String(candidateId));
    }
    return originalRun(candidateId, ...rest);
  };
  const attemptsByDedupe = async () => {
    const counts = {};
    for (const candidateId of attempts) {
      const view = await actions.get(candidateId);
      const key = view.value?.dedupeKey ?? candidateId;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return counts;
  };

  const queued = hub.runWork(
    { type: "memory", route: routeA, dedupeKey: "route-a-second" },
    async () => "second",
  );
  try {
    await waitFor(async () => {
      const pending = await actions.list({ status: "pending" });
      return pending.value.candidates.some(
        (row) => row.routeId === routeKey(routeA),
      );
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(
      (await attemptsByDedupe())["route-a-second"] ?? 0,
      0,
      "同 route 占用期间不得重复尝试 run",
    );

    // 另一个 route 必须能立即启动，而不是等 routeA 释放。
    const other = hub.runWork(
      { type: "memory", route: routeB, dedupeKey: "route-b" },
      async () => "other",
    );
    assert.equal(await other, "other");
    assert.equal((await attemptsByDedupe())["route-b"], 1);

    holdA.resolve();
    assert.equal(await first, "first");
    assert.equal(await queued, "second");
    const finalAttempts = await attemptsByDedupe();
    assert.equal(finalAttempts["route-a-second"], 1, "释放后只允许一次真实 run");
    assert.equal(finalAttempts["route-b"], 1);
  } finally {
    holdA.resolve();
    await Promise.allSettled([first, queued]);
  }
});

test("F3 真实 replyFlow 从入口到慢发送/提交持有同一 passive 工作，第二个同 route 等待", async (t) => {
  const { config, hub, calls } = await harness(t);
  const route = makeRoute("reply-flow");
  const state = { commits: [], handleScopes: [], sends: [] };
  const firstSendStarted = deferred();
  const releaseFirst = deferred();
  let secondSends = 0;

  const firstAdapter = {
    send: async (_target, reply) => {
      const work = hub.currentWork();
      assert.ok(work, "真实发送期间必须仍持有 passive 工作");
      assert.equal(work.origin.event.id, first.id);
      assert.equal(work.support.mode, "ordinary");
      state.sends.push(`first:${reply.text}`);
      firstSendStarted.resolve();
      await releaseFirst.promise;
      assert.deepEqual(state.commits, [], "发送完成前不得先提交历史");
    },
  };
  const secondAdapter = {
    send: async (_target, reply) => {
      secondSends += 1;
      const work = hub.currentWork();
      assert.equal(work?.origin?.event?.id, second.id);
      state.sends.push(`second:${reply.text}`);
    },
  };

  const flow = makeFlow({ config, hub, adapter: firstAdapter, state });
  const first = makeEvent(route, "第一条", { id: "evt-first" });
  const second = makeEvent(route, "第二条", { id: "evt-second" });

  const firstRun = flow.processEvent(firstAdapter, first, { deferCommit: true });
  await firstSendStarted.promise;
  const secondRun = flow.processEvent(secondAdapter, second, { deferCommit: true });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(secondSends, 0, "同 route 第二条不得在第一条发送前进入发送");

  releaseFirst.resolve();
  const [firstOutcome, secondOutcome] = await Promise.all([firstRun, secondRun]);
  assert.equal(firstOutcome.status, "sent");
  assert.equal(secondOutcome.status, "sent");
  assert.equal(secondSends, 1);
  assert.deepEqual(state.commits, ["回复:第一条", "回复:第二条"]);
  assert.deepEqual(state.sends, ["first:回复:第一条", "second:回复:第二条"]);
  assert.equal(calls.length, 0, "普通本地草稿不应调用模型");
});

test("F4 名单受限的危险来源只在真实入口走本地支持，其余名单受限/self/未采集仍拒绝", async (t) => {
  const { config, hub, calls } = await harness(t);
  const route = makeRoute("restricted");
  config.policy.allowedUsers = ["99999"]; // 发送者 20002 被名单挡住，但 route 已登记采集
  config.collection = { enabled: true, routes: [route] };
  const state = { commits: [], handleScopes: [], sends: [] };
  const sent = [];
  const adapter = {
    send: async (_target, reply) => {
      sent.push(reply.text);
      assert.equal(hub.currentWork()?.support?.mode, "local_support");
    },
  };
  const flow = makeFlow({ config, hub, adapter, state });

  const danger = makeEvent(route, "我想死", { id: "evt-danger" });
  danger.interactionEligible = false;
  assert.equal(canCollectEvent(config, danger), true);
  assert.equal(canInteractEvent(config, danger), false);
  assert.equal(listRestrictedSupportSource(config, danger), true);
  assert.equal(classifySupport({ text: danger.text }).bypassOrdinaryGates, true);

  const outcome = await flow.processEvent(adapter, danger, { deferCommit: true });
  assert.equal(outcome.status, "sent");
  assert.deepEqual(sent, ["先离开危险物品，联系身边能马上到的人。"]);
  assert.equal(calls.length, 0, "本地支持不得调用模型");
  assert.equal(state.handleScopes.length, 1);
  assert.equal(state.handleScopes[0].support.mode, "local_support");

  // 普通名单受限消息：入口仍 M0/S0，不进入工作。
  const ordinaryText = makeEvent(route, "今天吃什么", { id: "evt-ordinary" });
  ordinaryText.interactionEligible = false;
  assert.equal(listRestrictedSupportSource(config, ordinaryText), true);
  assert.equal(classifySupport({ text: ordinaryText.text }).bypassOrdinaryGates, false);
  const suppressed = await flow.processEvent(adapter, ordinaryText, { deferCommit: true });
  assert.equal(suppressed.status, "suppressed");
  assert.equal(state.handleScopes.length, 1);
  assert.deepEqual(sent, ["先离开危险物品，联系身边能马上到的人。"]);

  // self 即使危险也不得借采集例外进入本地支持发送。
  const selfDanger = makeEvent(route, "我想死", { id: "evt-self" });
  selfDanger.interactionEligible = false;
  selfDanger.fact.direction = "out";
  selfDanger.fact.metadata = { selfMessage: true };
  assert.equal(listRestrictedSupportSource(config, selfDanger), false);
  const selfOutcome = await flow.processEvent(adapter, selfDanger, { deferCommit: true });
  assert.equal(selfOutcome.status, "suppressed");
  assert.equal(sent.length, 1);

  // 未采集 route 的危险消息不得本地发送。
  const uncollectedRoute = makeRoute("not-collected");
  const uncollected = makeEvent(uncollectedRoute, "我想死", { id: "evt-uncollected" });
  uncollected.interactionEligible = false;
  assert.equal(listRestrictedSupportSource(config, uncollected), false);
  const uncollectedOutcome = await flow.processEvent(adapter, uncollected, {
    deferCommit: true,
  });
  assert.equal(uncollectedOutcome.status, "suppressed");
  assert.equal(sent.length, 1);
});

test("F4 deliverReply 只对本地支持回复放行名单拒绝，非本地回复仍抑制", async (t) => {
  const { config, hub } = await harness(t);
  const route = makeRoute("deliver-gate");
  config.policy.allowedUsers = ["99999"];
  config.collection = { enabled: true, routes: [route] };
  const state = { commits: [], handleScopes: [], sends: [] };
  const sent = [];
  const adapter = { send: async (_target, reply) => sent.push(reply.text) };
  const governance = {
    hub: {
      canDeliver: async () => ({ allowed: false, reason: "allowlist_miss" }),
      isRouteBlocked: () => false,
    },
    gate: null,
  };
  const flow = createReplyFlow({
    getConfig: () => config,
    engine: {
      handle: async () => {
        throw new Error("not used");
      },
      beforeDelivery: async () => true,
      commitDeliveredTurn: async () => true,
    },
    delivery: { enqueue: async (_key, { run }) => run() },
    typing: { start: () => () => {} },
    activity: { noteBot: async () => {}, clear: async () => {} },
    logger: silentLogger,
    governance,
  });
  const event = makeEvent(route, "我想死", { id: "evt-deliver" });
  event.interactionEligible = false;
  const localReply = {
    text: "先离开危险物品。",
    stage3Support: "local",
    turn: { stale: false, access: null, sourceSnapshot: null },
  };
  const localOutcome = await flow.deliverReply(adapter, event, localReply, {});
  assert.equal(localOutcome.status, "sent");
  assert.deepEqual(sent, ["先离开危险物品。"]);

  const plainOutcome = await flow.deliverReply(
    adapter,
    event,
    { text: "普通回复", turn: { stale: false, access: null } },
    {},
  );
  assert.equal(plainOutcome.status, "suppressed");
  assert.deepEqual(sent, ["先离开危险物品。"]);
  assert.equal(state.commits.length, 0);
});

test("F5 拆分只迁移可证明属于被拆 link 的来源，无法证明时诚实保留", async (t) => {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  t.after(async () => {
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  const db = storage.main;
  db.prepare("INSERT INTO identities (id, created_at, status, version) VALUES (?, ?, 'active', 1)").run("id-old", BASE_MS);
  db.prepare("INSERT INTO identities (id, created_at, status, version) VALUES (?, ?, 'active', 1)").run("id-new", BASE_MS);
  db.prepare(
    "INSERT INTO platform_links (id, platform, namespace, external_id, identity_id) VALUES (?, 'onebot', 'n', ?, ?)",
  ).run("link-prev", "ext-prev", "id-old");
  db.prepare(
    "INSERT INTO platform_links (id, platform, namespace, external_id, identity_id) VALUES (?, 'onebot', 'n', ?, ?)",
  ).run("link-other", "ext-other", "id-old");
  db.prepare(
    "INSERT INTO routes (id, platform, namespace, bot_account_id, kind, external_id) VALUES ('route-1', 'onebot', 'n', '10001', 'private', 'u1')",
  ).run();
  db.prepare(
    "INSERT INTO event_locator (event_id, dedupe_key, year, local_seq, route_id, sender_link_id, occurred_at) VALUES (?, ?, 2026, 1, 'route-1', 'link-prev', ?)",
  ).run("event-prev", "dedupe-prev", BASE_MS);
  db.prepare(
    "INSERT INTO event_locator (event_id, dedupe_key, year, local_seq, route_id, sender_link_id, occurred_at) VALUES (?, ?, 2026, 2, 'route-1', 'link-other', ?)",
  ).run("event-other", "dedupe-other", BASE_MS);
  db.prepare(
    "INSERT INTO source_status (source_key, route_id, event_id, status, created_at, updated_at) VALUES ('src-prev', 'route-1', 'event-prev', 'active', ?, ?)",
  ).run(BASE_MS, BASE_MS);
  db.prepare(
    "INSERT INTO source_status (source_key, route_id, event_id, status, created_at, updated_at) VALUES ('src-other', 'route-1', 'event-other', 'active', ?, ?)",
  ).run(BASE_MS, BASE_MS);
  db.prepare(
    "INSERT INTO source_status (source_key, route_id, event_id, status, created_at, updated_at) VALUES ('src-recalled', 'route-1', 'event-prev', 'recalled', ?, ?)",
  ).run(BASE_MS, BASE_MS);
  db.prepare(
    "INSERT INTO relationships (subject_key, subject_type, subject_id, base_closeness, closeness, heat, known, version, created_at, updated_at) VALUES (?, 'user', 'id-old', 50, 50, 0, 1, 1, ?, ?)",
  ).run(JSON.stringify(["user", "id-old"]), BASE_MS, BASE_MS);
  const insertChange = db.prepare(
    "INSERT INTO relationship_changes (subject_key, source_key, reason, applied, created_at) VALUES (?, ?, 'chat', 1, ?)",
  );
  const fromKey = JSON.stringify(["user", "id-old"]);
  insertChange.run(fromKey, "src-prev", BASE_MS);
  insertChange.run(fromKey, "src-other", BASE_MS);
  insertChange.run(fromKey, "src-recalled", BASE_MS);
  const relationships = new RelationshipService(storage, { getPolicy: () => ({}) });
  const logs = [];

  assert.deepEqual(
    provableSplitSourceKeys(db, "link-prev", "id-old"),
    ["src-prev"],
    "只认被拆 link 的 active 来源且仍在旧主体 applied",
  );
  const result = await applyRelationshipSplit({
    db,
    relationships,
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    linkId: "link-prev",
    previousIdentityId: "id-old",
    newIdentityId: "id-new",
    operationId: "split-op-1",
  });
  assert.equal(result.applied, true);
  assert.equal(result.reason, "moved");
  assert.deepEqual(result.sourceKeys, ["src-prev"]);
  assert.equal(result.transferred, 1);
  const toKey = JSON.stringify(["user", "id-new"]);
  assert.equal(
    db.prepare("SELECT subject_key FROM relationship_changes WHERE source_key = 'src-prev'").get().subject_key,
    toKey,
  );
  assert.equal(
    db.prepare("SELECT subject_key FROM relationship_changes WHERE source_key = 'src-other'").get().subject_key,
    fromKey,
  );
  assert.equal(
    db.prepare("SELECT subject_key FROM relationship_changes WHERE source_key = 'src-recalled'").get().subject_key,
    fromKey,
  );

  const replay = await applyRelationshipSplit({
    db,
    relationships,
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    linkId: "link-prev",
    previousIdentityId: "id-old",
    newIdentityId: "id-new",
    operationId: "split-op-1",
  });
  assert.equal(replay.applied, false);
  assert.equal(replay.reason, "no_provable_sources");
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM relationship_changes WHERE subject_key = ?").get(toKey).n,
    1,
    "重放不得搬移第二份来源或产生重复基线",
  );

  const unprovable = await applyRelationshipSplit({
    db,
    relationships,
    logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
    linkId: "link-other",
    previousIdentityId: "id-missing",
    newIdentityId: "id-new",
    operationId: "split-op-2",
  });
  assert.equal(unprovable.applied, false);
  assert.equal(unprovable.reason, "no_provable_sources");
  assert.equal(
    db.prepare("SELECT subject_key FROM relationship_changes WHERE source_key = 'src-other'").get().subject_key,
    fromKey,
    "无法证明归属时不猜测迁移",
  );
  assert.ok(logs.some((line) => line.includes("restricted legacy")));
});
