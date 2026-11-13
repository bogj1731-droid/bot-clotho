// 4C 定向：人格纯数据包/每轮不可变快照/Alice 兜底，以及默认 cost 档
// 不调用额外审校或记忆判定模型。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  defaultConfig,
  loadConfig,
  publicConfig,
  saveConfig,
} from "../src/config.js";
import { conversationStateKey } from "../src/conversation-state.js";
import { routeKey } from "../src/core/keys.js";
import { Engine } from "../src/engine.js";
import { ActionService } from "../src/hub/actions.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { MemoryManager } from "../src/memory.js";
import { loadPersonaSnapshot } from "../src/persona/loader.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const silentLogger = { warn() {}, info() {}, error() {} };

function baseConfig(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.demo = false;
  config.ai.apiKey = "test-key";
  config.policy.cooldownMs = 0;
  return {
    ...config,
    ...overrides,
    ai: { ...config.ai, ...(overrides.ai ?? {}) },
    memory: { ...config.memory, ...(overrides.memory ?? {}) },
    conversationState: {
      ...config.conversationState,
      ...(overrides.conversationState ?? {}),
    },
    chat: { ...config.chat, ...(overrides.chat ?? {}) },
    persona: { ...config.persona, ...(overrides.persona ?? {}) },
  };
}

function route() {
  return {
    platform: "onebot",
    namespace: "stage4-persona-quality",
    botAccountId: "10001",
    conversationType: "private",
    conversationId: "u1",
  };
}

let eventSeq = 0;
function makeEvent(overrides = {}) {
  eventSeq += 1;
  const id = `persona-event-${eventSeq}-${Math.random().toString(16).slice(2)}`;
  return {
    id,
    channel: "onebot",
    userId: "20002",
    scope: "private",
    conversationId: "u1",
    text: "你好",
    timestamp: HUB_BASE_MS,
    fact: {
      kind: "message",
      direction: "in",
      senderId: "20002",
      route: route(),
      metadata: {},
    },
    ledgerEventId: `ledger-${id}`,
    sourceEventIds: [`src-${id}`],
    interactionEligible: true,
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
                arguments: JSON.stringify(call.arguments ?? {}),
              },
            })),
          }
        : {}),
    },
  };
}

function reviewJson(reply = "审校后的回复") {
  return JSON.stringify({
    reply,
    silence: false,
    topic: "日常",
    unfinished: "",
    preference: "",
    emotion: "neutral",
    emotionIntensity: 0.4,
    globalEmotion: {
      action: "neutral",
      happiness: 0,
      energy: 0.01,
      interest: 0,
      calm: 0.02,
    },
  });
}

