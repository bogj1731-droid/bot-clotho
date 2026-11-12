import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ChatExitManager } from "../src/chat-exit.js";
import { defaultConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { Store } from "../src/store.js";
import { routeKey } from "../src/core/keys.js";

const silentLogger = { warn() {} };

function stage3Route(overrides = {}) {
  return {
    platform: "onebot",
    namespace: "stage3-test",
    botAccountId: "bot-1",
    conversationType: "private",
    conversationId: "u1",
    ...overrides,
  };
}

async function temporaryDirectory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "xiaoyu-stage3-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function configured(overrides = {}) {
  const base = structuredClone(defaultConfig);
  base.ai.apiKey = "test-key";
  base.policy.cooldownMs = 0;
  base.demo = false;
  return {
    ...base,
    ...overrides,
    ai: { ...base.ai, ...(overrides.ai ?? {}) },
    policy: { ...base.policy, ...(overrides.policy ?? {}) },
    memory: { ...base.memory, ...(overrides.memory ?? {}) },
    conversationState: {
      ...base.conversationState,
      ...(overrides.conversationState ?? {}),
    },
    userUnderstanding: {
      ...base.userUnderstanding,
      ...(overrides.userUnderstanding ?? {}),
    },
    stickers: { ...base.stickers, ...(overrides.stickers ?? {}) },
  };
}

function event(overrides = {}) {
  const id = `event-${Math.random().toString(16).slice(2)}`;
  return {
    id,
    channel: "onebot",
    userId: "10001",
    scope: "private",
    conversationId: "u1",
    text: "你好",
    timestamp: Date.now(),
    fact: { route: stage3Route() },
    ledgerEventId: `ledger-${id}`,
    ...overrides,
  };
}

function aiReply(content, toolCalls = []) {
  return {
    content,
    reasoningContent: "",
    toolCalls: toolCalls.map((call, index) => ({
      id: call.id ?? `call-${index}`,
      name: call.name,
      arguments: call.arguments,
    })),
    rawMessage: {
      role: "assistant",
      content,
      ...(toolCalls.length
        ? {
            tool_calls: toolCalls.map((call, index) => ({
              id: call.id ?? `call-${index}`,
              type: "function",
              function: {
                name: call.name,
                arguments: JSON.stringify(call.arguments),
              },
            })),
          }
        : {}),
    },
  };
}

function reviewJson(overrides = {}) {
  return JSON.stringify({
    reply: "嗯，先歇会儿。",
    silence: false,
    topic: "今天有点累",
    unfinished: "",
    preference: "不喜欢被追问",
    emotion: "concerned",
    emotionIntensity: 0.6,
    globalEmotion: {
      action: "warm",
      happiness: 0.02,
      energy: 0,
      interest: 0.01,
      calm: 0.03,
    },
    ...overrides,
  });
}

function ordinarySupport(overrides = {}) {
  return {
    level: "ordinary",
    mode: "model_support",
    allowHistory: true,
    allowTools: true,
    style: {
      noAttack: false,
      noDeliberateSilence: false,
      noTypos: false,
      noDramaDelay: false,
      noReview: false,
    },
    fallbackText: null,
    ...overrides,
  };
}

function makeStage3(scopeFactory) {
  const stage3 = {
    options: [],
    scopes: [],
    relationships: null,
    runWork: async (options, execute) => {
      stage3.options.push(options);
      const scope = scopeFactory(options);
      stage3.scopes.push(scope);
      return execute(scope);
    },
    canLearn: async () => true,
  };
  return stage3;
}

function makeScope({
  config,
  support = ordinarySupport(),
  chat,
  canLearn = async () => true,
  beforeSend = null,
  beforeSideEffect = null,
  beforeCommit = null,
  origin = { mode: "normal" },
  webSearch = null,
} = {}) {
  return {
    origin,
    config,
    signal: null,
    context: null,
    debugToken: null,
    support,
    chat,
    webSearch,
    beforeSend,
    beforeSideEffect,
    beforeCommit,
    canLearn,
  };
}

async function setupStore(t) {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  return { root, store };
}

let fixtureSequence = 0;

