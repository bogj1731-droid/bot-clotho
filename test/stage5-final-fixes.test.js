// 阶段5 FINAL-FIXES 代表回归：真实 SQLite / DeliveryRepository / Stage3Hub，
// 假平台 adapter，不触网、不调用 AI、不启动服务。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { routeKey } from "../src/core/keys.js";
import { ConversationDeliveryQueue } from "../src/gateway/delivery.js";
import { createLocalInteractionService } from "../src/gateway/interactions.js";
import { ActionService } from "../src/hub/actions.js";
import { ActivityService } from "../src/hub/activity.js";
import { RhythmService } from "../src/hub/rhythm.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { RelationshipService } from "../src/memory/relationships.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage5-implementation/FINAL-FIXES/tmp/self-tests",
);
await mkdir(outputRoot, { recursive: true });

const NOW = Date.parse("2026-11-13T04:00:00Z");
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "final-fixes",
  botAccountId: "bot-fix",
  conversationType: "private",
  conversationId: "user-fix",
});
const ROUTE_ID = routeKey(ROUTE);

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

let caseSeq = 0;
let eventSeq = 0;

function makeConfig() {
  return {
    demo: false,
    ai: { apiKey: "final-fixes-test-key" },
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
    generation: { maxConcurrent: 1, maxOutputTokens: 1024 },
    onebot: { botUserIds: [] },
    conversationState: {},
    userUnderstanding: {},
    stickers: {},
    memory: {},
  };
}

