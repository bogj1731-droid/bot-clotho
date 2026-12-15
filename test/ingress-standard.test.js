import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  admitStandardEvent,
  verifyStandardEventRegistration,
} from "../src/bridges/contract-v1/events.js";
import { IngressRouteDispatcher } from "../src/hub/ingress-router.js";
import { IngressService } from "../src/hub/ingress.js";
import { LedgerRepository } from "../src/modules/ledger/repository.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

function registration(overrides = {}) {
  return {
    bridgeId: "bridge-onebot",
    instanceId: "inst-1",
    instanceEpoch: 0,
    platform: "onebot",
    namespace: "default",
    accounts: { "9000": "acct-1" },
    ...overrides,
  };
}

function reported(overrides = {}) {
  return {
    kind: "message.received",
    bridgeId: "bridge-onebot",
    instanceId: "inst-1",
    instanceEpoch: 0,
    platform: "onebot",
    namespace: "default",
    platformAccountId: "9000",
    platformEventId: "m-1",
    occurredAt: 1700000000000,
    receivedAt: 1700000001000,
    senderId: "user-1",
    conversation: { type: "private", id: "user-1" },
    messageId: "m-1",
    segments: [{ kind: "text", text: "hello" }],
    ...overrides,
  };
}

function legacyEvent(overrides = {}) {
  const base = {
    route: {
      platform: "onebot",
      namespace: "default",
      botAccountId: "9000",
      conversationType: "private",
      conversationId: "user-1",
    },
    platformEventId: "legacy-1",
    kind: "message",
    direction: "in",
    senderId: "user-1",
    text: "hello",
    segments: [{ type: "text", data: { text: "hello" } }],
    occurredAt: 1700000000000,
    receivedAt: 1700000001000,
    originalTimestamp: "1700000000000",
    replyToKey: null,
    epoch: "epoch-1",
    sequence: 1,
    metadata: {},
    ...overrides,
  };
  return base;
}

function count(storage) {
  return Number(
    storage.main.prepare("SELECT COUNT(*) AS n FROM event_locator").get().n,
  );
}

async function makeLedger(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "clotho-t02-ingress-"));
  const storage = new SqliteStorage(root);
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const ledger = await new LedgerRepository(storage).init();
  return { storage, ledger };
}

function errorCode(fn) {
  try {
    fn();
  } catch (error) {
    return error.code;
  }
  return null;
}

test("verifyStandardEventRegistration 纯预检：补全账号/时间、不分配 eventId、沿用错误码", () => {
  const verified = verifyStandardEventRegistration(
    reported(),
    registration(),
    { receivedAt: 1700000005000 },
  );
  assert.equal(verified.ok, true);
  assert.deepEqual(verified.value, {
    accountId: "acct-1",
    receivedAt: 1700000005000,
    occurredAt: 1700000000000,
  });
  assert.equal("eventId" in verified.value, false);

  const admitted = admitStandardEvent(reported(), registration(), {
    eventId: "evt-host",
  });
  assert.equal(admitted.eventId, "evt-host");
  assert.equal(admitted.accountId, "acct-1");
  assert.equal(admitted.receivedAt, 1700000001000);
  assert.equal(admitted.occurredAt, 1700000000000);

  assert.equal(
    errorCode(() =>
      verifyStandardEventRegistration(reported(), registration({ platform: "qq" })),
    ),
    "BRIDGE_SOURCE_CONFLICT",
  );
  assert.equal(
    errorCode(() =>
      verifyStandardEventRegistration(
        reported(),
        registration({ instanceEpoch: 1 }),
      ),
    ),
    "BRIDGE_EPOCH_STALE",
  );
  assert.equal(
    errorCode(() =>
      verifyStandardEventRegistration(reported(), registration({ accounts: null })),
    ),
    "BRIDGE_ACCOUNT_UNRESOLVED",
  );
  assert.equal(
    errorCode(() =>
      verifyStandardEventRegistration(reported(), registration(), {
        accountId: "acct-2",
      }),
    ),
    "BRIDGE_ACCOUNT_CONFLICT",
  );
  const mapped = verifyStandardEventRegistration(
    reported(),
    registration({ accounts: { "9000": "acct-2" } }),
  );
  assert.equal(mapped.value.accountId, "acct-2");
  assert.equal(
    errorCode(() =>
      verifyStandardEventRegistration(
        reported({ accountId: "acct-1" }),
        registration({ accounts: null }),
      ),
    ),
    "BRIDGE_ACCOUNT_UNRESOLVED",
  );

  // admission 显式账号在无账号映射时也能解析，但必须通过允许列表。
  const viaAdmission = verifyStandardEventRegistration(
    reported(),
    registration({ accounts: null, accountIds: ["acct-1"] }),
    { accountId: "acct-1" },
  );
  assert.equal(viaAdmission.value.accountId, "acct-1");
  assert.equal(
    errorCode(() =>
      verifyStandardEventRegistration(
        reported(),
        registration({ accounts: null, accountIds: ["acct-9"] }),
        { accountId: "acct-1" },
      ),
    ),
    "BRIDGE_ACCOUNT_CONFLICT",
  );
});

