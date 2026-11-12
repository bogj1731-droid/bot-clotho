import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { LearningRepository } from "../src/learning/repository.js";
import { MemoryManager } from "../src/memory.js";
import { Store } from "../src/store.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import {
  ConversationState,
  conversationStateKey,
} from "../src/conversation-state.js";
import {
  USER_UNDERSTANDING_DEFAULTS,
  UserUnderstanding,
  understandingScopeKey,
} from "../src/user-understanding.js";

const AT = Date.parse("2026-01-01T10:00:00.000Z");
const TICK_AT = Date.parse("2026-01-02T00:30:00+08:00");
const noopLogger = {
  info() {},
  warn() {},
  error() {},
};

function config(overrides = {}) {
  const base = structuredClone(defaultConfig);
  base.demo = false;
  base.policy = { ...(base.policy ?? {}), paused: false };
  base.ai = {
    ...(base.ai ?? {}),
    baseUrl: "https://ai.invalid",
    apiKey: "learning-test-key",
    model: "fake-model",
    ...(overrides.ai ?? {}),
  };
  base.memory = {
    ...(base.memory ?? {}),
    enabled: true,
    autoExtract: true,
    minImportance: 7,
    judgeTimeoutMs: 1000,
    ...(overrides.memory ?? {}),
  };
  base.userUnderstanding = {
    ...USER_UNDERSTANDING_DEFAULTS,
    ...(base.userUnderstanding ?? {}),
    enabled: true,
    hour: 0,
    minute: 10,
    timezone: "Asia/Shanghai",
    judgeTimeoutMs: 1000,
    ...(overrides.userUnderstanding ?? {}),
  };
  base.identityLinks = overrides.identityLinks ?? {};
  return base;
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "s4d-learning-"));
  const storage = new SqliteStorage(root);
  const store = new Store(root, { storage });
  await store.init();
  const learning = new LearningRepository(storage);
  t.after(async () => {
    try {
      await store.close();
    } catch {
      // best-effort
    }
    await rm(root, { recursive: true, force: true });
  });
  return { root, storage, store, learning };
}

function memoryEvent(overrides = {}) {
  return {
    id: "event-1",
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "private-10001",
    text: "我喜欢猫",
    timestamp: AT,
    ...overrides,
  };
}

function memoryReply(text = "用户喜欢猫") {
  return {
    content: JSON.stringify({
      should_remember: true,
      type: "fact",
      importance: 9,
      content: text,
      reason: "stable preference",
    }),
  };
}

function profileReply(summary = "交流直接，表达简洁") {
  return {
    content: JSON.stringify({
      summary,
      traits: [
        { dimension: "communication", value: "direct", confidence: 0.8 },
        { dimension: "communication", value: "concise", confidence: 0.8 },
      ],
    }),
  };
}

function understandingEvent(overrides = {}) {
  return {
    id: "understand-1",
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "private-10001",
    timestamp: AT,
    ...overrides,
  };
}

