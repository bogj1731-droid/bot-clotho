// S5C：普通闲聊可逆错字、自身消息真实撤回、来源失效与纠正发送。
// Engine/SQLite/Hub/gateway 均为真实实现，平台发送器是假 adapter（不触网）。
// 阶段3只用一个最小的普通闲聊 scope，验证 typo 只在普通闲聊链路上生效。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../src/config.js";
import { conversationKeyFor } from "../src/core/conversation.js";
import { routeKey } from "../src/core/keys.js";
import { Engine } from "../src/engine.js";
import { ConversationDeliveryQueue } from "../src/compat/delivery.js";
import {
  buildExpressionPlan,
} from "../src/gateway/expression-plan.js";
import { applyTypo, revertTypo } from "../src/gateway/typo.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IdentityService } from "../src/identity/service.js";
import { createReplyFlow } from "../src/index.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { sourceKey } from "../src/sources/keys.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage5-implementation/S5C/tmp/gateway-correction-tests",
);
await mkdir(outputRoot, { recursive: true });

const NOW = Date.parse("2026-11-13T04:00:00Z");
const PRIVATE_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-s5c",
  conversationType: "private",
  conversationId: "user-s5c",
});
const PRIVATE_ROUTE_ID = routeKey(PRIVATE_ROUTE);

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

function configured({ typoProbability = 0 } = {}) {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "stage5-correction-test-key";
  config.demo = false;
  config.policy.cooldownMs = 0;
  config.memory.enabled = false;
  config.conversationState.enabled = false;
  config.userUnderstanding.enabled = false;
  config.replyDelay = {
    ...config.replyDelay,
    enabled: false,
  };
  config.gateway.typoProbability = typoProbability;
  return config;
}

async function createCase(label, replyContent, { typoProbability = 0 } = {}) {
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
  const runtimeGate = {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
  };
  const config = configured({ typoProbability });
  const stats = { chatCalls: 0 };
  const chatService = async () => {
    stats.chatCalls += 1;
    return {
      content: replyContent,
      reasoningContent: "",
      toolCalls: [],
      rawMessage: { role: "assistant", content: replyContent },
    };
  };
  const stage3 = {
    async runWork(_candidate, work) {
      return work({
        support: { level: "ordinary" },
        config,
        canLearn: async () => false,
        chat: chatService,
      });
    },
  };
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      readGate: gate,
      sources,
      stage3,
      chat: chatService,
    },
  });
  const logged = [];
  const caseLogger = {
    ...quietLogger,
    warn: (...args) => logged.push(args.map((item) => String(item)).join(" ")),
    error: (...args) => logged.push(args.map((item) => String(item)).join(" ")),
  };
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
    config,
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

function flowFor(c) {
  return createReplyFlow({
    getConfig: () => c.config,
    engine: c.engine,
    delivery: new ConversationDeliveryQueue({ sleep: async () => {} }),
    typing: { start: () => () => {} },
    activity: {
      noteBot: async () => {},
      clear: async () => {},
    },
    journal: new DeliveryRepository(c.storage),
    governance: { hub: c.hub, gate: c.runtimeGate, sources: c.sources },
    readGate: c.gate,
    logger: c.logger,
    isTakeover: async () => false,
  });
}

function platformIdFor(index) {
  return `platform-${index}`;
}

function adapterWithRecall(c, { sends, recalls, recall } = {}) {
  return {
    async send(_event, reply) {
      sends.push(reply.text);
      return { message_id: platformIdFor(sends.length) };
    },
    recallCapability() {
      return { supported: true, action: "delete_msg", implementation: "napcat" };
    },
    async recall(event, messageId) {
      recalls.push({ event, messageId });
      return recall(event, messageId);
    },
    async setInputStatus() {},
  };
}

async function historyFor(c, event) {
  const access = await c.gate.access({ event });
  return c.store.history(conversationKeyFor(event), {
    access,
    gate: c.gate,
  });
}

