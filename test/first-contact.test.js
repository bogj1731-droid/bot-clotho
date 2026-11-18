// S6A：可信初见通知（好友建立成功 / bot 自身入群）→ 真实 Hub/SQLite/gateway
// → 至多一次纯本地模板欢迎。
//
// 发送器是假平台（不触网、不连 QQ），但 OneBot 归一化、Ingress、GovernanceHub、
// ReadGate、Stage3Hub、ActionService、ExpressionPlan、deliverPreparedPlan、
// SQLite 账本与 Store 都是真实实现；时钟与 timer 可推进。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  normalizeOneBotEvent,
  normalizeOneBotFriendRequest,
} from "../src/adapters/onebot-normalize.js";
import { defaultConfig } from "../src/config.js";
import {
  firstContactSubject,
  isTrustedNoticeFact,
  selfNoticeSubject,
} from "../src/core/notices.js";
import { routeKey } from "../src/core/keys.js";
import { ConversationDeliveryQueue } from "../src/compat/delivery.js";
import { buildExpressionPlan } from "../src/gateway/expression-plan.js";
import { ActionService } from "../src/hub/actions.js";
import { ActivityService } from "../src/hub/activity.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IngressService } from "../src/hub/ingress.js";
import {
  canCollectTrustedNotice,
  canFirstContactEvent,
} from "../src/hub/runtime-policy.js";
import {
  BUILTIN_TEMPLATES,
  FirstContactCoordinator,
} from "../src/hub/scenarios/first-contact.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { IdentityService } from "../src/identity/service.js";
import { createReplyFlow } from "../src/index.js";
import { RelationshipService } from "../src/memory/relationships.js";
import { validatePersonaFields } from "../src/persona/loader.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.resolve(
  testDir,
  "../.harness/stage6-implementation/S6A/tmp/first-contact-",
);
mkdirSync(TMP_ROOT, { recursive: true });

// 统一可推进时钟的起点；ExpressionPlan 的过期由 gateway 用真实墙钟判断，
// 因此起点贴着测试进程启动时间，避免固定历史时间导致计划在发送前即过期。
const BASE_MS = Date.now();
const BOT_ID = "bot-s6a";
const PERSONA_FRIEND_TEXT = "刚加上好友，我是Alice。你平时怎么称呼自己？";
const PERSONA_GROUP_TEXT = "刚进群，我是Alice。";

const WARNINGS = [];
const SILENT = {
  debug() {},
  info() {},
  warn(...args) {
    WARNINGS.push(
      args
        .map((item) => (item instanceof Error ? item.stack : String(item)))
        .join(" "),
    );
  },
  error() {},
};

function createClock(start = BASE_MS) {
  let current = start;
  let seq = 0;
  const timers = [];
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
    timers: {
      setTimeout(fn, ms) {
        const handle = {
          id: ++seq,
          at: current + Math.max(0, Number(ms) || 0),
          fn,
          cleared: false,
        };
        timers.push(handle);
        return handle;
      },
      clearTimeout(handle) {
        if (handle && typeof handle === "object") handle.cleared = true;
      },
    },
    fireDue() {
      const due = timers
        .filter((timer) => !timer.cleared && timer.at <= current)
        .sort((a, b) => a.at - b.at || a.id - b.id);
      for (const timer of due) {
        timer.cleared = true;
        timer.fn();
      }
      return due.length;
    },
    pendingTimers() {
      return timers.filter((timer) => !timer.cleared).length;
    },
  };
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(
    `等待超时：${typeof label === "function" ? label() : label}`,
  );
}

function testConfig() {
  const config = structuredClone(defaultConfig);
  config.demo = true;
  config.policy.paused = false;
  config.policy.allowedUsers = [];
  config.policy.allowedGroups = [];
  config.replyDelay = { ...config.replyDelay, enabled: false };
  config.firstContact = {
    enabled: true,
    waitMs: 5_000,
    ttlMinutes: 30,
    groupGreeting: true,
  };
  return config;
}

function makeNoticeEvent(fact) {
  const route = fact.route;
  const event = {
    id: fact.platformEventId ?? "",
    channel: "onebot",
    userId: fact.senderId ?? "",
    scope: route.conversationType,
    conversationId: route.conversationId,
    text: "",
    attachments: [],
    links: [],
    timestamp: new Date(fact.occurredAt).toISOString(),
    fact,
    interactionEligible: false,
  };
  if (route.conversationType === "group") event.groupId = route.conversationId;
  return event;
}