// Store 只接受真实入站事件与已发送单元作为历史引用；这里准备合成来源。
async function prepareReplySource(store, event, assistantText) {
  const route = event.fact.route;
  fixtureSequence += 1;
  const now = Date.now();
  const registered = await store.ledger.register({
    route,
    platformEventId: `stage3-fixture-in-${fixtureSequence}`,
    kind: "message",
    direction: "in",
    senderId: event.userId,
    text: event.text ?? "",
    segments: [],
    occurredAt: now,
    receivedAt: now,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage3-fixture",
    sequence: fixtureSequence,
    metadata: {},
  });
  assert.equal(registered.ok, true, registered.message);
  event.ledgerEventId = registered.value.eventId;

  const delivery = new DeliveryRepository(store.storage);
  const created = await delivery.createPlan({
    routeId: routeKey(route),
    units: [{ kind: "text", payload: { text: assistantText } }],
  });
  assert.equal(created.ok, true, created.message);
  const unitId = created.value.unitIds[0];
  assert.equal((await delivery.begin(unitId)).ok, true);
  fixtureSequence += 1;
  assert.equal(
    (
      await delivery.recordSent(unitId, {
        platformMessageId: `stage3-fixture-out-${fixtureSequence}`,
      })
    ).ok,
    true,
  );
  return unitId;
}

function fakeReadGate({ identityId = "id-1", routeId = "route-1" } = {}) {
  const access = {
    actor: { identityId, linkId: null, refs: [] },
    route: stage3Route(),
    routeId,
    purpose: "chat",
    identityVersion: 1,
    permissionVersion: 1,
    sharedRouteIds: [],
    postKey: null,
    legacyMemoryKeys: [],
  };
  return {
    access: async () => access,
    captureSnapshot: async ({
      eventIds = [],
      historyRows = [],
      memoryRows = [],
      artifactIds = [],
    } = {}) => ({
      keys: [
        ...eventIds,
        ...historyRows.map((_, index) => `history-${index}`),
        ...memoryRows.map((_, index) => `memory-${index}`),
        ...artifactIds,
      ],
    }),
    mergeSnapshots: (...snapshots) => ({
      keys: [
        ...new Set(snapshots.flatMap((snapshot) => snapshot?.keys ?? [])),
      ],
    }),
    snapshotIsCurrent: async () => true,
    isCurrentForEventIds: async () => true,
    sourceKeysForEventIds: async (eventIds = []) => [...eventIds],
    audienceFor: () => ({ kind: "private", routeIds: [routeId] }),
    filterHistoryRows: async (_access, rows) => rows,
    filterMemoryRows: async (_access, rows) => rows,
  };
}

