import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import {
  ConversationState,
  conversationStateKey,
  normalizeConversationReview,
  personStateKey,
} from "../src/conversation-state.js";
import { MemoryManager } from "../src/memory.js";
import { UserUnderstanding } from "../src/user-understanding.js";

const noopLogger = { info() {}, warn() {} };

function baseConfig() {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "stage3-test-key";
  config.demo = false;
  return config;
}

function memoryEvent(overrides = {}) {
  return {
    id: "stage3-memory-event",
    channel: "onebot",
    userId: "10001",
    scope: "private",
    conversationId: "10001",
    text: "你好",
    timestamp: Date.now(),
    ...overrides,
  };
}

function memoryReply(payload) {
  return {
    content: typeof payload === "string" ? payload : JSON.stringify(payload),
    reasoningContent: "",
    toolCalls: [],
    rawMessage: { role: "assistant", content: "" },
  };
}

function understandingReply() {
  return memoryReply({
    summary: "交流节奏偏慢",
    traits: [{ dimension: "communication", value: "concise", confidence: 0.8 }],
  });
}

function fakeStore() {
  const saves = [];
  return {
    saves,
    async memories() {
      return [];
    },
    async remember(key, content, options) {
      saves.push({ key, content, options });
      return { id: `memory-${saves.length}` };
    },
  };
}

/**
 * 冻结 DI 的最小假实现：记录所有调用，scope.chat 记录真实付费调用。
 */
function fakeStage3({
  origin = { kind: "normal" },
  canLearn = async () => true,
  chatReply = memoryReply({
    should_remember: true,
    memory_type: "fact",
    content: "用户喜欢猫",
    importance: 9,
  }),
} = {}) {
  const calls = { capture: [], runWork: [], canLearn: [], chat: [], beforeCommit: 0 };
  return {
    calls,
    captureWork(options) {
      calls.capture.push(options);
      return origin;
    },
    currentWork() {
      return null;
    },
    async canLearn(value) {
      calls.canLearn.push(value);
      return canLearn(value);
    },
    async runWork(options, executor) {
      calls.runWork.push(options);
      const scope = {
        origin: options.origin,
        config: baseConfig(),
        chat: async (request) => {
          calls.chat.push(request);
          return chatReply;
        },
        beforeSend: async () => {},
        beforeSideEffect: async () => {},
        beforeCommit: async () => {
          calls.beforeCommit += 1;
        },
        canLearn: async () => canLearn(options.origin),
      };
      return executor(scope);
    },
    relationships: null,
  };
}