function makeMessageEvent(fact) {
  const event = makeNoticeEvent(fact);
  event.text = fact.text;
  event.interactionEligible = true;
  return event;
}

function friendAddPayload(userId, { noticeId = null, sequence = 1 } = {}) {
  return {
    post_type: "notice",
    notice_type: "friend_add",
    self_id: BOT_ID,
    user_id: userId,
    ...(noticeId === null ? {} : { notice_id: noticeId }),
    time: Math.floor(BASE_MS / 1000),
    sequence,
  };
}

function groupIncreasePayload(userId, { groupId = "group-s6a", noticeId = null } = {}) {
  return {
    post_type: "notice",
    notice_type: "group_increase",
    sub_type: "invite",
    self_id: BOT_ID,
    group_id: groupId,
    user_id: userId,
    operator_id: "operator-s6a",
    ...(noticeId === null ? {} : { notice_id: noticeId }),
    time: Math.floor(BASE_MS / 1000),
  };
}

function messagePayload(userId, text, messageId) {
  return {
    post_type: "message",
    message_type: "private",
    self_id: BOT_ID,
    user_id: userId,
    message_id: messageId,
    raw_message: text,
    message: text,
    time: Math.floor(BASE_MS / 1000),
  };
}

async function createHarness(
  t,
  { personaTemplates = true, sleep = async () => {} } = {},
) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const store = await new Store(root, { storage }).init();
  const clock = createClock();
  const config = testConfig();
  WARNINGS.length = 0;
  const warnings = [];
  const logger = {
    ...SILENT,
    warn: (...args) => warnings.push(args.map((item) => String(item)).join(" ")),
  };

  let personaSnapshot = null;
  if (personaTemplates) {
    const personasDir = path.join(root, "personas");
    mkdirSync(personasDir, { recursive: true });
    writeFileSync(
      path.join(personasDir, "first-contact-test.json"),
      JSON.stringify({
        name: "Alice",
        systemPrompt: "你是 Alice。",
        firstContactTemplates: {
          friend: [PERSONA_FRIEND_TEXT],
          group: [PERSONA_GROUP_TEXT],
        },
      }),
    );
    config.persona = {
      ...config.persona,
      package: "first-contact-test.json",
    };
    const { loadPersonaSnapshot } = await import("../src/persona/loader.js");
    personaSnapshot = await loadPersonaSnapshot({
      config,
      personasDir,
      warn: () => {},
    });
  }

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
  const stats = { chatCalls: 0, engineCalls: 0, sent: [] };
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
      throw new Error("初见不应调用模型");
    },
    budgetedWebSearch: async () => {
      throw new Error("初见不应联网");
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
      stats.sent.push({ text: reply.text });
      return { message_id: `platform-${stats.sent.length}` };
    },
    async setInputStatus() {},
  };
  const engine = {
    async handle() {
      stats.engineCalls += 1;
      throw new Error("初见不应走 Engine");
    },
    async beforeDelivery() {},
  };
  const queue = new ConversationDeliveryQueue({ sleep });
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
    canCollect: (event) => canCollectTrustedNotice(config, event),
  });
  const firstContact = new FirstContactCoordinator({
    storage,
    getConfig: () => config,
    getPersona: () => personaSnapshot,
    stage3,
    governance: hub,
    relationships,
    activity,
    store,
    readGate,
    deliver,
    logger: SILENT,
    now: () => clock.now(),
    timers: clock.timers,
  });

  const harness = {
    root,
    storage,
    store,
    clock,
    config,
    identity,
    sources,
    lists,
    hub,
    readGate,
    activity,
    relationships,
    actions,
    stage3,
    adapter,
    replyFlow,
    ingress,
    firstContact,
    stats,
    warnings: WARNINGS,
    personaSnapshot,
    async acceptNotice(payload) {
      const fact = normalizeOneBotEvent(payload, {
        namespace: "default",
        epoch: "s6a-test",
        sequence: payload.sequence ?? 1,
        receivedAt: clock.now(),
      });
      assert.ok(fact, "通知应通过真实 OneBot 归一化");
      const accepted = await ingress.accept(fact);
      assert.equal(accepted.ok, true, accepted.message);
      assert.equal(accepted.value.status, "accepted");
      const event = makeNoticeEvent(fact);
      event.ledgerEventId = accepted.value.eventId;
      event.sourceEventIds = [accepted.value.eventId];
      return event;
    },
    lifecycle(id) {
      return (
        storage.main
          .prepare("SELECT * FROM first_contact_lifecycle WHERE id = ?")
          .get(id) ?? null
      );
    },
    allLifecycle() {
      return storage.main
        .prepare("SELECT * FROM first_contact_lifecycle ORDER BY created_at, id")
        .all();
    },
    async cleanup() {
      try {
        firstContact.close();
      } catch {
        // 已关闭时忽略。
      }
      try {
        await stage3.close();
      } catch {
        // 已关闭时忽略。
      }
      try {
        actions.close();
      } catch {
        // 已关闭时忽略。
      }
      await store.close().catch(() => {});
      await storage.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => harness.cleanup());
  return harness;
}

