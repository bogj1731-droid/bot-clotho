import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MODULE_IDS } from "../src/bridges/contract.js";
import { OneBotClientModule } from "../src/bridges/modules/onebot-client.js";
import { QqOfficialModule } from "../src/bridges/modules/qq-official.js";
import { createLegacyEventSink } from "../src/compat/bridge-ingress.js";
import { IngressRouteDispatcher } from "../src/hub/ingress-router.js";
import { IngressService } from "../src/hub/ingress.js";
import { LedgerRepository } from "../src/modules/ledger/repository.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const BASE_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "9000",
  conversationType: "private",
  conversationId: "1234",
});

function makeFact(route, overrides = {}) {
  return {
    route: { ...route },
    platformEventId: "m-1",
    kind: "message",
    direction: "in",
    senderId: route.conversationId,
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

function makeRichEvent({ route = BASE_ROUTE, fact: factOverrides = {}, target = {}, ...top } = {}) {
  const fact = makeFact(route, factOverrides);
  return {
    id: fact.platformEventId ?? "local-1",
    channel: route.platform === "qq" ? "qq" : "onebot",
    userId: route.conversationId,
    scope: route.conversationType,
    conversationId: route.conversationId,
    text: "hi",
    attachments: [],
    timestamp: 1700000000000,
    fact,
    rawMessageId: fact.platformEventId,
    interactionEligible: true,
    target: {
      instanceId: "inst-1",
      moduleId: "napcat",
      namespace: route.namespace,
      accountId: "acct-1",
      generation: 1,
      epoch: "not-an-integer-epoch",
      ...target,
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
    async like(target) {
      this.liked = target;
      return { ok: true };
    },
  };
}

function makeFakeManager(adapter) {
  return {
    moduleId: "napcat",
    instanceId: "inst-1",
    primary: adapter,
    adapter,
    sink: null,
    starts: 0,
    stops: 0,
    startedWith: undefined,
    friendHandler: null,
    setStandardEventSink(sink) {
      this.sink = sink;
      return this;
    },
    start(onEvent) {
      this.starts += 1;
      this.startedWith = onEvent;
      return { ok: true };
    },
    stop() {
      this.stops += 1;
      return { ok: true };
    },
    status() {
      return { state: "running" };
    },
    capabilities() {
      return { text: { support: "supported" } };
    },
    setFriendRequestHandler(handler) {
      this.friendHandler = handler;
      return true;
    },
    decideFriendRequest() {
      return { ok: true };
    },
    get supportsFriendRequests() {
      return true;
    },
  };
}

function count(storage) {
  return Number(
    storage.main.prepare("SELECT COUNT(*) AS n FROM event_locator").get().n,
  );
}

async function makeLedger(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "clotho-t02-isolation-"));
  const storage = new SqliteStorage(root);
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const ledger = await new LedgerRepository(storage).init();
  return { storage, ledger };
}

test("不同路由/账号的同平台事件独立入账与分发，重复事件不重复分发、不跨账号合并", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const accepted = [];
  const duplicates = [];
  const ingress = new IngressService({
    ledger,
    canCollect: () => true,
    onAccepted: (info) => accepted.push(info),
    onDuplicate: (info) => duplicates.push(info),
  });
  const routerErrors = [];
  const router = new IngressRouteDispatcher({
    onError: (error, context) => routerErrors.push({ error, context }),
  });
  const dispatched = [];
  router.register("message.received", (context) => {
    dispatched.push(context);
  });

  const routeA = {
    platform: "onebot",
    namespace: "ns-a",
    botAccountId: "9000",
    conversationType: "private",
    conversationId: "u1",
  };
  const routeB = {
    platform: "onebot",
    namespace: "ns-b",
    botAccountId: "9001",
    conversationType: "private",
    conversationId: "u2",
  };
  const eventA = makeRichEvent({
    route: routeA,
    fact: { platformEventId: "shared-1", senderId: "u1" },
    target: { instanceId: "inst-a", namespace: "ns-a", accountId: "acct-1" },
  });
  const eventB = makeRichEvent({
    route: routeB,
    fact: { platformEventId: "shared-1", senderId: "u2" },
    target: { instanceId: "inst-b", namespace: "ns-b", accountId: "acct-2" },
  });
  const sinkA = createLegacyEventSink({
    ingress,
    router,
    bridgeId: "bridge-a",
    accountId: "acct-1",
    platform: "onebot",
  });
  const sinkB = createLegacyEventSink({
    ingress,
    router,
    bridgeId: "bridge-b",
    accountId: "acct-2",
    platform: "onebot",
  });

  const firstA = await sinkA(eventA);
  const firstB = await sinkB(eventB);
  assert.equal(firstA.ok, true);
  assert.equal(firstA.value.status, "accepted");
  assert.equal(firstB.ok, true);
  assert.equal(firstB.value.status, "accepted");
  assert.notEqual(firstA.value.eventId, firstB.value.eventId);
  assert.equal(count(storage), 2);
  assert.equal(accepted.length, 2);
  assert.equal(dispatched.length, 2);
  assert.equal(routerErrors.length, 0);
  assert.equal(dispatched[0].legacyEvent, eventA);
  assert.equal(dispatched[1].legacyEvent, eventB);
  assert.equal(dispatched[0].standardEvent.accountId, "acct-1");
  assert.equal(dispatched[1].standardEvent.accountId, "acct-2");
  assert.equal(dispatched[0].standardEvent.platformAccountId, "9000");
  assert.equal(dispatched[1].standardEvent.platformAccountId, "9001");
  assert.equal(dispatched[0].standardEvent.namespace, "ns-a");
  assert.equal(dispatched[1].standardEvent.namespace, "ns-b");
  assert.equal(dispatched[0].standardEvent.eventId, firstA.value.eventId);
  assert.equal(dispatched[1].standardEvent.eventId, firstB.value.eventId);

  const replayA = await sinkA(eventA);
  assert.equal(replayA.ok, true);
  assert.equal(replayA.value.status, "duplicate");
  assert.equal(replayA.value.eventId, firstA.value.eventId);
  assert.equal(count(storage), 2);
  assert.equal(accepted.length, 2);
  assert.equal(duplicates.length, 1);
  assert.equal(dispatched.length, 2);

  // 事件 B 仍可正常处理，不受 A 的重复/路由影响。
  const otherB = makeRichEvent({
    route: routeB,
    fact: { platformEventId: "shared-2", senderId: "u2" },
    target: { instanceId: "inst-b", namespace: "ns-b", accountId: "acct-2" },
  });
  const secondB = await sinkB(otherB);
  assert.equal(secondB.ok, true);
  assert.equal(secondB.value.status, "accepted");
  assert.equal(count(storage), 3);
  assert.equal(dispatched.length, 3);
});