async function temporaryRoot(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("memory background judge runs as an independent scoped work with captured origin", async (t) => {
  const config = baseConfig();
  const origin = { kind: "normal", id: "memory-origin" };
  const stage3 = fakeStage3({ origin });
  const store = fakeStore();
  const manager = new MemoryManager({
    getConfig: () => config,
    store,
    logger: noopLogger,
    stage3,
    chat: async () => {
      throw new Error("不应回落到无预算 chat");
    },
  });

  await manager.afterTurn({
    event: memoryEvent(),
    memoryKey: "stage3-memory-key",
    history: [],
    config,
    sourceEventIds: ["source-event-1"],
    evidenceKeys: [],
  });
  await manager.flush();

  assert.equal(stage3.calls.capture.length, 1);
  assert.equal(stage3.calls.capture[0].type, "memory");
  assert.equal(stage3.calls.capture[0].event.id, "stage3-memory-event");
  assert.deepEqual(stage3.calls.capture[0].sourceEventIds, ["source-event-1"]);

  assert.equal(stage3.calls.runWork.length, 1);
  assert.equal(stage3.calls.runWork[0].type, "memory");
  assert.equal(stage3.calls.runWork[0].joinExisting, false);
  assert.equal(stage3.calls.runWork[0].origin, origin);
  assert.equal(stage3.calls.runWork[0].sourceEventIds[0], "source-event-1");

  assert.equal(stage3.calls.chat.length, 1);
  assert.equal(stage3.calls.chat[0].maxTokens, 300);
  assert.equal(stage3.calls.chat[0].thinking, "disabled");
  assert.equal(stage3.calls.beforeCommit, 1);
  assert.equal(store.saves.length, 1);
  assert.equal(store.saves[0].options.status, "confirmed");
});

test("debug-origin memory never reaches AI, budget scope, or store", async (t) => {
  const config = baseConfig();
  const stage3 = fakeStage3({
    origin: { kind: "debug", sessionId: "debug-1" },
    canLearn: async () => false,
  });
  const store = fakeStore();
  const manager = new MemoryManager({
    getConfig: () => config,
    store,
    logger: noopLogger,
    stage3,
    chat: async () => {
      throw new Error("不应调用");
    },
  });

  await manager.afterTurn({
    event: memoryEvent(),
    memoryKey: "stage3-memory-key",
    history: [],
    config,
  });
  await manager.flush();

  assert.equal(stage3.calls.runWork.length, 0);
  assert.equal(stage3.calls.chat.length, 0);
  assert.equal(store.saves.length, 0);
});

test("late stage3 denial after the paid memory judge drops the learning write", async (t) => {
  const config = baseConfig();
  let allowed = 0;
  const stage3 = fakeStage3({
    canLearn: async () => {
      allowed += 1;
      return allowed === 1;
    },
  });
  const store = fakeStore();
  const manager = new MemoryManager({
    getConfig: () => config,
    store,
    logger: noopLogger,
    stage3,
    chat: async () => {
      throw new Error("不应回落到无预算 chat");
    },
  });

  await manager.afterTurn({
    event: memoryEvent(),
    memoryKey: "stage3-memory-key",
    history: [],
    config,
  });
  await manager.flush();

  assert.equal(stage3.calls.chat.length, 1);
  assert.equal(store.saves.length, 0);
  assert.equal(stage3.calls.beforeCommit, 0);
});

test("stage3 blocked runWork is a skip, not a thrown background failure", async (t) => {
  const config = baseConfig();
  const stage3 = fakeStage3();
  stage3.runWork = async () => {
    const error = new Error("blocked by source");
    error.code = "STAGE3_BLOCKED";
    throw error;
  };
  const store = fakeStore();
  const manager = new MemoryManager({
    getConfig: () => config,
    store,
    logger: noopLogger,
    stage3,
    chat: async () => memoryReply({
      should_remember: true,
      memory_type: "fact",
      content: "用户喜欢猫",
      importance: 9,
    }),
  });

  await manager.afterTurn({
    event: memoryEvent(),
    memoryKey: "stage3-memory-key",
    history: [],
    config,
  });
  await manager.flush();

  assert.equal(store.saves.length, 0);
});

test("understanding stores turn material only for learnable origins and reuses that origin for daily AI", async (t) => {
  const root = await temporaryRoot(t, "stage3-understanding-");
  const config = baseConfig();
  const clock = { now: Date.parse("2026-01-01T12:00:00+08:00") };
  const origin = { kind: "normal", id: "summary-origin" };
  const stage3 = fakeStage3({ origin, chatReply: understandingReply() });
  const outsideChats = [];
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => config,
    logger: noopLogger,
    chat: async (request) => {
      outsideChats.push(request);
      return memoryReply({ summary: "交流节奏偏慢", traits: [] });
    },
    now: () => clock.now,
    setIntervalImpl: () => null,
    clearIntervalImpl: () => {},
    stage3,
  });
  const event = {
    channel: "onebot",
    scope: "private",
    conversationId: "10001",
    userId: "10001",
  };

  assert.equal(
    await understanding.recordTurn({
      event,
      messages: [{ role: "user", content: "今天有点累" }],
      at: new Date(clock.now).toISOString(),
    }),
    true,
  );
  assert.equal(stage3.calls.capture.length, 1);
  assert.equal(stage3.calls.capture[0].type, "summary");

  clock.now = Date.parse("2026-01-02T00:20:00+08:00");
  await understanding.tick();

  assert.equal(outsideChats.length, 0);
  assert.equal(stage3.calls.runWork.length, 1);
  assert.equal(stage3.calls.runWork[0].type, "summary");
  assert.equal(stage3.calls.runWork[0].joinExisting, false);
  assert.equal(stage3.calls.runWork[0].origin, origin);
  assert.equal(stage3.calls.chat.length, 1);
  assert.equal(stage3.calls.chat[0].thinking, "disabled");

  const injected = await understanding.context(event, config);
  assert.match(injected, /了解程度/);
  assert.match(injected, /communication: concise/);
});

