// S5B：真实 Engine/SQLite/Hub → 唯一 gateway → 逐单元真实回执与历史提交。
// 发送器是假平台（不触网），但 Engine、ReadGate、GovernanceHub、SQLite 账本
// 与 createReplyFlow 都是真实实现。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../src/config.js";
import { conversationKeyFor, deliveryKeyFor } from "../src/core/conversation.js";
import { routeKey } from "../src/core/keys.js";
import { Engine } from "../src/engine.js";
import {
  ConversationDeliveryQueue,
  deliveryCapabilities,
  deliverExpressionPlan,
} from "../src/compat/delivery.js";
import { buildExpressionPlan } from "../src/gateway/expression-plan.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IdentityService } from "../src/identity/service.js";
import { createReplyFlow } from "../src/index.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage5-implementation/S5B/tmp/gateway-delivery-tests",
);
await mkdir(outputRoot, { recursive: true });

const NOW = Date.parse("2026-11-13T04:00:00Z");
const PRIVATE_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-s5b",
  conversationType: "private",
  conversationId: "user-s5b",
});
const PRIVATE_ROUTE_ID = routeKey(PRIVATE_ROUTE);
const IMAGE_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";

const quietLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

let caseSeq = 0;
let eventSeq = 0;

function makeFact(text, platformEventId) {
  eventSeq += 1;
  return {
    route: PRIVATE_ROUTE,
    platformEventId,
    kind: "message",
    direction: "in",
    senderId: PRIVATE_ROUTE.conversationId,
    text,
    segments: [],
    occurredAt: NOW,
    receivedAt: NOW,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage5-gateway",
    sequence: eventSeq,
    metadata: {},
    ledgerEventId: null,
  };
}

function botEvent(fact) {
  return {
    id: fact.ledgerEventId,
    channel: "onebot",
    userId: PRIVATE_ROUTE.conversationId,
    scope: "private",
    conversationId: PRIVATE_ROUTE.conversationId,
    text: fact.text,
    attachments: [],
    timestamp: NOW,
    fact,
    ledgerEventId: fact.ledgerEventId,
    sourceEventIds: [fact.ledgerEventId],
  };
}

function configured() {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "stage5-gateway-test-key";
  config.demo = false;
  config.policy.cooldownMs = 0;
  config.memory.enabled = false;
  config.conversationState.enabled = false;
  config.userUnderstanding.enabled = false;
  config.replyDelay = {
    ...config.replyDelay,
    enabled: false,
  };
  return config;
}

function envelope(texts) {
  return `[[alice-units]]\n${JSON.stringify({
    units: texts.map((text) => ({ type: "text", text })),
  })}`;
}

