// 阶段 4A 定向测试：真实 Store + ReadGate + Engine 链，假模型只捕获 messages/tools。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig, saveConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { Engine } from "../src/engine.js";
import { GovernanceHub } from "../src/hub/governance.js";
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
  "../.harness/stage4-implementation/S4A/tmp/stage4-context-tests",
);
await mkdir(outputRoot, { recursive: true });

const NOW = Date.parse("2026-11-12T16:00:00Z");
const PRIVATE_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "stage4-context",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
});
const GROUP_ROUTE = Object.freeze({
  ...PRIVATE_ROUTE,
  conversationType: "group",
  conversationId: "group-1",
});
const PRIVATE_ROUTE_ID = routeKey(PRIVATE_ROUTE);
const GROUP_ROUTE_ID = routeKey(GROUP_ROUTE);

let caseSeq = 0;
let eventSeq = 0;

function countRequestChars(messages, tools) {
  return JSON.stringify({ messages, tools }).length;
}

function makeFact(route, text, platformEventId, overrides = {}) {
  eventSeq += 1;
  return {
    route,
    platformEventId,
    kind: "message",
    direction: "in",
    senderId: "user-1",
    text,
    segments: [],
    occurredAt: NOW + eventSeq,
    receivedAt: NOW + eventSeq,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage4-context",
    sequence: eventSeq,
    metadata: {},
    ledgerEventId: null,
    ...overrides,
  };
}

function botEvent(fact, overrides = {}) {
  const group = fact.route.conversationType === "group";
  return {
    id: fact.ledgerEventId,
    channel: "onebot",
    userId: fact.senderId,
    scope: group ? "group" : "private",
    groupId: group ? fact.route.conversationId : undefined,
    conversationId: fact.route.conversationId,
    text: fact.text,
    attachments: [],
    timestamp: NOW,
    fact,
    ledgerEventId: fact.ledgerEventId,
    sourceEventIds: [fact.ledgerEventId],
    ...overrides,
  };
}

function aiReply(content, toolCalls = []) {
  return {
    content,
    reasoningContent: "",
    toolCalls,
    rawMessage: {
      role: "assistant",
      content,
      ...(toolCalls.length
        ? {
            tool_calls: toolCalls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          }
        : {}),
    },
  };
}

function configured(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "stage4-context-test-key";
  config.demo = false;
  config.policy.cooldownMs = 0;
  config.memory.enabled = true;
  if (overrides.historyMessages !== undefined) {
    config.ai.historyMessages = overrides.historyMessages;
  }
  if (overrides.contextMaxChars !== undefined) {
    config.ai.contextMaxChars = overrides.contextMaxChars;
  }
  return config;
}

