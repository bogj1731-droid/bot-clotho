import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { IngressService } from "../src/hub/ingress.js";
import { LocalChatService } from "../src/hub/local-chat.js";
import {
  canCollectEvent,
  canInteractEvent,
  loadRuntimeGate,
} from "../src/hub/runtime-policy.js";
import { conversationKeyFor } from "../src/core/conversation.js";
import { routeKey } from "../src/core/keys.js";
import { ConversationDeliveryQueue, deliverPlannedReply } from "../src/compat/delivery.js";
import { Store } from "../src/store.js";
import { DeliveryRepository } from "../src/storage/delivery.js";

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

async function temporaryDirectory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "xiaoyu-wiring-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function configured(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "wiring-test-key";
  config.demo = false;
  config.policy.cooldownMs = 0;
  return {
    ...config,
    ...overrides,
    ai: { ...config.ai, ...(overrides.ai ?? {}) },
    policy: { ...config.policy, ...(overrides.policy ?? {}) },
    collection: overrides.collection ?? {
      enabled: true,
      routes: [
        {
          platform: "onebot",
          namespace: "wiring",
          botAccountId: "bot-a",
          conversationType: "private",
          conversationId: "10001",
        },
      ],
    },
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

function factEvent(overrides = {}) {
  const route = overrides.route ?? {
    platform: "onebot",
    namespace: "wiring",
    botAccountId: "bot-a",
    conversationType: "private",
    conversationId: "10001",
  };
  return {
    id: overrides.id ?? "event-1",
    channel: "onebot",
    userId: "10001",
    scope: "private",
    conversationId: route.conversationId,
    text: "你好",
    timestamp: Date.now(),
    fact: {
      route,
      kind: "message",
      direction: "in",
      senderId: "10001",
      metadata: {},
    },
    ...overrides,
    fact: {
      route,
      kind: "message",
      direction: "in",
      senderId: "10001",
      ...(overrides.fact ?? {}),
    },
  };
}

async function registerRouteEvent(store, route, text = "登记") {
  const now = Date.now();
  const result = await store.ledger.register({
    route,
    platformEventId: `wiring-${Math.random()}`,
    kind: "message",
    direction: "in",
    senderId: "fixture-user",
    text,
    segments: [],
    occurredAt: now,
    receivedAt: now,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "wiring",
    sequence: Math.floor(Math.random() * 1e9),
    metadata: {},
  });
  assert.equal(result.ok, true, result.message);
  return result.value.eventId;
}

test("暂停时仍可采集但不能互动", () => {
  const event = factEvent();
  const config = configured({ policy: { paused: true } });
  assert.equal(canCollectEvent(config, event), true);
  assert.equal(canInteractEvent(config, event), false);
});

test("重复的同一 bot 事件只生成一次", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  let calls = 0;
  const engine = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      chat: async () => {
        calls += 1;
        return aiReply("收到");
      },
    },
  });
  const event = factEvent({ id: "duplicate-once" });
  const first = await engine.handle(event, { deferCommit: true });
  const second = await engine.handle(event, { deferCommit: true });
  assert.ok(first.turn);
  assert.equal(second.duplicate, true);
  assert.equal(calls, 1);
  await store.close();
});

test("相同事件 id 的不同 bot 账号不会互相去重或串历史", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  let calls = 0;
  const engine = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      chat: async () => {
        calls += 1;
        return aiReply("收到");
      },
    },
  });
  const routeA = {
    platform: "onebot",
    namespace: "wiring",
    botAccountId: "bot-a",
    conversationType: "private",
    conversationId: "10001",
  };
  const routeB = { ...routeA, botAccountId: "bot-b" };
  const a = await engine.handle(factEvent({ id: "shared-id", route: routeA }), {
    deferCommit: true,
  });
  const b = await engine.handle(factEvent({ id: "shared-id", route: routeB }), {
    deferCommit: true,
  });
  assert.ok(a.turn);
  assert.ok(b.turn);
  assert.equal(calls, 2);
  assert.notEqual(conversationKeyFor(factEvent({ route: routeA })), conversationKeyFor(factEvent({ route: routeB })));
  await store.close();
});

