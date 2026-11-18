// S6B：群参与（未 @ 兴趣接话 / 安静冒泡）跨边界测试。
//
// OneBot 归一化、Ingress、GovernanceHub、ReadGate、Stage3Hub、ActionService、
// ExpressionPlan、deliverPreparedPlan、SQLite 账本与 Store 都是真实实现；
// 平台发送器是假的（不触网、不连 QQ），时钟可推进。模型/Engine 一旦被调用
// 即失败，用来证明模板路径 0 次生成。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { normalizeOneBotEvent } from "../src/adapters/onebot-normalize.js";
import { defaultConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { ConversationDeliveryQueue } from "../src/compat/delivery.js";
import { createReplyFlow } from "../src/index.js";
import { ActionService } from "../src/hub/actions.js";
import { ActivityService } from "../src/hub/activity.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IngressService } from "../src/hub/ingress.js";
import {
  canCollectEvent,
  canCollectTrustedNotice,
  canGroupParticipationEvent,
  collectionAllowsRoute,
} from "../src/hub/runtime-policy.js";
import {
  BUILTIN_BUBBLES,
  GroupParticipationCoordinator,
} from "../src/hub/scenarios/group-participation.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { IdentityService } from "../src/identity/service.js";
import { RelationshipService } from "../src/memory/relationships.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.resolve(
  testDir,
  "../.harness/stage6-implementation/S6B/tmp/group-participation-",
);
const BASE_MS = Date.now();
const BOT_ID = "bot-s6b";
const GROUP_ID = "group-s6b";
const GROUP_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: BOT_ID,
  conversationType: "group",
  conversationId: GROUP_ID,
});
const ROUTE_ID = routeKey(GROUP_ROUTE);

const SILENT = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const INTEREST_PERSONA = Object.freeze({
  preferences: Object.freeze([
    "喜欢雨声和安静的室内",
    "喜欢橘子汽水，不太能接受苦咖啡",
  ]),
  opinions: Object.freeze(["熟悉感应该来自相处，不该靠催回复证明"]),
});

function createClock(start = BASE_MS) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
}

function testConfig({ enabled = true, interestReply = true, bubble = false } = {}) {
  const config = structuredClone(defaultConfig);
  config.demo = true;
  config.policy.paused = false;
  config.policy.allowedUsers = [];
  config.policy.allowedGroups = [];
  config.replyDelay = { ...config.replyDelay, enabled: false };
  config.collection = {
    enabled: true,
    routes: [{ ...GROUP_ROUTE }],
  };
  config.groupParticipation = {
    ...config.groupParticipation,
    enabled,
    interestReply,
    bubble,
    interestCooldownMinutes: 0,
    bubbleCooldownMinutes: 5,
    bubbleQuietMinutes: 5,
    windowSeconds: 600,
    minHumanMessages: 3,
    maxSamples: 200,
    purposes: {},
  };
  return config;
}

function groupMessagePayload(
  userId,
  text,
  messageId,
  { sequence = 1, replyTo = null } = {},
) {
  const message = replyTo
    ? [
        { type: "reply", data: { id: String(replyTo) } },
        { type: "text", data: { text } },
      ]
    : text;
  return {
    post_type: "message",
    message_type: "group",
    self_id: BOT_ID,
    group_id: GROUP_ID,
    user_id: userId,
    message_id: String(messageId),
    raw_message: text,
    message,
    time: Math.floor(BASE_MS / 1000),
    sequence,
  };
}

function lifecyclePayload(noticeType, userId, { subType = "normal" } = {}) {
  return {
    post_type: "notice",
    notice_type: noticeType,
    sub_type: subType,
    self_id: BOT_ID,
    group_id: GROUP_ID,
    user_id: userId,
    operator_id: "operator-s6b",
    time: Math.floor(BASE_MS / 1000),
  };
}

function makeEvent(fact, ledgerEventId, interactionEligible = false) {
  return {
    id: fact.platformEventId ?? "",
    channel: "onebot",
    userId: fact.senderId ?? "",
    scope: "group",
    conversationId: GROUP_ID,
    groupId: GROUP_ID,
    text: fact.text ?? "",
    replyToKey: fact.replyToKey ?? null,
    attachments: [],
    links: [],
    timestamp: new Date(BASE_MS).toISOString(),
    fact,
    interactionEligible,
    ledgerEventId,
    sourceEventIds: [ledgerEventId],
  };
}

