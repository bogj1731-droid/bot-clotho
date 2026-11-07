import assert from "node:assert/strict";
import test from "node:test";

import { assertEvent, assertRoute, fail, ok } from "../src/core/contracts.js";
import { dedupeKey, identityKey, routeKey } from "../src/core/keys.js";

const BASE_TIME = Date.UTC(2026, 10, 7, 12, 0, 0);

function makeRoute(overrides = {}) {
  return {
    platform: "onebot",
    namespace: "default",
    botAccountId: "10001",
    conversationType: "private",
    conversationId: "20002",
    ...overrides,
  };
}

function makeEvent(overrides = {}) {
  return {
    route: makeRoute(),
    platformEventId: "message-1",
    kind: "message",
    direction: "in",
    senderId: "20002",
    text: "合成样本",
    segments: [],
    occurredAt: BASE_TIME,
    receivedAt: BASE_TIME + 1000,
    originalTimestamp: 1762516800,
    replyToKey: null,
    epoch: "epoch-1",
    sequence: 1,
    metadata: {},
    ...overrides,
  };
}

test("routeKey 使用固定五元组并区分 bot、namespace 与会话", () => {
  assert.deepEqual(JSON.parse(routeKey(makeRoute())), [
    "onebot",
    "default",
    "10001",
    "private",
    "20002",
  ]);
  const base = routeKey(makeRoute());
  const variants = [
    { platform: "qq" },
    { namespace: "another" },
    { botAccountId: "10002" },
    { conversationType: "group" },
    { conversationId: "20003" },
  ];
  for (const variant of variants) {
    assert.notEqual(routeKey(makeRoute(variant)), base, JSON.stringify(variant));
  }
});

test("routeKey 对分隔符、控制字符与 Unicode 不产生歧义", () => {
  const left = makeRoute({
    platform: "onebot|ns",
    namespace: "a",
    botAccountId: "b",
  });
  const right = makeRoute({
    platform: "onebot",
    namespace: "ns|a",
    botAccountId: "b",
  });
  assert.notEqual(routeKey(left), routeKey(right));

  const tricky = makeRoute({
    namespace: "ns|\u0000\n\"👩‍👩‍👧‍👦",
    botAccountId: "bot,\",]",
  });
  assert.deepEqual(JSON.parse(routeKey(tricky)), [
    "onebot",
    "ns|\u0000\n\"👩‍👩‍👧‍👦",
    "bot,\",]",
    "private",
    "20002",
  ]);
});

test("routeKey 不受属性顺序与额外字段影响", () => {
  const reordered = {
    conversationId: "20002",
    conversationType: "private",
    botAccountId: "10001",
    namespace: "default",
    platform: "onebot",
    ignored: "extra",
  };
  assert.equal(routeKey(reordered), routeKey(makeRoute()));
  const original = makeRoute();
  routeKey(original);
  assert.deepEqual(original, makeRoute());
});

test("assertRoute 拒绝缺失、空串、数值 ID 与非法会话类型", () => {
  assert.doesNotThrow(() => assertRoute(makeRoute()));
  const invalid = [
    null,
    {},
    makeRoute({ platform: undefined }),
    makeRoute({ namespace: "" }),
    makeRoute({ namespace: "   " }),
    makeRoute({ botAccountId: 10001 }),
    makeRoute({ conversationType: "channel" }),
    makeRoute({ conversationId: "" }),
  ];
  for (const route of invalid) {
    assert.throws(() => assertRoute(route), TypeError);
  }
});

test("数值 ID 不被静默取整，超大字符串 ID 仍保持区分", () => {
  assert.throws(
    () => routeKey(makeRoute({ botAccountId: 9007199254740992 })),
    TypeError,
  );
  assert.throws(
    () => routeKey(makeRoute({ conversationId: 9007199254740993n })),
    TypeError,
  );
  assert.notEqual(
    routeKey(makeRoute({ botAccountId: "9007199254740992" })),
    routeKey(makeRoute({ botAccountId: "9007199254740993" })),
  );
});