test("未知发送结果不重发且单元保持 unknown", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  const journal = new DeliveryRepository(store.storage);
  const route = {
    platform: "onebot",
    namespace: "wiring",
    botAccountId: "bot-a",
    conversationType: "private",
    conversationId: "10001",
  };
  await registerRouteEvent(store, route);
  const queue = new ConversationDeliveryQueue({ sleep: async () => {} });
  let sends = 0;
  const outcome = await deliverPlannedReply({
    event: factEvent(),
    reply: { text: "第一段" },
    segments: [{ index: 0, total: 1, text: "第一段" }],
    queue,
    key: "wiring",
    delayMs: 0,
    journal,
    routeId: routeKey(route),
    sourceEventIds: [],
    isAllowed: () => true,
    send: async () => {
      sends += 1;
      throw Object.assign(new Error("OneBot timed out after 10ms"), {
        code: "ONEBOT_API_TIMEOUT",
        category: "network",
      });
    },
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(sends, 1);
  assert.ok(outcome.unitIds?.[0]);
  const unit = await journal.getUnit(outcome.unitIds[0]);
  assert.equal(unit.ok, true);
  assert.equal(unit.value.status, "unknown");
  await store.close();
});

test("恢复标记即使手动取消 paused 也禁止外发", async (t) => {
  const root = await temporaryDirectory(t);
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(
    path.join(root, "data", "restore-state.json"),
    JSON.stringify({
      version: 1,
      outboundDisabled: true,
      restoredAt: "2026-11-07T00:00:00.000Z",
    }),
  );
  const gate = await loadRuntimeGate(root);
  assert.equal(gate.status(configured()).outboundEnabled, false);
  gate.setReady(true);
  const config = configured({ policy: { paused: false } });
  assert.equal(gate.isOutboundEnabled(config), false);
  assert.equal(gate.effectiveConfig(config).policy.paused, true);
});

test("本机入口登记来源、记录已 sent 单元并拒绝重复生成", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  const journal = new DeliveryRepository(store.storage);
  const config = configured();
  let calls = 0;
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => {
        calls += 1;
        return aiReply("本机回复");
      },
    },
  });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: () => true,
  });
  const service = new LocalChatService({
    engine,
    journal,
    ingress,
    ledger: store.ledger,
    queue: new ConversationDeliveryQueue(),
    logger: noopLogger,
  });
  const prepared = await service.prepare({
    id: "local-1",
    text: "你好",
    attachments: [],
  });
  assert.equal(prepared.payload.turn, undefined);
  assert.equal(prepared.payload.text, "本机回复");
  assert.deepEqual(await store.history(conversationKeyFor(factEvent({ route: {
    platform: "local",
    namespace: "local",
    botAccountId: "local",
    conversationType: "private",
    conversationId: "local-owner",
  } }))), []);
  assert.equal(
    store.storage.main.prepare("SELECT COUNT(*) AS n FROM delivery_plans").get().n,
    0,
  );
  const written = [];
  const outcome = await prepared.deliver(async (payload) => {
    written.push(payload.text);
  });
  assert.equal(outcome.status, "sent");
  assert.deepEqual(written, ["本机回复"]);
  const unit = store.storage.main
    .prepare("SELECT status, payload_json FROM delivery_units")
    .get();
  assert.equal(unit.status, "sent");
  assert.deepEqual(JSON.parse(unit.payload_json), { text: "本机回复" });
  const history = await store.history(
    conversationKeyFor({
      fact: {
        route: {
          platform: "local",
          namespace: "local",
          botAccountId: "local",
          conversationType: "private",
          conversationId: "local-owner",
        },
      },
    }),
  );
  assert.deepEqual(
    history.map(({ role, content }) => ({ role, content })),
    [
      { role: "user", content: "你好" },
      { role: "assistant", content: "本机回复" },
    ],
  );
  const duplicate = await service.prepare({
    id: "local-1",
    text: "你好",
    attachments: [],
  });
  assert.equal(duplicate.payload.duplicate, true);
  assert.equal(calls, 1);
  await store.close();
});