async function createHarness(t) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const store = await new Store(root, { storage }).init();
  const clock = createClock();
  const config = testConfig();
  const stats = {
    chatCalls: 0,
    engineCalls: 0,
    attempts: 0,
    delivered: [],
    failSend: false,
  };

  const identity = new IdentityService(storage);
  const sources = new SourceService(storage, {
    journalPath: path.join(root, "revocations.jsonl"),
    now: () => clock.now(),
  });
  await sources.init();
  const lists = new ListService(storage, { now: () => clock.now() });
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    logger: SILENT,
    now: () => clock.now(),
  });
  await hub.init();
  const readGate = new ReadGate({ hub, storage });
  const runtimeGate = {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
  };
  const activity = new ActivityService(storage, { now: () => clock.now() });
  const relationships = new RelationshipService(storage, {
    getPolicy: () => ({}),
  });
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now(),
  });
  const stage3 = new Stage3Hub({
    actions,
    budgetedChat: async () => {
      stats.chatCalls += 1;
      throw new Error("群参与模板不应调用模型");
    },
    budgetedWebSearch: async () => {
      throw new Error("群参与不应联网");
    },
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now(),
    readGate,
    relationships,
    activity,
    isPlatformReady: () => true,
    isRestoreReady: () => true,
    isRouteBlocked: () => false,
  });
  const adapter = {
    async send(_event, reply) {
      stats.attempts += 1;
      if (stats.failSend) throw new Error("fake send failed");
      stats.delivered.push({ text: reply.text });
      return { message_id: `platform-${stats.delivered.length}` };
    },
    async setInputStatus() {},
  };
  const engine = {
    async handle() {
      stats.engineCalls += 1;
      throw new Error("群参与不应走 Engine");
    },
    async beforeDelivery() {},
  };
  const queue = new ConversationDeliveryQueue({ sleep: async () => {} });
  const replyFlow = createReplyFlow({
    getConfig: () => config,
    engine,
    delivery: queue,
    typing: { start: () => () => {} },
    activity,
    journal: new DeliveryRepository(storage),
    governance: { hub, gate: runtimeGate },
    readGate,
    logger: SILENT,
    isTakeover: async () => false,
  });
  const deliver = (args) =>
    replyFlow.deliverPreparedPlan(adapter, args.event, args.reply, {
      plan: args.plan,
      access: args.access,
      sourceEventIds: args.sourceEventIds,
      inputVersion: args.inputVersion,
      accessVersion: args.accessVersion,
      signal: args.signal,
      beforeSend: args.beforeSend,
      onStatus: args.onStatus,
    });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: (event) =>
      canCollectEvent(config, event) || canCollectTrustedNotice(config, event),
  });
  const makeGroup = (overrides = {}) =>
    new GroupParticipationCoordinator({
      getConfig: () => config,
      getPersona: () => ({
        preferences: ["喜欢雨声和安静的室内", "喜欢橘子汽水，不太能接受苦咖啡"],
        opinions: ["熟悉感应该来自相处，不该靠催回复证明"],
      }),
      stage3,
      readGate,
      governance: hub,
      activity,
      store,
      deliver,
      logger: SILENT,
      now: () => clock.now(),
      ...overrides,
    });
  const group = makeGroup();

  let sequence = 0;
  const harness = {
    root,
    storage,
    store,
    clock,
    config,
    group,
    newGroup: makeGroup,
    stage3,
    actions,
    activity,
    hub,
    ingress,
    stats,
    routeId: ROUTE_ID,
    async acceptMessage(
      payload,
      { interactionEligible = false, coordinator = group, wait = true } = {},
    ) {
      sequence += 1;
      const fact = normalizeOneBotEvent(payload, {
        namespace: "default",
        epoch: "s6b-test",
        sequence,
        receivedAt: clock.now(),
      });
      assert.ok(fact, "群消息应通过真实 OneBot 归一化");
      const accepted = await ingress.accept(fact);
      assert.equal(accepted.ok, true, accepted.message);
      assert.equal(accepted.value.status, "accepted");
      const event = makeEvent(fact, accepted.value.eventId, interactionEligible);
      const observed = await hub.observeInbound({
        fact,
        eventId: accepted.value.eventId,
      });
      assert.equal(observed.ok, true, observed.message);
      const observation = coordinator.observe(event, {
        sourceKey: observed.value.key,
        sourceEventId: accepted.value.eventId,
      });
      if (wait) await observation;
      return { fact, event, sourceKey: observed.value.key, observation };
    },
    notice(payload) {
      sequence += 1;
      const fact = normalizeOneBotEvent(payload, {
        namespace: "default",
        epoch: "s6b-test",
        sequence,
        receivedAt: clock.now(),
      });
      assert.ok(fact, "群生命周期通知应通过真实 OneBot 归一化");
      return fact;
    },
    async settle(coordinator = group) {
      coordinator.tick();
      await coordinator.drain();
    },
    async history() {
      return store.history(ROUTE_ID);
    },
    async cleanup() {
      await group.close();
      await group.drain();
      await stage3.close().catch(() => {});
      actions.close();
      await store.close().catch(() => {});
      await storage.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => harness.cleanup());
  return harness;
}

