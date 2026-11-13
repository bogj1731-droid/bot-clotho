// S5D：OneBot 归一化 → 真实 ingress/Hub/SQLite → gateway 本地轻互动与
// message_sent 关联/接管的跨边界小测。平台发送器是假 adapter，不触网；
// 真实 QQ/NapCat 账号行为未在测试中验证。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../src/config.js";
import { normalizeOneBotEvent } from "../src/adapters/onebot-normalize.js";
import {
  interactionCapabilities,
  supportedCapability,
} from "../src/adapters/interaction-capabilities.js";
import { OneBotAdapter } from "../src/adapters/onebot.js";
import { QQAdapter } from "../src/adapters/qq.js";
import { routeKey } from "../src/core/keys.js";
import { eventSourceIds } from "../src/core/conversation.js";
import { ConversationDeliveryQueue } from "../src/gateway/delivery.js";
import { createLocalInteractionService } from "../src/gateway/interactions.js";
import {
  classifyMessageSent,
  createMessageSentHandler,
  createSentMessageRegistry,
} from "../src/gateway/self-message.js";
import { createRouteTakeoverService } from "../src/gateway/takeover.js";
import { ActivityService } from "../src/hub/activity.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IngressService } from "../src/hub/ingress.js";
import { IdentityService } from "../src/identity/service.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage5-implementation/S5D/tmp/gateway-interactions-tests",
);
await mkdir(outputRoot, { recursive: true });

const quiet = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

let clock = Date.now();
let caseSeq = 0;
let eventSeq = 0;

function routeFor(kind, id = "user-s5d") {
  return kind === "group"
    ? {
        platform: "onebot",
        namespace: "default",
        botAccountId: "bot-s5d",
        conversationType: "group",
        conversationId: id,
      }
    : {
        platform: "onebot",
        namespace: "default",
        botAccountId: "bot-s5d",
        conversationType: "private",
        conversationId: id,
      };
}

function configured() {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "stage5-interactions-test-key";
  config.demo = false;
  config.policy.cooldownMs = 0;
  config.memory.enabled = false;
  config.conversationState.enabled = false;
  config.userUnderstanding.enabled = false;
  config.replyDelay = { ...config.replyDelay, enabled: false };
  return config;
}

