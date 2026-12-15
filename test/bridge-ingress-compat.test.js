import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  buildLegacyStandardPayload,
  createLegacyAdapterIngress,
  createLegacyEventSink,
  feedLegacyBatcher,
} from "../src/compat/bridge-ingress.js";
import { IngressRouteDispatcher } from "../src/hub/ingress-router.js";
import { IngressService } from "../src/hub/ingress.js";
import { LedgerRepository } from "../src/modules/ledger/repository.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "custom-ns",
  botAccountId: "9000",
  conversationType: "private",
  conversationId: "1234",
});

function makeFact(overrides = {}) {
  return {
    route: { ...ROUTE },
    platformEventId: "m-1",
    kind: "message",
    direction: "in",
    senderId: "1234",
    text: "hi",
    segments: [{ type: "text", data: { text: "hi" } }],
    occurredAt: 1700000000000,
    receivedAt: 1700000001000,
    originalTimestamp: "1700000000000",
    replyToKey: null,
    epoch: "epoch-1",
    sequence: 3,
    metadata: { mentionedSelf: false, selfMessage: false },
    ...overrides,
  };
}

function richEvent({ fact: factOverrides = {}, ...top } = {}) {
  const fact = makeFact(factOverrides);
  return {
    id: fact.platformEventId ?? "local-1",
    channel: "onebot",
    userId: "1234",
    scope: "private",
    conversationId: "1234",
    groupId: null,
    text: "hi",
    attachments: [],
    timestamp: 1700000000000,
    fact,
    rawMessageId: fact.platformEventId,
    interactionEligible: true,
    target: {
      instanceId: "inst-1",
      moduleId: "napcat",
      namespace: "custom-ns",
      accountId: "acct-1",
      generation: 1,
      epoch: "not-an-integer-epoch",
    },
    ...top,
  };
}

function makeFakeAdapter() {
  return {
    _onMessage: null,
    startCalls: 0,
    stopCalls: 0,
    started: null,
    processEpoch: "adapter-uuid-epoch",
    connectionGeneration: 1,
    start(callback) {
      this.startCalls += 1;
      this.started = callback;
      return { ok: true };
    },
    stop() {
      this.stopCalls += 1;
      return { ok: true };
    },
    status() {
      return { state: "running" };
    },
    interactionCapabilities() {
      return { text: { support: "supported" } };
    },
    async send(target, payload) {
      this.sent = { target, payload };
      return { message_id: "out-1" };
    },
  };
}

function count(storage) {
  return Number(
    storage.main.prepare("SELECT COUNT(*) AS n FROM event_locator").get().n,
  );
}

async function makeLedger(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "clotho-t02-compat-"));
  const storage = new SqliteStorage(root);
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const ledger = await new LedgerRepository(storage).init();
  return { storage, ledger };
}

test("buildLegacyStandardPayload：保留原生 ID/路由/账号，缺原生 ID 不合成强键", () => {
  const options = {
    bridgeId: "test-bridge",
    instanceId: null,
    instanceEpoch: 0,
    accountId: "acct-1",
    platform: "onebot",
    namespace: null,
  };
  const built = buildLegacyStandardPayload(richEvent(), options);
  assert.equal(built.ok, true);
  const { reported, registration, admission, conversion } = built.value;
  assert.equal(reported.kind, "message.received");
  assert.equal(reported.bridgeId, "test-bridge");
  assert.equal(reported.instanceId, "inst-1");
  assert.equal(reported.instanceEpoch, 0);
  assert.equal(reported.platform, "onebot");
  assert.equal(reported.namespace, "custom-ns");
  assert.equal(reported.accountId, "acct-1");
  assert.equal(reported.platformAccountId, "9000");
  assert.equal(reported.platformEventId, "m-1");
  assert.equal(reported.messageId, "m-1");
  assert.equal(reported.senderId, "1234");
  assert.deepEqual(reported.conversation, { type: "private", id: "1234" });
  assert.equal(reported.occurredAt, 1700000000000);
  assert.equal(reported.receivedAt, 1700000001000);
  assert.deepEqual(registration, {
    bridgeId: "test-bridge",
    instanceId: "inst-1",
    instanceEpoch: 0,
    platform: "onebot",
    namespace: "custom-ns",
    accounts: { "9000": "acct-1" },
  });
  assert.deepEqual(admission, { accountId: "acct-1" });
  assert.deepEqual(conversion, { epoch: "epoch-1", sequence: 3 });
  assert.equal(reported.eventId, null);

  const missing = buildLegacyStandardPayload(
    richEvent({ fact: { platformEventId: null } }),
    options,
  );
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "BRIDGE_LEGACY_MESSAGE_ID_MISSING");
  assert.equal(missing.fallback, true);

  const defaultAccount = buildLegacyStandardPayload(richEvent(), {
    bridgeId: "test-bridge",
  });
  assert.equal(defaultAccount.ok, true);
  assert.equal(defaultAccount.value.admission.accountId, "9000");
});

