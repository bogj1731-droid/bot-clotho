/**
 * FINAL-FIXES 定向样本：只覆盖 F1–F4 的代表性边界。
 *
 * 全部使用真实 BridgeManager/OneBotAdapter/QzonePublisher/QzoneEdge 与合成
 * 假 socket；不连接真实 LLBot/Lagrange/NapCat/QQ，也不声称真实平台可用。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { createBridgeManager } from "../src/bridges/manager.js";
import { QzonePublisher } from "../src/qzone.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

const testTimers = {
  setTimeout(handler, delay) {
    const timer = setTimeout(handler, delay);
    timer.unref = () => timer;
    return timer;
  },
  clearTimeout(timer) {
    clearTimeout(timer);
  },
  setInterval(handler, delay) {
    const timer = setInterval(handler, delay);
    timer.unref = () => timer;
    return timer;
  },
  clearInterval(timer) {
    clearInterval(timer);
  },
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeout = 3_000, label = "condition" } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeout) {
    if (predicate()) return true;
    await sleep(5);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

class FakeSocket extends EventEmitter {
  constructor(url, options, { account = "9000", runtime = {} } = {}) {
    super();
    this.url = url;
    this.options = options;
    this.account = String(account);
    this.runtime = runtime;
    this.readyState = 1;
    this.sent = [];
    this.opened = false;
    queueMicrotask(() => this.open());
  }

  open() {
    if (this.opened || this.readyState !== 1) return;
    this.opened = true;
    this.emit("open");
  }

  send(raw) {
    const request = JSON.parse(raw);
    this.sent.push(request);
    if (request.action === "get_status") {
      this.respond(request.echo, { online: true, good: true });
    } else if (request.action === "get_login_info") {
      this.respond(request.echo, { user_id: Number(this.account) });
    } else if (request.action === "get_cookies") {
      const uin = String(this.runtime.cookieUin ?? this.account);
      this.respond(request.echo, {
        cookies: `uin=o0${uin}; skey=skey; p_skey=pskey`,
      });
    } else if (request.action === "get_friend_list") {
      this.respond(request.echo, []);
    } else if (
      request.action === "send_private_msg" ||
      request.action === "send_group_msg"
    ) {
      this.respond(request.echo, { message_id: 777 });
    }
  }

  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  terminate() {
    this.close();
  }

  respond(echo, data) {
    this.receive({ echo, status: "ok", retcode: 0, data });
  }

  receive(payload) {
    if (this.readyState !== 1) return;
    this.emit("message", JSON.stringify(payload));
  }

  requests(action) {
    return this.sent.filter((request) => request.action === action);
  }
}

function legacyHarness({ maxReconnectAttempts = 0 } = {}) {
  const sockets = [];
  const config = {
    onebot: {
      enabled: true,
      url: "ws://127.0.0.1:1/legacy",
      token: "legacy-token",
      timeoutMs: 500,
      maxReconnectAttempts,
    },
    policy: { paused: false, autoActions: true, allowedUsers: [], allowedGroups: [] },
  };
  const manager = createBridgeManager({
    getConfig: () => config,
    logger: quiet,
    socketFactory: (url, options) => {
      const socket = new FakeSocket(url, options, { account: "9000" });
      sockets.push(socket);
      return socket;
    },
    timers: testTimers,
    random: () => 0.5,
  });
  return { manager, config, sockets };
}

function explicitHarness(instanceConfig) {
  const sockets = [];
  const config = {
    onebot: { enabled: false, url: "ws://127.0.0.1:1/off", token: "off" },
    policy: { paused: false, autoActions: true, allowedUsers: [], allowedGroups: [] },
  };
  const manager = createBridgeManager({
    getConfig: () => config,
    logger: quiet,
    socketFactory: (url, options) => {
      const socket = new FakeSocket(url, options, { account: "9000" });
      sockets.push(socket);
      return socket;
    },
    timers: testTimers,
    random: () => 0.5,
    moduleId: instanceConfig.moduleId,
    instanceId: instanceConfig.instanceId,
    instanceConfig,
  });
  return { manager, config, sockets };
}

function managedHarness() {
  const sockets = [];
  const instance = {
    instanceId: "napcat-main",
    moduleId: "napcat",
    enabled: true,
    namespace: "default",
    transport: {
      mode: "forward-ws",
      url: "ws://127.0.0.1:1/napcat",
      token: "napcat-token",
    },
    timeoutMs: 500,
    maxReconnectAttempts: 0,
    accountBinding: { botAccountId: "9000" },
    verification: { required: true, expectedAccountId: "9000" },
  };
  const config = {
    onebot: { enabled: false, url: "ws://127.0.0.1:1/off", token: "off" },
    bridges: { mode: "managed", qzoneInstanceId: "", instances: [instance] },
    policy: { paused: false, autoActions: true, allowedUsers: [], allowedGroups: [] },
  };
  const manager = createBridgeManager({
    getConfig: () => config,
    logger: quiet,
    socketFactory: (url, options) => {
      const socket = new FakeSocket(url, options, { account: "9000" });
      sockets.push(socket);
      return socket;
    },
    timers: testTimers,
    random: () => 0.5,
  });
  return { manager, config, sockets };
}

test("F1 普通重连轮换连接代次，旧 target 零发送", async (t) => {
  const h = legacyHarness({ maxReconnectAttempts: 1 });
  t.after(() => h.manager.stop());
  await h.manager.start(() => {});
  await waitFor(() => h.manager.primary.status().connected === true, {
    label: "legacy connected",
  });
  const oldTarget = h.manager.primary.target();
  const oldSocket = h.sockets[0];
  oldSocket.close();
  await waitFor(
    () => h.sockets.length === 2 && h.manager.primary.status().connected === true,
    { label: "reconnected" },
  );
  const newTarget = h.manager.primary.target();
  assert.ok(newTarget.generation > oldTarget.generation);
  await assert.rejects(
    () =>
      h.manager.primary.send(
        {
          scope: "private",
          userId: "1234",
          target: oldTarget,
          route: { botAccountId: "9000", namespace: "default" },
        },
        { text: "old work" },
      ),
    (error) => error.code === "ONEBOT_TARGET_STALE",
  );
  assert.equal(oldSocket.requests("send_private_msg").length, 0);
  assert.equal(h.sockets[1].requests("send_private_msg").length, 0);

  // The original target must also survive the asynchronous send guard: a
  // reconnect/restart inside that guard must not redirect the final RPC.
  h.manager.primary.guardSend = async () => {
    await h.manager.stop();
    await h.manager.start(() => {});
    await waitFor(() => h.manager.status().ready === true, { label: "guard restart" });
  };
  await assert.rejects(
    () => h.manager.primary.send({
      scope: "private", userId: "1234", target: newTarget,
      route: { botAccountId: "9000", namespace: "default" },
    }, { text: "guard-delayed work" }),
    (error) => error.code === "ONEBOT_TARGET_STALE",
  );
  assert.equal(h.sockets.every((socket) => socket.requests("send_private_msg").length === 0), true);
});

test("F2 非 NapCat 回执走实现域，NapCat 保持原始回执", async (t) => {
  const llbot = explicitHarness({
    instanceId: "llbot-main",
    moduleId: "luckylillia",
    enabled: true,
    namespace: "default",
    transport: {
      mode: "forward-ws",
      url: "ws://127.0.0.1:1/llbot",
      token: "llbot-token",
    },
    timeoutMs: 500,
    maxReconnectAttempts: 0,
    accountBinding: { botAccountId: "9000" },
    verification: { required: true, expectedAccountId: "9000" },
  });
  t.after(() => llbot.manager.stop());
  await llbot.manager.start(() => {});
  await waitFor(() => llbot.manager.status().ready === true, { label: "llbot ready" });
  const receipt = await llbot.manager.primary.send(
    {
      scope: "private",
      userId: "1234",
      target: llbot.manager.primary.target(),
      route: { botAccountId: "9000", namespace: "default" },
    },
    { text: "hi" },
  );
  assert.equal(receipt.message_id, "luckylillia:9000:777");
  assert.equal(receipt.raw_message_id, "777");

  await llbot.manager.stop();
  const napcat = legacyHarness();
  t.after(() => napcat.manager.stop());
  await napcat.manager.start(() => {});
  await waitFor(() => napcat.manager.status().ready === true, { label: "napcat ready" });
  const raw = await napcat.manager.primary.send(
    { scope: "private", userId: "1234" },
    { text: "hi" },
  );
  assert.equal(raw.message_id, 777);
  assert.equal(raw.raw_message_id, undefined);
});

test("F3 模式配置变更只标记待重启，旧模式拒绝新工作", async (t) => {
  const legacy = legacyHarness();
  t.after(() => legacy.manager.stop());
  await legacy.manager.start(() => {});
  await waitFor(() => legacy.manager.status().ready === true, { label: "legacy ready" });
  legacy.config.bridges = { mode: "managed", qzoneInstanceId: "", instances: [] };
  await legacy.manager.reconcile();
  const status = legacy.manager.status();
  assert.equal(status.effectiveMode, "legacy");
  assert.equal(status.configuredMode, "managed");
  assert.equal(status.requiresRestart, true);
  assert.equal(status.ready, false);
  assert.equal(status.state, "restart-required");
  await assert.rejects(
    () =>
      legacy.manager.primary.send(
        { scope: "private", userId: "1234" },
        { text: "must not send" },
      ),
    (error) => error.code === "ONEBOT_FENCED",
  );
  await assert.rejects(
    () => legacy.manager.startInstance("napcat-main"),
    (error) => error.code === "BRIDGE_RESTART_REQUIRED",
  );
  assert.equal(legacy.sockets[0].requests("send_private_msg").length, 0);

  await legacy.manager.stop();
  const managed = managedHarness();
  t.after(() => managed.manager.stop());
  await managed.manager.start(() => {});
  await waitFor(() => managed.manager.status().ready === true, { label: "managed ready" });
  managed.config.bridges = { mode: "legacy", qzoneInstanceId: "", instances: [] };
  await managed.manager.reconcile();
  const reverse = managed.manager.status();
  assert.equal(reverse.effectiveMode, "managed");
  assert.equal(reverse.configuredMode, "legacy");
  assert.equal(reverse.requiresRestart, true);
  assert.equal(reverse.ready, false);
  await assert.rejects(
    () =>
      managed.manager.primary.send(
        { scope: "private", userId: "1234" },
        { text: "must not send" },
      ),
    (error) => error.code === "BRIDGE_RESTART_REQUIRED",
  );
});

test("F4 空间发布在异步门后目标失效，零 send_qzone_msg", async (t) => {
  const h = legacyHarness();
  t.after(() => h.manager.stop());
  await h.manager.start(() => {});
  await waitFor(() => h.manager.status().ready === true, { label: "qzone adapter ready" });
  const adapter = h.manager.primary;
  const root = await mkdtemp(path.join(process.env.TMPDIR, "bridge-final-fixes-qzone-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = {
    qzone: { enabled: true, autoPublish: true, ugc_right: 1, target_uins: [] },
    policy: { autoActions: true, paused: false, maxActionsPerHour: 10 },
  };
  const route = {
    platform: "onebot",
    namespace: "default",
    botAccountId: "9000",
    conversationType: "qzone_thread",
    conversationId: "9000",
  };
  let restarted = false;
  const stage3 = {
    currentWork: () => null,
    canLearn: () => true,
    async runWork(_work, run) {
      return run({
        beforeSideEffect: async () => {},
        beforeSend: async () => {
          await adapter.stop();
          await adapter.start(() => {});
          await waitFor(() => adapter.status().ready === true, {
            label: "adapter ready after restart",
          });
          restarted = true;
        },
      });
    },
  };
  const publisher = new QzonePublisher({
    root,
    getConfig: () => config,
    logger: quiet,
    onebot: adapter,
    stage3,
    route,
  });
  const result = await publisher.publish("target check", { route });
  assert.equal(restarted, true, JSON.stringify(result));
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "ONEBOT_TARGET_STALE");
  assert.equal(h.sockets[0].requests("send_qzone_msg").length, 0);
  assert.equal(h.sockets[1].requests("send_qzone_msg").length, 0);
});
