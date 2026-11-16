/**
 * Bridge P1 定向验收：只证明本阶段公共边界，不声称三个后端真实可用。
 *
 * 合成假 socket 覆盖：旧 config.onebot 单实例与旧键、账号核验后才 ready、
 * profile 能力不串、明确成功/超时 unknown 不重发、停止后的旧回调隔离。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { OneBotAdapter } from "../src/adapters/onebot.js";
import { createBridgeManager, LEGACY_INSTANCE_ID } from "../src/bridges/manager.js";
import { getBridgeModule, listBridgeModules } from "../src/bridges/registry.js";
import { luckylilliaProfile } from "../src/bridges/placeholders.js";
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
    this.readyState = 3;
    this.emit("close");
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
    return this.sent.filter((item) => item.action === action);
  }
}

function privateMessage({ messageId = 41, userId = 1234, text = "hello" } = {}) {
  return {
    post_type: "message",
    message_type: "private",
    self_id: 9000,
    user_id: userId,
    message_id: messageId,
    message: [{ type: "text", data: { text } }],
  };
}

function harness({ onebot = {}, expectedAccountId = null } = {}) {
  const sockets = [];
  const config = {
    onebot: {
      enabled: true,
      url: "ws://127.0.0.1:6700/",
      token: "bot-token",
      timeoutMs: 500,
      maxReconnectAttempts: 0,
      botUserIds: ["9999"],
      ...onebot,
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
    expectedAccountId,
  });
  return { manager, sockets, config, latest: () => sockets[sockets.length - 1] };
}

async function startAndVerify(h, { selfId = 9000, online = true, good = true } = {}) {
  const events = [];
  await h.manager.start((event) => events.push(event));
  const socket = h.latest();
  assert.ok(socket, "预期创建 OneBot socket");
  socket.open();
  await settle();
  const statusRequest = socket.requests("get_status")[0];
  assert.ok(statusRequest, "open 后应只读查询 get_status");
  socket.respond(statusRequest.echo, { online, good });
  await settle();
  if (online) {
    const loginRequest = socket.requests("get_login_info")[0];
    assert.ok(loginRequest, "get_status 后应只读核验 get_login_info");
    socket.respond(loginRequest.echo, { user_id: selfId });
    await settle();
  }
  return { socket, events };
}

test("P1 legacy 配置仍只有单客户端、旧 route 键与旧发送动作", async () => {
  const h = harness();
  const { socket, events } = await startAndVerify(h);

  assert.equal(h.sockets.length, 1);
  assert.equal(socket.options.headers.Authorization, "Bearer bot-token");
  const status = h.manager.status();
  assert.equal(status.moduleId, "napcat");
  assert.equal(status.instanceId, LEGACY_INSTANCE_ID);
  assert.equal(status.instance.legacy, true);
  assert.equal(status.instance.namespace, "default");
  assert.equal(status.ready, true);
  assert.equal(status.account.required, true);
  assert.equal(status.account.verified, true);

  socket.receive(privateMessage({ messageId: 41 }));
  await settle();
  assert.equal(events.length, 1);
  const event = events[0];
  assert.equal(event.channel, "onebot");
  assert.equal(event.id, "41");
  assert.equal(event.scope, "private");
  assert.equal(event.userId, "1234");
  assert.equal(event.fact.kind, "message");
  assert.equal(event.fact.platformEventId, "41");
  assert.equal(event.fact.route.platform, "onebot");
  assert.equal(event.fact.route.namespace, "default");
  assert.equal(event.fact.route.botAccountId, "9000");
  assert.equal(event.fact.route.conversationType, "private");
  assert.equal(event.fact.route.conversationId, "1234");
  assert.equal(
    routeKey(event.fact.route),
    JSON.stringify(["onebot", "default", "9000", "private", "1234"]),
  );
  assert.equal(
    dedupeKey(event.fact),
    JSON.stringify(["onebot", "default", "9000", "private", "1234", "message", "in", "41"]),
  );
  assert.equal(event.interactionEligible, true);

  const sending = h.manager.adapter.send(event, { text: "reply" });
  await settle();
  const [sendRequest] = socket.requests("send_private_msg");
  assert.ok(sendRequest, "私聊回复仍走 send_private_msg");
  assert.equal(sendRequest.params.user_id, 1234);
  assert.ok(Array.isArray(sendRequest.params.message));
  socket.respond(sendRequest.echo, { message_id: 88 });
  await sending;
  await h.manager.stop();
});

test("P1 profile 能力不串：NapCat 旧声明保留，替代后端只声明 OneBot 11 标准最小集", async () => {
  const defaultAdapter = new OneBotAdapter({
    getConfig: () => ({ onebot: { enabled: false }, policy: {} }),
    logger: quiet,
  });
  assert.equal(defaultAdapter.supportsFriendRequests, true);
  const napcatCaps = defaultAdapter.interactionCapabilities({ channel: "onebot" });
  assert.equal(napcatCaps.typing.supported, true);
  assert.deepEqual(napcatCaps.typing.scopes, ["private"]);
  assert.equal(napcatCaps.recall.implementation, "napcat");
  assert.equal(napcatCaps.poke.supported, true);
  assert.equal(napcatCaps.reaction.supported, true);

  const placeholder = new OneBotAdapter({
    getConfig: () => ({ onebot: { enabled: false }, policy: {} }),
    logger: quiet,
    profile: luckylilliaProfile,
    moduleId: "luckylillia",
    instanceId: "llbot-placeholder",
  });
  assert.equal(placeholder.supportsFriendRequests, false);
  const caps = placeholder.capabilities();
  assert.equal(caps.typing.support, "unsupported");
  assert.equal(caps.recall.support, "unknown");
  assert.equal(caps.text.support, "supported");
  assert.equal(caps.image.support, "supported");
  assert.match(caps.typing.reason, /luckylillia_typing_not_in_onebot11_standard/);
  assert.equal(
    placeholder.interactionCapabilities({ channel: "onebot" }).typing.reason,
    caps.typing.reason,
  );
  assert.equal(
    placeholder.interactionCapabilities({ channel: "qq" }).typing.reason,
    "onebot_channel_mismatch",
  );
  assert.deepEqual(
    await placeholder.setInputStatus({ channel: "onebot", scope: "private", userId: "1234" }),
    { status: "unsupported" },
  );
  await assert.rejects(
    () => placeholder.poke({ channel: "onebot", scope: "private", userId: "1234" }),
    (error) => error.code === "ONEBOT_POKE_UNSUPPORTED",
  );
  await assert.rejects(
    () => placeholder.react({ channel: "onebot" }, "41", "2"),
    (error) => error.code === "ONEBOT_REACTION_UNSUPPORTED",
  );
  await assert.rejects(
    () => placeholder.recall({ channel: "onebot" }, "41"),
    (error) => error.code === "ONEBOT_RECALL_UNSUPPORTED",
  );
  assert.deepEqual(
    await placeholder.fetchHistory({ channel: "onebot", scope: "private", userId: "1234" }),
    [],
  );
  await assert.rejects(
    () => placeholder.call("send_qzone_msg", {}),
    (error) => error.code === "ONEBOT_CAPABILITY_UNAVAILABLE",
  );

  const modules = listBridgeModules();
  assert.deepEqual(
    modules.map((item) => item.moduleId),
    ["napcat", "luckylillia", "lagrange"],
  );
  assert.deepEqual(
    modules.map((item) => item.implemented),
    [true, true, true],
  );
  assert.equal(getBridgeModule("lagrange").implemented, true);
  assert.equal(getBridgeModule("unknown-backend"), null);
});

test("P1 账号核验完成前不 ready、不投递、不放行发送；核验后 ready", async () => {
  const h = harness();
  const events = [];
  await h.manager.start((event) => events.push(event));
  const socket = h.latest();
  socket.open();
  await settle();
  const statusRequest = socket.requests("get_status")[0];
  socket.respond(statusRequest.echo, { online: true, good: true });
  await settle();

  const verifying = h.manager.status();
  assert.equal(verifying.state, "account-verifying");
  assert.equal(verifying.ready, false);
  assert.equal(verifying.account.required, true);
  assert.equal(verifying.account.verified, false);
  assert.equal(socket.requests("get_login_info").length, 1);

  socket.receive(privateMessage({ messageId: 42 }));
  await settle();
  assert.equal(events.length, 0, "账号核验前入站事实必须丢弃");
  await assert.rejects(
    () =>
      h.manager.adapter.send(
        { channel: "onebot", scope: "private", userId: "1234" },
        { text: "early" },
      ),
    (error) => error.code === "ONEBOT_ACCOUNT_UNVERIFIED",
  );
  assert.equal(socket.requests("send_private_msg").length, 0);

  const loginRequest = socket.requests("get_login_info")[0];
  socket.respond(loginRequest.echo, { user_id: 9000 });
  await settle();
  const ready = h.manager.status();
  assert.equal(ready.state, "ready");
  assert.equal(ready.ready, true);
  assert.equal(ready.account.verified, true);
  assert.equal(ready.account.verification, "verified");
  assert.equal(ready.account.mismatch, false);

  socket.receive(privateMessage({ messageId: 43 }));
  await settle();
  assert.equal(events.length, 1);
  await h.manager.stop();
});

test("P1 实际登录账号与预期不符时不激活，入站事实不投递", async () => {
  const h = harness({ expectedAccountId: "777777" });
  const { socket, events } = await startAndVerify(h, { selfId: 9000 });
  const status = h.manager.status();
  assert.equal(status.ready, false);
  assert.equal(status.state, "account-mismatch");
  assert.equal(status.account.mismatch, true);
  assert.equal(status.account.verified, false);
  assert.equal(status.account.expectedId.length > 0, true);

  socket.receive(privateMessage({ messageId: 44 }));
  await settle();
  assert.equal(events.length, 0);
  await assert.rejects(
    () =>
      h.manager.adapter.send(
        { channel: "onebot", scope: "private", userId: "1234" },
        { text: "blocked" },
      ),
    (error) => error.code === "ONEBOT_ACCOUNT_UNVERIFIED",
  );
  await h.manager.stop();
});

test("P1 明确成功只产生一次请求；超时保持 unknown 且不重发", async () => {
  const h = harness({ onebot: { timeoutMs: 25 } });
  const { socket, events } = await startAndVerify(h);
  socket.receive(privateMessage({ messageId: 45 }));
  await settle();
  assert.equal(events.length, 1);
  const event = events[0];

  const first = h.manager.adapter.send(event, { text: "one-shot" });
  await settle();
  assert.equal(socket.requests("send_private_msg").length, 1);
  const [request] = socket.requests("send_private_msg");
  socket.respond(request.echo, { message_id: 99 });
  await first;
  await settle();
  assert.equal(
    socket.requests("send_private_msg").length,
    1,
    "成功回执后不得重复发送",
  );

  const unknown = h.manager.adapter.send(event, { text: "uncertain" });
  const unknownRejected = assert.rejects(
    unknown,
    (error) => error.code === "ONEBOT_API_TIMEOUT",
  );
  await settle();
  assert.equal(socket.requests("send_private_msg").length, 2);
  await new Promise((resolve) => setTimeout(resolve, 120));
  await unknownRejected;
  assert.equal(h.manager.status().pendingRequests, 0);
  assert.equal(
    socket.requests("send_private_msg").length,
    2,
    "unknown 超时不得自动重发",
  );
  await h.manager.stop();
});

test("P1 stop→start 后旧 socket 回调不进入新连接，disabled 不建连接", async () => {
  const h = harness();
  const first = await startAndVerify(h);
  first.socket.receive(privateMessage({ messageId: 46 }));
  await settle();
  assert.equal(first.events.length, 1);

  await h.manager.stop();
  assert.equal(h.manager.status().state, "stopped");
  first.socket.receive(privateMessage({ messageId: 47 }));
  await settle();
  assert.equal(first.events.length, 1, "旧代次 socket 事件必须被忽略");

  const secondEvents = [];
  await h.manager.start((event) => secondEvents.push(event));
  assert.equal(h.sockets.length, 2);
  const secondSocket = h.latest();
  assert.notEqual(secondSocket, first.socket);
  secondSocket.open();
  await settle();
  const statusRequest = secondSocket.requests("get_status")[0];
  secondSocket.respond(statusRequest.echo, { online: true, good: true });
  await settle();
  const loginRequest = secondSocket.requests("get_login_info")[0];
  secondSocket.respond(loginRequest.echo, { user_id: 9000 });
  await settle();
  assert.equal(h.manager.status().ready, true);
  secondSocket.receive(privateMessage({ messageId: 48 }));
  await settle();
  assert.equal(secondEvents.length, 1);
  first.socket.receive(privateMessage({ messageId: 49 }));
  await settle();
  assert.equal(secondEvents.length, 1, "旧 socket 事件不得串入新代次");
  await h.manager.stop();

  const disabled = harness({ onebot: { enabled: false } });
  await disabled.manager.start(async () => {});
  assert.equal(disabled.sockets.length, 0);
  const disabledStatus = disabled.manager.status();
  assert.equal(disabledStatus.enabled, false);
  assert.equal(disabledStatus.state, "disabled");
  assert.equal(disabledStatus.instance.enabled, false);
  assert.equal(disabledStatus.ready, false);
});