test("cost 普通文本只本地登记材料，不调用模型且重启不重复", async (t) => {
  const { store, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const chat = async () => {
    calls += 1;
    return memoryReply();
  };
  const make = () =>
    new MemoryManager({
      getConfig: () => cfg,
      store,
      learning,
      chat,
      logger: noopLogger,
    });

  const first = make();
  await first.afterTurn({
    event: memoryEvent(),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: false,
  });
  assert.equal(calls, 0);
  assert.equal(learning.countInputs({ pipeline: "memory" }), 1);

  const restarted = make();
  await restarted.afterTurn({
    event: memoryEvent(),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: false,
  });
  assert.equal(calls, 0);
  assert.equal(learning.countInputs({ pipeline: "memory" }), 1);
});

test("review 模式只判断一次，处理后重启不再调用模型", async (t) => {
  const { store, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const make = () =>
    new MemoryManager({
      getConfig: () => cfg,
      store,
      learning,
      chat: async () => {
        calls += 1;
        return memoryReply();
      },
      logger: noopLogger,
    });

  const first = make();
  await first.afterTurn({
    event: memoryEvent(),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: true,
  });
  assert.equal(calls, 1);
  assert.equal((await store.memories("10001", { limit: 20 })).length, 1);
  assert.equal(
    learning.countInputs({ pipeline: "memory", status: "pending" }),
    0,
  );

  const restarted = make();
  await restarted.afterTurn({
    event: memoryEvent(),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: true,
  });
  assert.equal(calls, 1);
  assert.equal((await store.memories("10001", { limit: 20 })).length, 1);
});

test("cost 档明确记住仍本地保存且不调用模型", async (t) => {
  const { store, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const memory = new MemoryManager({
    getConfig: () => cfg,
    store,
    learning,
    chat: async () => {
      calls += 1;
      return memoryReply();
    },
    logger: noopLogger,
  });

  await memory.afterTurn({
    event: memoryEvent({ id: "remember-1", text: "记住：我不吃香菜" }),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: false,
  });

  assert.equal(calls, 0);
  const saved = await store.memories("10001", { limit: 20 });
  assert.equal(saved.length, 1);
  assert.match(saved[0].text, /不吃香菜/u);
});

test("明确纠正后旧材料被跳过，不再覆盖或补学", async (t) => {
  const { store, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const memory = new MemoryManager({
    getConfig: () => cfg,
    store,
    learning,
    chat: async () => {
      calls += 1;
      return memoryReply("用户住在南京");
    },
    logger: noopLogger,
  });
  const event = memoryEvent({ id: "correction-1", text: "我住在南京" });

  await memory.afterTurn({
    event,
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: false,
  });
  await memory.noteCorrection({
    memoryKey: "10001",
    profileScope: understandingScopeKey(event, cfg),
    reason: "forget",
  });
  await memory._drainLearning({ memoryKey: "10001", config: cfg, readGate: null });

  assert.equal(calls, 0);
  assert.equal((await store.memories("10001", { limit: 20 })).length, 0);
  assert.equal(
    learning.countInputs({ pipeline: "memory", status: "pending" }),
    0,
  );
});

test("普通 cost 送达路径仍把材料交给记忆登记（allowModel=false）", async () => {
  const cfg = config();
  const received = [];
  const engine = Object.create(Engine.prototype);
  engine.memory = {
    afterTurn: async (args) => {
      received.push(args);
    },
  };
  engine.readGate = null;
  engine.sources = null;

  engine._scheduleMemory({
    event: memoryEvent({ text: "今天下雨了" }),
    memoryKey: "10001",
    history: [],
    config: cfg,
    explicitRemembered: false,
    access: null,
    evidenceKeys: [],
    evidenceSnapshot: null,
    sourceSnapshot: null,
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(received.length, 1);
  assert.equal(received[0].allowModel, false);
});

test("画像日汇总只消费新登记材料，成功后重启不再调用模型", async (t) => {
  const { root, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const chat = async () => {
    calls += 1;
    return profileReply();
  };
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => cfg,
    learning,
    chat,
    logger: noopLogger,
    now: () => TICK_AT,
  });
  await understanding.init();
  await understanding.recordTurn({
    event: understandingEvent(),
    messages: [
      { role: "user", content: "我喜欢猫" },
      { role: "assistant", content: "记住啦。" },
    ],
    at: AT,
  });
  assert.equal(learning.countInputs({ pipeline: "profile" }), 1);

  await understanding.tick();
  assert.equal(calls, 1);
  assert.equal(
    learning.countInputs({ pipeline: "profile", status: "processed" }),
    1,
  );
  const doc = learning.getDocument("user-understanding", "root");
  assert.ok(doc?.payload?.users);
  const userKey = Object.keys(doc.payload.users)[0];
  assert.ok(doc.payload.users[userKey].days["2026-01-01"].daily);

  const restarted = new UserUnderstanding({
    root,
    getConfig: () => cfg,
    learning,
    chat,
    logger: noopLogger,
    now: () => TICK_AT,
  });
  await restarted.init();
  await restarted.tick();
  assert.equal(calls, 1);
});

test("来源撤回后待处理材料不再调用模型补学", async (t) => {
  const { store, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const memory = new MemoryManager({
    getConfig: () => cfg,
    store,
    learning,
    chat: async () => {
      calls += 1;
      return memoryReply();
    },
    logger: noopLogger,
  });

  await memory.afterTurn({
    event: memoryEvent({ id: "source-1" }),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: false,
    evidenceKeys: ["onebot:10001:source-1"],
  });
  assert.equal(learning.countInputs({ pipeline: "memory" }), 1);
  await memory.invalidateDerived({
    sourceKeys: ["onebot:10001:source-1"],
  });
  await memory._drainLearning({ memoryKey: "10001", config: cfg, readGate: null });

  assert.equal(calls, 0);
  assert.equal(
    learning.countInputs({ pipeline: "memory", status: "pending" }),
    0,
  );
});

test("画像来源撤回后待处理材料不再调用模型补学", async (t) => {
  const { root, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => cfg,
    learning,
    chat: async () => {
      calls += 1;
      return profileReply();
    },
    logger: noopLogger,
    now: () => TICK_AT,
  });
  await understanding.init();
  await understanding.recordTurn({
    event: understandingEvent(),
    messages: [{ role: "user", content: "我喜欢猫" }],
    at: AT,
    sourceSnapshot: {
      sources: [{ key: "onebot:10001:source-1", version: 1 }],
    },
  });
  assert.equal(learning.countInputs({ pipeline: "profile" }), 1);

  await understanding.invalidateDerived({
    sourceKeys: ["onebot:10001:source-1"],
  });
  assert.equal(
    learning.countInputs({ pipeline: "profile", status: "pending" }),
    0,
  );
  await understanding.tick();
  assert.equal(calls, 0);
});

test("身份权限版本变化后旧材料按原快照失效", async (t) => {
  const { store, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const access = {
    routeId: "route-1",
    identityVersion: 1,
    permissionVersion: 1,
    route: { platform: "onebot" },
  };
  const readGate = {
    access: async () => ({ ...access, identityVersion: 2 }),
    isCurrentForEventIds: async () => true,
    snapshotIsCurrent: async () => true,
  };
  const memory = new MemoryManager({
    getConfig: () => cfg,
    store,
    learning,
    readGate,
    chat: async () => {
      calls += 1;
      return memoryReply();
    },
    logger: noopLogger,
  });

  await memory.afterTurn({
    event: memoryEvent({ id: "identity-1" }),
    memoryKey: "10001",
    history: [],
    config: cfg,
    allowModel: false,
    access,
  });
  await memory._drainLearning({
    memoryKey: "10001",
    config: cfg,
    readGate,
  });

  assert.equal(calls, 0);
  assert.equal(
    learning.countInputs({ pipeline: "memory", status: "pending" }),
    0,
  );
});

test("周汇总只消费窗口内日材料，成功后重启不再调用模型", async (t) => {
  const { root, learning } = await fixture(t);
  const cfg = config();
  let now = Date.parse("2025-12-08T00:30:00+08:00");
  let calls = 0;
  const chat = async () => {
    calls += 1;
    return profileReply();
  };
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => cfg,
    learning,
    chat,
    logger: noopLogger,
    now: () => now,
  });
  await understanding.init();
  await understanding.recordTurn({
    event: understandingEvent({ id: "weekly-1" }),
    messages: [{ role: "user", content: "我喜欢猫" }],
    at: Date.parse("2025-12-01T10:00:00.000Z"),
  });
  await understanding.tick();
  assert.equal(calls, 1);

  now = Date.parse("2026-01-02T00:30:00+08:00");
  await understanding.tick();
  assert.equal(calls, 2);
  const doc = learning.getDocument("user-understanding", "root");
  const userKey = Object.keys(doc.payload.users)[0];
  assert.equal(Object.keys(doc.payload.users[userKey].windows).length, 1);

  const restarted = new UserUnderstanding({
    root,
    getConfig: () => cfg,
    learning,
    chat,
    logger: noopLogger,
    now: () => now,
  });
  await restarted.init();
  await restarted.tick();
  assert.equal(calls, 2);
});

test("画像 reset 清空旧材料后不重学，新消息仍可登记", async (t) => {
  const { root, learning } = await fixture(t);
  const cfg = config();
  let calls = 0;
  const chat = async () => {
    calls += 1;
    return profileReply();
  };
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => cfg,
    learning,
    chat,
    logger: noopLogger,
    now: () => TICK_AT,
  });
  await understanding.init();
  const event = understandingEvent({ id: "reset-1" });
  await understanding.recordTurn({
    event,
    messages: [{ role: "user", content: "我喜欢猫" }],
    at: AT,
  });
  await understanding.clearUser(event);
  await understanding.tick();
  assert.equal(calls, 0);
  assert.equal(learning.countInputs({ pipeline: "profile", status: "pending" }), 0);

  await understanding.recordTurn({
    event: understandingEvent({ id: "reset-2" }),
    messages: [{ role: "user", content: "我养了一只猫" }],
    at: AT,
  });
  await understanding.tick();
  assert.equal(calls, 1);
  assert.equal(learning.countInputs({ pipeline: "profile", status: "processed" }), 1);
});

test("无新增材料时画像 tick 不调用模型", async (t) => {
  const { root, learning } = await fixture(t);
  let calls = 0;
  const understanding = new UserUnderstanding({
    root,
    getConfig: () => config(),
    learning,
    chat: async () => {
      calls += 1;
      return profileReply();
    },
    logger: noopLogger,
    now: () => TICK_AT,
  });
  await understanding.init();
  await understanding.tick();
  assert.equal(calls, 0);
});

test("legacy JSON 幂等导入 SQLite，旧文件保持只读且二次启动不重复导入", async (t) => {
  const { root, learning } = await fixture(t);
  const dataDir = path.join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const understandingFile = path.join(dataDir, "user-understanding.json");
  const stateFile = path.join(dataDir, "conversation-state.json");
  const understandingJson =
    JSON.stringify({ version: 1, users: {} }, null, 2) + "\n";
  const stateJson =
    JSON.stringify(
      { version: 1, profiles: {}, conversations: {}, globalEmotion: null },
      null,
      2,
    ) + "\n";
  await writeFile(understandingFile, understandingJson);
  await writeFile(stateFile, stateJson);

  const cfg = config();
  const makeUnderstanding = () =>
    new UserUnderstanding({
      root,
      getConfig: () => cfg,
      learning,
      canImport: true,
      chat: async () => profileReply(),
      logger: noopLogger,
      now: () => TICK_AT,
    });
  const first = makeUnderstanding();
  await first.init();
  assert.ok(learning.getDocument("user-understanding", "root"));
  assert.equal(await readFile(understandingFile, "utf8"), understandingJson);
  const second = makeUnderstanding();
  await second.init();
  assert.ok(learning.getDocument("user-understanding", "root"));

  const state = new ConversationState({ root, learning, canImport: true });
  await state.init();
  assert.ok(learning.getDocument("conversation-state", "root"));
  assert.equal(await readFile(stateFile, "utf8"), stateJson);

  const event = {
    channel: "onebot",
    scope: "private",
    conversationId: "private-10001",
    userId: "10001",
  };
  const ok = await state.updateTurn({
    conversationKey: conversationStateKey(event),
    event,
    config: cfg,
    review: {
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
    },
    now: AT,
  });
  assert.equal(ok, true);
  const updated = learning.getDocument("conversation-state", "root");
  assert.ok(updated?.payload?.conversations?.[conversationStateKey(event)]);
  assert.equal(await readFile(stateFile, "utf8"), stateJson);
});

test("恢复治理未完成时不导入 legacy JSON", async (t) => {
  const { root, learning } = await fixture(t);
  const dataDir = path.join(root, "data");
  await mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, "user-understanding.json");
  const content = JSON.stringify({ version: 1, users: {} }, null, 2) + "\n";
  await writeFile(file, content);

  const understanding = new UserUnderstanding({
    root,
    getConfig: () => config(),
    learning,
    canImport: false,
    chat: async () => profileReply(),
    logger: noopLogger,
    now: () => TICK_AT,
  });
  await understanding.init();
  const stored = learning.getDocument("user-understanding", "root");
  assert.deepEqual(stored?.payload?.users ?? null, {});
  assert.equal(await readFile(file, "utf8"), content);
});
