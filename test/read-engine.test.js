// 阶段 2 读链的模型输入隔离定向测试：假模型捕获真实 messages，不发起网络请求。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../src/config.js";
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
  "../.harness/stage2-reads/READS/tmp/read-engine-tests",
);
await mkdir(outputRoot, { recursive: true });

const NOW = Date.parse("2026-11-08T03:00:00Z");
const PRIVATE_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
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

function makeFact(route, text, platformEventId) {
  eventSeq += 1;
  return {
    route,
    platformEventId,
    kind: "message",
    direction: "in",
    senderId: "user-1",
    text,
    segments: [],
    occurredAt: NOW,
    receivedAt: NOW,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage2-read-engine",
    sequence: eventSeq,
    metadata: {},
    ledgerEventId: null,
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

function aiReply(content) {
  return {
    content,
    reasoningContent: "",
    toolCalls: [],
    rawMessage: { role: "assistant", content },
  };
}

function configured() {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "read-chain-test-key";
  config.demo = false;
  config.policy.cooldownMs = 0;
  config.memory.enabled = true;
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
  const engine = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      readGate: gate,
      sources,
      chat: async ({ messages }) => {
        calls.push(messages);
        return aiReply("收到");
      },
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

async function accessFor(c, fact) {
  const access = await c.gate.access({ event: botEvent(fact) });
  assert.ok(access);
  return access;
}

// T03：测试记忆也必须通过 MemoryService 写入，并携带真实事件来源快照。
async function rememberConfirmed(c, access, eventId, key, content, options = {}) {
  const sourceSnapshot = await c.gate.captureSnapshot({ eventIds: [eventId] });
  const result = await c.engine.memoryService.apply(access, {
    opId: `read-engine:${eventId}:${key}`,
    key,
    memory: {
      content,
      importance: options.importance ?? 7,
      audience: options.audience,
      factState: "occurred",
    },
    evidence: sourceSnapshot.sources.map((entry) => entry.key),
    sourceSnapshot,
  });
  assert.equal(result.status, "applied", JSON.stringify(result));
  return result;
}

test("群聊实际模型输入不含私聊记忆与私聊历史", async () => {
  const c = await createCase("group-model-input");
  try {
    const privateFact = makeFact(PRIVATE_ROUTE, "私聊里的秘密地点", "msg-private-1");
    const privateEventId = await observe(c, privateFact);
    const privateAccess = await accessFor(c, privateFact);
    const groupFact = makeFact(GROUP_ROUTE, "群里问今天吃什么", "msg-group-1");
    const groupEventId = await observe(c, groupFact);
    const groupAccess = await accessFor(c, groupFact);

    const memoryKey = c.engine._memoryKey(botEvent(privateFact), configured());
    await rememberConfirmed(c, privateAccess, privateEventId, memoryKey, "私聊秘密：测试路 1 号", {
      importance: 9,
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });

    const delivery = new DeliveryRepository(c.storage);
    const privateUnit = await delivery.createPlan({
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds: [privateEventId],
      units: [{ kind: "text", payload: { text: "私聊回复正文" } }],
    });
    assert.equal(privateUnit.ok, true, privateUnit.message);
    await delivery.begin(privateUnit.value.unitIds[0]);
    await delivery.recordSent(privateUnit.value.unitIds[0], {
      platformMessageId: "out-private-1",
    });
    await c.store.append(
      "private:user-1",
      [{ role: "user" }, { role: "assistant" }],
      { sourceEventIds: [privateEventId], unitId: privateUnit.value.unitIds[0] },
    );
    assert.equal(
      (
        await c.store.history("private:user-1", {
          access: privateAccess,
          gate: c.gate,
        })
      ).length,
      2,
    );

    const groupMemoryKey = c.engine._memoryKey(botEvent(groupFact), configured());
    await rememberConfirmed(c, groupAccess, groupEventId, groupMemoryKey, "群内公开事实：今晚吃面", {
      importance: 7,
      audience: { kind: "group", routeId: GROUP_ROUTE_ID },
    });

    const result = await c.engine.handle(botEvent(groupFact), {
      deferCommit: true,
    });
    assert.ok(result.turn);
    assert.equal(c.calls.length, 1);
    const promptText = c.calls[0]
      .map((message) => message.content ?? "")
      .join("\n");
    assert.match(promptText, /群里问今天吃什么/);
    assert.match(promptText, /群内公开事实：今晚吃面/);
    assert.doesNotMatch(promptText, /私聊里的秘密地点/);
    assert.doesNotMatch(promptText, /私聊秘密：测试路 1 号/);
    assert.doesNotMatch(promptText, /私聊回复正文/);
  } finally {
    await c.close();
  }
});

test("recall 使用群 access 时不返回私聊记忆，私聊 access 可以返回", async () => {
  const c = await createCase("group-recall");
  try {
    const privateFact = makeFact(PRIVATE_ROUTE, "私聊回忆来源", "msg-private-2");
    const privateEventId = await observe(c, privateFact);
    const groupFact = makeFact(GROUP_ROUTE, "群里找回忆", "msg-group-2");
    await observe(c, groupFact);
    const privateAccess = await accessFor(c, privateFact);
    const groupAccess = await c.gate.access({ event: botEvent(groupFact) });
    assert.ok(groupAccess);

    const memoryKey = c.engine._memoryKey(botEvent(privateFact), configured());
    await rememberConfirmed(c, privateAccess, privateEventId, memoryKey, "私聊里的秘密回忆", {
      importance: 9,
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });

    const privateRecall = await c.engine._recall({
      event: botEvent(privateFact),
      memoryKey,
      conversationKey: "private:user-1",
      config: configured(),
      args: { query: "秘密回忆", source: "memory" },
      access: privateAccess,
    });
    assert.match(JSON.stringify(privateRecall), /私聊里的秘密回忆/);

    const groupRecall = await c.engine._recall({
      event: botEvent(groupFact),
      memoryKey,
      conversationKey: "group:group-1",
      config: configured(),
      args: { query: "秘密回忆", source: "memory" },
      access: groupAccess,
    });
    assert.doesNotMatch(JSON.stringify(groupRecall), /私聊里的秘密回忆/);
  } finally {
    await c.close();
  }
});