test("identityKey 使用三元组并区分 platform、namespace 与外部 ID", () => {
  const baseRef = {
    platform: "onebot",
    namespace: "default",
    externalId: "20002",
  };
  assert.deepEqual(JSON.parse(identityKey(baseRef)), [
    "onebot",
    "default",
    "20002",
  ]);
  const base = identityKey(baseRef);
  const variants = [
    { ...baseRef, platform: "qq" },
    { ...baseRef, namespace: "another" },
    { ...baseRef, externalId: "20003" },
  ];
  for (const ref of variants) {
    assert.notEqual(identityKey(ref), base, JSON.stringify(ref));
  }
  assert.notEqual(
    identityKey({ platform: "onebot|default", namespace: "x", externalId: "u" }),
    identityKey({ platform: "onebot", namespace: "default|x", externalId: "u" }),
  );
  assert.notEqual(
    identityKey({ ...baseRef, externalId: "9007199254740992" }),
    identityKey({ ...baseRef, externalId: "9007199254740993" }),
  );
  assert.throws(() => identityKey({ ...baseRef, externalId: 20002 }), TypeError);
  assert.throws(() => identityKey({ ...baseRef, externalId: "" }), TypeError);
});

test("三类稳定键互不复用且都是可解析的 JSON 元组", () => {
  const keys = [
    routeKey(makeRoute()),
    identityKey({
      platform: "onebot",
      namespace: "default",
      externalId: "10001",
    }),
    dedupeKey(makeEvent()),
  ];
  for (const key of keys) {
    assert.equal(typeof key, "string");
    assert.ok(Array.isArray(JSON.parse(key)));
  }
  assert.equal(new Set(keys).size, keys.length);
});

test("dedupeKey 强键区分路由、kind、direction 与平台事件 ID", () => {
  assert.deepEqual(JSON.parse(dedupeKey(makeEvent())), [
    "onebot",
    "default",
    "10001",
    "private",
    "20002",
    "message",
    "in",
    "message-1",
  ]);
  const base = dedupeKey(makeEvent());
  const variants = [
    makeEvent({ route: makeRoute({ botAccountId: "10002" }) }),
    makeEvent({ route: makeRoute({ namespace: "another" }) }),
    makeEvent({ route: makeRoute({ conversationType: "group" }) }),
    makeEvent({ kind: "recall" }),
    makeEvent({ direction: "out" }),
    makeEvent({ platformEventId: "message-2" }),
  ];
  for (const event of variants) {
    assert.notEqual(dedupeKey(event), base);
  }
  assert.equal(
    dedupeKey(makeEvent({ text: "重放正文", metadata: { trace: 1 } })),
    base,
  );
});

test("强去重跨年不受 occurredAt、receivedAt 与弱序号影响", () => {
  const olderYear = makeEvent({
    occurredAt: Date.UTC(2023, 0, 1),
    receivedAt: Date.UTC(2026, 10, 7),
    originalTimestamp: 1672531200,
    epoch: "old-process",
    sequence: 9,
  });
  const newerYear = makeEvent({
    occurredAt: Date.UTC(2025, 11, 31, 23, 59, 59),
    receivedAt: Date.UTC(2026, 10, 7, 1),
    originalTimestamp: 1767225599,
  });
  assert.equal(dedupeKey(olderYear), dedupeKey(newerYear));
});

test("缺平台 ID 时使用显式 weak 键并包含 epoch 与 sequence", () => {
  const weakEvent = makeEvent({
    platformEventId: null,
    epoch: "boot-7",
    sequence: 42,
  });
  assert.deepEqual(JSON.parse(dedupeKey(weakEvent)), [
    "onebot",
    "default",
    "10001",
    "private",
    "20002",
    "message",
    "in",
    "weak",
    "boot-7",
    42,
  ]);
  assert.ok(dedupeKey(weakEvent).includes("\"weak\""));
  assert.notEqual(
    dedupeKey({ ...weakEvent, epoch: "boot-8" }),
    dedupeKey(weakEvent),
  );
  assert.notEqual(
    dedupeKey({ ...weakEvent, sequence: 43 }),
    dedupeKey(weakEvent),
  );
  assert.equal(
    dedupeKey({ ...weakEvent, occurredAt: Date.UTC(2024, 6, 1) }),
    dedupeKey(weakEvent),
  );
});