async function createCase(label, replyContent) {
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
    logger: quietLogger,
    now: () => NOW,
  });
  await hub.init();
  const gate = new ReadGate({ hub, storage });
  // canDeliver 需要真实运行门对象；ReadGate 只负责读权限，不能冒充。
  const runtimeGate = {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
  };
  const logged = [];
  const caseLogger = {
    ...quietLogger,
    error: (...args) => logged.push(args.map((item) => String(item)).join(" ")),
    warn: (...args) => logged.push(args.map((item) => String(item)).join(" ")),
  };
  const stats = { chatCalls: 0, replies: [] };
  const engine = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      readGate: gate,
      sources,
      chat: async ({ messages }) => {
        stats.chatCalls += 1;
        stats.replies.push(messages);
        return {
          content: replyContent,
          reasoningContent: "",
          toolCalls: [],
          rawMessage: { role: "assistant", content: replyContent },
        };
      },
    },
  });
  return {
    dir,
    storage,
    store,
    identity,
    sources,
    hub,
    gate,
    runtimeGate,
    engine,
    stats,
    logged,
    logger: caseLogger,
    config: configured(),
    async close() {
      await store.close().catch(() => {});
      await storage.close().catch(() => {});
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

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (await predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`等待超时：${label}`);
}

function flowFor(c, { engine = c.engine, activity = null } = {}) {
  return createReplyFlow({
    getConfig: () => c.config,
    engine,
    delivery: new ConversationDeliveryQueue({ sleep: async () => {} }),
    typing: { start: () => () => {} },
    activity: activity ?? {
      noteBot: async () => {},
      clear: async () => {},
    },
    journal: new DeliveryRepository(c.storage),
    governance: { hub: c.hub, gate: c.runtimeGate },
    readGate: c.gate,
    logger: c.logger ?? quietLogger,
    isTakeover: async () => false,
  });
}

function unitsForPlan(storage) {
  return storage.main
    .prepare(
      `SELECT u.id, u.ordinal, u.kind, u.payload_json, u.status,
              u.platform_message_id, p.id AS plan_id
         FROM delivery_units u
         JOIN delivery_plans p ON p.id = u.plan_id
        ORDER BY p.rowid DESC, u.ordinal ASC`,
    )
    .all();
}

test("真实 Engine 的三个语义单元按顺序经 gateway 发送并逐条落账", async () => {
  const texts = ["第一段正文。", "第二段正文。", "第三段正文。"];
  const c = await createCase("three-units", envelope(texts));
  try {
    const fact = makeFact("请完整说三段", "s5b-three-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sent = [];
    const adapter = {
      async send(_event, reply) {
        sent.push({
          text: reply.text,
          faces: [...(reply.faces ?? [])],
          images: [...(reply.images ?? [])],
          expressionUnit: reply.expressionUnit ?? null,
        });
        return { message_id: `platform-${sent.length}` };
      },
      async setInputStatus() {},
    };
    const flow = flowFor(c);
    const outcome = await flow.processEvent(adapter, event, {
      deferCommit: true,
    });

    assert.equal(
      outcome.status,
      "sent",
      `unexpected failure: ${c.logged.join("\n")}`,
    );
    assert.equal(c.stats.chatCalls, 1, "发送/格式化不能新增模型调用");
    assert.deepEqual(
      sent.map((item) => item.text),
      texts,
    );
    assert.deepEqual(
      sent.map((item) => item.expressionUnit?.ordinal),
      [0, 1, 2],
    );
    assert.ok(
      sent.every((item) => item.expressionUnit?.planId),
      "每个实际发送都要带可信计划/单元引用",
    );

    const units = unitsForPlan(c.storage);
    assert.equal(units.length, 3);
    assert.deepEqual(
      units.map((unit) => unit.kind),
      ["text", "text", "text"],
    );
    assert.deepEqual(
      units.map((unit) => JSON.parse(unit.payload_json).text),
      texts,
    );
    assert.deepEqual(
      units.map((unit) => unit.status),
      ["sent", "sent", "sent"],
    );
    assert.deepEqual(
      units.map((unit) => unit.platform_message_id),
      ["platform-1", "platform-2", "platform-3"],
    );

    const access = await c.gate.access({ event });
    const history = await c.store.history(conversationKeyFor(event), {
      access,
      gate: c.gate,
    });
    assert.deepEqual(
      history.map((message) => message.role),
      ["user", "assistant", "assistant", "assistant"],
    );
    assert.deepEqual(
      history
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
      texts,
    );
    assert.deepEqual(
      history
        .filter((message) => message.role === "assistant")
        .map((message) => message.__unitId),
      units.map((unit) => unit.id),
    );
  } finally {
    await c.close();
  }
});

test("第一段已发送后剩余单元失败为 unknown 时历史只写已确认部分", async () => {
  const texts = ["已经发出的一句。", "没有确认的一句。"];
  const c = await createCase("unknown-second", envelope(texts));
  try {
    const fact = makeFact("先发一句再发一句", "s5b-unknown-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sent = [];
    const adapter = {
      async send(_event, reply) {
        sent.push(reply.text);
        if (sent.length === 1) return { message_id: "platform-first" };
        throw Object.assign(new Error("adapter timeout"), {
          code: "ETIMEDOUT",
        });
      },
      async setInputStatus() {},
    };
    const flow = flowFor(c);
    const outcome = await flow.processEvent(adapter, event, {
      deferCommit: true,
    });

    assert.equal(
      outcome.status,
      "unknown",
      `unexpected failure: ${c.logged.join("\n")}`,
    );
    assert.equal(outcome.failureKind, "unknown");
    assert.deepEqual(sent, texts, "unknown 不能被盲目重试");

    const units = unitsForPlan(c.storage);
    assert.deepEqual(
      units.map((unit) => unit.status),
      ["sent", "unknown"],
    );
    assert.equal(
      c.storage.main
        .prepare("SELECT COUNT(*) AS n FROM delivery_attempts")
        .get().n,
      2,
      "每个单元最多一次真实发送尝试",
    );

    const access = await c.gate.access({ event });
    const history = await c.store.history(conversationKeyFor(event), {
      access,
      gate: c.gate,
    });
    assert.deepEqual(
      history.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.equal(
      history[1].content,
      texts[0],
      "未知结果不能把未确认文本写进 assistant 历史",
    );
  } finally {
    await c.close();
  }
});

test("发送在途时取消：等待真实回执后才结束，sent 事实与历史保留", async () => {
  const texts = ["在途的第一段。", "尚未开始的第二段。"];
  const c = await createCase("inflight-cancel", envelope(texts));
  try {
    const fact = makeFact("慢慢说两句", "s5b-inflight-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const controller = new AbortController();
    let release = null;
    const sendStarted = [];
    const adapter = {
      send(_event, reply) {
        sendStarted.push(reply.text);
        if (sendStarted.length > 1) {
          return Promise.resolve({ message_id: "platform-second" });
        }
        return new Promise((resolve) => {
          release = () => resolve({ message_id: "platform-late" });
        });
      },
      async setInputStatus() {},
    };
    const flow = flowFor(c);
    let settled = false;
    const processing = flow
      .processEvent(adapter, event, {
        deferCommit: true,
        signal: controller.signal,
      })
      .finally(() => {
        settled = true;
      });

    await waitFor(
      () => sendStarted.length === 1 || c.logged.length > 0,
      "第一段进入真实发送",
    );
    assert.equal(
      sendStarted.length,
      1,
      `unexpected failure: ${c.logged.join("\n")}`,
    );
    controller.abort();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "平台调用未 settle 前不能结束父作用域");
    assert.deepEqual(sendStarted, [texts[0]], "在途取消不能补发后续单元");

    release();
    const outcome = await processing;
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.reason, "cancelled");
    assert.equal(outcome.sentSegments.length, 1);

    const units = unitsForPlan(c.storage);
    assert.deepEqual(
      units.map((unit) => unit.status),
      ["sent", "cancelled"],
    );
    assert.equal(units[0].platform_message_id, "platform-late");

    const access = await c.gate.access({ event });
    const history = await c.store.history(conversationKeyFor(event), {
      access,
      gate: c.gate,
    });
    assert.deepEqual(
      history.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.equal(history[1].content, texts[0]);
  } finally {
    await c.close();
  }
});

test("第一段后权限失效：下一私有资源单元不发且剩余单元取消", async () => {
  const c = await createCase("acl-resource", envelope(["先发普通文字。"]));
  try {
    const fact = makeFact("发一句话再发表情", "s5b-acl-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const access = await c.gate.access({ event });
    assert.ok(access);
    const plan = buildExpressionPlan({
      text: "先发普通文字。",
      media: [
        {
          dataUrl: IMAGE_DATA_URL,
          resource: {
            kind: "sticker",
            id: "sticker-s5b",
            visibility: "route",
            routeId: PRIVATE_ROUTE_ID,
            sourceKeys: [],
          },
        },
      ],
      conversationKey: conversationKeyFor(event),
      route: PRIVATE_ROUTE,
      access,
      sourceEventIds: [fact.ledgerEventId],
    });
    assert.deepEqual(
      plan.units.map((unit) => unit.kind),
      ["text", "image"],
    );

    const sent = [];
    const outcome = await deliverExpressionPlan({
      queue: new ConversationDeliveryQueue({ sleep: async () => {} }),
      key: conversationKeyFor(event),
      event,
      reply: { text: "" },
      plan,
      capabilities: deliveryCapabilities("onebot"),
      delayMs: 0,
      journal: new DeliveryRepository(c.storage),
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds: [fact.ledgerEventId],
      inputVersion: 0,
      accessVersion: access.permissionVersion ?? 0,
      send: async (_target, reply) => {
        sent.push({ text: reply.text, images: reply.images });
        return { message_id: `platform-${sent.length}` };
      },
      isAllowed: () => true,
      // 第一段发送后来源/资源权限失效。
      verifyAllowed: async (index) => index === 0,
      beforeFirstSend: async () => {},
    });

    assert.equal(outcome.status, "partial");
    assert.equal(outcome.reason, "stale_access");
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].images, []);

    const units = unitsForPlan(c.storage);
    assert.deepEqual(
      units.map((unit) => unit.kind),
      ["text", "image"],
    );
    assert.deepEqual(
      units.map((unit) => unit.status),
      ["sent", "cancelled"],
    );
  } finally {
    await c.close();
  }
});

test("合法无计划旧回复仍走兼容文本计划，不泄漏结构信封", async () => {
  const c = await createCase("legacy-plain", envelope(["不会被使用"]));
  try {
    const fact = makeFact("旧格式回复", "s5b-legacy-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sent = [];
    const flow = flowFor(c, {
      engine: {
        handle: async () => {
          throw new Error("legacy delivery must not call engine.handle");
        },
        beforeDelivery: async () => true,
      },
    });
    const outcome = await flow.deliverReply(
      {
        async send(_event, reply) {
          sent.push(reply.text);
          return { message_id: "platform-legacy" };
        },
      },
      event,
      { text: "旧的纯文本最终回复。", faces: [], images: [] },
      { segmentation: false },
    );
    assert.equal(outcome.status, "sent");
    assert.deepEqual(sent, ["旧的纯文本最终回复。"]);
    const units = unitsForPlan(c.storage);
    assert.deepEqual(
      units.map((unit) => unit.kind),
      ["text"],
    );
    assert.deepEqual(
      units.map((unit) => JSON.parse(unit.payload_json).text),
      ["旧的纯文本最终回复。"],
    );
    assert.equal(units[0].status, "sent");
  } finally {
    await c.close();
  }
});

test("ChatExit 表情经兼容计划按图片单元发送并清理活动计时", async () => {
  const c = await createCase("chat-exit", envelope(["不会被使用"]));
  try {
    const fact = makeFact("拜拜，去睡了", "s5b-exit-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sent = [];
    const cleared = [];
    const flow = flowFor(c, {
      engine: {
        handle: async () => {
          throw new Error("chat-exit delivery must not call engine.handle");
        },
        beforeDelivery: async () => true,
      },
      activity: {
        noteBot: async () => {},
        clear: async () => {
          cleared.push(1);
        },
      },
    });
    const outcome = await flow.deliverReply(
      {
        async send(_event, reply) {
          sent.push({
            text: reply.text,
            images: [...(reply.images ?? [])],
            faces: [...(reply.faces ?? [])],
          });
          return { message_id: "platform-exit" };
        },
      },
      event,
      {
        text: "",
        faces: [],
        images: [IMAGE_DATA_URL],
        media: [
          {
            dataUrl: IMAGE_DATA_URL,
            resource: {
              kind: "sticker",
              id: "sticker-exit",
              visibility: "public",
              routeId: null,
              sourceKeys: [],
            },
          },
        ],
        stickerOnly: true,
        chatEnded: true,
      },
    );
    assert.equal(outcome.status, "sent");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].text, "");
    assert.deepEqual(sent[0].images, [IMAGE_DATA_URL]);
    assert.deepEqual(sent[0].faces, []);
    assert.equal(cleared.length, 1, "确认发送后才清理活动计时");

    const units = unitsForPlan(c.storage);
    assert.deepEqual(
      units.map((unit) => unit.kind),
      ["image"],
    );
    assert.equal(units[0].status, "sent");
    assert.equal(units[0].platform_message_id, "platform-exit");
  } finally {
    await c.close();
  }
});

test("逐图复核：inline 无资源被拒，第二图按可信 ID 失败且首段 sent 保留", async () => {
  const c = await createCase("resource-reverify", envelope(["不使用"]));
  try {
    const fact = makeFact("发两张图", "s5b-resource-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const journal = new DeliveryRepository(c.storage);
    const queue = new ConversationDeliveryQueue({ sleep: async () => {} });
    const capabilities = deliveryCapabilities("onebot");
    const sourceEventIds = [fact.ledgerEventId];
    const sticker = (id) => ({
      kind: "sticker",
      id,
      visibility: "public",
      routeId: null,
      sourceKeys: [],
    });

    // 1) inline dataURL 没有可信 resource ID：平台调用前即失败。
    const inlinePlan = buildExpressionPlan({
      text: "",
      images: [IMAGE_DATA_URL],
      route: PRIVATE_ROUTE,
      conversationKey: conversationKeyFor(event),
      sourceEventIds,
      now: NOW,
    });
    const inlineSent = [];
    const inlineOutcome = await deliverExpressionPlan({
      queue,
      key: deliveryKeyFor(event),
      event,
      reply: { text: "" },
      plan: inlinePlan,
      capabilities,
      journal,
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds,
      now: () => NOW,
      send: async (_event, reply) => {
        inlineSent.push(reply);
        return { message_id: "must-not-send" };
      },
    });
    assert.equal(inlineOutcome.status, "failed");
    assert.equal(inlineOutcome.reason, "untrusted_media");
    assert.equal(inlineSent.length, 0);
    assert.equal(
      c.storage.main.prepare("SELECT COUNT(*) AS n FROM delivery_attempts").get().n,
      0,
    );

    // 2) 两个 public 资源图：第一个复核通过并真实发送，第二个复核失败。
    const mediaPlan = buildExpressionPlan({
      text: "",
      media: [
        { dataUrl: `${IMAGE_DATA_URL}A`, resource: sticker("sticker-a") },
        { dataUrl: `${IMAGE_DATA_URL}B`, resource: sticker("sticker-b") },
      ],
      route: PRIVATE_ROUTE,
      conversationKey: conversationKeyFor(event),
      sourceEventIds,
      now: NOW,
    });
    const sent = [];
    const checked = [];
    const outcome = await deliverExpressionPlan({
      queue,
      key: deliveryKeyFor(event),
      event,
      reply: { text: "" },
      plan: mediaPlan,
      capabilities,
      journal,
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds,
      now: () => NOW,
      verifyResource: async (unit, index) => {
        checked.push({ index, id: unit.resource?.id });
        return index === 0;
      },
      send: async (_event, reply) => {
        sent.push(reply.images?.[0]);
        return { message_id: `platform-resource-${sent.length}` };
      },
    });
    assert.deepEqual(
      checked.map((item) => item.id),
      ["sticker-a", "sticker-b"],
      "每个图片单元都要按可信 resource ID 复核",
    );
    assert.equal(outcome.status, "partial");
    assert.equal(outcome.reason, "untrusted_media");
    assert.equal(outcome.sentUnits.length, 1);
    assert.equal(sent.length, 1, "第二图未通过复核前不得调用平台");
    const units = c.storage.main
      .prepare(
        `SELECT status, platform_message_id FROM delivery_units
          WHERE kind = 'image' ORDER BY rowid ASC`,
      )
      .all();
    assert.deepEqual(
      units.map((unit) => unit.status),
      ["sent", "cancelled"],
    );
    assert.equal(units[0].platform_message_id, "platform-resource-1");
  } finally {
    await c.close();
  }
});