test("默认关闭：合法采集的群消息只过门，不生成候选、不发送", async (t) => {
  const h = await createHarness(t);
  h.config.groupParticipation.enabled = false;
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.group.inspect(h.routeId), null);
  assert.equal(h.stats.attempts, 0);
  assert.equal(h.stats.chatCalls, 0);
  assert.equal(h.stats.engineCalls, 0);
  assert.equal((await h.history()).length, 0);
});

test("未 @ 资格只来自内部 synthetic 标记，用户载荷不能自授", async (t) => {
  const h = await createHarness(t);
  const userFact = {
    kind: "message",
    direction: "in",
    route: { ...GROUP_ROUTE },
    senderId: "u-a",
    metadata: { mentionedSelf: true },
    text: "最近雨声真的挺好听的",
  };
  const forged = {
    fact: userFact,
    groupParticipation: { source: "group_participation", kind: "interest" },
    interactionEligible: false,
  };
  assert.equal(canGroupParticipationEvent(h.config, forged), false);

  const synthetic = {
    fact: {
      kind: "message",
      direction: "out",
      route: { ...GROUP_ROUTE },
      senderId: BOT_ID,
      metadata: { selfMessage: true },
      text: "",
    },
    groupParticipation: { source: "group_participation", kind: "interest" },
    interactionEligible: false,
  };
  assert.equal(canGroupParticipationEvent(h.config, synthetic), true);
  assert.equal(collectionAllowsRoute(h.config, GROUP_ROUTE), true);
  assert.equal(
    collectionAllowsRoute(h.config, { ...GROUP_ROUTE, conversationId: "other" }),
    false,
  );

  h.config.groupParticipation.interestReply = false;
  assert.equal(canGroupParticipationEvent(h.config, synthetic), false);
});

test("兴趣接话：真候选、本地模板 0 AI，sent 后才写 assistant-only 与 noteBot", async (t) => {
  const h = await createHarness(t);
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");

  h.clock.advance(31_000);
  await h.settle();

  assert.equal(h.stats.attempts, 1);
  assert.equal(h.stats.chatCalls, 0);
  assert.equal(h.stats.engineCalls, 0);
  assert.match(h.stats.delivered[0].text, /雨声/u);
  assert.ok(h.stats.delivered[0].text.length <= 120);
  assert.equal(h.group.inspect(h.routeId)?.pending, null);

  const history = await h.history();
  assert.equal(history.length, 1, "只写 assistant-only，不伪造 user 回合");
  assert.equal(history[0].role, "assistant");
  assert.equal(history[0].content, h.stats.delivered[0].text);

  const stored = h.storage.main
    .prepare(
      "SELECT kind, unit_id FROM store_history WHERE conversation_key = ?",
    )
    .get(h.routeId);
  assert.equal(stored.kind, "delivery");
  assert.ok(stored.unit_id);
  const unit = h.storage.main
    .prepare("SELECT status FROM delivery_units WHERE id = ?")
    .get(stored.unit_id);
  assert.equal(unit.status, "sent");
  const botUnit = h.storage.main
    .prepare(
      "SELECT 1 FROM activity_bot_units WHERE route_id = ? AND unit_id = ?",
    )
    .get(h.routeId, stored.unit_id);
  assert.ok(botUnit, "真实 sent 后必须显式 activity.noteBot");
});

test("同一 actor 的补充取消旧兴趣稿；不同 actor 的无关闲聊不取消", async (t) => {
  const h = await createHarness(t);
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");

  await h.acceptMessage(
    groupMessagePayload("u-b", "今天中午吃什么", "m-2"),
  );
  assert.equal(
    h.group.inspect(h.routeId)?.pending?.kind,
    "interest",
    "乙的无关闲聊不能无限推迟甲的候选",
  );

  await h.acceptMessage(
    groupMessagePayload("u-a", "其实我刚才说错了", "m-3"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending, null);

  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 0);
  assert.equal((await h.history()).length, 0);
});