test("understanding rejects debug-origin turn material before raw JSON is written", async (t) => {
  const root = await temporaryRoot(t, "stage3-understanding-debug-");
  const config = baseConfig();
  const stage3 = fakeStage3({
    origin: { kind: "debug", sessionId: "debug-1" },
    canLearn: async () => false,
  });
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => config,
    logger: noopLogger,
    chat: async () => {
      throw new Error("不应调用");
    },
    now: () => Date.parse("2026-01-01T12:00:00+08:00"),
    setIntervalImpl: () => null,
    clearIntervalImpl: () => {},
    stage3,
  });

  assert.equal(
    await understanding.recordTurn({
      event: {
        channel: "onebot",
        scope: "private",
        conversationId: "10001",
        userId: "10001",
      },
      messages: [{ role: "user", content: "今天有点累" }],
      at: "2026-01-01T04:00:00.000Z",
    }),
    false,
  );
  assert.equal(stage3.calls.runWork.length, 0);
  assert.equal(stage3.calls.chat.length, 0);
});

test("daily summaries and weekly rollup use distinct independent work types", async (t) => {
  const root = await temporaryRoot(t, "stage3-understanding-weekly-");
  const config = baseConfig();
  const clock = { now: 0 };
  const stage3 = fakeStage3({ chatReply: understandingReply() });
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => config,
    logger: noopLogger,
    chat: async () => {
      throw new Error("不应回落到无预算 chat");
    },
    now: () => clock.now,
    setIntervalImpl: () => null,
    clearIntervalImpl: () => {},
    stage3,
  });
  const event = {
    channel: "onebot",
    scope: "private",
    conversationId: "10001",
    userId: "10001",
  };

  for (let offset = 0; offset < 7; offset += 1) {
    clock.now = Date.parse("2026-01-01T12:00:00+08:00") + offset * 86_400_000;
    assert.equal(
      await understanding.recordTurn({
        event,
        messages: [{ role: "user", content: `第 ${offset + 1} 天的聊天` }],
        at: new Date(clock.now).toISOString(),
      }),
      true,
    );
  }
  clock.now = Date.parse("2026-01-08T00:20:00+08:00");
  await understanding.tick();
  await understanding.tick();

  const types = stage3.calls.runWork.map((options) => options.type);
  assert.equal(types.filter((type) => type === "summary").length, 7);
  assert.equal(types.filter((type) => type === "understanding").length, 1);
  for (const options of stage3.calls.runWork) {
    assert.equal(options.joinExisting, false);
    assert.ok(options.origin, "每次都保留调度/入队点捕获的 origin");
  }
});

function conversationEvent(overrides = {}) {
  return {
    channel: "onebot",
    scope: "private",
    conversationId: "private-10001",
    userId: "10001",
    text: "今天有点累",
    ...overrides,
  };
}

function conversationConfig() {
  return {
    ...structuredClone(defaultConfig),
    conversationState: {
      ttlHours: 72,
      globalEmotionTtlHours: 24,
      maxEntries: 200,
    },
  };
}

function conversationReview() {
  return normalizeConversationReview({
    reply: "嗯。",
    silence: false,
    topic: "今天有点累",
    unfinished: "",
    preference: "喜欢短句",
    emotion: "concerned",
    emotionIntensity: 0.6,
    globalEmotion: {
      action: "warm",
      happiness: 0,
      energy: 0,
      interest: 0,
      calm: 0,
    },
  });
}