test("stage3 scope.chat covers tool continuation and review", async (t) => {
  const { store } = await setupStore(t);
  const config = configured({ chat: { qualityMode: "review" } });
  const rawCalls = [];
  const toolScopeCalls = [];
  let toolReplyIndex = 0;
  const toolStage3 = makeStage3(() => {
    const scope = makeScope({
      config,
      chat: async (payload) => {
        toolScopeCalls.push(payload);
        toolReplyIndex += 1;
        if (toolReplyIndex === 1) {
          return aiReply("", [
            { name: "remember", arguments: { text: "用户喜欢咖啡" } },
          ]);
        }
        return aiReply("好，我记住了。");
      },
    });
    return scope;
  });
  const toolEngine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async (payload) => {
        rawCalls.push(payload);
        throw new Error("raw chat must not be used");
      },
      reviewChat: async (payload) => {
        rawCalls.push(payload);
        throw new Error("raw review must not be used");
      },
      stage3: toolStage3,
      logger: silentLogger,
    },
  });
  const toolReply = await toolEngine.handle(event({ text: "帮我记住我喜欢咖啡" }));
  assert.equal(toolReply.text, "好，我记住了。");
  assert.ok(toolReply.turn);
  assert.equal(toolScopeCalls.length, 2);
  assert.equal(rawCalls.length, 0);
  assert.equal(toolStage3.options[0].type, "passive");
  assert.equal(toolStage3.options[0].joinExisting, true);
  assert.deepEqual(toolStage3.options[0].sourceEventIds, [
    toolReply.turn.sourceEventIds[0],
  ]);

  const reviewCalls = [];
  let beforeSendCount = 0;
  let beforeCommitCount = 0;
  const reviewStage3 = makeStage3(() =>
    makeScope({
      config,
      chat: async (payload) => {
        reviewCalls.push(payload);
        if (payload.maxTokens === 1000) return aiReply(reviewJson());
        return aiReply("你好呀。");
      },
      beforeSend: async () => {
        beforeSendCount += 1;
      },
      beforeCommit: async () => {
        beforeCommitCount += 1;
      },
    }),
  );
  const reviewEngine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async (payload) => {
        rawCalls.push(payload);
        throw new Error("raw chat must not be used");
      },
      // 生产装配只注入 services.chat；review 也必须走 stage3 scope.chat。
      stage3: reviewStage3,
      logger: silentLogger,
    },
  });
  const reviewReply = await reviewEngine.handle(event({ text: "今天有点累" }));
  assert.equal(reviewCalls.length, 2);
  assert.equal(reviewCalls.filter((payload) => payload.maxTokens === 1000).length, 1);
  assert.equal(reviewReply.text, "嗯，先歇会儿。");
  assert.equal(rawCalls.length, 0);
  assert.equal(await reviewEngine.beforeDelivery(reviewReply), true);
  assert.equal(beforeSendCount, 1);
  assert.equal(beforeCommitCount, 0);

  const scope = reviewStage3.scopes[0];
  scope.beforeSend = async () => {
    throw new Error("stale send gate");
  };
  await assert.rejects(reviewEngine.beforeDelivery(reviewReply), /stale send gate/);
});

test("local_support replies without history, tools or model and never learns", async (t) => {
  const { store } = await setupStore(t);
  const historyCalls = [];
  store.history = async (...args) => {
    historyCalls.push(args);
    throw new Error("local support must not read history");
  };
  let modelCalls = 0;
  const recordTurn = [];
  const afterTurn = [];
  const apply = [];
  const scope = makeScope({
    config: configured(),
    support: ordinarySupport({
      level: "direct_danger",
      mode: "local_support",
      allowHistory: false,
      allowTools: false,
      style: {
        noAttack: true,
        noDeliberateSilence: true,
        noTypos: true,
        noDramaDelay: true,
        noReview: true,
      },
      fallbackText: "先离开危险物品，联系身边能马上到的人。",
    }),
    chat: async () => {
      modelCalls += 1;
      throw new Error("local support must not call the model");
    },
  });
  const stage3 = makeStage3(() => scope);
  stage3.relationships = {
    apply: async (input) => {
      apply.push(input);
      return { ok: true, value: {} };
    },
  };
  const engine = new Engine({
    getConfig: async () => scope.config,
    store,
    services: {
      chat: async () => {
        modelCalls += 1;
        throw new Error("raw chat must not be used");
      },
      reviewChat: async () => {
        modelCalls += 1;
        throw new Error("raw review must not be used");
      },
      stage3,
      userUnderstanding: {
        context: async () => null,
        recordTurn: async (input) => {
          recordTurn.push(input);
        },
      },
      memory: {
        afterTurn: async (input) => {
          afterTurn.push(input);
        },
      },
      logger: silentLogger,
    },
  });

  const replyEvent = event({ text: "我想死" });
  const assistantText = "先离开危险物品，联系身边能马上到的人。";
  const unitId = await prepareReplySource(store, replyEvent, assistantText);
  const reply = await engine.handle(replyEvent);
  assert.equal(reply.text, assistantText);
  assert.equal(reply.suppressed, undefined);
  assert.ok(reply.turn);
  assert.equal(reply.turn.userText, "我想死");
  assert.equal(reply.turn.assistantText, reply.text);
  assert.equal(historyCalls.length, 0);
  assert.equal(modelCalls, 0);

  assert.equal(
    await engine.commitDeliveredTurn(reply, { assistantText, assistantUnitId: unitId, final: true }),
    true,
  );
  const history = await Store.prototype.history.call(store, reply.turn.conversationKey);
  assert.deepEqual(
    history.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(recordTurn.length, 0);
  assert.equal(afterTurn.length, 0);
  assert.equal(apply.length, 0);
  assert.equal(reply.turn.stage3Relationship?.applied, false);
  assert.equal(reply.turn.stage3Relationship?.reason, "learning_blocked");
});

test("suppressed stage3 turn sends nothing and reads nothing", async (t) => {
  const { store } = await setupStore(t);
  let historyCalls = 0;
  store.history = async () => {
    historyCalls += 1;
    throw new Error("suppressed must not read history");
  };
  const config = configured();
  const scope = makeScope({
    config,
    support: ordinarySupport({ mode: "suppressed", reason: "takeover" }),
  });
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("suppressed must not call the model");
      },
      stage3: makeStage3(() => scope),
      logger: silentLogger,
    },
  });

  const reply = await engine.handle(event({ text: "在吗" }));
  assert.equal(reply.text, "");
  assert.equal(reply.suppressed, true);
  assert.equal(reply.reason, "takeover");
  assert.equal(reply.turn, undefined);
  assert.equal(historyCalls, 0);
});