test("等待 getPersona 时的同 actor 补充取消旧意图，晚到结果不覆盖新候选", async (t) => {
  const h = await createHarness(t);
  const loads = [];
  const group = h.newGroup({
    getPersona: () => new Promise((resolve) => loads.push(resolve)),
  });
  t.after(() => group.close().catch(() => {}));

  const first = await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-deferred-1"),
    { coordinator: group, wait: false },
  );
  assert.equal(loads.length, 1);
  assert.deepEqual(group.inspect(h.routeId)?.pending, {
    kind: "interest",
    phase: "preparing",
  });

  const second = await h.acceptMessage(
    groupMessagePayload("u-a", "另外我也喜欢橘子汽水", "m-deferred-2"),
    { coordinator: group, wait: false },
  );
  assert.equal(loads.length, 2);
  assert.deepEqual(group.inspect(h.routeId)?.pending, {
    kind: "interest",
    phase: "preparing",
  });

  // 较新的候选先完成，旧 Promise 晚到也不得覆盖它。
  loads[1](INTEREST_PERSONA);
  await second.observation;
  assert.equal(group.inspect(h.routeId)?.pending?.phase, "queued");

  loads[0](INTEREST_PERSONA);
  await first.observation;
  assert.deepEqual(group.inspect(h.routeId)?.pending, {
    kind: "interest",
    phase: "queued",
  });

  h.clock.advance(31_000);
  await h.settle(group);
  assert.equal(h.stats.attempts, 1);
  assert.match(h.stats.delivered[0].text, /橘子汽水/u);
  assert.doesNotMatch(h.stats.delivered[0].text, /雨声/u);
});

test("等待 getPersona 时的自身禁言或 close 取消准备意图，晚到结果不复活", async (t) => {
  const h = await createHarness(t);
  const loads = [];
  const group = h.newGroup({
    getPersona: () => new Promise((resolve) => loads.push(resolve)),
  });
  t.after(() => group.close().catch(() => {}));

  const first = await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-deferred-stop-1"),
    { coordinator: group, wait: false },
  );
  assert.deepEqual(group.inspect(h.routeId)?.pending, {
    kind: "interest",
    phase: "preparing",
  });
  group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", BOT_ID, { subType: "ban" })),
  );
  assert.equal(group.inspect(h.routeId)?.pending ?? null, null);
  assert.equal(group.inspect(h.routeId)?.lifecycle, "banned");

  loads[0](INTEREST_PERSONA);
  await first.observation;
  assert.equal(group.inspect(h.routeId)?.pending ?? null, null);
  h.clock.advance(31_000);
  await h.settle(group);
  assert.equal(h.stats.attempts, 0);

  const h2 = await createHarness(t);
  const closeLoads = [];
  const closing = h2.newGroup({
    getPersona: () => new Promise((resolve) => closeLoads.push(resolve)),
  });
  t.after(() => closing.close().catch(() => {}));

  const closed = await h2.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-deferred-close-1"),
    { coordinator: closing, wait: false },
  );
  assert.deepEqual(closing.inspect(h2.routeId)?.pending, {
    kind: "interest",
    phase: "preparing",
  });
  await closing.close();
  assert.equal(closing.inspect(h2.routeId)?.pending ?? null, null);

  closeLoads[0](INTEREST_PERSONA);
  await closed.observation;
  assert.equal(closing.inspect(h2.routeId)?.pending ?? null, null);
  h2.clock.advance(31_000);
  assert.equal(closing.tick().dispatched, 0);
  await closing.drain();
  assert.equal(h2.stats.attempts, 0);
});

test("可核验引用 + 有限纠正词才允许跨 actor 取消", async (t) => {
  const h = await createHarness(t);
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");

  await h.acceptMessage(
    groupMessagePayload("u-b", "不是，他说错了", "m-2", { replyTo: "m-1" }),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending, null);

  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 0);
});