test("Router 处理器异常只终止当前事件的剩余处理器，不重试、不毒化其它路由", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const ingress = new IngressService({ ledger, canCollect: () => true });
  const routerErrors = [];
  const router = new IngressRouteDispatcher({
    onError: (error, context) => routerErrors.push({ error, context }),
  });
  const calls = [];
  router.register("message.received", (context) => {
    calls.push(`first:${context.standardEvent.platformEventId}`);
    if (context.standardEvent.platformEventId === "bad-1") {
      throw new Error("handler boom");
    }
  });
  router.register("message.received", (context) => {
    calls.push(`second:${context.standardEvent.platformEventId}`);
  });

  const badRoute = {
    platform: "onebot",
    namespace: "ns-a",
    botAccountId: "9000",
    conversationType: "private",
    conversationId: "u1",
  };
  const goodRoute = {
    platform: "onebot",
    namespace: "ns-b",
    botAccountId: "9001",
    conversationType: "private",
    conversationId: "u2",
  };
  const sinkBad = createLegacyEventSink({
    ingress,
    router,
    bridgeId: "bridge-a",
    accountId: "acct-1",
    platform: "onebot",
  });
  const sinkGood = createLegacyEventSink({
    ingress,
    router,
    bridgeId: "bridge-b",
    accountId: "acct-2",
    platform: "onebot",
  });

  const badEvent = makeRichEvent({
    route: badRoute,
    fact: { platformEventId: "bad-1", senderId: "u1" },
    target: { instanceId: "inst-a", namespace: "ns-a", accountId: "acct-1" },
  });
  const goodEvent = makeRichEvent({
    route: goodRoute,
    fact: { platformEventId: "good-1", senderId: "u2" },
    target: { instanceId: "inst-b", namespace: "ns-b", accountId: "acct-2" },
  });

  const badResult = await sinkBad(badEvent);
  assert.equal(badResult.ok, true);
  assert.equal(badResult.value.status, "accepted");
  assert.equal(routerErrors.length, 1);
  assert.equal(routerErrors[0].error.message, "handler boom");
  assert.equal(routerErrors[0].context.eventId, badResult.value.eventId);
  assert.deepEqual(calls, ["first:bad-1"]);

  const goodResult = await sinkGood(goodEvent);
  assert.equal(goodResult.ok, true);
  assert.equal(goodResult.value.status, "accepted");
  assert.equal(routerErrors.length, 1);
  assert.deepEqual(calls, ["first:bad-1", "first:good-1", "second:good-1"]);
  assert.equal(count(storage), 2);

  // 无重试：不会因为处理器异常再写一次账本或再次调用处理器。
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(count(storage), 2);
  assert.deepEqual(calls, ["first:bad-1", "first:good-1", "second:good-1"]);
});