test("归一化/窄信任门：好友建立成功与 bot 自身入群可信；申请与普通成员入群不可信", () => {
  const config = testConfig();
  const friendFact = normalizeOneBotEvent(friendAddPayload("u-normalize"), {
    namespace: "default",
    epoch: "s6a",
    sequence: 1,
    receivedAt: BASE_MS,
  });
  assert.ok(friendFact);
  assert.equal(friendFact.kind, "friend_add");
  assert.equal(friendFact.direction, "in");
  assert.equal(friendFact.text, "");
  assert.equal(friendFact.route.conversationType, "private");
  assert.equal(friendFact.route.conversationId, "u-normalize");
  assert.deepEqual(friendFact.metadata, { noticeType: "friend_add" });
  assert.ok(firstContactSubject(friendFact));
  assert.equal(isTrustedNoticeFact(friendFact), true);
  assert.equal(canCollectTrustedNotice(config, friendFact), true);
  assert.equal(canFirstContactEvent(config, friendFact), true);
  // 默认关闭：同一条真实通知不形成候选。
  assert.equal(
    canFirstContactEvent(
      { ...config, firstContact: { ...config.firstContact, enabled: false } },
      friendFact,
    ),
    false,
  );

  const selfGroupFact = normalizeOneBotEvent(
    groupIncreasePayload(BOT_ID, { noticeId: "n-self-group" }),
    { namespace: "default", epoch: "s6a", sequence: 2, receivedAt: BASE_MS },
  );
  assert.ok(selfGroupFact);
  assert.equal(selfGroupFact.kind, "group_increase");
  assert.equal(selfGroupFact.senderId, BOT_ID);
  assert.equal(selfGroupFact.metadata.selfJoined, true);
  assert.equal(canFirstContactEvent(config, selfGroupFact), true);
  assert.equal(
    canFirstContactEvent(
      { ...config, firstContact: { ...config.firstContact, groupGreeting: false } },
      selfGroupFact,
    ),
    false,
  );

  // 普通成员入群：不是 bot 自身入群，不进入初见契约。
  assert.equal(
    normalizeOneBotEvent(groupIncreasePayload("ordinary-member"), {
      namespace: "default",
      epoch: "s6a",
      sequence: 3,
      receivedAt: BASE_MS,
    }),
    null,
  );

  // 好友申请（即使之后 approved）只进入申请服务，不等于好友已建立。
  const request = normalizeOneBotFriendRequest({
    post_type: "request",
    request_type: "friend",
    self_id: BOT_ID,
    user_id: "u-request",
    request_id: "req-s6a-1",
    flag: "secret-flag",
    comment: "你好",
    time: Math.floor(BASE_MS / 1000),
  });
  assert.ok(request);
  assert.equal(request.requestType, "friend");
  assert.equal(firstContactSubject(request), null);
  assert.equal(isTrustedNoticeFact(request), false);
  assert.equal(canCollectTrustedNotice(config, request), false);
  assert.equal(canFirstContactEvent(config, request), false);

  // bot 自身被禁言/踢出可作为共享取消事实；其他成员变动不扩大采集。
  const selfBan = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_ban",
      sub_type: "ban",
      self_id: BOT_ID,
      group_id: "group-s6a",
      user_id: BOT_ID,
      operator_id: "operator-s6a",
      time: Math.floor(BASE_MS / 1000),
    },
    { namespace: "default", epoch: "s6a", sequence: 4, receivedAt: BASE_MS },
  );
  assert.ok(selfBan);
  assert.equal(selfBan.kind, "group_ban");
  assert.equal(selfBan.metadata.selfAffected, true);
  assert.ok(selfNoticeSubject(selfBan));
  assert.equal(canCollectTrustedNotice(config, selfBan), true);
  const otherBan = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_ban",
      sub_type: "ban",
      self_id: BOT_ID,
      group_id: "group-s6a",
      user_id: "ordinary-member",
      operator_id: "operator-s6a",
      time: Math.floor(BASE_MS / 1000),
    },
    { namespace: "default", epoch: "s6a", sequence: 5, receivedAt: BASE_MS },
  );
  assert.ok(otherBan);
  assert.equal(otherBan.metadata.selfAffected, false);
  assert.equal(canCollectTrustedNotice(config, otherBan), false);
});