test("安静冒泡：仅本地模板一次，sent 后进入待回应观察", async (t) => {
  const h = await createHarness(t);
  h.config.groupParticipation.interestReply = false;
  h.config.groupParticipation.bubble = true;
  await h.acceptMessage(groupMessagePayload("u-a", "今天中午吃什么", "m-1"));
  await h.acceptMessage(groupMessagePayload("u-b", "随便吧", "m-2"));
  await h.acceptMessage(groupMessagePayload("u-c", "我去食堂", "m-3"));

  h.clock.advance(301_000);
  h.group.tick();
  assert.equal(
    h.group.inspect(h.routeId)?.pending?.kind,
    "bubble",
    "安静达到阈值后只生成候选",
  );
  assert.equal(h.stats.attempts, 0, "候选与执行分离，不在同一 tick 发送");

  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 1);
  assert.equal(h.stats.chatCalls, 0);
  assert.ok(BUILTIN_BUBBLES.includes(h.stats.delivered[0].text));
  assert.equal(h.group.inspect(h.routeId)?.awaiting, true);

  const history = await h.history();
  assert.equal(history.length, 1);
  assert.equal(history[0].role, "assistant");
  assert.equal(history[0].content, h.stats.delivered[0].text);

  // 人类新话（并非拆穿冒泡）只结束待回应观察，不伪造被冷落。
  await h.acceptMessage(groupMessagePayload("u-a", "你们聊什么呢", "m-4"));
  assert.equal(h.group.inspect(h.routeId)?.awaiting, false);
});

test("冒泡发送前任何新群话使 pending 作废", async (t) => {
  const h = await createHarness(t);
  h.config.groupParticipation.interestReply = false;
  h.config.groupParticipation.bubble = true;
  await h.acceptMessage(groupMessagePayload("u-a", "今天中午吃什么", "m-1"));
  await h.acceptMessage(groupMessagePayload("u-b", "随便吧", "m-2"));
  await h.acceptMessage(groupMessagePayload("u-c", "我去食堂", "m-3"));
  h.clock.advance(301_000);
  h.group.tick();
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "bubble");

  await h.acceptMessage(groupMessagePayload("u-b", "还在吗", "m-4"));
  assert.equal(h.group.inspect(h.routeId)?.pending, null);

  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 0);
  assert.equal((await h.history()).length, 0);
});

test("自身禁言/自身离群取消 pending；普通成员状态不影响本 route", async (t) => {
  const h = await createHarness(t);

  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", "u-normal", { subType: "ban" })),
  );
  assert.equal(
    h.group.inspect(h.routeId)?.pending?.kind,
    "interest",
    "普通成员被禁言不能误停 bot 的候选",
  );

  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", BOT_ID, { subType: "ban" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending, null);
  assert.equal(h.group.inspect(h.routeId)?.lifecycle, "banned");
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 0);

  // 解禁只恢复状态，不重放旧稿；新消息才形成新候选。
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", BOT_ID, { subType: "lift_ban" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.lifecycle, "active");
  assert.equal(h.group.inspect(h.routeId)?.pending, null);

  await h.acceptMessage(
    groupMessagePayload("u-b", "雨声真的挺好听的", "m-2"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 1);
});

test("自身退群取消 pending；普通成员退群不取消", async (t) => {
  const h = await createHarness(t);
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_decrease", "u-normal", { subType: "leave" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");

  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_decrease", BOT_ID, { subType: "kick" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending, null);
  assert.equal(h.group.inspect(h.routeId)?.lifecycle, "left");
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 0);
});

test("collection 未覆盖该 route 时即使调用 observe 也不形成候选", async (t) => {
  const h = await createHarness(t);
  h.config.collection = { enabled: true, routes: [] };
  const fact = normalizeOneBotEvent(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-off-route"),
    {
      namespace: "default",
      epoch: "s6b-test",
      sequence: 99,
      receivedAt: h.clock.now(),
    },
  );
  const event = makeEvent(fact, "ledger-off-route");
  await h.group.observe(event, { sourceKey: "source-off-route", sourceEventId: "ledger-off-route" });
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.group.inspect(h.routeId)?.pending ?? null, null);
  assert.equal(h.stats.attempts, 0);
});

test("真实发送失败/未知不重发、不写历史、不伪造 user 被冷落", async (t) => {
  const h = await createHarness(t);
  h.stats.failSend = true;
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-1"),
  );
  h.clock.advance(31_000);
  await h.settle();

  assert.ok(h.stats.attempts >= 1);
  assert.equal((await h.history()).length, 0);
  assert.equal(h.group.inspect(h.routeId)?.pending, null);
  const attemptsAfterFirst = h.stats.attempts;

  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, attemptsAfterFirst, "unknown 不自动重发");
  assert.equal(h.group.inspect(h.routeId)?.missedBubbles ?? 0, 0);
});