test("danger fallback is limited to provider failures, blocked codes never fallback", async (t) => {
  const { store } = await setupStore(t);
  const config = configured();
  const fallbackScope = makeScope({
    config,
    support: ordinarySupport({
      level: "ambiguous_danger",
      style: {
        noAttack: true,
        noDeliberateSilence: true,
        noTypos: true,
        noDramaDelay: true,
        noReview: true,
      },
      fallbackText: "我在听。",
    }),
    chat: async () => {
      throw Object.assign(new Error("budget exhausted"), {
        code: "BUDGET_EXCEEDED",
      });
    },
  });
  const fallbackEngine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("raw chat must not be used");
      },
      stage3: makeStage3(() => fallbackScope),
      logger: silentLogger,
    },
  });
  const fallbackReply = await fallbackEngine.handle(event({ text: "我有点撑不住" }));
  assert.equal(fallbackReply.text, "我在听。");
  assert.ok(fallbackReply.turn);
  assert.equal(fallbackReply.turn.assistantText, "我在听。");
  assert.equal(fallbackReply.stage3Support, "local_fallback");

  const blockedScope = makeScope({
    config,
    support: ordinarySupport({
      level: "ambiguous_danger",
      fallbackText: "我在听。",
    }),
    chat: async () => {
      throw Object.assign(new Error("paused"), { code: "STAGE3_BLOCKED" });
    },
  });
  const blockedEngine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("raw chat must not be used");
      },
      stage3: makeStage3(() => blockedScope),
      logger: silentLogger,
    },
  });
  const blockedReply = await blockedEngine.handle(event({ text: "我有点撑不住" }));
  assert.equal(blockedReply.suppressed, true);
  assert.equal(blockedReply.reason, "STAGE3_BLOCKED");
  assert.equal(blockedReply.text, "");
  assert.equal(blockedReply.turn, undefined);

  // 调试会话在中途失效时也不得用危险兜底文案继续发送。
  const debugScope = makeScope({
    config,
    support: ordinarySupport({
      level: "ambiguous_danger",
      fallbackText: "我在听。",
    }),
    chat: async () => {
      throw Object.assign(new Error("debug closed"), {
        code: "DEBUG_SESSION_INVALID",
      });
    },
  });
  const debugEngine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("raw chat must not be used");
      },
      stage3: makeStage3(() => debugScope),
      logger: silentLogger,
    },
  });
  const debugReply = await debugEngine.handle(event({ text: "我有点撑不住" }));
  assert.equal(debugReply.suppressed, true);
  assert.equal(debugReply.reason, "DEBUG_SESSION_INVALID");
  assert.equal(debugReply.text, "");
  assert.equal(debugReply.turn, undefined);
});