test("acceptStandard：accepted 入账一次，重复幂等，仅 accepted 触发 onAccepted", async (t) => {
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

  const first = await ingress.acceptStandard(reported(), {
    registration: registration(),
  });
  assert.equal(first.ok, true);
  assert.equal(first.value.status, "accepted");
  assert.equal(typeof first.value.eventId, "string");
  assert.equal(first.value.standardEvent.eventId, first.value.eventId);
  assert.equal(first.value.standardEvent.accountId, "acct-1");
  assert.equal(first.value.standardEvent.receivedAt, 1700000001000);
  assert.equal(first.value.standardEvent.occurredAt, 1700000000000);
  assert.equal(first.value.standardEvent.platformEventId, "m-1");
  assert.equal(count(storage), 1);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].eventId, first.value.eventId);
  assert.equal(accepted[0].status, "accepted");
  assert.equal(accepted[0].event.route.platform, "onebot");
  assert.equal(accepted[0].standardEvent.eventId, first.value.eventId);
  assert.equal(duplicates.length, 0);

  const second = await ingress.acceptStandard(reported(), {
    registration: registration(),
  });
  assert.equal(second.ok, true);
  assert.equal(second.value.status, "duplicate");
  assert.equal(second.value.eventId, first.value.eventId);
  assert.equal(second.value.standardEvent.eventId, first.value.eventId);
  assert.equal(count(storage), 1);
  assert.equal(accepted.length, 1);
  assert.equal(duplicates.length, 1);
  assert.equal(duplicates[0].status, "duplicate");

  // 旧 accept 形状保持不变：只返回 eventId/status。
  const oldAccepted = await ingress.accept(legacyEvent());
  assert.deepEqual(Object.keys(oldAccepted.value).sort(), ["eventId", "status"]);
  assert.equal(oldAccepted.value.status, "accepted");
  const oldDuplicate = await ingress.accept(legacyEvent());
  assert.equal(oldDuplicate.value.status, "duplicate");
  assert.equal(oldDuplicate.value.eventId, oldAccepted.value.eventId);
});

test("acceptStandard：注册冲突、缺原生 ID、无 conversion、not_collected 均零落盘", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const accepted = [];
  const ingress = new IngressService({
    ledger,
    canCollect: () => true,
    onAccepted: (info) => {
      accepted.push(info);
    },
  });

  const conflict = await ingress.acceptStandard(
    reported({ platform: "qq" }),
    { registration: registration() },
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "BRIDGE_SOURCE_CONFLICT");

  const stale = await ingress.acceptStandard(reported(), {
    registration: registration({ instanceEpoch: 3 }),
  });
  assert.equal(stale.code, "BRIDGE_EPOCH_STALE");

  const unresolved = await ingress.acceptStandard(reported(), {
    registration: registration({ accounts: null }),
  });
  assert.equal(unresolved.code, "BRIDGE_ACCOUNT_UNRESOLVED");

  const invalid = await ingress.acceptStandard(
    reported({ kind: "bogus.kind" }),
    { registration: registration() },
  );
  assert.equal(invalid.code, "BRIDGE_STANDARD_EVENT_INVALID");

  // 消息缺少原生 platformEventId 时不能合成强键；没有原入站 epoch/sequence 必须拒绝。
  const noNativeId = reported({
    platformEventId: null,
    messageId: "local-1",
  });
  const noKey = await ingress.acceptStandard(noNativeId, {
    registration: registration(),
  });
  assert.equal(noKey.ok, false);
  assert.equal(noKey.code, "BRIDGE_EVENT_KEY_UNRESOLVED");
  assert.equal(count(storage), 0);

  // 提供原入站 epoch/sequence 后走弱键路径。
  const weak = await ingress.acceptStandard(noNativeId, {
    registration: registration(),
    conversion: { epoch: "epoch-1", sequence: 7 },
  });
  assert.equal(weak.ok, true);
  assert.equal(weak.value.status, "accepted");
  assert.equal(count(storage), 1);
  const weakDuplicate = await ingress.acceptStandard(noNativeId, {
    registration: registration(),
    conversion: { epoch: "epoch-1", sequence: 7 },
  });
  assert.equal(weakDuplicate.value.status, "duplicate");
  assert.equal(count(storage), 1);
  const weakNew = await ingress.acceptStandard(noNativeId, {
    registration: registration(),
    conversion: { epoch: "epoch-1", sequence: 8 },
  });
  assert.equal(weakNew.value.status, "accepted");
  assert.equal(count(storage), 2);
  assert.equal(accepted.length, 2);

  let collected = false;
  const gated = new IngressService({
    ledger,
    canCollect: () => collected,
  });
  const notCollected = await gated.acceptStandard(
    reported({ platformEventId: "m-2", messageId: "m-2" }),
    { registration: registration() },
  );
  assert.equal(notCollected.ok, true);
  assert.deepEqual(notCollected.value, {
    eventId: null,
    status: "not_collected",
    standardEvent: null,
  });
  assert.equal(count(storage), 2);
  collected = true;
});