test("F5 自身禁言只由自身解除；整群解除不洗白，解除不重放旧稿", async (t) => {
  const h = await createHarness(t);
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-f5-self-1"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");

  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", BOT_ID, { subType: "ban" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.lifecycle, "banned");
  assert.deepEqual(h.group.inspect(h.routeId)?.bans, {
    self: true,
    whole: false,
    left: false,
  });

  // 整群解除与自身禁言无关，不能清自身位。
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", "all", { subType: "lift_ban" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.lifecycle, "banned");
  assert.deepEqual(h.group.inspect(h.routeId)?.bans, {
    self: true,
    whole: false,
    left: false,
  });
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 0, "自身禁言期间不发");

  // 自身解除只恢复状态；旧 pending 已取消，不重放。
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", BOT_ID, { subType: "lift_ban" })),
  );
  assert.equal(h.group.inspect(h.routeId)?.lifecycle, "active");
  assert.equal(h.group.inspect(h.routeId)?.pending, null);

  await h.acceptMessage(
    groupMessagePayload("u-b", "雨声真的挺好听的", "m-f5-self-2"),
  );
  assert.equal(h.group.inspect(h.routeId)?.pending?.kind, "interest");
  h.clock.advance(31_000);
  await h.settle();
  assert.equal(h.stats.attempts, 1, "解除后只有新消息形成的新候选");
});

test("F5 整群禁言/自身离群跨重建保持，对应解除与真实入群才恢复", async (t) => {
  const h = await createHarness(t);
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", "all", { subType: "ban" })),
  );
  h.group.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", BOT_ID, { subType: "lift_ban" })),
  );
  assert.deepEqual(h.group.inspect(h.routeId)?.bans, {
    self: false,
    whole: true,
    left: false,
  });

  // 重建读取同一 SQLite 派生状态：整群禁言仍在，且没有旧 pending 可重放。
  const restarted = h.newGroup();
  t.after(() => restarted.close().catch(() => {}));
  assert.equal(restarted.inspect(h.routeId)?.lifecycle, "banned");
  assert.deepEqual(restarted.inspect(h.routeId)?.bans, {
    self: false,
    whole: true,
    left: false,
  });
  assert.equal(restarted.inspect(h.routeId)?.pending ?? null, null);

  restarted.observeLifecycle(
    h.notice(lifecyclePayload("group_ban", "all", { subType: "lift_ban" })),
  );
  assert.equal(restarted.inspect(h.routeId)?.lifecycle, "active");
  await h.acceptMessage(
    groupMessagePayload("u-a", "最近雨声真的挺好听的", "m-f5-whole-1"),
    { coordinator: restarted },
  );
  assert.equal(restarted.inspect(h.routeId)?.pending?.kind, "interest");
  h.clock.advance(31_000);
  await h.settle(restarted);
  assert.equal(h.stats.attempts, 1);

  // 自身离群跨重建保持；期间新消息不形成候选，真实入群后才恢复。
  restarted.observeLifecycle(
    h.notice(lifecyclePayload("group_decrease", BOT_ID, { subType: "kick" })),
  );
  const afterLeft = h.newGroup();
  t.after(() => afterLeft.close().catch(() => {}));
  assert.equal(afterLeft.inspect(h.routeId)?.lifecycle, "left");
  await h.acceptMessage(
    groupMessagePayload("u-b", "雨声真的挺好听的", "m-f5-left-1"),
    { coordinator: afterLeft },
  );
  assert.equal(afterLeft.inspect(h.routeId)?.pending ?? null, null);
  h.clock.advance(31_000);
  await h.settle(afterLeft);
  assert.equal(h.stats.attempts, 1, "离群期间不形成候选");

  afterLeft.observeLifecycle(
    h.notice(lifecyclePayload("group_increase", BOT_ID, { subType: "invite" })),
  );
  assert.equal(afterLeft.inspect(h.routeId)?.lifecycle, "active");
  await h.acceptMessage(
    groupMessagePayload("u-c", "最近雨声真的挺好听的", "m-f5-left-2"),
    { coordinator: afterLeft },
  );
  assert.equal(afterLeft.inspect(h.routeId)?.pending?.kind, "interest");
  h.clock.advance(31_000);
  await h.settle(afterLeft);
  assert.equal(h.stats.attempts, 2);
});