async function createCase(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });

  const storage = new SqliteStorage(dir);
  await storage.init();
  const store = await new Store(dir, { storage }).init();
  const identity = new IdentityService(storage);
  const sources = new SourceService(storage, {
    journalPath: path.join(dir, "revocations.jsonl"),
    now: () => clock,
  });
  await sources.init();
  const lists = new ListService(storage, { now: () => clock });
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    logger: quiet,
    now: () => clock,
  });
  await hub.init();
  const readGate = new ReadGate({ hub, storage });
  const journal = new DeliveryRepository(storage);
  const activity = new ActivityService(storage, {
    now: () => clock,
    random: () => 0.5,
  });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: () => true,
  });
  const config = configured();

  return {
    dir,
    storage,
    store,
    identity,
    sources,
    lists,
    hub,
    readGate,
    journal,
    activity,
    ingress,
    config,
    async close() {
      await store.close().catch(() => {});
      await storage.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function inboundFact(route, { text = "hello", mentionedSelf = false, id } = {}) {
  eventSeq += 1;
  return {
    route,
    platformEventId: id ?? `msg-${eventSeq}`,
    kind: "message",
    direction: "in",
    senderId: route.conversationType === "group" ? "member-a" : route.conversationId,
    text,
    segments: [],
    occurredAt: clock,
    receivedAt: clock,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage5-interactions",
    sequence: eventSeq,
    metadata: { mentionedSelf, selfMessage: false },
  };
}

async function registerRoute(c, route) {
  const fact = inboundFact(route, { text: "建立 route" });
  const registered = await c.store.ledger.register(fact);
  assert.equal(registered.ok, true, registered.message);
  fact.ledgerEventId = registered.value.eventId;
  const observed = await c.hub.observeInbound({
    fact,
    eventId: fact.ledgerEventId,
  });
  assert.equal(observed.ok, true, observed.message);
  assert.equal(
    c.journal.hasRoute(routeKey(route)),
    true,
    "route 必须已持久登记，后续 attempt 才可关联",
  );
  return fact;
}

async function sentMessagePlan(c, routeId, planId, platformMessageId) {
  const created = await c.journal.createPlan({
    routeId,
    sourceEventIds: [],
    units: [{ kind: "text", payload: { text: "程序发送" } }],
    planId,
  });
  assert.equal(created.ok, true, created.message);
  const unitId = created.value.unitIds[0];
  const begun = await c.journal.begin(unitId);
  assert.equal(begun.ok, true, begun.message);
  const recorded = await c.journal.recordSent(unitId, { platformMessageId });
  assert.equal(recorded.ok, true, recorded.message);
  return unitId;
}

function sentPayload({ target = "user-a", messageId = "9001", time } = {}) {
  return {
    post_type: "message_sent",
    message_type: "private",
    self_id: "bot-s5d",
    target_id: target,
    message_id: messageId,
    // 账本首条消息计划用真实 Date.now() 落库；回声时间必须晚于它，
    // 否则会被 predates_delivery_accounting 保守判为 uncertain。
    time: time ?? Math.floor(clock / 1000) + 5,
  };
}

function normalize(payload, sequence = 1) {
  return normalizeOneBotEvent(payload, {
    namespace: "default",
    epoch: "stage5-interactions",
    sequence,
    receivedAt: clock,
  });
}

test("message_sent 关联：程序回执、回执前回声、未知持久化与 G1 route", async () => {
  const c = await createCase("self-message");
  const route = routeFor("private", "user-a");
  const routeId = routeKey(route);
  const adapter = { selfId: route.botAccountId };
  try {
    const inbound = await registerRoute(c, route);
    assert.equal(c.journal.hasRoute(routeId), true, "登记后 route 存在");
    const unitId = await sentMessagePlan(c, routeId, "plan-sent", "9001");
    assert.equal(c.journal.hasRoute(routeId), true, "计划落库后 route 仍存在");

    const fact = normalize(sentPayload());
    assert.equal(fact.kind, "message_sent");
    assert.equal(fact.direction, "out");
    assert.equal(fact.text, "");
    assert.deepEqual(fact.segments, []);
    assert.equal(fact.metadata.selfMessage, true);
    assert.equal(routeKey(fact.route), routeId, "归一化 route 必须与登记一致");
    assert.equal(c.journal.hasRoute(routeId), true, "分类调用前 route 存在");

    const confirmed = await classifyMessageSent({
      journal: c.journal,
      fact,
      adapter,
    });
    assert.equal(
      confirmed.status,
      "program_confirmed",
      `classification=${JSON.stringify(confirmed)}`,
    );
    assert.equal(confirmed.unitId, unitId);

    // G1：没有持久 attempt 的控制面发送只能靠进程内真实回执登记。
    const registry = createSentMessageRegistry();
    registry.remember(routeId, "control-42");
    const fromRegistry = await classifyMessageSent({
      journal: c.journal,
      fact: { ...fact, platformEventId: "control-42" },
      adapter,
      registry,
    });
    assert.equal(fromRegistry.status, "program_confirmed");
    assert.equal(fromRegistry.source, "memory_receipt");

    // 回声先于 RPC 回执：同 route 仍有 sending 单元时保持 uncertain，
    // 不能因为“暂时没记录”或等待时间推断外部客户端。
    const pendingPlan = await c.journal.createPlan({
      routeId,
      sourceEventIds: [inbound.ledgerEventId],
      units: [{ kind: "text", payload: { text: "尚未回执" } }],
      planId: "plan-pending",
    });
    assert.equal(pendingPlan.ok, true, pendingPlan.message);
    assert.equal((await c.journal.begin(pendingPlan.value.unitIds[0])).ok, true);
    const early = await classifyMessageSent({
      journal: c.journal,
      fact: { ...fact, platformEventId: "echo-before-receipt" },
      adapter,
      registry,
    });
    assert.equal(early.status, "uncertain");
    assert.equal(early.reason, "program_settlement_pending");

    let engaged = 0;
    const handler = createMessageSentHandler({
      journal: c.journal,
      registry,
      takeover: {
        async engage() {
          engaged += 1;
          return { ok: true };
        },
      },
      logger: quiet,
    });
    const handledEarly = await handler.handle({
      adapter,
      event: { fact: { ...fact, platformEventId: "echo-before-receipt" } },
    });
    assert.equal(handledEarly.selfMessage, "uncertain");
    assert.equal(engaged, 0, "uncertain 绝不能触发接管");

    // 重启/恢复只把 sending 变成 unknown，不洗掉不确定性。
    const recovered = await c.journal.recover();
    assert.equal(recovered.ok, true, recovered.message);
    const rebuilt = new DeliveryRepository(c.storage);
    const afterRestart = await classifyMessageSent({
      journal: rebuilt,
      fact: { ...fact, platformEventId: "echo-before-receipt" },
      adapter,
    });
    assert.equal(afterRestart.status, "uncertain");
    assert.equal(afterRestart.reason, "program_settlement_pending");

    // 未登记 route（G1 首次绑定发送）即使有进程内回执也保持不确定，
    // 不能被当作外部客户端。
    const unregistered = routeFor("private", "user-g1");
    const g1Fact = normalize(
      sentPayload({ target: "user-g1", messageId: "binding-1" }),
      2,
    );
    assert.equal(g1Fact.route.conversationId, "user-g1");
    const g1 = await classifyMessageSent({
      journal: rebuilt,
      fact: g1Fact,
      adapter,
    });
    assert.equal(g1.status, "uncertain");
    assert.equal(g1.reason, "route_not_registered");

    // 账号不匹配：不是当前 bot 的回声，保持不确定而不是接管。
    const mismatch = await classifyMessageSent({
      journal: rebuilt,
      fact,
      adapter: { selfId: "another-bot" },
    });
    assert.equal(mismatch.status, "uncertain");
    assert.equal(mismatch.reason, "bot_account_mismatch");

    // 已登记 route、有消息账本覆盖、无未决单元、平台 ID 不属于本程序，
    // 才可判 external_self；它只证明“非本程序发送”。
    const externalRoute = routeFor("private", "user-external");
    await registerRoute(c, externalRoute);
    const externalRouteId = routeKey(externalRoute);
    await sentMessagePlan(c, externalRouteId, "plan-external", "8001");
    const externalFact = normalize(
      sentPayload({ target: "user-external", messageId: "9999" }),
      3,
    );
    const external = await classifyMessageSent({
      journal: rebuilt,
      fact: externalFact,
      adapter,
    });
    assert.equal(external.status, "external_self");
    assert.equal(external.routeId, externalRouteId);
  } finally {
    await c.close();
  }
});

test("external_self 只接管当前 route：取消未开始单元/队列/批次/纠正，保留在途", async () => {
  const c = await createCase("takeover");
  const routeA = routeFor("private", "user-a");
  const routeB = routeFor("private", "user-b");
  const routeIdA = routeKey(routeA);
  const routeIdB = routeKey(routeB);
  const adapter = { selfId: routeA.botAccountId };
  try {
    await registerRoute(c, routeA);
    await registerRoute(c, routeB);
    await sentMessagePlan(c, routeIdA, "plan-a-sent", "a-1");
    await sentMessagePlan(c, routeIdB, "plan-b-sent", "b-1");

    const pendingA = await c.journal.createPlan({
      routeId: routeIdA,
      sourceEventIds: [],
      units: [{ kind: "text", payload: { text: "旧候选 A" } }],
      planId: "plan-a-pending",
    });
    assert.equal(pendingA.ok, true, pendingA.message);
    const pendingB = await c.journal.createPlan({
      routeId: routeIdB,
      sourceEventIds: [],
      units: [{ kind: "text", payload: { text: "旧候选 B" } }],
      planId: "plan-b-pending",
    });
    assert.equal(pendingB.ok, true, pendingB.message);

    // 另一条 route 已经在平台路上的单元：接管只能影响当前 route，这一条
    // 必须继续按真实结果记账（此处保持 sending）。
    const inFlight = await c.journal.createPlan({
      routeId: routeIdB,
      sourceEventIds: [],
      units: [{ kind: "text", payload: { text: "在途 B" } }],
      planId: "plan-b-inflight",
    });
    assert.equal(inFlight.ok, true, inFlight.message);
    assert.equal((await c.journal.begin(inFlight.value.unitIds[0])).ok, true);

    const queueCancels = [];
    const batchCancels = [];
    const correctionScopes = [];
    const takeover = createRouteTakeoverService({
      getActivity: () => c.activity,
      journal: c.journal,
      queue: {
        cancel(routeId) {
          queueCancels.push(routeId);
          return 1;
        },
      },
      batcher: {
        cancelRoute(routeId) {
          batchCancels.push(routeId);
          return 1;
        },
      },
      cancelCorrections(scope) {
        correctionScopes.push(scope);
        return 2;
      },
      getConfig: () => c.config,
      now: () => clock,
      logger: quiet,
    });
    const handler = createMessageSentHandler({
      journal: c.journal,
      registry: createSentMessageRegistry(),
      ingress: c.ingress,
      takeover,
      logger: quiet,
    });

    const externalFact = normalize(
      sentPayload({ target: "user-a", messageId: "a-9999", time: Math.floor(clock / 1000) + 10 }),
      4,
    );
    assert.equal(externalFact.route.conversationId, "user-a");
    const handled = await handler.handle({
      adapter,
      event: { fact: externalFact },
    });
    assert.equal(
      handled.selfMessage,
      "external_self",
      `handled=${JSON.stringify(handled)}`,
    );
    assert.equal(handled.takeover.ok, true);
    assert.equal(handled.ingress?.status, "accepted");
    assert.deepEqual(queueCancels, [routeIdA]);
    assert.deepEqual(batchCancels, [routeIdA]);
    assert.equal(correctionScopes.length, 1);
    assert.deepEqual(correctionScopes[0], {
      type: "route",
      routeIds: [routeIdA],
    });

    const stateA = await c.activity.get(routeIdA);
    assert.equal(stateA.ok, true, stateA.message);
    assert.equal(stateA.value.mode, "takeover");
    assert.equal(stateA.value.takeoverUntil, clock + 15 * 60_000);

    const stateB = await c.activity.get(routeIdB);
    assert.equal(stateB.value.mode, "normal");

    const pendingAUnit = (await c.journal.getUnit(pendingA.value.unitIds[0])).value;
    assert.equal(pendingAUnit.status, "cancelled");
    const pendingBUnit = (await c.journal.getUnit(pendingB.value.unitIds[0])).value;
    assert.equal(pendingBUnit.status, "pending");
    const inFlightUnit = (await c.journal.getUnit(inFlight.value.unitIds[0])).value;
    assert.equal(inFlightUnit.status, "sending");

    // 接管期间当前 route 若仍有已开始的发送，后续自身回声必须继续判
    // uncertain：不能因为“已经接管”就推断外部，也不能改写在途单元。
    const lateSending = await c.journal.createPlan({
      routeId: routeIdA,
      sourceEventIds: [],
      units: [{ kind: "text", payload: { text: "已开始在途 A" } }],
      planId: "plan-a-late-inflight",
    });
    assert.equal(lateSending.ok, true, lateSending.message);
    assert.equal((await c.journal.begin(lateSending.value.unitIds[0])).ok, true);
    const again = await classifyMessageSent({
      journal: c.journal,
      fact: normalize(
        sentPayload({ target: "user-a", messageId: "a-again" }),
        5,
      ),
      adapter,
    });
    assert.equal(again.status, "uncertain");
    assert.equal(again.reason, "program_settlement_pending");
    const secondEngage = await takeover.engage(routeIdA, {
      reason: "external_self",
      operationId: "manual-second-engage",
    });
    assert.equal(secondEngage.ok, true, secondEngage.message);
    assert.equal(
      (await c.journal.getUnit(lateSending.value.unitIds[0])).value.status,
      "sending",
    );

    // 到期：只让后续新候选恢复；旧取消/在途结果不被重放或改写。
    clock += 16 * 60_000;
    const expired = await c.activity.get(routeIdA);
    assert.equal(expired.value.mode, "normal");
    assert.equal((await c.journal.getUnit(pendingA.value.unitIds[0])).value.status, "cancelled");
    assert.equal((await c.journal.getUnit(inFlight.value.unitIds[0])).value.status, "sending");
    assert.equal(
      (await c.journal.getUnit(lateSending.value.unitIds[0])).value.status,
      "sending",
    );

    // 显式解除复用 until=null。
    clock += 1_000;
    const released = await takeover.release(routeIdA);
    assert.equal(released.ok, true, released.message);
    assert.equal((await c.activity.get(routeIdA)).value.mode, "normal");
  } finally {
    await c.close();
  }
});

test("本地轻互动：只处理明确指向本 bot 的事实，能力/冷却/去重/无 AI", async () => {
  const c = await createCase("interactions");
  const route = routeFor("group", "group-1");
  try {
    const inbound = await registerRoute(c, route);
    const capabilities = interactionCapabilities({
      typing: supportedCapability({
        action: "set_input_status",
        label: "NapCat set_input_status（仅私聊）",
        scopes: ["private"],
      }),
      recall: supportedCapability({ action: "delete_msg", label: "NapCat delete_msg" }),
      poke: supportedCapability({
        action: "friend_poke/group_poke",
        label: "NapCat friend_poke / group_poke",
      }),
      reaction: supportedCapability({
        action: "set_msg_emoji_like",
        label: "NapCat set_msg_emoji_like",
      }),
    });
    const calls = [];
    const adapter = {
      interactionCapabilities: () => capabilities,
      async poke(_event, userId) {
        calls.push(["poke", userId]);
      },
      async react(_event, messageId, emojiId) {
        calls.push(["react", messageId, emojiId]);
      },
    };
    const local = createLocalInteractionService({
      getConfig: () => c.config,
      journal: c.journal,
      queue: new ConversationDeliveryQueue({ sleep: async () => {} }),
      isTakeover: async () => false,
      isSourceCurrent: async (event) => {
        const ids = eventSourceIds(event);
        return ids.length ? c.readGate.isCurrentForEventIds(ids) : false;
      },
      logger: quiet,
    });

    const pokeFact = normalize(
      {
        post_type: "notice",
        notice_type: "poke",
        self_id: "bot-s5d",
        user_id: "member-a",
        target_id: "bot-s5d",
        group_id: "group-1",
        time: Math.floor(clock / 1000),
      },
      5,
    );
    assert.equal(pokeFact.kind, "poke");
    assert.equal(pokeFact.metadata.targetId, "bot-s5d");
    const pokeEvent = {
      id: pokeFact.platformEventId,
      channel: "onebot",
      userId: "member-a",
      scope: "group",
      conversationId: "group-1",
      text: "",
      attachments: [],
      fact: pokeFact,
      interactionEligible: false,
      // 轻互动只接受已由 ingress 采集、带 ledger/source 的真实事件。
      ledgerEventId: "poke-event-1",
      sourceEventIds: ["poke-event-1"],
    };

    const firstPoke = await local.handlePoke({ adapter, event: pokeEvent });
    assert.equal(firstPoke.status, "sent");
    assert.deepEqual(calls, [["poke", "member-a"]]);
    const pokeUnit = (await c.journal.getUnit(firstPoke.unitId)).value;
    assert.equal(pokeUnit.kind, "poke");
    assert.equal(pokeUnit.status, "sent");

    // 冷却：同一 route+operator 的低频去重，不重复调用平台。
    const cooled = await local.handlePoke({ adapter, event: pokeEvent });
    assert.equal(cooled.status, "skipped");
    assert.equal(cooled.reason, "cooldown");
    assert.equal(calls.length, 1);

    // 不拍自己 / 不拍 bot / 不形成 bot 循环。
    const selfPoke = await local.handlePoke({
      adapter,
      event: { ...pokeEvent, fact: { ...pokeFact, senderId: "bot-s5d" } },
    });
    assert.equal(selfPoke.reason, "self_poke");
    const notAtBot = await local.handlePoke({
      adapter,
      event: {
        ...pokeEvent,
        fact: { ...pokeFact, metadata: { ...pokeFact.metadata, targetId: "member-b" } },
      },
    });
    assert.equal(notAtBot.reason, "not_targeted_at_bot");
    // 配置里的其它 bot 账号不能形成互相拍打循环。
    c.config.onebot.botUserIds = ["other-bot"];
    const botPoke = await local.handlePoke({
      adapter,
      event: { ...pokeEvent, fact: { ...pokeFact, senderId: "other-bot" } },
    });
    assert.equal(botPoke.reason, "bot_sender");
    assert.equal(calls.length, 1);

    // 官方 QQ 能力必须诚实 unavailable，且不调用任何平台方法。
    const qq = new QQAdapter({ getConfig: () => ({ qq: {} }), logger: quiet });
    const qqCaps = qq.interactionCapabilities();
    for (const name of ["typing", "recall", "poke", "reaction"]) {
      assert.equal(qqCaps[name].supported, false);
      assert.equal(qqCaps[name].reason, "qq_official_unsupported");
    }
    const qqPokeEvent = {
      ...pokeEvent,
      channel: "qq",
      fact: { ...pokeFact, route: { ...pokeFact.route, platform: "qq" } },
    };
    const unavailable = await local.handlePoke({ adapter: qq, event: qqPokeEvent });
    assert.equal(unavailable.status, "unavailable");
    assert.equal(calls.length, 1);

    // NapCat 声明：typing 仅私聊，recall/poke/reaction 是扩展而非 OneBot 标准。
    const onebot = new OneBotAdapter({
      getConfig: () => ({ onebot: { enabled: false }, policy: {} }),
      logger: quiet,
    });
    const napcat = onebot.interactionCapabilities({
      channel: "onebot",
      fact: { route: { conversationType: "private" } },
    });
    assert.equal(napcat.typing.supported, true);
    assert.deepEqual(napcat.typing.scopes, ["private"]);
    assert.equal(napcat.recall.implementation, "napcat");
    assert.equal(napcat.poke.supported, true);
    assert.equal(napcat.reaction.supported, true);

    // 群聊明确 @ 本 bot 的消息可有一次本地表情回应；不产生 AI/聊天轮次。
    const messagePayload = {
      post_type: "message",
      message_type: "group",
      self_id: "bot-s5d",
      user_id: "member-b",
      group_id: "group-1",
      message_id: 7001,
      time: Math.floor(clock / 1000),
      message: [
        { type: "at", data: { qq: "bot-s5d" } },
        { type: "text", data: { text: " 在吗" } },
      ],
    };
    const reactionFact = normalize(messagePayload, 6);
    assert.equal(reactionFact.metadata.mentionedSelf, true);
    const accepted = await c.ingress.accept(reactionFact);
    assert.equal(accepted.ok, true, accepted.message);
    const observedReaction = await c.hub.observeInbound({
      fact: reactionFact,
      eventId: accepted.value.eventId,
    });
    assert.equal(observedReaction.ok, true, observedReaction.message);
    const reactionEvent = {
      id: "reaction-source",
      channel: "onebot",
      userId: "member-b",
      scope: "group",
      conversationId: "group-1",
      text: " 在吗",
      attachments: [],
      fact: reactionFact,
      ledgerEventId: accepted.value.eventId,
      sourceEventIds: [accepted.value.eventId],
      interactionEligible: true,
    };
    const sourceKeys = await c.readGate.sourceKeysForEventIds([
      accepted.value.eventId,
    ]);
    const sourcesCurrent = await c.readGate.isCurrentForEventIds([
      accepted.value.eventId,
    ]);
    assert.equal(
      sourcesCurrent,
      true,
      JSON.stringify({
        sourceKeys,
        snapshot: sourceKeys.length ? await c.sources.snapshot(sourceKeys) : null,
      }),
    );
    const reaction = await local.handleMessage({
      adapter,
      event: reactionEvent,
    });    assert.equal(
      reaction.status,
      "sent",
      `reaction=${JSON.stringify(reaction)}`,
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1][0], "react");
    assert.equal(calls[1][1], "7001");
    assert.equal(typeof calls[1][2], "string");

    // 去重由确定性 planId + 持久单元保证：新进程/新冷却表也不能重复发送。
    const fresh = createLocalInteractionService({
      getConfig: () => c.config,
      journal: c.journal,
      queue: new ConversationDeliveryQueue({ sleep: async () => {} }),
      isTakeover: async () => false,
      isSourceCurrent: async (event) => {
        const ids = eventSourceIds(event);
        return ids.length ? c.readGate.isCurrentForEventIds(ids) : false;
      },
      logger: quiet,
    });
    const duplicate = await fresh.handleMessage({ adapter, event: reactionEvent });
    assert.equal(duplicate.status, "duplicate");
    assert.equal(calls.length, 2);

    // 私聊叠加机械回应被明确跳过；未 @ 群消息也不处理。
    const privateFact = {
      ...reactionFact,
      route: routeFor("private", "user-c"),
      metadata: { ...reactionFact.metadata, mentionedSelf: true },
    };
    const privateSkip = await fresh.handleMessage({
      adapter,
      event: { ...reactionEvent, fact: privateFact },
    });
    assert.equal(privateSkip.reason, "not_group_mention");
    const notMentioned = await fresh.handleMessage({
      adapter,
      event: {
        ...reactionEvent,
        fact: {
          ...reactionFact,
          metadata: { ...reactionFact.metadata, mentionedSelf: false },
        },
      },
    });
    assert.equal(notMentioned.reason, "not_mentioned");
    assert.equal(inbound.ledgerEventId.length > 0, true);
  } finally {
    await c.close();
  }
});