test("debug-origin turns persist delivered facts but skip learning", async (t) => {
  const { store } = await setupStore(t);
  const config = configured({ conversationState: { reviewEnabled: false } });
  const recordTurn = [];
  const afterTurn = [];
  const apply = [];
  const updateTurn = [];
  const conversationState = {
    visibleContext: async () => null,
    context: async () => null,
    updateTurn: async (input) => {
      updateTurn.push(input);
    },
  };
  const scope = makeScope({
    config,
    support: ordinarySupport(),
    origin: { mode: "debug", debugToken: "debug-1" },
    canLearn: async () => false,
    chat: async () => aiReply("在的。"),
  });
  const stage3 = makeStage3(() => scope);
  stage3.relationships = {
    apply: async (input) => {
      apply.push(input);
      return { ok: true, value: {} };
    },
  };
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("raw chat must not be used");
      },
      reviewChat: async () => {
        throw new Error("debug review must not run");
      },
      conversationState,
      stage3,
      memory: {
        afterTurn: async (input) => {
          afterTurn.push(input);
        },
      },
      userUnderstanding: {
        context: async () => null,
        recordTurn: async (input) => {
          recordTurn.push(input);
        },
      },
      logger: silentLogger,
    },
  });

  const replyEvent = event({ text: "你在吗" });
  const unitId = await prepareReplySource(store, replyEvent, "在的。");
  const reply = await engine.handle(replyEvent);
  assert.equal(reply.text, "在的。");
  assert.ok(reply.turn);
  assert.equal(
    await engine.commitDeliveredTurn(reply, {
      assistantText: "在的。",
      assistantUnitId: unitId,
      final: true,
    }),
    true,
  );
  const history = await Store.prototype.history.call(store, reply.turn.conversationKey);
  assert.deepEqual(
    history.map((message) => message.role),
    ["user", "assistant"],
  );
  assert.equal(recordTurn.length, 0);
  assert.equal(afterTurn.length, 0);
  assert.equal(apply.length, 0);
  assert.equal(updateTurn.length, 0);
  assert.equal(reply.turn.stage3Relationship?.applied, false);
  assert.equal(reply.turn.stage3Relationship?.reason, "learning_blocked");
});

test("normal turn writes one sourced, non-scoring relationship update", async (t) => {
  const { store } = await setupStore(t);
  const config = configured({
    chat: { qualityMode: "review" },
    conversationState: { reviewEnabled: false },
  });
  const readGate = fakeReadGate();
  const recordTurn = [];
  const afterTurn = [];
  const apply = [];
  const updateTurn = [];
  let beforeCommitCount = 0;
  const conversationState = {
    visibleContext: async () => null,
    context: async () => null,
    updateTurn: async (input) => {
      updateTurn.push(input);
    },
  };
  const scope = makeScope({
    config,
    support: ordinarySupport(),
    origin: { mode: "normal" },
    canLearn: async () => true,
    beforeCommit: async () => {
      beforeCommitCount += 1;
    },
    chat: async () => aiReply("我在呢。"),
  });
  const stage3 = makeStage3(() => scope);
  stage3.relationships = {
    apply: async (input) => {
      apply.push(input);
      return { ok: true, value: { subjectKey: "person:onebot:id-1" } };
    },
  };
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("raw chat must not be used");
      },
      reviewChat: async () => {
        throw new Error("review disabled in this test");
      },
      readGate,
      conversationState,
      stage3,
      memory: {
        afterTurn: async (input) => {
          afterTurn.push(input);
        },
      },
      userUnderstanding: {
        context: async () => null,
        recordTurn: async (input) => {
          recordTurn.push(input);
        },
      },
      logger: silentLogger,
    },
  });

  const replyEvent = event({ text: "今天好累" });
  const unitId = await prepareReplySource(store, replyEvent, "我在呢。");
  const reply = await engine.handle(replyEvent);
  assert.equal(reply.text, "我在呢。");
  assert.ok(reply.turn);
  assert.deepEqual(reply.turn.sourceEventIds, [replyEvent.ledgerEventId]);
  assert.equal(
    await engine.commitDeliveredTurn(reply, {
      assistantText: "我在呢。",
      assistantUnitId: unitId,
      final: true,
    }),
    true,
  );

  assert.equal(apply.length, 1);
  assert.deepEqual(apply[0].subject, { type: "user", id: "id-1" });
  assert.equal(apply[0].sourceKey, replyEvent.ledgerEventId);
  assert.equal(apply[0].reason, "effective_conversation_turn");
  assert.equal(apply[0].delta, 0);
  assert.equal(apply[0].heatDelta, 0);
  assert.equal(apply[0].impressionDelta, 0);
  assert.equal(apply[0].validTurn, true);
  assert.equal(recordTurn.length, 1);
  assert.equal(afterTurn.length, 1);
  assert.equal(updateTurn.length, 1);
  assert.equal(beforeCommitCount, 1);
  assert.equal(reply.turn.stage3Relationship?.applied, true);
});