test("createLegacyAdapterIngress：包装同进程回调，缺 ID 走旧路径，attach/detach 可恢复", async () => {
  const adapter = makeFakeAdapter();
  const previousCallback = async () => "old-path";
  adapter._onMessage = previousCallback;
  const standardCalls = [];
  const fallbackCalls = [];
  const rejected = [];

  const bridge = createLegacyAdapterIngress({
    adapter,
    bridgeId: "test-bridge",
    instanceId: null,
    instanceEpoch: 0,
    accountId: "acct-1",
    platform: "onebot",
    namespace: null,
    onStandard: async (payload) => {
      standardCalls.push(payload);
      return { ok: true, value: { status: "accepted", eventId: "evt-from-ingress" } };
    },
    onLegacyFallback: async (legacyEvent) => {
      fallbackCalls.push(legacyEvent);
      return { ok: true, value: { status: "legacy_path" } };
    },
    onRejected: (result, legacyEvent) => {
      rejected.push({ result, legacyEvent });
    },
  });

  assert.equal(bridge.attached, false);
  bridge.attach();
  assert.equal(bridge.attached, true);
  assert.notEqual(adapter._onMessage, previousCallback);
  const attachedCallback = adapter._onMessage;

  const event = richEvent();
  const result = await adapter._onMessage(event);
  assert.deepEqual(result, {
    ok: true,
    value: { status: "accepted", eventId: "evt-from-ingress" },
  });
  assert.equal(standardCalls.length, 1);
  assert.equal(standardCalls[0].reported.platformEventId, "m-1");
  assert.equal(standardCalls[0].registration.accounts["9000"], "acct-1");
  assert.equal(fallbackCalls.length, 0);

  const missingEvent = richEvent({ fact: { platformEventId: null } });
  const fallbackResult = await adapter._onMessage(missingEvent);
  assert.deepEqual(fallbackResult, { ok: true, value: { status: "legacy_path" } });
  assert.equal(fallbackCalls.length, 1);
  assert.equal(fallbackCalls[0], missingEvent);
  assert.equal(standardCalls.length, 1);
  assert.equal(rejected.length, 0);

  // 回调抛错时返回结构化失败，不向 adapter 连接传播。
  const failing = createLegacyAdapterIngress({
    adapter,
    bridgeId: "test-bridge",
    accountId: "acct-1",
    platform: "onebot",
    onStandard: async () => {
      throw new Error("callback boom");
    },
    onRejected: (result) => rejected.push(result),
  });
  const failed = await failing.onMessage(richEvent());
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "BRIDGE_STANDARD_CALLBACK_FAILED");
  assert.equal(rejected.length, 1);

  // 重复 attach 不重复替换；detach 恢复旧回调，不停止连接/不发送。
  bridge.attach();
  assert.equal(adapter._onMessage, attachedCallback);
  bridge.detach();
  assert.equal(adapter._onMessage, previousCallback);
  assert.equal(adapter.startCalls, 0);
  assert.equal(adapter.stopCalls, 0);
  assert.equal(adapter.sent, undefined);
  assert.throws(
    () => createLegacyAdapterIngress({ adapter: null, onStandard: () => {} }),
    TypeError,
  );
});