test("persona 纯数据模板：合法池被接受，占位符/超长/未知键被拒绝", () => {
  const okResult = validatePersonaFields(
    {
      name: "Alice",
      systemPrompt: "你是 Alice。",
      firstContactTemplates: {
        friend: [PERSONA_FRIEND_TEXT],
        group: [PERSONA_GROUP_TEXT],
      },
    },
    { label: "测试人格包" },
  );
  assert.equal(okResult.ok, true);
  assert.deepEqual(okResult.value.firstContactTemplates, {
    friend: [PERSONA_FRIEND_TEXT],
    group: [PERSONA_GROUP_TEXT],
  });
  const placeholder = validatePersonaFields(
    {
      name: "Alice",
      systemPrompt: "你是 Alice。",
      firstContactTemplates: { friend: ["你好 {name}"] },
    },
    { label: "测试人格包" },
  );
  assert.equal(placeholder.ok, false);
  const tooLong = validatePersonaFields(
    {
      name: "Alice",
      systemPrompt: "你是 Alice。",
      firstContactTemplates: { friend: ["很".repeat(81)] },
    },
    { label: "测试人格包" },
  );
  assert.equal(tooLong.ok, false);
  const unknownKey = validatePersonaFields(
    {
      name: "Alice",
      systemPrompt: "你是 Alice。",
      firstContactTemplates: { colleague: ["你好"] },
    },
    { label: "测试人格包" },
  );
  assert.equal(unknownKey.ok, false);
});