test("weak 键与 strong 键不会碰撞", () => {
  const weak = dedupeKey(
    makeEvent({ platformEventId: null, epoch: "message-1", sequence: 1 }),
  );
  const strong = dedupeKey(makeEvent({ platformEventId: "message-1" }));
  assert.notEqual(weak, strong);
  assert.notEqual(
    dedupeKey(makeEvent({ platformEventId: "null", epoch: "x", sequence: 0 })),
    dedupeKey(makeEvent({ platformEventId: null, epoch: "null", sequence: 0 })),
  );
});

test("weak 去重拒绝无效 epoch 与序号", () => {
  const invalid = [
    { epoch: "" },
    { epoch: "   " },
    { epoch: 7 },
    { sequence: -1 },
    { sequence: 1.5 },
    { sequence: "1" },
    { sequence: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const overrides of invalid) {
    assert.throws(
      () => dedupeKey(makeEvent({ platformEventId: null, ...overrides })),
      TypeError,
      JSON.stringify(overrides),
    );
  }
});

test("assertEvent 接受完整最小事件并拒绝关键字段错误", () => {
  assert.doesNotThrow(() => assertEvent(makeEvent()));
  assert.doesNotThrow(() =>
    assertEvent(
      makeEvent({
        platformEventId: null,
        senderId: null,
        replyToKey: null,
        originalTimestamp: null,
      }),
    ),
  );
  assert.doesNotThrow(() =>
    assertEvent(makeEvent({ originalTimestamp: 1762516800.5 })),
  );

  const invalid = [
    makeEvent({ route: null }),
    makeEvent({ platformEventId: undefined }),
    makeEvent({ platformEventId: 100 }),
    makeEvent({ platformEventId: "" }),
    makeEvent({ kind: "" }),
    makeEvent({ direction: "incoming" }),
    makeEvent({ senderId: 20002 }),
    makeEvent({ text: null }),
    makeEvent({ segments: {} }),
    makeEvent({ occurredAt: "2026-11-07T12:00:00Z" }),
    makeEvent({ occurredAt: 1.5 }),
    makeEvent({ occurredAt: -1 }),
    makeEvent({ receivedAt: Number.NaN }),
    makeEvent({ receivedAt: Number.MAX_SAFE_INTEGER + 1 }),
    makeEvent({ originalTimestamp: true }),
    makeEvent({ originalTimestamp: Number.POSITIVE_INFINITY }),
    makeEvent({ replyToKey: "" }),
    makeEvent({ epoch: "" }),
    makeEvent({ sequence: -1 }),
    makeEvent({ sequence: 2.5 }),
    makeEvent({ metadata: [] }),
    makeEvent({ metadata: null }),
  ];
  for (const event of invalid) {
    assert.throws(() => assertEvent(event), TypeError);
  }
});

test("ok/fail 返回固定最小结果结构", () => {
  assert.deepEqual(ok(0), { ok: true, value: 0 });
  assert.deepEqual(ok(null), { ok: true, value: null });
  assert.deepEqual(fail("INVALID_EVENT", "字段错误"), {
    ok: false,
    code: "INVALID_EVENT",
    retryable: false,
    message: "字段错误",
  });
  assert.deepEqual(
    fail("STORAGE_UNAVAILABLE", "写队列不可用", { retryable: true }),
    {
      ok: false,
      code: "STORAGE_UNAVAILABLE",
      retryable: true,
      message: "写队列不可用",
    },
  );
  assert.throws(() => fail("", "x"), TypeError);
  assert.throws(() => fail("CODE", 1), TypeError);
  assert.throws(() => fail("CODE", "x", { retryable: "yes" }), TypeError);
});