async function createCase(label, { overrides = {}, chat, webSearch } = {}) {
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
    now: () => NOW,
  });
  await sources.init();
  const lists = new ListService(storage, { now: () => NOW });
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    logger: { warn() {}, error() {} },
    now: () => NOW,
  });
  await hub.init();
  const gate = new ReadGate({ hub, storage });
  const calls = [];
  const chatFn = async ({ messages, tools }) => {
    calls.push({
      messages: messages.map((message) => ({ ...message })),
      tools,
      size: countRequestChars(messages, tools),
    });
    return chat({ messages, tools, calls });
  };
  const engine = new Engine({
    getConfig: async () => configured(overrides),
    store,
    services: {
      readGate: gate,
      sources,
      chat: chatFn,
      ...(webSearch ? { webSearch } : {}),
    },
  });
  return {
    dir,
    storage,
    store,
    sources,
    hub,
    gate,
    engine,
    calls,
    async close() {
      await store.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function observe(c, fact) {
  const registered = await c.store.ledger.register(fact);
  assert.equal(registered.ok, true, registered.message);
  fact.ledgerEventId = registered.value.eventId;
  const observed = await c.hub.observeInbound({
    fact,
    eventId: fact.ledgerEventId,
  });
  assert.equal(observed.ok, true, observed.message);
  return fact.ledgerEventId;
}

async function appendUserHistory(c, route, count, textLength) {
  for (let index = 0; index < count; index += 1) {
    const text = `历史${index} ${"史".repeat(textLength)}`;
    const fact = makeFact(route, text, `history-${caseSeq}-${index}`);
    await observe(c, fact);
    await c.store.append(routeKey(route), [
      { role: "user", content: text, sourceEventIds: [fact.ledgerEventId] },
    ]);
  }
}

async function createSentUnit(c, routeId, text) {
  const delivery = new DeliveryRepository(c.storage);
  const created = await delivery.createPlan({
    routeId,
    units: [{ kind: "text", payload: { text } }],
  });
  assert.equal(created.ok, true, created.message);
  const unitId = created.value.unitIds[0];
  assert.equal((await delivery.begin(unitId)).ok, true);
  assert.equal(
    (
      await delivery.recordSent(unitId, {
        platformMessageId: `stage4-out-${caseSeq}-${eventSeq}`,
      })
    ).ok,
    true,
  );
  return unitId;
}

function lastUserContent(call) {
  return call.messages.at(-1)?.content ?? "";
}

test("真实 Engine+Hub+Store 链消费授权上下文并返回 refs", async (t) => {
  const c = await createCase("real-chain", {
    chat: async () => aiReply("收到"),
  });
  t.after(() => c.close());
  const fact = makeFact(PRIVATE_ROUTE, "你好，测试一下", "evt-real-1");
  await observe(c, fact);
  const eventKeys = (
    await c.gate.captureSnapshot({ eventIds: [fact.ledgerEventId] })
  ).keys;
  const reply = await c.engine.handle(botEvent(fact));

  assert.equal(c.calls.length, 1);
  assert.ok(c.calls[0].size <= 32000);
  assert.match(lastUserContent(c.calls[0]), /【用户消息】/);
  assert.match(lastUserContent(c.calls[0]), /你好，测试一下/);
  assert.ok(reply.contextRefs);
  assert.equal(reply.contextRefs.routeId, PRIVATE_ROUTE_ID);
  assert.equal(reply.contextRefs.accessPurpose, "chat");
  assert.ok(Number.isInteger(reply.contextRefs.identityVersion));
  assert.ok(Number.isInteger(reply.contextRefs.permissionVersion));
  assert.ok(reply.contextRefs.sourceSnapshot?.keys?.length > 0);
  assert.ok(eventKeys.every((key) => reply.contextRefs.sourceSnapshot.keys.includes(key)));
  assert.equal(reply.turn.contextRefs, reply.contextRefs);
  assert.equal(reply.contextRefs.tooLong, false);
});

test("historyMessages=0 时大量授权历史仍受字符上限约束", async (t) => {
  const c = await createCase("history-zero", {
    overrides: { historyMessages: 0, contextMaxChars: 8000 },
    chat: async () => aiReply("收到"),
  });
  t.after(() => c.close());
  await appendUserHistory(c, PRIVATE_ROUTE, 14, 1200);
  const fact = makeFact(PRIVATE_ROUTE, "当前问题", "evt-zero-1");
  await observe(c, fact);
  const reply = await c.engine.handle(botEvent(fact));

  assert.equal(c.calls.length, 1);
  assert.ok(c.calls[0].size <= 8000, `请求 ${c.calls[0].size} 超过 8000`);
  assert.match(lastUserContent(c.calls[0]), /当前问题/);
  assert.equal(reply.contextRefs.historyMessages, 0);
  assert.equal(reply.contextRefs.contextMaxChars, 8000);
  assert.ok(reply.contextRefs.historyCount > 0);
  assert.ok(reply.contextRefs.historyCount < 14);
  assert.ok(reply.contextRefs.requestChars <= 8000);
});

test("群合并批次按源事件保留不同发言人、replyTo 与源ID", async (t) => {
  const c = await createCase("group-batch", {
    chat: async () => aiReply("收到"),
  });
  t.after(() => c.close());
  const first = makeFact(GROUP_ROUTE, "第一条", "evt-group-1", {
    senderId: "user-1",
  });
  const second = makeFact(GROUP_ROUTE, "第二条", "evt-group-2", {
    senderId: "user-2",
    replyToKey: "evt-group-1",
  });
  await observe(c, first);
  await observe(c, second);
  const merged = botEvent(second, {
    id: second.ledgerEventId,
    ledgerEventId: second.ledgerEventId,
    text: "第一条\n第二条",
    sourceEventIds: [first.ledgerEventId, second.ledgerEventId],
  });
  const reply = await c.engine.handle(merged);

  assert.equal(c.calls.length, 1);
  const content = lastUserContent(c.calls[0]);
  assert.match(content, /发言人 user-1/);
  assert.match(content, /发言人 user-2/);
  assert.match(content, /（回复 evt-group-1）/);
  assert.ok(content.includes(`来源事件 ${first.ledgerEventId}`));
  assert.ok(content.includes(`来源事件 ${second.ledgerEventId}`));
  assert.equal(reply.contextRefs.routeId, GROUP_ROUTE_ID);
});

test("工具结果增长后每次 chat 请求仍受同一字符上限", async (t) => {
  const webSearch = {
    async search() {
      return {
        found: true,
        results: Array.from({ length: 5 }, (_, index) => ({
          title: `结果${index}`,
          url: "https://example.com/result",
          content: "长".repeat(3000),
        })),
      };
    },
    async fetch() {
      return { found: false };
    },
  };
  const c = await createCase("tool-loop", {
    overrides: { historyMessages: 0, contextMaxChars: 8000 },
    webSearch,
    chat: async ({ calls }) =>
      calls.length === 1
        ? aiReply("", [
            {
              id: "call-1",
              name: "web_search",
              arguments: { query: "测试", count: 5 },
            },
          ])
        : aiReply("查好了"),
  });
  t.after(() => c.close());
  await appendUserHistory(c, PRIVATE_ROUTE, 8, 1200);
  const fact = makeFact(PRIVATE_ROUTE, "帮我查一下", "evt-tool-1");
  await observe(c, fact);
  const reply = await c.engine.handle(botEvent(fact));

  assert.equal(c.calls.length, 2);
  assert.ok(c.calls[0].size <= 8000);
  assert.ok(c.calls[1].size <= 8000, `第二轮请求 ${c.calls[1].size} 超过 8000`);
  const toolMessage = c.calls[1].messages.find((message) => message.role === "tool");
  assert.ok(toolMessage);
  assert.match(toolMessage.content, /工具结果已截断/);
  assert.equal(reply.text, "查好了");
  assert.ok(reply.contextRefs.toolRounds >= 1);
});

test("必需输入超限时不调用模型且不改原来源账本", async (t) => {
  const c = await createCase("too-long", {
    overrides: { contextMaxChars: 8000 },
    chat: async () => aiReply("不应该被调用"),
  });
  t.after(() => c.close());
  const huge = "超".repeat(9000);
  const fact = makeFact(PRIVATE_ROUTE, huge, "evt-too-long-1");
  await observe(c, fact);
  const reply = await c.engine.handle(botEvent(fact));

  assert.equal(c.calls.length, 0);
  assert.equal(reply.suppressed, true);
  assert.equal(reply.reason, "context_too_long");
  assert.equal(reply.turn, undefined);
  assert.equal(reply.contextRefs.tooLong, true);
  const stored = await c.store.ledger.get(fact.ledgerEventId, {
    routeIds: [PRIVATE_ROUTE_ID],
  });
  assert.equal(stored.ok, true);
  assert.equal(stored.value.text, huge);
  const history = await c.store.history(PRIVATE_ROUTE_ID, {
    access: null,
    gate: null,
  });
  assert.equal(history.length, 0);
});

test("来源撤销后旧上下文不能提交 assistant 历史", async (t) => {
  const c = await createCase("stale-commit", {
    chat: async () => aiReply("旧的回复"),
  });
  t.after(() => c.close());
  const fact = makeFact(PRIVATE_ROUTE, "提交前会被撤销", "evt-stale-1");
  await observe(c, fact);
  const reply = await c.engine.handle(botEvent(fact));
  const unitId = await createSentUnit(c, PRIVATE_ROUTE_ID, reply.text);
  const eventSnapshot = await c.gate.captureSnapshot({
    eventIds: [fact.ledgerEventId],
  });
  const invalidated = await c.sources.invalidate({
    operationId: "stage4-context-revoke-1",
    kind: "revoke",
    sourceKeys: eventSnapshot.keys,
  });
  assert.equal(invalidated.ok, true, invalidated.message);

  const committed = await c.engine.commitTurn(reply, { assistantUnitId: unitId });
  assert.equal(committed, true);
  assert.equal(reply.turn.stale, true);
  const history = await c.store.history(PRIVATE_ROUTE_ID, {
    access: null,
    gate: null,
  });
  assert.ok(!history.some((message) => message.role === "assistant"));
});

test("ai.contextMaxChars 默认 32000 并限制在 8000..128000", async (t) => {
  const root = await mkdtemp(path.join(outputRoot, "config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const defaults = await saveConfig(root, {});
  assert.equal(defaultConfig.ai.contextMaxChars, 32000);
  assert.equal(defaults.ai.contextMaxChars, 32000);
  await assert.rejects(
    () => saveConfig(root, { ai: { contextMaxChars: 7999 } }),
    /contextMaxChars 必须是 8000..128000 的整数/,
  );
  await assert.rejects(
    () => saveConfig(root, { ai: { contextMaxChars: 128001 } }),
    /contextMaxChars 必须是 8000..128000 的整数/,
  );
  await assert.rejects(
    () => saveConfig(root, { ai: { contextMaxChars: 32000.5 } }),
    /contextMaxChars 必须是 8000..128000 的整数/,
  );
  const updated = await saveConfig(root, { ai: { contextMaxChars: 8000 } });
  assert.equal(updated.ai.contextMaxChars, 8000);
});