test("acceptStandard：hook 异常不影响入账；重建失败保留账本事件号且不触发 onAccepted", async (t) => {
  const { storage, ledger } = await makeLedger(t);
  const hookErrors = [];
  let acceptedCount = 0;
  const ingress = new IngressService({
    ledger,
    canCollect: () => true,
    onAccepted: () => {
      acceptedCount += 1;
      throw new Error("hook boom");
    },
    onHookError: (error, event) => {
      hookErrors.push({ error, event });
    },
  });

  const accepted = await ingress.acceptStandard(reported(), {
    registration: registration(),
  });
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.status, "accepted");
  assert.equal(acceptedCount, 1);
  assert.equal(hookErrors.length, 1);
  assert.equal(hookErrors[0].error.message, "hook boom");
  assert.equal(hookErrors[0].event.platformEventId, "m-1");
  assert.equal(count(storage), 1);

  // 上报自带 eventId 与账本分配值冲突：账本事实保留，重建失败返回 ledgerEventId，
  // 不调用 onAccepted，也不重复登记。
  let rebuildAccepted = 0;
  const rebuildIngress = new IngressService({
    ledger,
    canCollect: () => true,
    onAccepted: () => {
      rebuildAccepted += 1;
    },
  });
  const rebuild = await rebuildIngress.acceptStandard(
    reported({
      platformEventId: "m-3",
      messageId: "m-3",
      eventId: "reported-evt",
    }),
    { registration: registration() },
  );
  assert.equal(rebuild.ok, false);
  assert.equal(rebuild.code, "BRIDGE_EVENT_ID_CONFLICT");
  assert.equal(typeof rebuild.details.ledgerEventId, "string");
  assert.notEqual(rebuild.details.ledgerEventId, "reported-evt");
  assert.equal(rebuildAccepted, 0);
  assert.equal(count(storage), 2);

  const replay = await rebuildIngress.acceptStandard(
    reported({ platformEventId: "m-3", messageId: "m-3" }),
    { registration: registration() },
  );
  assert.equal(replay.ok, true);
  assert.equal(replay.value.status, "duplicate");
  assert.equal(replay.value.eventId, rebuild.details.ledgerEventId);
  assert.equal(count(storage), 2);
});