function latestAttempts(c) {
  return c.storage.main
    .prepare(
      `SELECT unit_id, attempt_no, status, error_code
         FROM delivery_attempts ORDER BY attempt_no ASC`,
    )
    .all();
}

test("typo 默认关闭，保护文本与普通文本都不改写", () => {
  const plain = buildExpressionPlan({
    text: "好的吧。",
    typo: { probability: 0, random: () => 0 },
  });
  assert.equal(plain.typo, null);
  assert.equal(plain.legacy.text, "好的吧。");

  for (const text of [
    "看 `好的吧。` 吧。",
    "答案是 $x+1$ 吧。",
    "{\"a\":1} 吧。",
    "https://example.com/a 吧。",
    "12:30 吧。",
  ]) {
    const plan = buildExpressionPlan({
      text,
      typo: { probability: 0.1, random: () => 0 },
    });
    assert.equal(plan.typo, null, `保护内容不应制造错字：${text}`);
  }
});

test("普通闲聊只复制一个可逆语气词，正文仍是可见错字", () => {
  const plan = buildExpressionPlan({
    text: "好的吧。",
    typo: { probability: 0.1, random: () => 0 },
  });
  assert.ok(plan.typo);
  assert.equal(plan.typo.unitOrdinal, 0);
  assert.equal(plan.typo.position, 3);
  assert.equal(plan.typo.char, "吧");
  assert.equal(plan.legacy.text, "好的吧吧。");
  assert.equal(revertTypo(plan.legacy.text, plan.typo), "好的吧。");
  assert.equal(revertTypo("好的吧。", plan.typo), null);
  assert.equal(applyTypo("不，别去。", { random: () => 0 }), null);
});

test("真实 Engine 生成的错字经 gateway 发送，撤回成功后来源失效并发送正确文本", async () => {
  const c = await createCase("recall-success", "好的吧。", {
    typoProbability: 0.1,
  });
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const fact = makeFact("好的吧。", "s5c-recall-success-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sends = [];
    const recalls = [];
    const adapter = adapterWithRecall(c, {
      sends,
      recalls,
      recall: async () => ({}),
    });
    const flow = flowFor(c);
    const outcome = await flow.processEvent(adapter, event, {
      deferCommit: true,
    });

    assert.equal(outcome.status, "sent", c.logged.join("\n"));
    assert.equal(c.stats.chatCalls, 1, "错字/撤回/纠错不能新增模型调用");
    assert.equal(sends.length, 2, "先发可见错字，再发正确文本");
    assert.equal(sends[0], "好的吧吧。");
    assert.equal(sends[1], "好的吧。");
    assert.deepEqual(recalls.map((item) => item.messageId), [platformIdFor(1)]);
    assert.equal(outcome.correction?.status, "sent");
    assert.equal(outcome.correction?.invalidation, "completed");
    assert.equal(outcome.correction?.correctedText, "好的吧。");

    const units = c.storage.main
      .prepare(
        `SELECT u.id, u.status, u.platform_message_id, u.payload_json
           FROM delivery_units u ORDER BY u.rowid ASC`,
      )
      .all();
    assert.deepEqual(
      units.map((unit) => unit.status),
      ["sent", "sent"],
    );
    assert.equal(JSON.parse(units[0].payload_json).text, "好的吧吧。");
    assert.equal(JSON.parse(units[1].payload_json).text, "好的吧。");

    const attempts = latestAttempts(c);
    assert.ok(
      attempts.some((attempt) => attempt.status === "recall_succeeded"),
      "撤回成功必须留下真实事实",
    );

    const recalledKey = sourceKey({
      routeId: PRIVATE_ROUTE_ID,
      platformMessageId: platformIdFor(1),
    });
    const sourceRow = c.storage.main
      .prepare("SELECT status FROM source_status WHERE source_key = ?")
      .get(recalledKey);
    assert.equal(sourceRow?.status, "recalled");

    const history = await historyFor(c, event);
    assert.deepEqual(
      history.map((message) => message.role),
      ["user", "assistant"],
    );
    assert.equal(history[0].content, "好的吧。");
    assert.equal(
      history[1].content,
      "好的吧。",
      "被撤回的可见错字不再进入普通上下文",
    );
    assert.equal(
      history.filter((message) => message.role === "assistant").length,
      1,
    );
  } finally {
    Math.random = originalRandom;
    await c.close();
  }
});