test("friend_add：等待后本地模板至多一次，assistant-only + noteBot，AI 0；重放/重启不二次欢迎", async (t) => {
  const h = await createHarness(t);
  const event = await h.acceptNotice(friendAddPayload("u-friend"));

  const ingested = await h.firstContact.ingest(event);
  assert.equal(ingested.ok, true);
  assert.equal(ingested.value.status, "pending");
  const id = ingested.value.id;
  assert.equal(h.stats.sent.length, 0, "等待期内不应发送");

  const pendingRow = h.lifecycle(id);
  assert.equal(pendingRow.state, "pending");
  assert.equal(pendingRow.not_before, h.clock.now() + 5_000);
  assert.equal(pendingRow.expires_at, pendingRow.not_before + 30 * 60_000);

  // 同一通知重放（真实 notice 无强 notice_id，只能靠持久生命周期）。
  const replayEvent = await h.acceptNotice(
    friendAddPayload("u-friend", { sequence: 2 }),
  );
  const replay = await h.firstContact.ingest(replayEvent);
  assert.equal(replay.ok, true);
  assert.equal(replay.value.status, "duplicate");
  assert.equal(h.stats.sent.length, 0);

  h.clock.advance(5_000);
  assert.equal(h.clock.fireDue(), 1);
  await waitFor(() => h.lifecycle(id)?.state === "sent", () => `初见发送成功 ${JSON.stringify(h.lifecycle(id))} warnings=${JSON.stringify(h.warnings)}`);

  const row = h.lifecycle(id);
  assert.equal(row.reason, "sent");
  assert.ok(row.unit_id, "sent 必须引用真实投递单元");
  assert.equal(row.template_id, "persona:friend:0");
  assert.ok(row.sent_at > 0);

  assert.equal(h.stats.sent.length, 1);
  assert.equal(h.stats.sent[0].text, PERSONA_FRIEND_TEXT);
  assert.equal(h.stats.chatCalls, 0);
  assert.equal(h.stats.engineCalls, 0);

  const unit = h.storage.main
    .prepare("SELECT * FROM delivery_units WHERE id = ?")
    .get(row.unit_id);
  assert.ok(unit);
  assert.equal(unit.status, "sent");

  const history = await h.store.history(row.route_id);
  assert.equal(history.length, 1, "初见只写 assistant-only 引用，不伪造 user 回合");
  assert.equal(history[0].role, "assistant");
  assert.equal(history[0].content, PERSONA_FRIEND_TEXT);
  const storedRow = h.storage.main
    .prepare("SELECT kind, unit_id FROM store_history WHERE conversation_key = ?")
    .get(row.route_id);
  assert.equal(storedRow.kind, "delivery");
  assert.equal(storedRow.unit_id, row.unit_id);

  const note = h.storage.main
    .prepare("SELECT * FROM activity_bot_units WHERE route_id = ? AND unit_id = ?")
    .get(row.route_id, row.unit_id);
  assert.ok(note, "真实 sent 后必须显式 activity.noteBot");
  const state = h.storage.main
    .prepare("SELECT * FROM conversation_state WHERE route_id = ?")
    .get(row.route_id);
  assert.ok(state.last_bot_at > 0);

  // 重加/重放：新事件、旧生命周期 → 不再欢迎、不再写历史。
  const readd = await h.acceptNotice(
    friendAddPayload("u-friend", { noticeId: "n-readd" }),
  );
  const readdResult = await h.firstContact.ingest(readd);
  assert.equal(readdResult.value.status, "duplicate");
  assert.equal(h.stats.sent.length, 1);
  assert.equal((await h.store.history(row.route_id)).length, 1);

  // 重启：等待中的候选作废，不延续 TTL、不自动补发。
  const pendingEvent = await h.acceptNotice(friendAddPayload("u-restart"));
  const pendingIngest = await h.firstContact.ingest(pendingEvent);
  assert.equal(pendingIngest.value.status, "pending");
  const pendingId = pendingIngest.value.id;
  h.firstContact.close();
  const restarted = new FirstContactCoordinator({
    storage: h.storage,
    getConfig: () => h.config,
    getPersona: () => h.personaSnapshot,
    stage3: h.stage3,
    governance: h.hub,
    relationships: h.relationships,
    activity: h.activity,
    store: h.store,
    readGate: h.readGate,
    deliver: () => {
      throw new Error("重启后不应发送");
    },
    logger: SILENT,
    now: () => h.clock.now(),
    timers: h.clock.timers,
  });
  const init = await restarted.init();
  assert.equal(init.ok, true);
  assert.equal(init.value.cancelled, 1);
  const cancelled = h.lifecycle(pendingId);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.reason, "restart");
  h.clock.advance(60_000);
  assert.equal(h.clock.fireDue(), 0);
  assert.equal(h.stats.sent.length, 1);
  restarted.close();
});

test("bot 自身入群：本地群模板一次；普通成员入群不形成候选", async (t) => {
  const h = await createHarness(t);
  const event = await h.acceptNotice(
    groupIncreasePayload(BOT_ID, { noticeId: "n-self-group" }),
  );
  const ingested = await h.firstContact.ingest(event);
  assert.equal(ingested.value.status, "pending");
  const id = ingested.value.id;
  h.clock.advance(5_000);
  h.clock.fireDue();
  await waitFor(() => h.lifecycle(id)?.state === "sent", () => `群初见发送成功 ${JSON.stringify(h.lifecycle(id))} warnings=${JSON.stringify(h.warnings)}`);

  const row = h.lifecycle(id);
  assert.equal(row.kind, "group_increase");
  assert.equal(row.template_id, "persona:group:0");
  assert.equal(h.stats.sent.length, 1);
  assert.equal(h.stats.sent[0].text, PERSONA_GROUP_TEXT);
  assert.equal(h.stats.chatCalls, 0);

  const history = await h.store.history(row.route_id);
  assert.equal(history.length, 1);
  assert.equal(history[0].role, "assistant");
  assert.equal(history[0].content, PERSONA_GROUP_TEXT);
  const storedRow = h.storage.main
    .prepare("SELECT kind, unit_id FROM store_history WHERE conversation_key = ?")
    .get(row.route_id);
  assert.equal(storedRow.kind, "delivery");
  assert.equal(storedRow.unit_id, row.unit_id);
  const note = h.storage.main
    .prepare("SELECT 1 FROM activity_bot_units WHERE route_id = ? AND unit_id = ?")
    .get(row.route_id, row.unit_id);
  assert.ok(note);

  // 普通成员入群在归一化层就被丢弃，不会形成任何生命周期。
  assert.equal(
    normalizeOneBotEvent(groupIncreasePayload("ordinary-member"), {
      namespace: "default",
      epoch: "s6a-test",
      sequence: 9,
      receivedAt: h.clock.now(),
    }),
    null,
  );
  assert.equal(h.allLifecycle().length, 1);
});

