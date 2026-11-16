/**
 * Bridge P2/P3 定向验收：LLBot 与 Lagrange.OneBot 共用 OneBot 11 标准边界。
 *
 * 只使用合成假 socket，经真实 OneBotAdapter 验证 Bearer、登录账号核验、
 * 私聊/群聊文本与图片发送、未知扩展不落请求、不串 NapCat 声明。不连接
 * 真实后端/账号，也不声称上游版本或配置已核验。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { createBridgeManager } from "../src/bridges/manager.js";
import { getBridgeModule } from "../src/bridges/registry.js";
import { lagrangeProfile } from "../src/bridges/lagrange.js";
import { luckylilliaProfile } from "../src/bridges/luckylillia.js";
import { routeKey, dedupeKey } from "../src/core/keys.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settle() {
  await flush();
  await flush();
  await flush();
}

class FakeSocket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.readyState = 1;
    this.sent = [];
  }

  send(raw) {
    this.sent.push(JSON.parse(raw));
  }

  close() {
    this.readyState = 3;
    this.emit("close");
  }

  terminate() {
    this.close();
  }

  open() {
    this.emit("open");
  }

  receive(payload) {
    this.emit("message", JSON.stringify(payload));
  }

  respond(echo, data) {
    this.receive({ echo, status: "ok", retcode: 0, data });
  }

  requests(action) {
    return this.sent.filter((request) => request.action === action);
  }
}

function privateMessage({ messageId = 101, userId = 1234, text = "hello" } = {}) {
  return {
    post_type: "message",
    message_type: "private",
    self_id: 9000,
    user_id: userId,
    message_id: messageId,
    sender: { user_id: userId, nickname: "sender" },
    message: [{ type: "text", data: { text } }],
    time: 1700000000,
  };
}

function groupMessage({ messageId = 102, userId = 1234, groupId = 5678 } = {}) {
  return {
    post_type: "message",
    message_type: "group",
    self_id: 9000,
    group_id: groupId,
    user_id: userId,
    message_id: messageId,
    sender: { user_id: userId, nickname: "sender" },
    message: [
      { type: "at", data: { qq: "9000" } },
      { type: "text", data: { text: "group hello" } },
      { type: "image", data: { url: "https://example.com/inbound.png" } },
    ],
    time: 1700000000,
  };
}

function instanceFor(moduleId, overrides = {}) {
  return {
    instanceId: `${moduleId}-main`,
    moduleId,
    enabled: true,
    namespace: "default",
    transport: {
      mode: "forward-ws",
      url: `ws://127.0.0.1:${moduleId === "luckylillia" ? 6701 : 6702}/onebot`,
      token: "backend-token",
    },
    timeoutMs: 500,
    maxReconnectAttempts: 0,
    botUserIds: ["9999"],
    accountBinding: { botAccountId: "9000" },
    verification: { required: true },
    ...overrides,
  };
}

function harness({ moduleId, instance, passFunction = false }) {
  const sockets = [];
  const config = {
    // 旧 config.onebot 故意启用且指向另一地址：显式实例不得回落到它。
    onebot: {
      enabled: true,
      url: "ws://127.0.0.1:1/legacy",
      token: "legacy-token",
    },
    policy: { paused: false, autoActions: true, allowedUsers: [], allowedGroups: [] },
  };
  const manager = createBridgeManager({
    getConfig: () => config,
    logger: quiet,
    socketFactory: (url, options) => {
      const socket = new FakeSocket(url, options);
      sockets.push(socket);
      return socket;
    },
    random: () => 0.5,
    moduleId,
    instanceId: instance.instanceId,
    instanceConfig: passFunction ? () => instance : instance,
  });
  return { manager, sockets, config };
}

async function startAndVerify(h, { selfId = 9000, online = true, good = true } = {}) {
  const events = [];
  await h.manager.start((event) => events.push(event));
  assert.equal(h.sockets.length, 1);
  const socket = h.sockets[0];
  socket.open();
  await settle();

  const statusRequest = socket.requests("get_status").at(-1);
  assert.ok(statusRequest);
  socket.respond(statusRequest.echo, { online, good });
  await settle();

  const loginRequest = socket.requests("get_login_info").at(-1);
  assert.ok(loginRequest);
  socket.respond(loginRequest.echo, { user_id: selfId });
  await settle();
  return { socket, events };
}

const backends = [
  { moduleId: "luckylillia", label: "LLBot", profile: luckylilliaProfile, port: 6701 },
  { moduleId: "lagrange", label: "Lagrange.OneBot", profile: lagrangeProfile, port: 6702 },
];

for (const backend of backends) {
  test(`${backend.label} 显式实例：Bearer、账号核验、私群文本图片、未知扩展零请求`, async (t) => {
    const instance = instanceFor(backend.moduleId);
    const h = harness({
      moduleId: backend.moduleId,
      instance,
      passFunction: backend.moduleId === "lagrange",
    });
    t.after(() => h.manager.stop());
    const { socket, events } = await startAndVerify(h);

    assert.equal(socket.url, instance.transport.url);
    assert.equal(socket.options.headers.Authorization, "Bearer backend-token");
    assert.notEqual(socket.url, h.config.onebot.url);

    const status = h.manager.status();
    assert.equal(status.moduleId, backend.moduleId);
    assert.equal(status.instanceId, `${backend.moduleId}-main`);
    assert.equal(status.instance.moduleId, backend.moduleId);
    assert.equal(status.instance.legacy, false);
    assert.equal(status.instance.enabled, true);
    assert.equal(status.account.verified, true);
    assert.equal(status.ready, true);
    assert.equal(status.hasToken, true);
    assert.equal(JSON.stringify(status).includes("backend-token"), false);
    assert.equal(JSON.stringify(status).includes("legacy-token"), false);

    const descriptor = getBridgeModule(backend.moduleId);
    assert.equal(descriptor.implemented, true);
    assert.equal(descriptor.transport.mode, "forward-ws");
    assert.equal(descriptor.evidence.backendVersion, null);
    assert.equal(descriptor.evidence.verification, "synthetic_not_real");

    const caps = h.manager.capabilities();
    assert.equal(caps.text.support, "supported");
    assert.equal(caps.image.support, "supported");
    assert.deepEqual(caps.text.scopes, ["private", "group"]);
    assert.equal(caps.text.implementation, "onebot11");
    assert.equal(caps.typing.support, "unsupported");
    assert.equal(caps.poke.support, "unsupported");
    assert.equal(caps.reaction.support, "unsupported");
    assert.equal(caps.qzone.support, "unsupported");
    assert.equal(caps.recall.support, "unknown");
    assert.equal(caps.history.support, "unknown");
    assert.equal(caps.friendRequests.support, "unknown");
    assert.equal(caps.typing.implementation, "onebot11");
    assert.equal(h.manager.primary.supportsFriendRequests, false);

    const privateEvent = privateMessage();
    socket.receive(privateEvent);
    await settle();
    assert.equal(events.length, 1);
    assert.equal(events[0].channel, "onebot");
    assert.equal(events[0].scope, "private");
    assert.equal(events[0].userId, "1234");
    assert.deepEqual(events[0].fact.route, {
      platform: "onebot",
      namespace: "default",
      botAccountId: "9000",
      conversationType: "private",
      conversationId: "1234",
    });
    assert.equal(
      routeKey(events[0].fact.route),
      JSON.stringify(["onebot", "default", "9000", "private", "1234"]),
    );
    assert.equal(
      dedupeKey(events[0].fact),
      JSON.stringify([
        "onebot",
        "default",
        "9000",
        "private",
        "1234",
        "message",
        "in",
        `${backend.moduleId}:9000:101`,
      ]),
    );
    assert.equal(events[0].rawMessageId, "101");
    assert.equal(events[0].id, `${backend.moduleId}:9000:101`);
    assert.equal(events[0].fact.metadata.rawPlatformEventId, "101");

    const groupEvent = groupMessage();
    socket.receive(groupEvent);
    await settle();
    assert.equal(events.length, 2);
    assert.equal(events[1].scope, "group");
    assert.equal(events[1].groupId, "5678");
    assert.equal(
      routeKey(events[1].fact.route),
      JSON.stringify(["onebot", "default", "9000", "group", "5678"]),
    );

    const privateSend = h.manager.primary.send(
      { channel: "onebot", scope: "private", userId: "1234" },
      { text: "hello" },
    );
    const privateRequest = socket.requests("send_private_msg").at(-1);
    assert.ok(privateRequest);
    assert.deepEqual(privateRequest.params, {
      user_id: 1234,
      message: [{ type: "text", data: { text: "hello" } }],
    });
    socket.respond(privateRequest.echo, { message_id: 88 });
    assert.deepEqual(await privateSend, { message_id: 88 });

    const groupSend = h.manager.primary.send(
      { channel: "onebot", scope: "group", groupId: "5678", userId: "1234" },
      { text: "pic", images: ["https://example.com/image.png"] },
    );
    const groupRequest = socket.requests("send_group_msg").at(-1);
    assert.ok(groupRequest);
    assert.deepEqual(groupRequest.params, {
      group_id: 5678,
      message: [
        { type: "text", data: { text: "pic" } },
        { type: "image", data: { file: "https://example.com/image.png" } },
      ],
    });
    socket.respond(groupRequest.echo, { message_id: 89 });
    assert.deepEqual(await groupSend, { message_id: 89 });

    assert.deepEqual(
      await h.manager.primary.setInputStatus({
        channel: "onebot",
        scope: "private",
        userId: "1234",
      }),
      { status: "unsupported" },
    );
    await assert.rejects(
      () => h.manager.primary.call("set_input_status", { user_id: 1234, event_type: 1 }),
      (error) => error.code === "ONEBOT_CAPABILITY_UNAVAILABLE",
    );
    await assert.rejects(
      () => h.manager.primary.call("delete_msg", { message_id: 101 }),
      (error) => error.code === "ONEBOT_CAPABILITY_UNAVAILABLE",
    );
    assert.equal(socket.requests("set_input_status").length, 0);
    assert.equal(socket.requests("delete_msg").length, 0);
    assert.equal(socket.requests("set_friend_add_request").length, 0);
  });

  test(`${backend.label} 显式新实例默认 disabled，不回落旧 config.onebot`, async (t) => {
    const instance = instanceFor(backend.moduleId);
    delete instance.enabled;
    const h = harness({ moduleId: backend.moduleId, instance });
    t.after(() => h.manager.stop());
    const events = [];
    await h.manager.start((event) => events.push(event));
    await settle();
    assert.equal(h.sockets.length, 0);
    const status = h.manager.status();
    assert.equal(status.enabled, false);
    assert.equal(status.state, "disabled");
    assert.equal(status.instance.enabled, false);
    assert.equal(status.ready, false);
  });
}

test("LLBot 显式 expected account 与登录账号不符时不 ready、不投递、不放行发送", async (t) => {
  const instance = instanceFor("luckylillia", {
    accountBinding: { botAccountId: "777777" },
  });
  const h = harness({ moduleId: "luckylillia", instance });
  t.after(() => h.manager.stop());
  const { socket, events } = await startAndVerify(h, { selfId: 9000 });

  const status = h.manager.status();
  assert.equal(status.ready, false);
  assert.equal(status.state, "account-mismatch");
  assert.equal(status.account.mismatch, true);
  assert.equal(status.account.verified, false);

  socket.receive(privateMessage({ messageId: 201 }));
  await settle();
  assert.equal(events.length, 0);
  await assert.rejects(
    () =>
      h.manager.primary.send(
        { channel: "onebot", scope: "private", userId: "1234" },
        { text: "nope" },
      ),
    (error) => error.code === "ONEBOT_ACCOUNT_UNVERIFIED",
  );
  assert.equal(socket.requests("send_private_msg").length, 0);
});