test("撤回失败/未知都不假成功、不重放，原正文保留", async () => {
  for (const [label, error, expected] of [
    [
      "failed",
      Object.assign(new Error("recall denied"), {
        code: "RECALL_DENIED",
        category: "permission",
      }),
      "recall_failed",
    ],
    ["unknown", new Error("recall timeout"), "recall_unknown"],
  ]) {
    const c = await createCase(`recall-${label}`, "好的吧。", {
      typoProbability: 0.1,
    });
    const originalRandom = Math.random;
    Math.random = () => 0;
    try {
      const fact = makeFact("好的吧。", `s5c-recall-${label}-1`);
      await observe(c, fact);
      const event = botEvent(fact);
      const sends = [];
      const recalls = [];
      const adapter = adapterWithRecall(c, {
        sends,
        recalls,
        recall: async () => {
          throw error;
        },
      });
      const flow = flowFor(c);
      const outcome = await flow.processEvent(adapter, event, {
        deferCommit: true,
      });

      assert.equal(outcome.status, "sent", c.logged.join("\n"));
      assert.equal(sends.length, 1, "撤回失败/未知不能补发正确文本");
      assert.equal(sends[0], "好的吧吧。");
      assert.equal(recalls.length, 1);
      assert.equal(
        outcome.correction?.status,
        label === "failed" ? "failed" : "unknown",
      );
      assert.ok(
        latestAttempts(c).some((attempt) => attempt.status === expected),
        `应记录 ${expected}`,
      );
      const sourceRow = c.storage.main
        .prepare("SELECT status FROM source_status WHERE source_key = ?")
        .get(
          sourceKey({
            routeId: PRIVATE_ROUTE_ID,
            platformMessageId: platformIdFor(1),
          }),
        );
      assert.equal(sourceRow, undefined, "失败/未知不能创建撤回墓碑");

      const history = await historyFor(c, event);
      assert.deepEqual(
        history.map((message) => message.role),
        ["user", "assistant"],
      );
      assert.equal(history[1].content, "好的吧吧。");
    } finally {
      Math.random = originalRandom;
      await c.close();
    }
  }
});

test("撤回能力缺失时记录 unavailable 且不发送正确文本", async () => {
  const c = await createCase("recall-unavailable", "好的吧。", {
    typoProbability: 0.1,
  });
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const fact = makeFact("好的吧。", "s5c-recall-unavailable-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sends = [];
    const adapter = {
      async send(_event, reply) {
        sends.push(reply.text);
        return { message_id: platformIdFor(sends.length) };
      },
      recallCapability() {
        return { supported: false };
      },
      async setInputStatus() {},
    };
    const flow = flowFor(c);
    const outcome = await flow.processEvent(adapter, event, {
      deferCommit: true,
    });
    assert.equal(outcome.status, "sent", c.logged.join("\n"));
    assert.equal(outcome.correction?.status, "unavailable");
    assert.equal(sends.length, 1);
    assert.ok(
      latestAttempts(c).some(
        (attempt) =>
          attempt.status === "recall_unavailable" &&
          attempt.error_code === "RECALL_UNSUPPORTED",
      ),
    );
  } finally {
    Math.random = originalRandom;
    await c.close();
  }
});