test("等待期用户先说话 → 独立欢迎 0；通知晚到 → 既有首轮历史抑制", async (t) => {
  const h = await createHarness(t);
  const event = await h.acceptNotice(friendAddPayload("u-first"));
  const ingested = await h.firstContact.ingest(event);
  assert.equal(ingested.value.status, "pending");
  const id = ingested.value.id;

  const messageFact = normalizeOneBotEvent(
    messagePayload("u-first", "你好，我是新朋友", "m-first-1"),
    {
      namespace: "default",
      epoch: "s6a-test",
      sequence: 2,
      receivedAt: h.clock.now(),
    },
  );
  assert.ok(messageFact);
  const messageEvent = makeMessageEvent(messageFact);
  const cancelled = await h.firstContact.cancelForInput(messageEvent);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.value.cancelled, 1);
  assert.equal(h.lifecycle(id).state, "cancelled");
  assert.equal(h.lifecycle(id).reason, "user_input");
  h.clock.advance(5_000);
  assert.equal(h.clock.fireDue(), 0);
  assert.equal(h.stats.sent.length, 0);

  // 通知晚于正常首轮：把一次真实已发送单元写成 assistant-only 历史，
  // 再到达 friend_add；不应再产生独立欢迎。
  const lateFact = normalizeOneBotEvent(
    messagePayload("u-late", "我们先聊几句", "m-late-1"),
    {
      namespace: "default",
      epoch: "s6a-test",
      sequence: 3,
      receivedAt: h.clock.now(),
    },
  );
  assert.ok(lateFact);
  const lateMessage = makeMessageEvent(lateFact);
  const registered = await h.store.ledger.register(lateFact);
  assert.equal(registered.ok, true);
  lateMessage.ledgerEventId = registered.value.eventId;
  lateMessage.sourceEventIds = [registered.value.eventId];
  const access = await h.readGate.access({
    event: lateMessage,
    purpose: "chat",
  });
  assert.ok(access);
  const plan = buildExpressionPlan({
    text: "你好呀，我在。",
    conversationKey: routeKey(lateFact.route),
    route: lateFact.route,
    access,
    sourceSnapshot: { sources: [] },
    sourceEventIds: [lateMessage.ledgerEventId],
    maxUnits: 1,
    now: h.clock.now(),
    ttlMs: 60_000,
    inputVersion: 1,
  });
  const delivered = await h.replyFlow.deliverPreparedPlan(
    h.adapter,
    lateMessage,
    { conversationKey: routeKey(lateFact.route), text: "你好呀，我在。" },
    {
      plan,
      access,
      sourceEventIds: [lateMessage.ledgerEventId],
      inputVersion: 1,
      accessVersion: access.permissionVersion ?? 0,
    },
  );
  assert.equal(delivered.status, "sent");
  const lateUnitId = delivered.sentUnits[0].unitId;
  await h.store.append(routeKey(lateFact.route), [
    { role: "assistant", content: "你好呀，我在。", unitId: lateUnitId },
  ]);
  const sentBefore = h.stats.sent.length;

  const lateNotice = await h.acceptNotice(friendAddPayload("u-late"));
  const lateIngest = await h.firstContact.ingest(lateNotice);
  assert.equal(lateIngest.ok, true);
  assert.equal(lateIngest.value.status, "suppressed");
  assert.equal(lateIngest.value.reason, "existing_history");
  h.clock.advance(5_000);
  h.clock.fireDue();
  assert.equal(h.stats.sent.length, sentBefore);
  assert.equal(
    h.allLifecycle().filter((item) => item.subject_key === "u-late").length,
    0,
  );
});

