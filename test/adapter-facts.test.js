import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { OneBotAdapter } from "../src/adapters/onebot.js";
import { QQAdapter } from "../src/adapters/qq.js";
import { routeKey } from "../src/core/keys.js";

class FakeSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 0;
    this.sent = [];
  }

  send(data) {
    this.sent.push(JSON.parse(String(data)));
  }

  close() {
    this.readyState = 3;
  }

  terminate() {
    this.readyState = 3;
  }

  open() {
    this.readyState = 1;
    this.emit("open");
  }

  receive(value) {
    this.emit("message", Buffer.from(JSON.stringify(value)));
  }
}

function fakeTimers() {
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  return {
    timeouts,
    intervals,
    setTimeout(fn, ms) {
      const id = nextId++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      timeouts.delete(id);
    },
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };
}

function response(status, body = {}, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    _bodyText: text,
    _json: typeof body === "string" ? undefined : body,
    text: async () => text,
    headers: { get: (key) => headers[key] ?? null },
  };
}

function oneBotConfig(overrides = {}) {
  return {
    qq: { enabled: false },
    onebot: {
      enabled: true,
      url: "ws://127.0.0.1:6700/",
      token: "bot-token",
      timeoutMs: 200,
      maxReconnectAttempts: 3,
      ...overrides.onebot,
    },
    policy: {
      paused: false,
      allowedUsers: [],
      allowedGroups: [],
      cooldownMs: 0,
      ...overrides.policy,
    },
  };
}

