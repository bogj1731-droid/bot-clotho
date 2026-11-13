// 4B 定向边界：生成环与工具执行器只产出有界草稿/计划，平台副作用
// 必须经真实 Stage3Hub 候选复查后执行；失败/暂停/来源失效不得伪成功。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createGenerationSession, generateReply } from "../src/chat/generate.js";
import {
  resolveTools,
  validateToolArguments,
} from "../src/chat/tools.js";
import { defaultConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { Engine } from "../src/engine.js";
import { ActionService } from "../src/hub/actions.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const BASE_MS = Date.parse("2026-06-01T04:00:00+08:00");
const silentLogger = { warn() {}, info() {}, error() {} };

function baseConfig() {
  const config = structuredClone(defaultConfig);
  config.demo = false;
  config.ai.apiKey = "test-key";
  config.policy = {
    ...config.policy,
    cooldownMs: 0,
    autoActions: true,
    paused: false,
    actionUsers: ["20002"],
  };
  config.qzone = { ...config.qzone, enabled: true, autoPublish: true };
  config.generation = { ...config.generation, maxConcurrent: 2 };
  return config;
}

function aiReply(content, toolCalls = []) {
  return {
    content,
    reasoningContent: "",
    toolCalls,
    usage: { inputTokens: 1, outputTokens: 1 },
    rawMessage: {
      role: "assistant",
      content,
      ...(toolCalls.length
        ? {
            tool_calls: toolCalls.map((call) => ({
              id: call.id,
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

function makeRoute(overrides = {}) {
  return {
    platform: "onebot",
    namespace: "stage4-generate-test",
    botAccountId: "10001",
    conversationType: "private",
    conversationId: "u1",
    ...overrides,
  };
}

let eventSeq = 0;
function makeEvent(route, { text = "你好", userId = "20002" } = {}) {
  eventSeq += 1;
  const eventId = `evt-${eventSeq}`;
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

async function createStore(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "stage4-generate-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const store = await new Store(root, { storage }).init();
  t.after(async () => {
    await store.close().catch(() => {});
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, store };
}

function makeReadGate(state) {
  return {
    access: async ({ event }) => {
      const route = event?.fact?.route;
      if (!route) return null;
      return {
        route,
        routeId: routeKey(route),
        purpose: "chat",
        actor: { identityId: event.userId, refs: [] },
        identityVersion: 1,
        permissionVersion: 1,
        accessVersion: 1,
        inputVersion: 1,
      };
    },
    sourceKeysForEventIds: async (ids) => ids.map((id) => `src:${id}`),
    isCurrentForEventIds: async () => state.stale !== true,
    snapshotIsCurrent: () => true,
    filterHistoryRows: async () => [],
    filterMemoryRows: async () => [],
    audienceFor: () => ({ kind: "private", identityIds: [] }),
  };
}

async function createHubHarness(t, options) {
  const { config, chat, onReadGate } = options;
  const root = mkdtempSync(path.join(os.tmpdir(), "stage4-hub-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const store = await new Store(root, { storage }).init();
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    debug: null,
    logger: silentLogger,
    now: () => BASE_MS,
  });
  const state = { stale: false };
  const hub = new Stage3Hub({
    actions,
    budgetedChat: chat,
    budgetedWebSearch: null,
    budget: null,
    getConfig: () => config,
    readGate: makeReadGate(state),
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
    await store.close().catch(() => {});
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  if (typeof onReadGate === "function") onReadGate(state);
  return { root, storage, store, actions, hub, state };
}

function toolMessages(messages) {
  return messages
    .filter((message) => message?.role === "tool")
    .map((message) => JSON.parse(message.content));
}

test("resolveTools 按通道与配置保留现有工具，不新增能力", () => {
  const config = baseConfig();
  const onebot = { channel: "onebot", scope: "private", text: "你好" };
  const provider = { search() {}, fetch() {} };
  const onebotNames = resolveTools({
    event: onebot,
    config,
    stickers: {},
    webSearch: provider,
  }).map((tool) => tool.function.name);
  for (const name of [
    "recall",
    "web_search",
    "web_fetch",
    "remember",
    "send_face",
    "like",
    "publish_qzone",
    "sticker_catalog",
    "send_sticker",
  ]) {
    assert.ok(onebotNames.includes(name), `onebot 应保留 ${name}`);
  }
  // 阶段 5 A5：裸 URL 图片没有可信资源边界，先不再广告。
  assert.ok(!onebotNames.includes("send_image"));

  const qqNames = resolveTools({
    event: { ...onebot, channel: "qq" },
    config,
    stickers: {},
    webSearch: provider,
  }).map((tool) => tool.function.name);
  for (const name of ["like", "publish_qzone", "send_face"]) {
    assert.ok(!qqNames.includes(name), `qq 不应有 ${name}`);
  }
  assert.ok(qqNames.includes("recall"));

  const disabled = baseConfig();
  disabled.webSearch = { ...disabled.webSearch, enabled: false };
  const noWebNames = resolveTools({
    event: onebot,
    config: disabled,
    stickers: null,
    webSearch: provider,
  }).map((tool) => tool.function.name);
  assert.ok(!noWebNames.some((name) => name.startsWith("web_")));
  assert.ok(!noWebNames.includes("sticker_catalog"));
});

test("validateToolArguments 对未知工具与非法参数给出最小错误", () => {
  assert.throws(
    () => validateToolArguments("no_such_tool", {}),
    /未知工具：no_such_tool/,
  );
  assert.throws(
    () => validateToolArguments("web_fetch", { url: "ftp://example.com" }),
    /web_fetch\.url/,
  );
  assert.deepEqual(
    validateToolArguments("like", { userId: "20002" }),
    { userId: "20002", times: 1 },
  );
});

test("generateReply 每轮请求仍受同一字符上限，工具结果被截断", async () => {
  const session = createGenerationSession({
    messages: [
      { role: "system", content: "你是 Alice。" },
      { role: "user", content: "帮我回忆一下。" },
    ],
    historySpan: { start: 0, end: 2 },
  });
  const calls = [];
  const chat = async (options) => {
    calls.push({
      messages: options.messages.map((message) => ({ ...message })),
      size: JSON.stringify({
        messages: options.messages,
        tools: options.tools,
      }).length,
    });
    if (calls.length === 1) {
      return aiReply("", [
        { id: "call-1", name: "recall", arguments: { query: "猫" } },
      ]);
    }
    return aiReply("查好了");
  };
  const runtime = {
    run: async () => ({ ok: true, text: "长".repeat(15000) }),
  };
  const result = await generateReply({
    chat,
    chatOptions: { config: { model: "test" } },
    session,
    tools: [],
    maxChars: 8000,
    maxToolCalls: 6,
    runtime,
  });
  assert.equal(result.status, "final");
  assert.equal(result.modelText, "查好了");
  assert.equal(calls.length, 2);
  assert.ok(calls[1].size <= 8000, `第二次请求超限：${calls[1].size}`);
  const tool = calls[1].messages.find((message) => message.role === "tool");
  assert.match(tool.content, /工具结果已截断/);
});

test("generateReply 必需输入超限时不调用模型", async () => {
  const session = createGenerationSession({
    messages: [{ role: "system", content: "x".repeat(9000) }],
    historySpan: { start: 0, end: 0 },
  });
  let calls = 0;
  const result = await generateReply({
    chat: async () => {
      calls += 1;
      return aiReply("不应调用");
    },
    session,
    maxChars: 8000,
    maxToolCalls: 6,
  });
  assert.equal(result.status, "context_too_long");
  assert.equal(calls, 0);
});

test("Engine 工具环把未知工具变成最小错误，不中断本轮回复", async (t) => {
  const { store } = await createStore(t);
  const config = baseConfig();
  const route = makeRoute();
  const event = makeEvent(route, { text: "随便聊聊" });
  const calls = [];
  const engine = new Engine({
    getConfig: () => config,
    store,
    services: {
      chat: async () => {
        throw new Error("不应直接调用 Engine chat");
      },
      reviewChat: null,
    },
  });
  // 无 stage3 时 Engine 直接用 services.chat；用可切换实现覆盖首个调用。
  engine.chat = async (options) => {
    calls.push(options);
    return calls.length === 1
      ? aiReply("", [
          { id: "call-1", name: "no_such_tool", arguments: {} },
        ])
      : aiReply("好的");
  };
  const reply = await engine.handle(event);
  assert.equal(reply.text, "好的");
  assert.equal(calls.length, 2);
  const [content] = toolMessages(calls[1].messages);
  assert.match(content.error, /未知工具：no_such_tool/);
});

test("Stage3 学习门关闭时 remember 不写长期记忆", async (t) => {
  const { store } = await createStore(t);
  const config = baseConfig();
  const route = makeRoute();
  const event = makeEvent(route, { text: "记住我喜欢猫" });
  const calls = [];
  const stage3 = {
    async runWork(_options, work) {
      const scope = {
        origin: { id: "fake", routeId: routeKey(route) },
        config,
        signal: null,
        context: {},
        debugToken: null,
        support: {
          level: "none",
          mode: "normal",
          allowHistory: true,
          allowTools: true,
          style: null,
          fallbackText: null,
        },
        chat: async (options) => {
          calls.push(options);
          return calls.length === 1
            ? aiReply("", [
                { id: "call-1", name: "remember", arguments: { text: "喜欢猫" } },
              ])
            : aiReply("好的");
        },
        webSearch: null,
        beforeSend: async () => {},
        beforeSideEffect: async () => {},
        beforeCommit: async () => {},
        canLearn: () => false,
      };
      return work(scope);
    },
  };
  const engine = new Engine({
    getConfig: () => config,
    store,
    services: {
      stage3,
      chat: async () => {
        throw new Error("不应直接调用 Engine chat");
      },
      reviewChat: null,
    },
  });
  const reply = await engine.handle(event);
  assert.equal(reply.text, "好的");
  const [content] = toolMessages(calls[1].messages);
  assert.match(content.error, /当前处于调试或来源已失效/);
  const memories = await store.memories(engine._memoryKey(event, config), {
    limit: 10,
  });
  assert.equal(memories.length, 0);
});

test("like 经真实 Stage3Hub 计划执行一次，真实回执后才算成功", async (t) => {
  const route = makeRoute();
  const event = makeEvent(route, { text: "帮我点个赞" });
  const config = baseConfig();
  const likeCalls = [];
  let harness;
  const engineChat = [];
  const chat = async (options) => {
    engineChat.push(options);
    return engineChat.length === 1
      ? aiReply("", [
          {
            id: "call-1",
            name: "like",
            arguments: { userId: "20002", times: 1 },
          },
        ])
      : aiReply("好，点了。");
  };
  harness = await createHubHarness(t, { config, chat });
  const engine = new Engine({
    getConfig: () => config,
    store: harness.store,
    services: {
      stage3: harness.hub,
      like: async (userId, times) => {
        likeCalls.push([userId, times]);
        return { ok: true };
      },
      chat: async () => {
        throw new Error("不应绕过 Hub 直接调用 Engine chat");
      },
      reviewChat: null,
    },
  });
  const reply = await engine.handle(event);
  assert.equal(reply.text, "好，点了。");
  assert.equal(reply.actionExecuted, true);
  assert.deepEqual(likeCalls, [["20002", 1]]);
  assert.equal(engineChat.length, 2);
  const listed = await harness.actions.list({ status: "completed" });
  assert.equal(listed.ok, true);
  assert.equal(listed.value.candidates.length, 1);
});

test("暂停后旧 like 计划不执行，也不伪成功", async (t) => {
  const route = makeRoute();
  const event = makeEvent(route, { text: "帮我点个赞" });
  const config = baseConfig();
  const likeCalls = [];
  const engineChat = [];
  const chat = async (options) => {
    engineChat.push(options);
    if (engineChat.length === 1) {
      config.policy.paused = true;
      return aiReply("", [
        {
          id: "call-1",
          name: "like",
          arguments: { userId: "20002", times: 1 },
        },
      ]);
    }
    return aiReply("先不点了。");
  };
  const harness = await createHubHarness(t, { config, chat });
  const engine = new Engine({
    getConfig: () => config,
    store: harness.store,
    services: {
      stage3: harness.hub,
      like: async (userId, times) => {
        likeCalls.push([userId, times]);
        return { ok: true };
      },
      chat: async () => {
        throw new Error("不应绕过 Hub 直接调用 Engine chat");
      },
      reviewChat: null,
    },
  });
  const reply = await engine.handle(event);
  assert.equal(reply.text, "先不点了。");
  assert.equal(likeCalls.length, 0);
  const [content] = toolMessages(engineChat[1].messages);
  assert.match(content.error, /自动操作已暂停/);
});

test("来源失效时 Hub 复查拒绝旧 like 计划", async (t) => {
  const route = makeRoute();
  const event = makeEvent(route, { text: "帮我点个赞" });
  const config = baseConfig();
  const likeCalls = [];
  const engineChat = [];
  const chat = async (options) => {
    engineChat.push(options);
    if (engineChat.length === 1) {
      harness.state.stale = true;
      return aiReply("", [
        {
          id: "call-1",
          name: "like",
          arguments: { userId: "20002", times: 1 },
        },
      ]);
    }
    return aiReply("没点上。");
  };
  const harness = await createHubHarness(t, { config, chat });
  const engine = new Engine({
    getConfig: () => config,
    store: harness.store,
    services: {
      stage3: harness.hub,
      like: async (userId, times) => {
        likeCalls.push([userId, times]);
        return { ok: true };
      },
      chat: async () => {
        throw new Error("不应绕过 Hub 直接调用 Engine chat");
      },
      reviewChat: null,
    },
  });
  const reply = await engine.handle(event);
  assert.equal(reply.text, "没点上。");
  assert.equal(likeCalls.length, 0);
  const [content] = toolMessages(engineChat[1].messages);
  assert.match(content.error, /来源已失效/);
});

test("publish_qzone 未返回 sent 时不伪成功且不重试", async (t) => {
  const route = makeRoute();
  const event = makeEvent(route, { text: "发个空间动态" });
  const config = baseConfig();
  const publishCalls = [];
  const engineChat = [];
  const chat = async (options) => {
    engineChat.push(options);
    return engineChat.length === 1
      ? aiReply("", [
          {
            id: "call-1",
            name: "publish_qzone",
            arguments: { text: "今天天气不错" },
          },
        ])
      : aiReply("没发出去。");
  };
  const harness = await createHubHarness(t, { config, chat });
  const engine = new Engine({
    getConfig: () => config,
    store: harness.store,
    services: {
      stage3: harness.hub,
      publishQzone: async (text, options) => {
        publishCalls.push([text, options]);
        return { status: "unknown", reason: "timeout" };
      },
      chat: async () => {
        throw new Error("不应绕过 Hub 直接调用 Engine chat");
      },
      reviewChat: null,
    },
  });
  const reply = await engine.handle(event);
  assert.equal(reply.text, "没发出去。");
  assert.equal(reply.actionExecuted, true);
  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0][0], "今天天气不错");
  assert.deepEqual(publishCalls[0][1].sourceKeys, []);
  const [content] = toolMessages(engineChat[1].messages);
  assert.match(content.error, /QQ 空间发布未成功（unknown）/);
});