test("pause/来源失效/过期/unknown：不发送、不重发、unknown 保持不可证明", async (t) => {
  const h = await createHarness(t);

  // pause：火前全局暂停 → suppressed，不发送。
  const pausedEvent = await h.acceptNotice(friendAddPayload("u-paused"));
  const pausedIngest = await h.firstContact.ingest(pausedEvent);
  const pausedId = pausedIngest.value.id;
  h.config.policy.paused = true;
  h.clock.advance(5_000);
  h.clock.fireDue();
  await waitFor(
    () => ["suppressed", "failed"].includes(h.lifecycle(pausedId)?.state),
    "pause 抑制",
  );
  assert.equal(h.lifecycle(pausedId).state, "suppressed");
  assert.equal(h.stats.sent.length, 0);
  h.config.policy.paused = false;
  // 重放不会把已结束的生命周期洗白。
  const pausedReplay = await h.firstContact.ingest(
    await h.acceptNotice(friendAddPayload("u-paused", { sequence: 7 })),
  );
  assert.equal(pausedReplay.value.status, "duplicate");

  // 来源失效：发送前撤回/失效 → 真实 gateway 抑制，不发送。
  const revokedEvent = await h.acceptNotice(friendAddPayload("u-revoked"));
  const revokedIngest = await h.firstContact.ingest(revokedEvent);
  const revokedId = revokedIngest.value.id;
  const revokedRow = h.lifecycle(revokedId);
  const revokedSource = await h.hub.observeTrustedNotice({
    fact: revokedEvent.fact,
    eventId: revokedEvent.ledgerEventId,
  });
  assert.equal(revokedSource.ok, true);
  await h.sources.invalidate({
    operationId: "s6a-revoke",
    kind: "recall",
    sourceKeys: [revokedSource.value.key],
  });
  h.clock.advance(5_000);
  h.clock.fireDue();
  await waitFor(
    () => h.lifecycle(revokedId)?.state !== "pending",
    "来源失效结算",
  );
  assert.equal(h.stats.sent.length, 0);
  assert.ok(
    ["suppressed", "expired", "failed"].includes(h.lifecycle(revokedId).state),
  );
  assert.ok(revokedRow.not_before > 0);

  // TTL 过期：等到过期后才触发 → expired，不发送。
  const expiredEvent = await h.acceptNotice(friendAddPayload("u-expired"));
  const expiredIngest = await h.firstContact.ingest(expiredEvent);
  const expiredId = expiredIngest.value.id;
  h.clock.advance(31 * 60_000);
  h.clock.fireDue();
  await waitFor(
    () => h.lifecycle(expiredId)?.state === "expired",
    "TTL 过期",
  );
  assert.equal(h.lifecycle(expiredId).reason, "ttl");

  // unknown：发送抛普通传输错误 → 结果未知；不得写 assistant/noteBot，
  // 重启后也不自动重发。
  const originalSend = h.adapter.send;
  h.adapter.send = async () => {
    throw new Error("传输超时，结果未知");
  };
  const unknownEvent = await h.acceptNotice(friendAddPayload("u-unknown"));
  const unknownIngest = await h.firstContact.ingest(unknownEvent);
  const unknownId = unknownIngest.value.id;
  h.clock.advance(5_000);
  h.clock.fireDue();
  await waitFor(
    () => h.lifecycle(unknownId)?.state === "unknown",
    () => `unknown 结算 ${JSON.stringify(h.lifecycle(unknownId))} warnings=${JSON.stringify(h.warnings)}`,
  );
  h.adapter.send = originalSend;
  assert.equal((await h.store.history(h.lifecycle(unknownId).route_id)).length, 0);
  assert.equal(
    h.storage.main
      .prepare("SELECT COUNT(*) AS n FROM activity_bot_units WHERE route_id = ?")
      .get(h.lifecycle(unknownId).route_id).n,
    0,
  );
  const restarted = new FirstContactCoordinator({
    storage: h.storage,
    getConfig: () => h.config,
    getPersona: () => h.personaSnapshot,
    stage3: h.stage3,
    governance: h.hub,
    relationships: h.relationships,
    activity: h.activity,
    store: h.store,
    readGate: h.readGate,
    deliver: () => {
      throw new Error("unknown 不应重发");
    },
    logger: SILENT,
    now: () => h.clock.now(),
    timers: h.clock.timers,
  });
  const init = await restarted.init();
  assert.equal(init.ok, true);
  assert.equal(init.value.unknown, 0, "unknown 不是 sending，重启不再改判");
  assert.equal(h.lifecycle(unknownId).state, "unknown");
  h.clock.advance(60 * 60_000);
  assert.equal(h.clock.fireDue(), 0);
  restarted.close();
});