test("本机响应未确认写出时不落 sent 也不提交历史", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  const journal = new DeliveryRepository(store.storage);
  const config = configured();
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => aiReply("本机回复"),
    },
  });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: () => true,
  });
  const service = new LocalChatService({
    engine,
    journal,
    ingress,
    ledger: store.ledger,
    queue: new ConversationDeliveryQueue(),
    logger: noopLogger,
  });
  const prepared = await service.prepare({ id: "local-closed", text: "你好" });
  const outcome = await prepared.deliver(async () => {
    const error = new Error("response closed before write");
    error.code = "LOCAL_RESPONSE_CLOSED";
    error.confirmedNotExecuted = true;
    throw error;
  });
  assert.notEqual(outcome.status, "sent");
  assert.equal(
    store.storage.main.prepare("SELECT COUNT(*) AS n FROM delivery_plans").get().n,
    1,
  );
  assert.equal(
    store.storage.main.prepare("SELECT status FROM delivery_units").get().status,
    "failed",
  );
  assert.deepEqual(
    await store.history(
      conversationKeyFor({
        fact: {
          route: {
            platform: "local",
            namespace: "local",
            botAccountId: "local",
            conversationType: "private",
            conversationId: "local-owner",
          },
        },
      }),
    ),
    [],
  );
  await store.close();
});

test("本机写出开始后断开按 unknown 处理且不提交历史", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  const journal = new DeliveryRepository(store.storage);
  const config = configured();
  const engine = new Engine({
    getConfig: async () => config,
    store,
    services: {
      chat: async () => aiReply("已经开始写出"),
    },
  });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: () => true,
  });
  const service = new LocalChatService({
    engine,
    journal,
    ingress,
    ledger: store.ledger,
    queue: new ConversationDeliveryQueue(),
    logger: noopLogger,
  });
  const prepared = await service.prepare({ id: "local-write-closed", text: "你好" });
  const outcome = await prepared.deliver(async () => {
    const error = new Error("response closed after write started");
    error.code = "LOCAL_RESPONSE_CLOSED";
    error.dispatched = true;
    throw error;
  });
  assert.equal(outcome.status, "unknown");
  assert.equal(
    store.storage.main.prepare("SELECT status FROM delivery_units").get().status,
    "unknown",
  );
  assert.equal(
    store.storage.main
      .prepare("SELECT status, error_code FROM delivery_attempts")
      .get().error_code,
    "LOCAL_RESPONSE_CLOSED",
  );
  assert.deepEqual(
    await store.history(
      conversationKeyFor({
        fact: {
          route: {
            platform: "local",
            namespace: "local",
            botAccountId: "local",
            conversationType: "private",
            conversationId: "local-owner",
          },
        },
      }),
    ),
    [],
  );
  await store.close();
});

test("暂停时本机入口不生成也不交付", async (t) => {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  const journal = new DeliveryRepository(store.storage);
  const paused = configured({ policy: { paused: true } });
  let calls = 0;
  const engine = new Engine({
    getConfig: async () => paused,
    store,
    services: {
      chat: async () => {
        calls += 1;
        return aiReply("不应生成");
      },
    },
  });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: () => true,
  });
  const service = new LocalChatService({
    engine,
    journal,
    ingress,
    ledger: store.ledger,
    queue: new ConversationDeliveryQueue(),
    getConfig: () => paused,
    logger: noopLogger,
  });
  const prepared = await service.prepare({ id: "local-paused", text: "你好" });
  assert.equal(prepared.payload.paused, true);
  assert.equal(prepared.deliver, undefined);
  await prepared.finalize();
  assert.equal(calls, 0);
  const history = await store.history(
    conversationKeyFor({
      fact: {
        route: {
          platform: "local",
          namespace: "local",
          botAccountId: "local",
          conversationType: "private",
          conversationId: "local-owner",
        },
      },
    }),
  );
  assert.deepEqual(history, []);
  await store.close();
});