function qqConfig(overrides = {}) {
  return {
    qq: {
      enabled: true,
      appId: "102030",
      secret: "super-secret",
      sandbox: false,
      maxReconnectAttempts: 3,
      ...overrides.qq,
    },
    onebot: { enabled: false },
    policy: {
      paused: false,
      allowedUsers: [],
      allowedGroups: [],
      cooldownMs: 0,
      ...overrides.policy,
    },
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function makeOneBotAdapter(configRef, sockets, received) {
  return new OneBotAdapter({
    getConfig: () => configRef.config,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    socketFactory: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    timers: fakeTimers(),
  });
}

function privateMessagePayload(overrides = {}) {
  return {
    post_type: "message",
    message_type: "private",
    self_id: 9000,
    user_id: 1234,
    message_id: 201,
    time: 1_700_000_000,
    message: [{ type: "text", data: { text: "hello" } }],
    raw_message: "hello",
    sender: { user_id: 1234 },
    ...overrides,
  };
}

function groupMessagePayload(overrides = {}) {
  return {
    post_type: "message",
    message_type: "group",
    self_id: 9000,
    user_id: 1234,
    group_id: 5678,
    message_id: 101,
    time: 1_700_000_000,
    message: [{ type: "text", data: { text: "chat" } }],
    raw_message: "chat",
    ...overrides,
  };
}

test("OneBot unmentioned group message arrives as a fact without interaction", async () => {
  const sockets = [];
  const received = [];
  const adapter = makeOneBotAdapter({ config: oneBotConfig() }, sockets, received);
  await adapter.start((event) => received.push(event));
  sockets[0].open();
  sockets[0].receive(groupMessagePayload());
  await flush();

  assert.equal(received.length, 1);
  const event = received[0];
  assert.equal(event.interactionEligible, false);
  assert.equal(event.text, "chat");
  assert.equal(event.scope, "group");
  assert.equal(event.groupId, "5678");
  assert.deepEqual(event.fact.route, {
    platform: "onebot",
    namespace: "default",
    botAccountId: "9000",
    conversationType: "group",
    conversationId: "5678",
  });
  assert.equal(event.fact.platformEventId, "101");
  assert.equal(event.fact.kind, "message");
  assert.equal(event.fact.direction, "in");
  assert.equal(event.fact.senderId, "1234");
  assert.equal(event.fact.metadata.mentionedSelf, false);
  assert.equal(event.fact.epoch.length > 0, true);
  assert.equal(event.fact.sequence, 1);
  assert.equal(typeof event.fact.occurredAt, "number");
  assert.equal(event.fact.occurredAt, 1_700_000_000_000);
  assert.equal(event.fact.originalTimestamp, 1_700_000_000);
  assert.equal("payload" in event, false);
  assert.equal("sourceEventIds" in event.fact, false);
  await adapter.stop();
});

test("OneBot paused and allow-list-restricted inbound still yields facts", async () => {
  const sockets = [];
  const received = [];
  const configRef = { config: oneBotConfig({ policy: { paused: true } }) };
  const adapter = makeOneBotAdapter(configRef, sockets, received);
  await adapter.start((event) => received.push(event));
  sockets[0].open();

  sockets[0].receive(privateMessagePayload({ message_id: 201 }));
  await flush();
  assert.equal(received.length, 1);
  assert.equal(received[0].interactionEligible, false);
  assert.equal(received[0].fact.kind, "message");
  assert.equal(received[0].fact.platformEventId, "201");
  await assert.rejects(
    () =>
      adapter.send(
        { scope: "private", userId: "1234", conversationId: "1234" },
        { text: "reply" },
      ),
    (error) => error.code === "POLICY_PAUSED",
  );
  await assert.rejects(
    () => adapter.like("1234", 1),
    (error) => error.code === "POLICY_PAUSED",
  );

  configRef.config = oneBotConfig({ policy: { allowedUsers: ["9999"] } });
  sockets[0].receive(privateMessagePayload({ message_id: 202 }));
  await flush();
  assert.equal(received.length, 2);
  assert.equal(received[1].interactionEligible, false);
  assert.equal(received[1].fact.platformEventId, "202");

  configRef.config = oneBotConfig({ policy: { allowedUsers: ["1234"] } });
  sockets[0].receive(privateMessagePayload({ message_id: 203 }));
  await flush();
  assert.equal(received.length, 3);
  assert.equal(received[2].interactionEligible, true);
  assert.equal(received[2].fact.platformEventId, "203");
  await adapter.stop();
});

test("two OneBot bot accounts route the same message id differently", async () => {
  const socketsA = [];
  const socketsB = [];
  const received = [];
  const configA = { config: oneBotConfig() };
  const configB = { config: oneBotConfig() };
  const adapterA = makeOneBotAdapter(configA, socketsA, received);
  const adapterB = makeOneBotAdapter(configB, socketsB, received);
  await adapterA.start((event) => received.push(event));
  await adapterB.start((event) => received.push(event));
  socketsA[0].open();
  socketsB[0].open();

  const base = privateMessagePayload({ message_id: 55 });
  socketsA[0].receive({ ...base, self_id: 9000 });
  socketsB[0].receive({ ...base, self_id: 9001 });
  await flush();

  assert.equal(received.length, 2);
  const [first, second] = received;
  assert.equal(first.fact.route.botAccountId, "9000");
  assert.equal(second.fact.route.botAccountId, "9001");
  assert.equal(first.fact.platformEventId, "55");
  assert.equal(second.fact.platformEventId, "55");
  assert.notEqual(routeKey(first.fact.route), routeKey(second.fact.route));
  assert.notEqual(first.fact.epoch, second.fact.epoch);
  assert.equal(first.fact.route.namespace, "default");
  assert.equal(second.fact.route.namespace, "default");
  await adapterA.stop();
  await adapterB.stop();
});

test("OneBot recall notices become safe facts and protocol packets do not", async () => {
  const sockets = [];
  const received = [];
  const adapter = makeOneBotAdapter({ config: oneBotConfig() }, sockets, received);
  await adapter.start((event) => received.push(event));
  sockets[0].open();

  sockets[0].receive({ status: "ok", retcode: 0, echo: "unknown-echo" });
  sockets[0].receive({
    post_type: "meta_event",
    meta_event_type: "heartbeat",
    self_id: 9000,
    time: 1,
    status: { online: true },
  });
  sockets[0].receive({
    post_type: "notice",
    notice_type: "group_increase",
    self_id: 9000,
    group_id: 5678,
    user_id: 1234,
    time: 1,
  });
  await flush();
  assert.equal(received.length, 0);

  sockets[0].receive({
    post_type: "notice",
    notice_type: "group_recall",
    self_id: 9000,
    group_id: 5678,
    user_id: 1234,
    operator_id: 1234,
    message_id: 99,
    time: 1_700_000_000,
  });
  await flush();
  assert.equal(received.length, 1);
  const recall = received[0];
  assert.equal(recall.interactionEligible, false);
  assert.equal(recall.fact.kind, "recall");
  assert.equal(recall.fact.platformEventId, "99");
  assert.equal(recall.fact.text, "");
  assert.deepEqual(recall.fact.segments, []);
  assert.deepEqual(recall.fact.route, {
    platform: "onebot",
    namespace: "default",
    botAccountId: "9000",
    conversationType: "group",
    conversationId: "5678",
  });
  assert.equal(recall.fact.metadata.noticeType, "group_recall");
  assert.equal(recall.fact.metadata.operatorId, "1234");
  assert.equal(recall.fact.sequence, 1);
  assert.equal("notice_type" in recall.fact, false);
  assert.equal("notice_type" in recall, false);
  const serialized = JSON.stringify(recall);
  assert.equal(serialized.includes("notice_type"), false);
  assert.equal(serialized.includes("raw_message"), false);

  sockets[0].receive({
    post_type: "notice",
    notice_type: "friend_recall",
    self_id: 9000,
    user_id: 1234,
    message_id: 98,
    time: 1_700_000_010,
  });
  await flush();
  assert.equal(received.length, 2);
  assert.equal(received[1].fact.route.conversationType, "private");
  assert.equal(received[1].fact.route.conversationId, "1234");
  assert.equal(received[1].fact.sequence, 2);
  await adapter.stop();
});

test("QQ chat events produce route facts without signed attachment urls", async () => {
  let socket;
  const received = [];
  const timers = fakeTimers();
  const adapter = new QQAdapter({
    getConfig: () => qqConfig(),
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    fetch: async (url) => {
      if (url.includes("/app/getAppAccessToken")) {
        return response(200, { access_token: "access", expires_in: 7200 });
      }
      if (url.endsWith("/gateway")) {
        return response(200, { url: "wss://gateway.example/ws" });
      }
      return response(200, { id: "out" });
    },
    socketFactory: () => {
      socket = new FakeSocket();
      return socket;
    },
    timers,
  });
  await adapter.start((event) => received.push(event));
  socket.open();
  socket.receive({ op: 10, d: { heartbeat_interval: 30_000 } });
  socket.receive({ op: 0, s: 1, t: "READY", d: { session_id: "s" } });

  socket.receive({
    op: 0,
    s: 2,
    t: "C2C_MESSAGE_CREATE",
    d: {
      id: "msg-1",
      content: "hello",
      timestamp: "2026-10-19T00:00:00Z",
      author: { user_openid: "user-openid" },
      attachments: [
        { content_type: "image/png", url: "https://signed.example/image?token=secret" },
      ],
    },
  });
  await flush();
  assert.equal(received.length, 1);
  const c2c = received[0];
  assert.equal(c2c.interactionEligible, true);
  assert.deepEqual(c2c.fact.route, {
    platform: "qq",
    namespace: "default",
    botAccountId: "102030",
    conversationType: "private",
    conversationId: "user-openid",
  });
  assert.equal(c2c.fact.kind, "message");
  assert.equal(c2c.fact.direction, "in");
  assert.equal(c2c.fact.text, "hello");
  assert.equal(c2c.fact.occurredAt, Date.parse("2026-10-19T00:00:00Z"));
  assert.equal(c2c.fact.originalTimestamp, "2026-10-19T00:00:00Z");
  assert.deepEqual(c2c.fact.segments, [
    { type: "text", data: { text: "hello" } },
    { type: "image", data: { contentType: "image/png" } },
  ]);
  assert.equal(JSON.stringify(c2c.fact).includes("signed.example"), false);
  assert.equal(JSON.stringify(c2c.fact).includes("secret"), false);
  assert.equal(c2c.attachments[0].type, "image");
  assert.match(c2c.attachments[0].url, /signed\.example/);

  socket.receive({
    op: 0,
    s: 3,
    t: "GROUP_AT_MESSAGE_CREATE",
    d: {
      id: "msg-2",
      content: "group hello",
      timestamp: 1_760_000_000,
      author: { member_openid: "member-1" },
      group_openid: "group-1",
    },
  });
  await flush();
  assert.equal(received.length, 2);
  const group = received[1];
  assert.equal(group.interactionEligible, true);
  assert.equal(group.fact.route.conversationType, "group");
  assert.equal(group.fact.route.conversationId, "group-1");
  assert.equal(group.fact.senderId, "member-1");
  assert.equal(group.fact.occurredAt, 1_760_000_000_000);
  assert.equal(group.fact.originalTimestamp, 1_760_000_000);
  assert.equal("sourceEventIds" in group.fact, false);
  await adapter.stop();
});

test("QQ bot-authored and paused inbound yields facts without interaction", async () => {
  let socket;
  const received = [];
  const requests = [];
  const timers = fakeTimers();
  const configRef = { config: qqConfig({ policy: { paused: true } }) };
  const adapter = new QQAdapter({
    getConfig: () => configRef.config,
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    fetch: async (url) => {
      requests.push(url);
      if (url.includes("/app/getAppAccessToken")) {
        return response(200, { access_token: "access", expires_in: 7200 });
      }
      if (url.endsWith("/gateway")) {
        return response(200, { url: "wss://gateway.example/ws" });
      }
      return response(200, { id: "out" });
    },
    socketFactory: () => {
      socket = new FakeSocket();
      return socket;
    },
    timers,
  });
  await adapter.start((event) => received.push(event));
  socket.open();
  socket.receive({ op: 10, d: { heartbeat_interval: 30_000 } });
  socket.receive({ op: 0, s: 1, t: "READY", d: { session_id: "s" } });

  socket.receive({
    op: 0,
    s: 2,
    t: "C2C_MESSAGE_CREATE",
    d: { id: "msg-paused", content: "hello", author: { user_openid: "user-1" } },
  });
  await flush();
  assert.equal(received.length, 1);
  assert.equal(received[0].interactionEligible, false);
  await assert.rejects(
    () =>
      adapter.send(
        { id: "msg-paused", scope: "private", conversationId: "user-1" },
        { text: "reply" },
      ),
    (error) => error.code === "POLICY_PAUSED",
  );
  assert.equal(requests.filter((url) => url.includes("/messages")).length, 0);

  configRef.config = qqConfig();
  socket.receive({
    op: 0,
    s: 3,
    t: "GROUP_AT_MESSAGE_CREATE",
    d: {
      id: "msg-bot",
      content: "bot hello",
      author: { member_openid: "bot-openid", bot: true },
      group_openid: "group-1",
    },
  });
  socket.receive({ op: 0, s: 4, t: "FRIEND_ADD", d: { openid: "user-1" } });
  await flush();
  assert.equal(received.length, 2);
  assert.equal(received[1].interactionEligible, false);
  assert.equal(received[1].fact.metadata.botAuthor, true);
  assert.equal(received[1].fact.route.conversationType, "group");
  await adapter.stop();
});