test("IngressRouteDispatcher：同 route 串行、跨 route 并行、同 kind 顺序、异常停止后续", async () => {
  const errors = [];
  const dispatcher = new IngressRouteDispatcher({
    onError: (error, context) => {
      errors.push({ error, context });
    },
  });

  const routeA = { platform: "onebot", namespace: "default", botAccountId: "9000", conversationType: "private", conversationId: "u1" };
  const routeB = { ...routeA, conversationId: "u2" };
  const makeEvent = (route, platformEventId) => ({
    standardEvent: { kind: "message.received", platformEventId },
    legacyEvent: { route, platformEventId, kind: "message", direction: "in" },
    eventId: `evt-${platformEventId}`,
  });

  const order = [];
  dispatcher.register("message.received", async ({ standardEvent }) => {
    order.push(`h1:start:${standardEvent.platformEventId}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
    order.push(`h1:end:${standardEvent.platformEventId}`);
  });
  dispatcher.register("message.received", ({ standardEvent }) => {
    order.push(`h2:${standardEvent.platformEventId}`);
  });

  await dispatcher.dispatch(makeEvent(routeA, "a1"));
  assert.deepEqual(order, ["h1:start:a1", "h1:end:a1", "h2:a1"]);

  // 同一 route 的第二个事件必须等第一个完成；不同 route 可并行开始。
  order.length = 0;
  let releaseA1;
  const gateA1 = new Promise((resolve) => {
    releaseA1 = resolve;
  });
  let releaseB1;
  const gateB1 = new Promise((resolve) => {
    releaseB1 = resolve;
  });
  const local = new IngressRouteDispatcher();
  local.register("message.received", async ({ standardEvent }) => {
    order.push(`start:${standardEvent.platformEventId}`);
    if (standardEvent.platformEventId === "a1") await gateA1;
    if (standardEvent.platformEventId === "b1") await gateB1;
    order.push(`end:${standardEvent.platformEventId}`);
  });
  const pending = [
    local.dispatch(makeEvent(routeA, "a1")),
    local.dispatch(makeEvent(routeA, "a2")),
    local.dispatch(makeEvent(routeB, "b1")),
  ];
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(order.sort(), ["start:a1", "start:b1"]);
  assert.equal(order.includes("start:a2"), false);
  releaseA1();
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(order.includes("start:a2"), true);
  assert.equal(order.includes("end:b1"), false);
  releaseB1();
  const results = await Promise.all(pending);
  assert.deepEqual(results.map((r) => r.handled), [1, 1, 1]);

  // 处理器异常交给 onError，停止该事件剩余处理器，且不毒化后续事件。
  const seen = [];
  const failingErrors = [];
  const failing = new IngressRouteDispatcher({
    onError: (error, context) => {
      failingErrors.push({ error, context });
    },
  });
  let unregisterSecond = null;
  failing.register("poke", ({ eventId }) => {
    seen.push(`first:${eventId}`);
    if (eventId === "evt-bad") throw new Error("boom");
  });
  unregisterSecond = failing.register("poke", ({ eventId }) => {
    seen.push(`second:${eventId}`);
  });
  const pokeEvent = (eventId) => ({
    standardEvent: { kind: "poke" },
    legacyEvent: { route: routeA, kind: "poke", direction: "in" },
    eventId,
  });
  const bad = await failing.dispatch(pokeEvent("evt-bad"));
  assert.equal(bad.handled, 0);
  assert.equal(bad.errors, 1);
  assert.deepEqual(seen, ["first:evt-bad"]);
  assert.equal(failingErrors.length, 1);
  assert.equal(failingErrors[0].error.message, "boom");
  assert.equal(failingErrors[0].context.kind, "poke");
  assert.equal(failingErrors[0].context.eventId, "evt-bad");
  assert.equal(typeof failingErrors[0].context.routeId, "string");
  assert.equal(typeof failingErrors[0].context.handlerId, "number");

  const good = await failing.dispatch(pokeEvent("evt-good"));
  assert.equal(good.handled, 2);
  assert.equal(good.errors, 0);
  assert.deepEqual(seen, ["first:evt-bad", "first:evt-good", "second:evt-good"]);

  // filter 为 false 时跳过；注销后不再执行。
  const filtered = [];
  const filteredDispatcher = new IngressRouteDispatcher();
  filteredDispatcher.register(
    "message.received",
    ({ eventId }) => filtered.push(eventId),
    { filter: ({ legacyEvent }) => legacyEvent.platformEventId !== "skip" },
  );
  const unregister = filteredDispatcher.register(
    "message.received",
    ({ eventId }) => filtered.push(`late:${eventId}`),
  );
  await filteredDispatcher.dispatch(makeEvent(routeA, "skip"));
  await filteredDispatcher.dispatch(makeEvent(routeA, "run"));
  assert.deepEqual(filtered, ["late:evt-skip", "evt-run", "late:evt-run"]);
  assert.equal(unregister(), true);
  assert.equal(unregister(), false);
  await filteredDispatcher.dispatch(makeEvent(routeA, "run2"));
  assert.deepEqual(filtered, [
    "late:evt-skip",
    "evt-run",
    "late:evt-run",
    "evt-run2",
  ]);
  assert.equal(unregisterSecond(), true);
  assert.throws(() => dispatcher.register("poke", "not-a-function"), TypeError);
  assert.equal(errors.length, 0);
});