test("撤回开始前的纠正可被新输入/调试取消，不调用平台也不补发", async () => {
  const c = await createCase("recall-pending-cancel", "好的吧。", {
    typoProbability: 0.1,
  });
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const fact = makeFact("好的吧。", "s5c-recall-pending-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sends = [];
    const recalls = [];
    const adapter = adapterWithRecall(c, {
      sends,
      recalls,
      recall: async () => ({}),
    });
    const flow = flowFor(c);
    const processing = flow.processEvent(adapter, event, {
      deferCommit: true,
    });
    await waitFor(() => sends.length === 1, "错字正文已发送");
    const cancelled = flow.cancelCorrections({
      type: "route",
      routeIds: [PRIVATE_ROUTE_ID],
    });
    assert.equal(cancelled, 1, "尚未开始的纠正应被取消");
    const outcome = await processing;
    assert.equal(outcome.status, "sent", c.logged.join("\n"));
    assert.equal(outcome.correction?.status, "cancelled");
    assert.equal(recalls.length, 0, "取消后不能调用平台撤回");
    assert.equal(sends.length, 1, "取消后不能补发正确文本");
    assert.equal(
      latestAttempts(c).some((attempt) => attempt.status.startsWith("recall_")),
      false,
    );
  } finally {
    Math.random = originalRandom;
    await c.close();
  }
});

test("撤回在途时取消不打断真实调用，结果仍落账并继续纠正", async () => {
  const c = await createCase("recall-inflight", "好的吧。", {
    typoProbability: 0.1,
  });
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const fact = makeFact("好的吧。", "s5c-recall-inflight-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sends = [];
    const recalls = [];
    let release = null;
    const adapter = {
      async send(_event, reply) {
        sends.push(reply.text);
        return { message_id: platformIdFor(sends.length) };
      },
      recallCapability() {
        return { supported: true };
      },
      recall(event, messageId) {
        recalls.push({ event, messageId });
        return new Promise((resolve) => {
          release = () => resolve({});
        });
      },
      async setInputStatus() {},
    };
    const flow = flowFor(c);
    const processing = flow.processEvent(adapter, event, {
      deferCommit: true,
    });
    await waitFor(() => recalls.length === 1 && release, "撤回调用进入在途");
    const cancelled = flow.cancelCorrections({
      type: "route",
      routeIds: [PRIVATE_ROUTE_ID],
    });
    assert.equal(cancelled, 0, "已开始的平台调用不能被取消");
    assert.equal(sends.length, 1);
    release();
    const outcome = await processing;
    assert.equal(outcome.status, "sent", c.logged.join("\n"));
    assert.equal(outcome.correction?.status, "sent");
    assert.equal(sends.length, 2);
    assert.ok(
      latestAttempts(c).some((attempt) => attempt.status === "recall_succeeded"),
    );
  } finally {
    Math.random = originalRandom;
    await c.close();
  }
});

test("撤回超过旧外层超时仍等待真实 transport 并继续纠正", async (t) => {
  const c = await createCase("recall-beyond-timeout", "好的吧。", {
    typoProbability: 0.1,
  });
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    // 旧实现会在 15s 外层 race 提前结算；只 mock setTimeout，
    // 让“旧超时”在虚拟时间 20s 后触发，真实 recall Promise 仍手动释放。
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const fact = makeFact("好的吧。", "s5c-recall-long-1");
    await observe(c, fact);
    const event = botEvent(fact);
    const sends = [];
    const recalls = [];
    let release = null;
    const adapter = {
      async send(_event, reply) {
        sends.push(reply.text);
        return { message_id: platformIdFor(sends.length) };
      },
      recallCapability() {
        return { supported: true };
      },
      recall(event, messageId) {
        recalls.push({ event, messageId });
        return new Promise((resolve) => {
          release = () => resolve({});
        });
      },
      async setInputStatus() {},
    };
    const flow = flowFor(c);
    const processing = flow.processEvent(adapter, event, {
      deferCommit: true,
    });
    await waitFor(() => recalls.length === 1 && release, "撤回调用进入在途");

    await t.mock.timers.tick(20_000);
    let settled = false;
    processing.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false, "transport 未 settle 时不得提前结算/补发");

    release();
    const outcome = await processing;
    assert.equal(outcome.status, "sent", c.logged.join("\n"));
    assert.equal(outcome.correction?.status, "sent");
    assert.equal(sends.length, 2);
    assert.ok(
      latestAttempts(c).some((attempt) => attempt.status === "recall_succeeded"),
    );
  } finally {
    Math.random = originalRandom;
    await c.close();
  }
});