test("OneBotClientModule：包装现有 Manager/adapter，同一连接，事件经 Ingress/Router，execute 委托 adapter", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const ingress = new IngressService({ ledger, canCollect: () => true });
  const router = new IngressRouteDispatcher();
  const dispatched = [];
  router.register("message.received", (context) => {
    dispatched.push(context);
  });
  const fallback = [];
  const adapter = makeFakeAdapter();
  const manager = makeFakeManager(adapter);
  const module = new OneBotClientModule({
    manager,
    bridgeId: "onebot-bridge",
    platform: "onebot",
    accountId: "acct-1",
    ingress,
    router,
    onLegacyEvent: async (legacyEvent) => {
      fallback.push(legacyEvent);
      return { ok: true, value: { status: "legacy_path" } };
    },
  });

  assert.equal(module.adapter, adapter);
  assert.equal(module.bridge, adapter);
  assert.equal(adapter.startCalls, 0);
  assert.equal(module.started, false);

  const started = await module.start();
  assert.equal(started.ok, true);
  assert.equal(module.started, true);
  assert.equal(manager.starts, 1);
  assert.equal(manager.startedWith, null);
  assert.equal(typeof manager.sink, "function");
  assert.equal(adapter.startCalls, 0);
  assert.equal(adapter.stopCalls, 0);

  const event = makeRichEvent({ route: BASE_ROUTE });
  const first = await manager.sink(event);
  assert.equal(first.ok, true);
  assert.equal(first.value.status, "accepted");
  assert.equal(count(storage), 1);
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].legacyEvent, event);
  assert.equal(dispatched[0].standardEvent.accountId, "acct-1");
  assert.equal(dispatched[0].standardEvent.platformAccountId, "9000");

  const duplicate = await manager.sink(event);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.value.status, "duplicate");
  assert.equal(duplicate.value.eventId, first.value.eventId);
  assert.equal(count(storage), 1);
  assert.equal(dispatched.length, 1);

  const missingEvent = makeRichEvent({
    route: BASE_ROUTE,
    fact: { platformEventId: null },
  });
  const fallbackResult = await manager.sink(missingEvent);
  assert.deepEqual(fallbackResult, { ok: true, value: { status: "legacy_path" } });
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0], missingEvent);
  assert.equal(count(storage), 1);
  assert.equal(dispatched.length, 1);

  // 受控 execute 委托现有 adapter，不新建连接/不直接写账本。
  const target = { userId: "1234" };
  const sent = await module.execute("send", target, { text: "reply" });
  assert.deepEqual(sent, {
    ok: true,
    status: "sent",
    value: { message_id: "out-1" },
  });
  assert.deepEqual(adapter.sent, { target, payload: { text: "reply" } });
  const status = await module.execute("status");
  assert.deepEqual(status, {
    ok: true,
    status: "ok",
    value: { state: "running" },
  });
  const unsupported = await module.execute("no_such_operation");
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, "BRIDGE_OPERATION_UNSUPPORTED");
  assert.equal(adapter.startCalls, 0);
  assert.equal(adapter.stopCalls, 0);

  const handler = () => ({ ok: true });
  assert.equal(module.setFriendRequestHandler(handler), true);
  assert.equal(manager.friendHandler, handler);
  assert.equal(module.supportsFriendRequests, true);

  // 主动上报标准事件：走 Ingress→Router，accepted 才分发。
  const reported = {
    kind: "message.received",
    bridgeId: "onebot-bridge",
    instanceId: "inst-1",
    instanceEpoch: 0,
    platform: "onebot",
    namespace: "default",
    platformAccountId: "9000",
    platformEventId: "m-report",
    occurredAt: 1700000000000,
    receivedAt: 1700000001000,
    senderId: "1234",
    conversation: { type: "private", id: "1234" },
    messageId: "m-report",
    segments: [{ kind: "text", text: "reported" }],
  };
  const reportedResult = await module.reportStandardEvent(reported);
  assert.equal(reportedResult.ok, true);
  assert.equal(reportedResult.value.status, "accepted");
  assert.equal(count(storage), 2);
  assert.equal(dispatched.length, 2);
  assert.equal(dispatched[1].standardEvent.eventId, reportedResult.value.eventId);
  const reportedReplay = await module.reportStandardEvent(reported);
  assert.equal(reportedReplay.value.status, "duplicate");
  assert.equal(count(storage), 2);
  assert.equal(dispatched.length, 2);

  const stopped = await module.stop();
  assert.equal(stopped.ok, true);
  assert.equal(module.started, false);
  assert.equal(manager.stops, 1);
});