test("F3 排队延迟期用户输入只落 cancelled；真正开始时只等真实 settle", async (t) => {
  const waits = [];
  const sleep = (_ms, signal) =>
    new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      waits.push(entry);
      const onAbort = () => {
        const error = new Error("delivery aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  const h = await createHarness(t, { sleep });
  h.config.replyDelay = {
    ...h.config.replyDelay,
    enabled: true,
    baseMs: 3_000,
    msPerChar: 0,
    maxMs: 3_000,
    jitter: 0,
    typingIndicator: false,
  };
  const accepted = await h.acceptNotice(friendAddPayload("u-queued-first"));
  const ingested = await h.firstContact.ingest(accepted);
  const id = ingested.value.id;
  h.clock.advance(5_000);
  h.clock.fireDue();
  await waitFor(() => waits.length === 1, "进入发送延迟");
  assert.equal(h.lifecycle(id).state, "pending");

  const messageFact = normalizeOneBotEvent(
    messagePayload("u-queued-first", "我先打个招呼", "m-queued-1"),
    {
      namespace: "default",
      epoch: "s6a-test",
      sequence: 2,
      receivedAt: h.clock.now(),
    },
  );
  const messageEvent = makeMessageEvent(messageFact);
  const cancelled = await h.firstContact.cancelForInput(messageEvent);
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.value.cancelled, 1);
  assert.equal(h.lifecycle(id).state, "cancelled");
  assert.equal(h.lifecycle(id).reason, "user_input");
  waits[0].resolve();
  await waitFor(() => h.lifecycle(id).state === "cancelled");
  assert.equal(h.stats.sent.length, 0);
  assert.equal((await h.store.history(h.lifecycle(id).route_id)).length, 0);

  // 已真正开始 transport：取消只影响等待中的候选，不得把在途发送伪造成
  // cancelled/unknown；必须等 adapter.send 的真实 settle 后落 sent。
  const inflight = await createHarness(t);
  const inflightAccepted = await inflight.acceptNotice(
    friendAddPayload("u-inflight-first"),
  );
  const inflightIngest = await inflight.firstContact.ingest(inflightAccepted);
  const inflightId = inflightIngest.value.id;
  let releaseSend;
  let sendStarted = false;
  const sendGate = new Promise((resolve) => {
    releaseSend = resolve;
  });
  inflight.adapter.send = async (_event, reply) => {
    sendStarted = true;
    await sendGate;
    inflight.stats.sent.push({ text: reply.text });
    return { message_id: "inflight-first-1" };
  };
  inflight.clock.advance(5_000);
  inflight.clock.fireDue();
  await waitFor(() => sendStarted, "等待真实 transport 开始");
  assert.equal(inflight.lifecycle(inflightId).state, "sending");
  const extraFact = normalizeOneBotEvent(
    messagePayload("u-inflight-first", "在吗", "m-inflight-1"),
    {
      namespace: "default",
      epoch: "s6a-test",
      sequence: 3,
      receivedAt: inflight.clock.now(),
    },
  );
  const extra = await inflight.firstContact.cancelForInput(
    makeMessageEvent(extraFact),
  );
  assert.equal(extra.ok, true);
  assert.equal(extra.value.cancelled, 0);
  releaseSend();
  await waitFor(
    () => inflight.lifecycle(inflightId).state === "sent",
    () =>
      `真实 settle ${JSON.stringify(inflight.lifecycle(inflightId))} warnings=${JSON.stringify(inflight.warnings)}`,
  );
  assert.ok(inflight.lifecycle(inflightId).unit_id);
  assert.equal(inflight.stats.sent.length, 1);
  const history = await inflight.store.history(
    inflight.lifecycle(inflightId).route_id,
  );
  assert.equal(history.length, 1);
  assert.equal(history[0].role, "assistant");
});