function makeDebug() {
  return {
    active: false,
    capture: () => null,
    isCurrent: () => false,
    effectiveConfig: (config) => config,
    ignoreCostFor: () => false,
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

function fakeAccess() {
  return {
    route: ROUTE,
    routeId: ROUTE_ID,
    actor: { identityId: "member-a", refs: [] },
    identityVersion: 1,
    permissionVersion: 1,
    accessVersion: 1,
    inputVersion: 1,
  };
}

function makeReadGate() {
  return {
    access: async () => fakeAccess(),
    sourceKeysForEventIds: async (ids) => ids.map((id) => `src:${id}`),
    isCurrentForEventIds: async () => true,
    snapshotIsCurrent: () => true,
  };
}

function messageFact(text, id) {
  eventSeq += 1;
  return {
    route: ROUTE,
    platformEventId: id,
    kind: "message",
    direction: "in",
    senderId: "member-a",
    text,
    segments: [],
    occurredAt: NOW,
    receivedAt: NOW,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "final-fixes",
    sequence: eventSeq,
    metadata: {},
  };
}

function messageEvent(text, id) {
  const fact = messageFact(text, id);
  return {
    id,
    channel: "onebot",
    userId: "member-a",
    scope: "private",
    conversationId: ROUTE.conversationId,
    text,
    attachments: [],
    fact,
    ledgerEventId: `ledger-${id}`,
    sourceEventIds: [`src-${id}`],
    interactionEligible: true,
  };
}

function pokeEvent(id, { senderId = "member-a", targetId = ROUTE.botAccountId } = {}) {
  eventSeq += 1;
  const fact = {
    route: ROUTE,
    platformEventId: id,
    kind: "poke",
    direction: "in",
    senderId,
    text: "",
    segments: [],
    occurredAt: NOW,
    receivedAt: NOW,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "final-fixes",
    sequence: eventSeq,
    metadata: { targetId },
  };
  return {
    id,
    channel: "onebot",
    userId: senderId,
    scope: "private",
    conversationId: ROUTE.conversationId,
    text: "",
    attachments: [],
    fact,
    ledgerEventId: `ledger-${id}`,
    sourceEventIds: [`src-${id}`],
    interactionEligible: false,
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

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`等待超时：${label}`);
}

function sleepingRhythm() {
  return {
    ensureDay: async () => ({ ok: true }),
    current: async () => ({ ok: true, value: { state: "sleep" } }),
  };
}

async function makeHubCase(t, { rhythm = null, maxConcurrent = 1 } = {}) {
  caseSeq += 1;
  const dir = path.join(outputRoot, `case-${caseSeq}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const storage = new SqliteStorage(dir, { dataDir: "data" });
  await storage.init();
  const config = makeConfig();
  config.generation.maxConcurrent = maxConcurrent;
  const clock = { value: NOW };
  const debugFacade = makeDebug();
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    debug: debugFacade,
    logger: quietLogger,
    now: () => clock.value,
  });
  const activity = new ActivityService(storage, { now: () => clock.value });
  const recovered = await activity.recover();
  assert.equal(recovered.ok, true);
  const relationships = new RelationshipService(storage, {
    getPolicy: () => ({}),
  });
  const realRhythm = new RhythmService(storage, { now: () => clock.value });
  const stats = { chatCalls: 0 };
  const hub = new Stage3Hub({
    actions,
    budgetedChat: async () => {
      stats.chatCalls += 1;
      return {
        content: "不应生成",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
    budgetedWebSearch: null,
    budget: makeBudget(),
    getConfig: () => config,
    debug: debugFacade,
    readGate: makeReadGate(),
    relationships,
    rhythm: rhythm ?? realRhythm,
    activity,
    isRouteBlocked: () => false,
    isPlatformReady: () => true,
    isRestoreReady: () => true,
    logger: quietLogger,
    now: () => clock.value,
  });
  const journal = new DeliveryRepository(storage);
  const routeAdded = await journal.ensureRoute(ROUTE);
  assert.equal(routeAdded.ok, true, routeAdded.message);
  const calls = [];
  const adapter = {
    interactionCapabilities: () => ({
      poke: { supported: true, scopes: ["private", "group"] },
      reaction: { supported: true, scopes: ["group"] },
    }),
    async poke(_event, targetId) {
      calls.push({ kind: "poke", targetId });
    },
    async react(_event, messageId, emojiId) {
      calls.push({ kind: "reaction", messageId, emojiId });
    },
  };
  const local = createLocalInteractionService({
    getConfig: () => config,
    journal,
    queue: new ConversationDeliveryQueue({ sleep: async () => {} }),
    isTakeover: async () => false,
    isDebugActive: () => false,
    isRouteBlocked: () => false,
    isSourceCurrent: async () => true,
    runWork: (options, work) => hub.runWork(options, work),
    now: () => clock.value,
    logger: quietLogger,
  });
  const close = async () => {
    await hub.close().catch(() => {});
    try {
      actions.close();
    } catch {
      // 已关闭时忽略。
    }
    await storage.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  };
  t.after(close);
  return {
    dir,
    storage,
    journal,
    hub,
    actions,
    local,
    adapter,
    calls,
    stats,
    clock,
    config,
    close,
  };
}

test("F4 轻互动必须经过 Hub 作息门：休眠时不拍回、不调用 AI", async (t) => {
  const c = await makeHubCase(t, { rhythm: sleepingRhythm() });
  const event = pokeEvent("f4-sleep-poke-1");
  const outcome = await c.local.handlePoke({ adapter: c.adapter, event });
  assert.equal(outcome.status, "skipped");
  assert.equal(outcome.reason, "sleep");
  assert.equal(c.calls.length, 0, "休眠期不得调用平台");
  assert.equal(c.stats.chatCalls, 0, "轻互动零新增 AI");
});

test("F4/F5 轻互动占真实 Hub 槽；同事件幂等，冷却后的新事件可再拍", async (t) => {
  const c = await makeHubCase(t, { maxConcurrent: 1 });
  const started = deferred();
  const release = deferred();
  const passive = c.hub.runWork(
    {
      type: "passive",
      event: messageEvent("先占住槽", "f4-slot-passive"),
      route: ROUTE,
      sourceEventIds: ["src-f4-slot-passive"],
    },
    async () => {
      started.resolve();
      await release.promise;
      return "passive-done";
    },
  );
  await started.promise;

  const firstEvent = pokeEvent("f5-poke-1");
  const first = c.local.handlePoke({ adapter: c.adapter, event: firstEvent });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(c.calls.length, 0, "Hub 槽被占用时轻互动不得旁路直发");

  release.resolve();
  await passive;
  const firstOutcome = await first;
  assert.equal(firstOutcome.status, "sent");
  assert.equal(c.calls.length, 1);

  // 冷却过期后，同一真实事件仍不得重复拍回（planId/去重键按事件固定）。
  c.clock.value += 61_000;
  const sameAgain = await c.local.handlePoke({
    adapter: c.adapter,
    event: firstEvent,
  });
  assert.equal(sameAgain.status, "duplicate");
  assert.equal(c.calls.length, 1);

  // 冷却过去后，新的真实 poke 事件可以形成新动作。
  c.clock.value += 61_000;
  const secondEvent = pokeEvent("f5-poke-2");
  const second = await c.local.handlePoke({
    adapter: c.adapter,
    event: secondEvent,
  });
  assert.equal(second.status, "sent");
  assert.equal(c.calls.length, 2);
  assert.notEqual(second.planId, firstOutcome.planId);
  assert.equal(c.stats.chatCalls, 0, "轻互动不生成任何模型文本");
});

test("F6 自消息回声查询纳入 legacy sticker，排除 poke/reaction", async (t) => {
  caseSeq += 1;
  const dir = path.join(outputRoot, `repo-${caseSeq}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const storage = new SqliteStorage(dir, { dataDir: "data" });
  await storage.init();
  const journal = new DeliveryRepository(storage);
  t.after(async () => {
    await storage.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const route = await journal.ensureRoute(ROUTE);
  assert.equal(route.ok, true, route.message);

  const stickerPlan = await journal.createPlan({
    routeId: ROUTE_ID,
    units: [{ kind: "sticker", payload: { text: "", sticker: "sticker-1" } }],
    planId: "f6-sticker-sent",
  });
  assert.equal(stickerPlan.ok, true, stickerPlan.message);
  const stickerUnit = stickerPlan.value.unitIds[0];
  assert.equal((await journal.begin(stickerUnit)).ok, true);
  assert.equal(
    (await journal.recordSent(stickerUnit, { platformMessageId: "sticker-msg-1" })).ok,
    true,
  );

  const unsettledPlan = await journal.createPlan({
    routeId: ROUTE_ID,
    units: [{ kind: "sticker", payload: { text: "", sticker: "sticker-2" } }],
    planId: "f6-sticker-sending",
  });
  assert.equal(unsettledPlan.ok, true, unsettledPlan.message);
  assert.equal((await journal.begin(unsettledPlan.value.unitIds[0])).ok, true);

  const pokePlan = await journal.createPlan({
    routeId: ROUTE_ID,
    units: [
      {
        kind: "poke",
        payload: { targetId: "member-a", scope: "private" },
      },
    ],
    planId: "f6-poke-sent",
  });
  assert.equal(pokePlan.ok, true, pokePlan.message);
  const pokeUnit = pokePlan.value.unitIds[0];
  assert.equal((await journal.begin(pokeUnit)).ok, true);
  assert.equal(
    (await journal.recordSent(pokeUnit, { platformMessageId: "poke-msg-1" })).ok,
    true,
  );

  // findSent：legacy sticker 能命中；poke 的“消息 ID”不参与回声。
  const found = journal.findSentMessageUnitByPlatformId({
    routeId: ROUTE_ID,
    platformMessageId: "sticker-msg-1",
  });
  assert.equal(found?.kind, "sticker");
  assert.equal(found?.unitId, stickerUnit);
  assert.equal(
    journal.findSentMessageUnitByPlatformId({
      routeId: ROUTE_ID,
      platformMessageId: "poke-msg-1",
    }),
    null,
  );

  // listUnsettled：sending 的 legacy sticker 仍可能由本程序发送。
  const unsettled = journal.listUnsettledMessageUnits(ROUTE_ID);
  assert.ok(
    unsettled.some(
      (unit) => unit.unitId === unsettledPlan.value.unitIds[0] && unit.kind === "sticker",
    ),
    "sending 的 sticker 必须计入未结算聊天单元",
  );
  assert.equal(
    unsettled.some((unit) => unit.kind === "poke" || unit.kind === "reaction"),
    false,
  );

  // earliest：只有 sticker 计划时也必须给出覆盖起点。
  const firstAt = journal.earliestMessagePlanCreatedAt(ROUTE_ID);
  assert.equal(typeof firstAt, "number");
  assert.ok(Number.isFinite(firstAt));
});