test("QqOfficialModule：包装现有 QQAdapter，同一连接，事件经 Ingress/Router，execute 仅 send/like/status，未注册 MODULE_IDS", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const ingress = new IngressService({ ledger, canCollect: () => true });
  const router = new IngressRouteDispatcher();
  const dispatched = [];
  router.register("message.received", (context) => {
    dispatched.push(context);
  });
  const adapter = makeFakeAdapter();
  const module = new QqOfficialModule({
    adapter,
    bridgeId: "qq-official",
    instanceId: "inst-qq",
    moduleId: "qq-official",
    platform: "qq",
    accountId: "acct-qq",
    ingress,
    router,
  });

  assert.equal(module.adapter, adapter);
  assert.equal(adapter.startCalls, 0);

  const started = await module.start();
  assert.equal(started.ok, true);
  assert.equal(module.started, true);
  assert.equal(adapter.startCalls, 1);
  assert.equal(typeof adapter.started, "function");

  const route = {
    platform: "qq",
    namespace: "qq-ns",
    botAccountId: "qq-bot",
    conversationType: "private",
    conversationId: "u9",
  };
  const qqEvent = makeRichEvent({
    route,
    fact: { platformEventId: "qq-m1", senderId: "u9" },
  });
  // 真实 QQAdapter 事件不带 target；target 由模块包装补齐。
  delete qqEvent.target;
  const first = await adapter.started(qqEvent);
  assert.equal(first.ok, true);
  assert.equal(first.value.status, "accepted");
  assert.equal(count(storage), 1);
  assert.equal(dispatched.length, 1);
  const context = dispatched[0];
  assert.equal(context.legacyEvent.fact, qqEvent.fact);
  assert.equal(context.legacyEvent.target.instanceId, "inst-qq");
  assert.equal(context.legacyEvent.target.moduleId, "qq-official");
  assert.equal(context.legacyEvent.target.namespace, "qq-ns");
  assert.equal(context.legacyEvent.target.accountId, "acct-qq");
  assert.equal(context.standardEvent.platform, "qq");
  assert.equal(context.standardEvent.namespace, "qq-ns");
  assert.equal(context.standardEvent.accountId, "acct-qq");
  assert.equal(context.standardEvent.platformAccountId, "qq-bot");
  assert.equal(context.standardEvent.platformEventId, "qq-m1");
  assert.equal(context.standardEvent.messageId, "qq-m1");

  const duplicate = await adapter.started(qqEvent);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.value.status, "duplicate");
  assert.equal(count(storage), 1);
  assert.equal(dispatched.length, 1);

  const target = { userId: "u9" };
  const sent = await module.execute("send", target, { text: "reply" });
  assert.deepEqual(sent, {
    ok: true,
    status: "sent",
    value: { message_id: "out-1" },
  });
  assert.deepEqual(adapter.sent, { target, payload: { text: "reply" } });
  const liked = await module.execute("like", "u9");
  assert.deepEqual(liked, { ok: true, status: "ok", value: { ok: true } });
  assert.equal(adapter.liked, "u9");
  const status = await module.execute("status");
  assert.deepEqual(status, {
    ok: true,
    status: "ok",
    value: { state: "running" },
  });
  const recall = await module.execute("recall", "qq-m1");
  assert.equal(recall.ok, false);
  assert.equal(recall.code, "BRIDGE_OPERATION_UNSUPPORTED");

  assert.deepEqual(Object.values(MODULE_IDS), ["napcat", "luckylillia", "lagrange"]);
  assert.equal(Object.values(MODULE_IDS).includes("qq-official"), false);
  assert.equal(Object.values(MODULE_IDS).includes(module.moduleId), false);

  const stopped = await module.stop();
  assert.equal(stopped.ok, true);
  assert.equal(module.started, false);
  assert.equal(adapter.stopCalls, 1);
});