test("conversation profile stops legacy increments and projects canonical closeness read-only", async (t) => {
  const root = await temporaryRoot(t, "stage3-conversation-");
  const config = conversationConfig();
  const event = conversationEvent();
  const origin = { kind: "normal" };
  const getCalls = [];
  const relationships = {
    async get(subject, options) {
      getCalls.push({ subject, options });
      return {
        ok: true,
        value: { known: true, closeness: 72, impressionState: "collecting" },
      };
    },
  };
  const stage3 = { ...fakeStage3({ origin }), relationships };
  const state = await new ConversationState({ root, logger: noopLogger, stage3 }).init();
  const conversationKey = conversationStateKey(event);
  const ownerKey = personStateKey(event, config);
  const now = Date.parse("2026-01-01T12:00:00+08:00");

  await state.updateTurn({
    conversationKey,
    event,
    config,
    review: conversationReview(),
    now,
  });
  await state.updateTurn({
    conversationKey,
    event,
    config,
    review: conversationReview(),
    now: now + 1000,
  });

  const profile = state.data.profiles[ownerKey];
  assert.equal(profile.relationship.level, 0.72);
  assert.equal(profile.relationship.canonicalCloseness, 72);
  assert.equal(profile.relationship.legacyLevel, 0);
  assert.equal(getCalls.length, 2);
  assert.equal(getCalls[0].options.known, false);
  assert.equal(getCalls[1].options.known, true);
});

test("known-contact migration marks existing relationships known without scoring or fake sources", async (t) => {
  const root = await temporaryRoot(t, "stage3-conversation-migrate-");
  const config = conversationConfig();
  const event = conversationEvent();
  const getCalls = [];
  let applies = 0;
  const relationships = {
    async get(subject, options) {
      getCalls.push({ subject, options });
      return { ok: true, value: { known: true } };
    },
    async apply() {
      applies += 1;
      return { ok: true };
    },
  };
  const stage3 = { ...fakeStage3(), relationships };
  const state = await new ConversationState({ root, logger: noopLogger, stage3 }).init();
  const now = Date.parse("2026-01-01T12:00:00+08:00");
  await state.updateTurn({
    conversationKey: conversationStateKey(event),
    event,
    config,
    review: conversationReview(),
    now,
  });

  const ownerKey = personStateKey(event, config);
  const resolveSubject = ({ ownerKey: key }) =>
    key === ownerKey ? { type: "user", id: "10001" } : null;
  const first = await state.migrateKnownContacts({ relationships, resolveSubject });
  const second = await state.migrateKnownContacts({ relationships, resolveSubject });

  assert.deepEqual(first, { ok: true, checked: 1, known: 1, skipped: 0, errors: 0 });
  assert.deepEqual(second, first);
  assert.equal(applies, 0);
  const knownCalls = getCalls.filter((call) => call.options.known === true);
  assert.ok(knownCalls.length >= 2);
  assert.deepEqual(knownCalls[0].subject, { type: "user", id: "10001" });
});

test("stage3 without relationship service freezes the legacy level instead of self-scoring", async (t) => {
  const root = await temporaryRoot(t, "stage3-conversation-frozen-");
  const config = conversationConfig();
  const event = conversationEvent();
  const stage3 = fakeStage3();
  const state = await new ConversationState({ root, logger: noopLogger, stage3 }).init();
  const ownerKey = personStateKey(event, config);

  await state.updateTurn({
    conversationKey: conversationStateKey(event),
    event,
    config,
    review: conversationReview(),
    now: Date.parse("2026-01-01T12:00:00+08:00"),
  });
  await state.updateTurn({
    conversationKey: conversationStateKey(event),
    event,
    config,
    review: conversationReview(),
    now: Date.parse("2026-01-02T12:00:00+08:00"),
  });

  const profile = state.data.profiles[ownerKey];
  assert.equal(profile.relationship.level, 0);
  assert.equal(profile.relationship.legacyLevel, undefined);
  assert.equal(profile.relationship.canonicalCloseness, undefined);
});