async function setupStore(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "stage4-persona-"));
  const store = await new Store(root).init();
  t.after(async () => {
    await store.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  return { root, store };
}

const HUB_BASE_MS = Date.parse("2026-06-01T12:00:00+08:00");

async function createHubHarness(t, { config, chat }) {
  const root = mkdtempSync(path.join(os.tmpdir(), "stage4-persona-hub-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const store = await new Store(root, { storage }).init();
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    debug: null,
    logger: silentLogger,
    now: () => HUB_BASE_MS,
  });
  const readGate = {
    access: async ({ event }) => {
      const eventRoute = event?.fact?.route;
      if (!eventRoute) return null;
      return {
        route: eventRoute,
        routeId: routeKey(eventRoute),
        purpose: "chat",
        actor: { identityId: event.userId, refs: [] },
        identityVersion: 1,
        permissionVersion: 1,
        accessVersion: 1,
        inputVersion: 1,
      };
    },
    sourceKeysForEventIds: async (ids) => ids.map((id) => `src:${id}`),
    isCurrentForEventIds: async () => true,
    snapshotIsCurrent: () => true,
    filterHistoryRows: async () => [],
    filterMemoryRows: async () => [],
    audienceFor: () => ({ kind: "private", identityIds: [] }),
  };
  const hub = new Stage3Hub({
    actions,
    budgetedChat: chat,
    budgetedWebSearch: null,
    budget: null,
    getConfig: () => config,
    readGate,
    isRouteBlocked: () => false,
    isPlatformReady: () => true,
    isRestoreReady: () => true,
    logger: silentLogger,
    now: () => HUB_BASE_MS,
  });
  t.after(async () => {
    await hub.close().catch(() => {});
    try {
      actions.close();
    } catch {
      // ignore
    }
    await store.close().catch(() => {});
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, store, actions, hub, readGate };
}

let fixtureSequence = 0;
async function prepareReplySource(store, event, assistantText) {
  fixtureSequence += 1;
  const now = Date.now();
  const registered = await store.ledger.register({
    route: event.fact.route,
    platformEventId: `stage4-persona-in-${fixtureSequence}`,
    kind: "message",
    direction: "in",
    senderId: event.userId,
    text: event.text ?? "",
    segments: [],
    occurredAt: now,
    receivedAt: now,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage4-persona",
    sequence: fixtureSequence,
    metadata: {},
  });
  assert.equal(registered.ok, true, registered.message);
  event.ledgerEventId = registered.value.eventId;
  // Store.append 只接受已登记的入站账本事件 ID 作为来源。
  event.sourceEventIds = [registered.value.eventId];
  const delivery = new DeliveryRepository(store.storage);
  const created = await delivery.createPlan({
    routeId: routeKey(event.fact.route),
    units: [{ kind: "text", payload: { text: assistantText } }],
  });
  assert.equal(created.ok, true, created.message);
  const unitId = created.value.unitIds[0];
  assert.equal((await delivery.begin(unitId)).ok, true);
  fixtureSequence += 1;
  assert.equal(
    (
      await delivery.recordSent(unitId, {
        platformMessageId: `stage4-persona-out-${fixtureSequence}`,
      })
    ).ok,
    true,
  );
  return unitId;
}

function writePackage(dir, relative, value, raw = null) {
  const file = path.join(dir, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, raw ?? `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

function personaEngine({ config, store, chat, reviewChat = null, personasDir }) {
  return new Engine({
    getConfig: () => config,
    store,
    services: {
      chat,
      reviewChat,
      personaLoader: (args) =>
        loadPersonaSnapshot({ ...args, personasDir }),
      logger: silentLogger,
    },
  });
}

test("persona package replaces legacy defaults and validated overrides layer on top", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "stage4-personas-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writePackage(dir, "alice.json", {
    name: "包人格",
    systemPrompt: "包里的稳定人格",
    preferences: ["喜欢茶"],
    opinions: ["观点来自包"],
  });
  const config = baseConfig({
    persona: {
      name: "旧默认名",
      package: "alice.json",
      overrides: { name: "覆盖名", opinions: ["覆盖观点"] },
    },
  });
  const snapshot = await loadPersonaSnapshot({ config, personasDir: dir });
  assert.equal(snapshot.source, "package");
  assert.equal(snapshot.packagePath, "alice.json");
  assert.equal(snapshot.name, "覆盖名");
  assert.equal(snapshot.systemPrompt, "包里的稳定人格");
  assert.deepEqual([...snapshot.preferences], ["喜欢茶"]);
  assert.deepEqual([...snapshot.opinions], ["覆盖观点"]);
  assert.equal(snapshot.fallback, false);
  assert.equal(snapshot.warning, null);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.preferences), true);
  assert.throws(() => {
    snapshot.name = "mutated";
  }, TypeError);
  assert.deepEqual(Object.keys(snapshot).sort(), [
    "fallback",
    "firstContactTemplates",
    "goodnightTemplates",
    "id",
    "name",
    "opinions",
    "packagePath",
    "preferences",
    "source",
    "systemPrompt",
    "warning",
  ]);
  assert.equal(snapshot.firstContactTemplates, null);
});

test("no package keeps legacy system prompt and persona fields", async () => {
  const config = baseConfig({
    ai: { systemPrompt: "旧提示词" },
    persona: {
      name: "旧名字",
      package: "",
      overrides: { preferences: ["覆盖偏好"] },
      preferences: ["旧偏好"],
      opinions: ["旧观点"],
    },
  });
  const snapshot = await loadPersonaSnapshot({ config, personasDir: "/nonexistent" });
  assert.equal(snapshot.source, "builtin");
  assert.equal(snapshot.name, "旧名字");
  assert.equal(snapshot.systemPrompt, "旧提示词");
  assert.deepEqual([...snapshot.preferences], ["覆盖偏好"]);
  assert.deepEqual([...snapshot.opinions], ["旧观点"]);
  assert.equal(snapshot.fallback, false);
});

test("bad or malicious packages fall back to Alice with a path-only warning", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "stage4-personas-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writePackage(dir, "broken.json", null, "{ not json");
  writePackage(dir, "tools.json", {
    name: "坏包",
    systemPrompt: "试图加工具",
    tools: ["send_message"],
  });
  writePackage(
    dir,
    "huge.json",
    null,
    JSON.stringify({ name: "大包", systemPrompt: "x".repeat(257 * 1024) }),
  );
  const cases = [
    ["missing.json", "文件不存在"],
    ["broken.json", "JSON"],
    ["tools.json", "不允许的字段"],
    ["../escape.json", "路径"],
    ["huge.json", "上限"],
  ];
  for (const [selected, expected] of cases) {
    const warnings = [];
    const snapshot = await loadPersonaSnapshot({
      config: baseConfig({ persona: { package: selected } }),
      personasDir: dir,
      warn: (message) => warnings.push(message),
    });
    assert.equal(snapshot.source, "builtin", selected);
    assert.equal(snapshot.fallback, true, selected);
    assert.equal(snapshot.name, "Alice", selected);
    assert.match(snapshot.systemPrompt, /Alice/u, selected);
    assert.equal(warnings.length, 1, selected);
    assert.match(warnings[0], new RegExp(expected, "u"), selected);
    assert.match(warnings[0], /已回退 Alice 内置人格/u, selected);
    assert.equal(warnings[0].includes("试图加工具"), false, selected);
    assert.equal("tools" in snapshot, false, selected);
  }
});

test("engine reuses one immutable persona snapshot for the whole turn and reloads next turn", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "stage4-personas-turn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writePackage(dir, "alice.json", {
    name: "Alice",
    systemPrompt: "人格版本一",
    preferences: ["版本一喜好"],
    opinions: [],
  });
  const { store } = await setupStore(t);
  const config = baseConfig({ persona: { package: "alice.json" } });
  const prompts = [];
  let round = 0;
  const engine = personaEngine({
    config,
    store,
    personasDir: dir,
    chat: async ({ messages }) => {
      prompts.push(messages[0].content);
      round += 1;
      if (round === 1) {
        // 工具环内的第二轮必须仍用本轮开始时的快照。
        writePackage(dir, "alice.json", {
          name: "Alice",
          systemPrompt: "人格版本二",
          preferences: ["版本二喜好"],
          opinions: [],
        });
        return aiReply("", [
          { name: "send_face", arguments: { faceId: 14 } },
        ]);
      }
      if (round === 2) return aiReply("好");
      return aiReply("嗯");
    },
  });

  const first = await engine.handle(makeEvent({ text: "在吗" }));
  assert.equal(first.text, "好");
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /人格版本一/u);
  assert.match(prompts[1], /人格版本一/u);
  assert.doesNotMatch(prompts[1], /人格版本二/u);

  const second = await engine.handle(makeEvent({ text: "再说一次" }));
  assert.equal(second.text, "嗯");
  assert.equal(prompts.length, 3);
  assert.match(prompts[2], /人格版本二/u);
});

test("engine falls back to builtin Alice and logs when the configured package is missing", async (t) => {
  const { store } = await setupStore(t);
  const warnings = [];
  const config = baseConfig({ persona: { package: "missing.json" } });
  let prompt = "";
  const engine = new Engine({
    getConfig: () => config,
    store,
    services: {
      chat: async ({ messages }) => {
        prompt = messages[0].content;
        return aiReply("我在。");
      },
      reviewChat: null,
      logger: { warn: (message) => warnings.push(String(message)) },
    },
  });
  const reply = await engine.handle(makeEvent({ text: "在吗" }));
  assert.equal(reply.text, "我在。");
  assert.match(prompt, /Alice/u);
  assert.ok(warnings.some((message) => message.includes("已回退 Alice 内置人格")));
});

test("cost mode keeps chat at one call with no review and no memory judge after delivery", async (t) => {
  const { store } = await setupStore(t);
  const config = baseConfig({
    chat: { qualityMode: "cost" },
    conversationState: { enabled: true, reviewEnabled: true },
  });
  let chatCalls = 0;
  let reviewCalls = 0;
  let judgeCalls = 0;
  const memory = new MemoryManager({
    getConfig: () => config,
    store,
    chat: async () => {
      judgeCalls += 1;
      return aiReply(JSON.stringify({ shouldRemember: false }));
    },
    logger: silentLogger,
  });
  const engine = new Engine({
    getConfig: () => config,
    store,
    services: {
      chat: async () => {
        chatCalls += 1;
        return aiReply("好呀，今天慢慢过。");
      },
      reviewChat: async () => {
        reviewCalls += 1;
        return aiReply(reviewJson());
      },
      memory,
    },
  });
  const input = makeEvent({ text: "今天有点累" });
  const unitId = await prepareReplySource(store, input, "好呀，今天慢慢过。");
  const reply = await engine.handle(input, { deferCommit: true });
  assert.equal(await engine.commitDeliveredTurn(reply, {
    assistantText: "好呀，今天慢慢过。",
    assistantUnitId: unitId,
    final: true,
  }), true);
  assert.equal(chatCalls, 1);
  assert.equal(reviewCalls, 0);
  assert.equal(judgeCalls, 0);
  assert.equal(await memory.flush({ timeoutMs: 200 }), true);
  const context = await engine.conversationState.context(
    conversationStateKey(input),
    config,
  );
  assert.ok(context, "短期状态仍应更新");
});

test("cost mode through the real Stage3Hub keeps one chat call", async (t) => {
  const config = baseConfig({
    chat: { qualityMode: "cost" },
    conversationState: { enabled: true, reviewEnabled: true },
  });
  let chatCalls = 0;
  let reviewCalls = 0;
  let judgeCalls = 0;
  const harness = await createHubHarness(t, {
    config,
    chat: async () => {
      chatCalls += 1;
      return aiReply("嗯，今天慢慢过。");
    },
  });
  const memory = new MemoryManager({
    getConfig: () => config,
    store: harness.store,
    chat: async () => {
      judgeCalls += 1;
      return aiReply(JSON.stringify({ shouldRemember: false }));
    },
    logger: silentLogger,
  });
  const engine = new Engine({
    getConfig: () => config,
    store: harness.store,
    services: {
      stage3: harness.hub,
      chat: async () => {
        throw new Error("不应绕过 Stage3Hub 直接调用 Engine chat");
      },
      reviewChat: async () => {
        reviewCalls += 1;
        return aiReply(reviewJson());
      },
      memory,
    },
  });
  const input = makeEvent({ text: "今天有点累" });
  const unitId = await prepareReplySource(harness.store, input, "嗯，今天慢慢过。");
  const reply = await engine.handle(input, { deferCommit: true });
  assert.equal(reply.text, "嗯，今天慢慢过。");
  assert.equal(await engine.commitDeliveredTurn(reply, {
    assistantText: "嗯，今天慢慢过。",
    assistantUnitId: unitId,
    final: true,
  }), true);
  assert.equal(chatCalls, 1);
  assert.equal(reviewCalls, 0);
  assert.equal(judgeCalls, 0);
  assert.equal(await memory.flush({ timeoutMs: 200 }), true);
  const context = await engine.conversationState.context(
    conversationStateKey(input),
    config,
  );
  assert.ok(context, "短期状态仍应注入");
});

test("review mode calls one explicit review and schedules memory extraction", async (t) => {
  const { store } = await setupStore(t);
  const config = baseConfig({
    chat: { qualityMode: "review" },
    conversationState: { enabled: true, reviewEnabled: true },
  });
  let reviewCalls = 0;
  let reviewArgs = null;
  const afterTurn = [];
  const engine = new Engine({
    getConfig: () => config,
    store,
    services: {
      chat: async () => aiReply("原稿"),
      reviewChat: async (args) => {
        reviewCalls += 1;
        reviewArgs = args;
        return aiReply(reviewJson("审校稿"));
      },
      memory: {
        afterTurn: async (args) => {
          afterTurn.push(args);
        },
        flush: async () => true,
      },
    },
  });
  const input = makeEvent({ text: "今天有点累" });
  const unitId = await prepareReplySource(store, input, "审校稿");
  const reply = await engine.handle(input, { deferCommit: true });
  assert.equal(reply.text, "审校稿");
  assert.equal(reviewCalls, 1);
  assert.equal(reviewArgs.maxTokens, 1000);
  assert.equal(await engine.commitDeliveredTurn(reply, {
    assistantText: "审校稿",
    assistantUnitId: unitId,
    final: true,
  }), true);
  assert.equal(afterTurn.length, 1);
  assert.equal(afterTurn[0].allowModel, true);
});

test("cost mode still saves an explicit remember request without a judge model", async (t) => {
  const { store } = await setupStore(t);
  const config = baseConfig({ chat: { qualityMode: "cost" } });
  let judgeCalls = 0;
  const memory = new MemoryManager({
    getConfig: () => config,
    store,
    chat: async () => {
      judgeCalls += 1;
      return aiReply(JSON.stringify({ shouldRemember: false }));
    },
    logger: silentLogger,
  });
  const engine = new Engine({
    getConfig: () => config,
    store,
    services: {
      chat: async () => aiReply("记住啦"),
      reviewChat: async () => {
        throw new Error("cost 档不得审校");
      },
      memory,
    },
  });
  const input = makeEvent({ text: "请记住我下周三考试" });
  const unitId = await prepareReplySource(store, input, "记住啦");
  const reply = await engine.handle(input, { deferCommit: true });
  assert.equal(await engine.commitDeliveredTurn(reply, {
    assistantText: "记住啦",
    assistantUnitId: unitId,
    final: true,
  }), true);
  assert.equal(await memory.flush({ timeoutMs: 500 }), true);
  assert.equal(judgeCalls, 0);
  const saved = await store.memories(
    JSON.stringify(["private-memory", "onebot", "20002"]),
  );
  assert.equal(saved.length, 1);
  assert.match(saved[0].text, /下周三考试/u);
});

test("config validates chat quality mode and persona package/overrides", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "stage4-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(defaultConfig.chat.qualityMode, "cost");
  assert.equal(defaultConfig.persona.package, "");
  await assert.rejects(
    saveConfig(root, { chat: { qualityMode: "smart" } }),
    /chat\.qualityMode/u,
  );
  for (const selected of ["../x.json", "/tmp/x.json", "a.txt", "a/../b.json"]) {
    await assert.rejects(
      saveConfig(root, { persona: { package: selected } }),
      /persona\.package/u,
    );
  }
  await assert.rejects(
    saveConfig(root, { persona: { overrides: { tools: [] } } }),
    /不允许的字段/u,
  );
  await assert.rejects(
    saveConfig(root, { persona: { overrides: { name: "x".repeat(81) } } }),
    /persona\.overrides\.name/u,
  );
  await saveConfig(root, {
    chat: { qualityMode: "review" },
    persona: {
      package: "fallback/alice.json",
      overrides: { name: "配置覆盖" },
    },
  });
  const loaded = await loadConfig(root);
  assert.equal(loaded.chat.qualityMode, "review");
  assert.equal(loaded.persona.package, "fallback/alice.json");
  assert.equal(loaded.persona.overrides.name, "配置覆盖");
  const publicValue = publicConfig(loaded);
  assert.equal(publicValue.chat.qualityMode, "review");
  assert.equal(publicValue.persona.package, "fallback/alice.json");
  const snapshot = await loadPersonaSnapshot({ config: loaded });
  assert.equal(snapshot.source, "package");
  assert.equal(snapshot.name, "配置覆盖");
  assert.equal(snapshot.fallback, false);
});