test("feedLegacyBatcher：仅 accepted 入批处理，duplicate/not_collected 不喂", () => {
  const calls = [];
  const batcher = {
    enqueue(event, context) {
      calls.push({ event, context });
      return { ok: true, enqueued: true };
    },
  };
  const adapter = makeFakeAdapter();
  const event = richEvent();

  const accepted = feedLegacyBatcher({ batcher, legacyEvent: event, adapter });
  assert.deepEqual(accepted, { ok: true, enqueued: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].event, event);
  assert.equal(calls[0].context.adapter, adapter);

  for (const status of ["duplicate", "not_collected"]) {
    const skipped = feedLegacyBatcher({
      batcher,
      legacyEvent: event,
      adapter,
      status,
    });
    assert.deepEqual(skipped, {
      ok: true,
      enqueued: false,
      reason: "not_accepted",
      status,
    });
  }
  assert.equal(calls.length, 1);

  assert.throws(
    () => feedLegacyBatcher({ batcher: null, legacyEvent: event }),
    TypeError,
  );
  assert.throws(
    () => feedLegacyBatcher({ batcher, legacyEvent: null, status: "accepted" }),
    TypeError,
  );
});

test("createLegacyEventSink：accepted 入账并经 Router 分发，duplicate 不重复分发/不重复入批", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const accepted = [];
  const duplicates = [];
  const ingress = new IngressService({
    ledger,
    canCollect: () => true,
    onAccepted: (info) => {
      accepted.push(info);
    },
    onDuplicate: (info) => {
      duplicates.push(info);
    },
  });
  const routerErrors = [];
  const router = new IngressRouteDispatcher({
    onError: (error, context) => {
      routerErrors.push({ error, context });
    },
  });
  const dispatched = [];
  const batcherCalls = [];
  const batcher = {
    enqueue(event, context) {
      batcherCalls.push({ event, context });
      return { ok: true, enqueued: true };
    },
  };
  const fakeAdapter = makeFakeAdapter();
  router.register("message.received", (context) => {
    dispatched.push(context);
    feedLegacyBatcher({
      batcher,
      legacyEvent: context.legacyEvent,
      adapter: fakeAdapter,
      status: "accepted",
    });
  });

  const fallback = [];
  const sink = createLegacyEventSink({
    ingress,
    router,
    bridgeId: "test-bridge",
    instanceId: null,
    instanceEpoch: 0,
    accountId: "acct-1",
    platform: "onebot",
    namespace: null,
    onLegacyEvent: async (legacyEvent) => {
      fallback.push(legacyEvent);
      return { ok: true, value: { status: "legacy_path" } };
    },
  });

  const event = richEvent();
  const first = await sink(event);
  assert.equal(first.ok, true);
  assert.equal(first.value.status, "accepted");
  assert.equal(typeof first.value.eventId, "string");
  assert.equal(count(storage), 1);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].event.route.namespace, "custom-ns");
  assert.equal(accepted[0].event.route.botAccountId, "9000");
  assert.equal(accepted[0].standardEvent.eventId, first.value.eventId);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].eventId, first.value.eventId);
  assert.equal(dispatched[0].standardEvent.eventId, first.value.eventId);
  assert.equal(dispatched[0].legacyEvent, event);
  assert.equal(dispatched[0].standardEvent.namespace, "custom-ns");
  assert.equal(dispatched[0].standardEvent.accountId, "acct-1");
  assert.equal(batcherCalls.length, 1);
  assert.equal(batcherCalls[0].event, event);
  assert.equal(batcherCalls[0].context.adapter, fakeAdapter);
  assert.equal(routerErrors.length, 0);

  // duplicate：账本不新增、不触发路由回调、不喂批处理。
  const second = await sink(event);
  assert.equal(second.ok, true);
  assert.equal(second.value.status, "duplicate");
  assert.equal(second.value.eventId, first.value.eventId);
  assert.equal(count(storage), 1);
  assert.equal(accepted.length, 1);
  assert.equal(duplicates.length, 1);
  assert.equal(dispatched.length, 1);
  assert.equal(batcherCalls.length, 1);

  // 缺原生 ID：不合成强键，保留旧路径，零新增账本。
  const missingEvent = richEvent({ fact: { platformEventId: null } });
  const fallbackResult = await sink(missingEvent);
  assert.deepEqual(fallbackResult, { ok: true, value: { status: "legacy_path" } });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0], missingEvent);
  assert.equal(count(storage), 1);
  assert.equal(dispatched.length, 1);
  assert.equal(batcherCalls.length, 1);
});