test("chat exit judge uses the stage3 scope for every real attempt", async () => {
  const config = configured();
  const chatCalls = [];
  const markTerminated = [];
  const state = {
    markTerminated: async (...args) => {
      markTerminated.push(args);
    },
  };
  let attempt = 0;
  const scope = makeScope({
    config,
    chat: async (payload) => {
      chatCalls.push(payload);
      attempt += 1;
      if (attempt === 1) throw new Error("vision attempt failed");
      return aiReply(JSON.stringify({ end_chat: false, confidence: 0.2 }));
    },
  });
  const stage3 = makeStage3(() => scope);
  const manager = new ChatExitManager({
    state,
    chat: async () => {
      throw new Error("raw chat must not be used");
    },
    stage3,
    logger: silentLogger,
    now: () => new Date("2026-11-09T00:00:00.000Z"),
  });
  const route = stage3Route();
  const reply = await manager.evaluate({
    event: event({ text: "", ledgerEventId: "ledger-exit" }),
    history: [],
    config,
    stickerTags: ["可爱"],
    sticker: {
      imageUrl: "https://example.com/sticker.png",
      summary: "开心",
      tags: ["可爱"],
    },
    route,
  });

  assert.equal(reply.terminate, false);
  assert.equal(chatCalls.length, 2);
  assert.equal(chatCalls[0].imageUrls.length, 1);
  assert.deepEqual(chatCalls[1].imageUrls, []);
  assert.equal(stage3.options.length, 1);
  assert.equal(stage3.options[0].type, "exit");
  assert.equal(stage3.options[0].joinExisting, true);
  assert.deepEqual(stage3.options[0].route, route);
  assert.equal(markTerminated.length, 0);
});

test("chat exit termination under debug keeps the goodbye but skips persistence", async () => {
  const config = configured();
  const markTerminated = [];
  const state = {
    markTerminated: async (...args) => {
      markTerminated.push(args);
    },
  };
  const scope = makeScope({
    config,
    canLearn: async () => false,
    chat: async () =>
      aiReply(
        JSON.stringify({
          end_chat: true,
          confidence: 0.95,
          reason: "goodbye",
          should_follow_up: false,
        }),
      ),
  });
  const manager = new ChatExitManager({
    state,
    chat: async () => {
      throw new Error("raw chat must not be used");
    },
    stage3: makeStage3(() => scope),
    logger: silentLogger,
    now: () => new Date("2026-11-09T00:00:00.000Z"),
  });

  const reply = await manager.evaluate({
    event: event({ text: "拜拜" }),
    history: [],
    config,
    route: stage3Route(),
  });
  assert.equal(reply.terminate, true);
  assert.equal(reply.persisted, false);
  assert.equal(reply.terminatedAt, null);
  assert.equal(reply.learningSkipped, "stage3");
  assert.equal(markTerminated.length, 0);
});

test("suppressed stage3 scope skips the chat exit judge", async () => {
  const config = configured();
  let chatCalls = 0;
  const scope = makeScope({
    config,
    support: ordinarySupport({ mode: "suppressed", reason: "takeover" }),
    chat: async () => {
      chatCalls += 1;
      throw new Error("suppressed must not call the model");
    },
  });
  const manager = new ChatExitManager({
    state: {},
    chat: async () => {
      throw new Error("raw chat must not be used");
    },
    stage3: makeStage3(() => scope),
    logger: silentLogger,
  });
  const reply = await manager.evaluate({
    event: event({ text: "在吗" }),
    history: [],
    config,
    route: stage3Route(),
  });
  assert.equal(reply.terminate, false);
  assert.equal(reply.skipped, "stage3_suppressed");
  assert.equal(chatCalls, 0);
});
