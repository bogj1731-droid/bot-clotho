/**
 * Bridge P4 定向验收：managed 多实例、真实账号 owner、人工切换与精确实例目标。
 *
 * 全部使用真实 BridgeManager/OneBotAdapter + 合成假 socket。只验证本批新增
 * 边界，不连接真实 LLBot/Lagrange/NapCat/QQ，也不声称真实后端可用。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";

import { createBridgeManager } from "../src/bridges/manager.js";
import { classifyMessageSent, createSentMessageRegistry } from "../src/gateway/self-message.js";
import { QzoneWebClient } from "../src/qzone-web.js";
import { dedupeKey, routeKey } from "../src/core/keys.js";
import { MessageBatcher } from "../src/message-batcher.js";
import {
  defaultConfig,
  loadConfig,
  publicConfig,
  saveConfig,
} from "../src/config.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// 生产 adapter/fleet 的等待定时器使用 unref；测试里没有其它常驻句柄，
// 这里保留引用，确保 await 的真实 settle 超时仍由事件循环驱动。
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

async function waitFor(predicate, { timeout = 2_000, label = "condition" } = {}) {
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

  receive(payload) {
    if (this.readyState !== 1) return;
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

function messageSent({ messageId = 88, userId = 1234 } = {}) {
  return {
    post_type: "message_sent",
    message_type: "private",
    self_id: 9000,
    user_id: userId,
    message_id: messageId,
    sender: { user_id: 9000, nickname: "self" },
    message: [{ type: "text", data: { text: "sent" } }],
    time: 1700000000,
  };
}

function instanceFor(instanceId, moduleId, { account = "9000", port, enabled = true } = {}) {
  return {
    instanceId,
    moduleId,
    enabled,
    namespace: "default",
    transport: {
      mode: "forward-ws",
      url: `ws://127.0.0.1:${port}/onebot`,
      token: `${moduleId}-token`,
    },
    timeoutMs: 500,
    maxReconnectAttempts: 0,
    accountBinding: { botAccountId: account },
    verification: { required: true },
  };
}

function managedHarness({ instances, legacyOnebot = true } = {}) {
  const sockets = [];
  const runtime = { cookieUin: null };
  const accountByUrl = new Map(
    instances.map((item) => [item.transport.url, item.accountBinding.botAccountId]),
  );
  const config = {
    onebot: {
      enabled: legacyOnebot,
      url: "ws://127.0.0.1:1/legacy",
      token: "legacy-token",
    },
    bridges: { mode: "managed", qzoneInstanceId: "", instances },
    policy: { paused: false, autoActions: true, allowedUsers: [], allowedGroups: [] },
  };
  const manager = createBridgeManager({
    getConfig: () => config,
    logger: quiet,
    socketFactory: (url, options) => {
      const socket = new FakeSocket(url, options, {
        account: accountByUrl.get(url) ?? "9000",
        runtime,
      });
      sockets.push(socket);
      return socket;
    },
    timers: testTimers,
    random: () => 0.5,
  });
  return { manager, config, sockets, runtime };
}

function legacyHarness() {
  const sockets = [];
  const config = {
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
    timers: testTimers,
    random: () => 0.5,
  });
  return { manager, config, sockets };
}

test("P4 managed 空配置不回落旧 NapCat；新实例默认关闭", async (t) => {
  const legacy = legacyHarness();
  t.after(() => legacy.manager.stop());
  const events = [];
  await legacy.manager.start((event) => events.push(event));
  await waitFor(() => legacy.manager.status().ready === true, {
    label: "legacy ready",
  });
  assert.equal(legacy.sockets.length, 1);
  assert.equal(legacy.sockets[0].url, "ws://127.0.0.1:1/legacy");
  assert.equal(legacy.manager.status().instance.legacy, true);
  assert.equal(legacy.manager.status().instance.moduleId, "napcat");

  const empty = managedHarness({ instances: [] });
  t.after(() => empty.manager.stop());
  await empty.manager.start(() => {});
  await sleep(15);
  assert.equal(empty.sockets.length, 0);
  assert.equal(empty.manager.status().mode, "managed");
  assert.equal(empty.manager.status().ready, false);

  const disabledInstance = instanceFor("disabled-main", "luckylillia", {
    port: 6901,
    enabled: false,
  });
  const disabled = managedHarness({ instances: [disabledInstance] });
  t.after(() => disabled.manager.stop());
  await disabled.manager.start(() => {});
  await sleep(15);
  assert.equal(disabled.sockets.length, 0);
  const status = disabled.manager.status();
  assert.equal(status.instances[0].enabled, false);
  assert.equal(status.instances[0].running, false);
  assert.equal(status.ready, false);
  assert.equal(JSON.stringify(status).includes("luckylillia-token"), false);
});

test("P4 同真实账号跨模块互斥；不同账号独立", async (t) => {
  const sameAccount = managedHarness({
    instances: [
      instanceFor("napcat-main", "napcat", { port: 6902 }),
      instanceFor("llbot-main", "luckylillia", { port: 6903 }),
    ],
  });
  t.after(() => sameAccount.manager.stop());
  await sameAccount.manager.start(() => {});
  await waitFor(() => sameAccount.manager.listInstances().some((item) => item.ready), {
    label: "one owner ready",
  });
  await waitFor(
    () => sameAccount.manager.listInstances().filter((item) => item.ready).length === 1,
    { label: "exactly one ready" },
  );
  const statuses = sameAccount.manager.listInstances();
  const ready = statuses.filter((item) => item.ready);
  const blocked = statuses.filter((item) => item.state === "account-in-use");
  assert.equal(ready.length, 1);
  assert.equal(blocked.length, 1);
  assert.equal(ready[0].owner, true);

  const differentAccounts = managedHarness({
    instances: [
      instanceFor("napcat-a", "napcat", { port: 6904, account: "9100" }),
      instanceFor("lagrange-b", "lagrange", { port: 6905, account: "9101" }),
    ],
  });
  t.after(() => differentAccounts.manager.stop());
  await differentAccounts.manager.start(() => {});
  await waitFor(
    () => differentAccounts.manager.listInstances().every((item) => item.ready),
    { label: "both accounts ready" },
  );
  assert.equal(differentAccounts.manager.status().activeAccounts, 2);
  assert.equal(
    differentAccounts.manager.listInstances().every((item) => item.owner),
    true,
  );
});

test("P4 人工切换：在途按原连接 settle，unknown 不重发，旧 target 失效", async (t) => {
  const h = managedHarness({
    instances: [
      instanceFor("napcat-main", "napcat", { port: 6906 }),
      instanceFor("llbot-main", "luckylillia", { port: 6907, enabled: false }),
    ],
  });
  t.after(() => h.manager.stop());
  const events = [];
  await h.manager.start((event) => events.push(event));
  await waitFor(() => h.manager.status().ready === true, { label: "old owner ready" });
  const oldSocket = h.sockets[0];
  oldSocket.receive(privateMessage());
  await waitFor(() => events.length === 1, { label: "inbound event" });
  const oldEvent = events[0];
  assert.equal(oldEvent.id, "101");
  assert.equal(oldEvent.rawMessageId, "101");
  assert.equal(
    dedupeKey(oldEvent.fact).endsWith('"101"]'),
    true,
  );

  await assert.rejects(
    () => h.manager.primary.recall(oldEvent, "luckylillia:9000:101"),
    (error) => error.code === "ONEBOT_MESSAGE_ID_DOMAIN_MISMATCH",
  );
  assert.equal(oldSocket.requests("delete_msg").length, 0);

  const settled = h.manager.primary.send(oldEvent, { text: "settle-me" });
  const unknown = h.manager.primary.send(oldEvent, { text: "unknown-me" });
  const settledRequest = oldSocket.requests("send_private_msg").at(-2);
  const unknownRequest = oldSocket.requests("send_private_msg").at(-1);
  assert.ok(settledRequest);
  assert.ok(unknownRequest);
  const unknownResult = unknown.then(
    () => ({ unexpected: true }),
    (error) => error,
  );

  const fenceCalls = [];
  h.manager.setFenceHandler(async (info) => {
    fenceCalls.push(info);
    return { cancelled: 0 };
  });

  h.config.bridges.instances[1].enabled = true;
  await h.manager.reconcile();
  await waitFor(() => h.sockets.length >= 2, { label: "target socket" });

  const switching = h.manager.switchTo("llbot-main", {
    expectedAccountId: "9000",
    timeoutMs: 2_000,
  });
  await sleep(15);
  oldSocket.respond(settledRequest.echo, { message_id: 501 });
  assert.deepEqual(await settled, { message_id: 501 });
  const unknownError = await unknownResult;
  assert.equal(unknownError.code, "ONEBOT_API_TIMEOUT");
  const result = await switching;
  assert.equal(result.status, "switched");
  assert.equal(fenceCalls.length, 1);
  assert.equal(fenceCalls[0].accountId, "9000");
  assert.equal(oldSocket.readyState, 3);

  const target = h.sockets.find((socket) => socket !== oldSocket && socket.readyState === 1);
  assert.ok(target);
  assert.equal(target.requests("send_private_msg").length, 0);
  assert.equal(h.manager.listInstances().find((item) => item.instanceId === "llbot-main").owner, true);

  await assert.rejects(
    () => h.manager.primary.send(oldEvent, { text: "stale" }),
    (error) => error.code === "BRIDGE_TARGET_STALE",
  );
  assert.equal(target.requests("send_private_msg").length, 0);

  target.receive(privateMessage({ messageId: 202 }));
  await waitFor(() => events.length === 2, { label: "new owner inbound" });
  const switchedEvent = events[1];
  assert.equal(switchedEvent.id, "luckylillia:9000:202");
  assert.equal(switchedEvent.rawMessageId, "202");
  assert.equal(
    dedupeKey(switchedEvent.fact).endsWith('"luckylillia:9000:202"]'),
    true,
  );

  target.receive(messageSent({ messageId: 88 }));
  await waitFor(() => events.length === 3, { label: "self message sent" });
  const sentFact = events[2].fact;
  assert.equal(sentFact.platformEventId, "luckylillia:9000:88");
  const routeId = routeKey(sentFact.route);
  const registry = createSentMessageRegistry();
  registry.remember(routeId, "luckylillia:9000:88");
  const classified = await classifyMessageSent({
    journal: { hasRoute: () => true },
    fact: sentFact,
    adapter: { selfId: "9000" },
    registry,
  });
  assert.equal(classified.status, "program_confirmed");
  assert.equal(classified.source, "memory_receipt");

  // 同一原始 ID 来自另一种实现时，查询必须用各自的实现域 ID；账本不能
  // 因为 raw 数字相同而命中 luckylillia 的送达记录。
  const queried = [];
  const otherFact = {
    ...sentFact,
    platformEventId: "lagrange:9000:88",
    metadata: { ...sentFact.metadata, rawPlatformEventId: "88" },
  };
  const other = await classifyMessageSent({
    journal: {
      hasRoute: () => true,
      findSentMessageUnitByPlatformId({ platformMessageId }) {
        queried.push(platformMessageId);
        return null;
      },
      earliestMessagePlanCreatedAt: () => 0,
    },
    fact: otherFact,
    adapter: { selfId: "9000" },
    registry,
  });
  assert.equal(other.status, "external_self");
  assert.deepEqual(queried, ["lagrange:9000:88"]);
});

test("P4 Qzone 只绑定当前 NapCat owner；账号/代次变化失效，未知扩展零请求", async (t) => {
  const h = managedHarness({
    instances: [
      instanceFor("napcat-main", "napcat", { port: 6908 }),
      instanceFor("lagrange-main", "lagrange", { port: 6909, enabled: false }),
    ],
  });
  t.after(() => h.manager.stop());
  await h.manager.start(() => {});
  await waitFor(() => h.manager.status().ready === true, { label: "qzone owner ready" });
  const qzone = h.manager.qzoneAdapter();
  assert.equal(qzone.provider, "napcat");
  assert.equal(qzone.target().instanceId, "napcat-main");
  assert.equal(qzone.target().accountId, "9000");

  const client = new QzoneWebClient({
    onebot: qzone,
    logger: quiet,
    fetchImpl: async () => {
      throw new Error("unexpected fetch");
    },
  });
  const session = await client.ensureSession({ force: true });
  assert.equal(session.uin, "9000");
  assert.ok(qzone.sessionScope().startsWith("napcat-main:"));

  h.runtime.cookieUin = "9001";
  client.invalidateSession();
  await assert.rejects(
    () => client.ensureSession({ force: true }),
    (error) => error.code === "COOKIE_ACCOUNT_MISMATCH",
  );
  h.runtime.cookieUin = "9000";
  assert.equal((await client.ensureSession({ force: true })).uin, "9000");

  const cookieRequests = h.sockets[0].requests("get_cookies").length;
  await assert.rejects(
    () => qzone.call("delete_msg", { message_id: 1 }),
    (error) => error.code === "QZONE_ACTION_NOT_ALLOWED",
  );
  assert.equal(h.sockets[0].requests("delete_msg").length, 0);

  h.config.bridges.instances[1].enabled = true;
  await h.manager.reconcile();
  const switched = await h.manager.switchTo("lagrange-main", {
    expectedAccountId: "9000",
  });
  assert.equal(switched.status, "switched");
  await assert.rejects(
    () => qzone.call("get_cookies", {}),
    (error) => error.code === "QZONE_PROVIDER_UNAVAILABLE",
  );
  assert.equal(h.sockets[0].requests("get_cookies").length, cookieRequests);
  await assert.rejects(
    () => client.ensureSession(),
    (error) => error.code === "QZONE_PROVIDER_UNAVAILABLE",
  );
});

test("P4 bridges 配置：managed 校验、空白 token 保留、公开脱敏与 CAS", async (t) => {
  const root = await mkdtemp(
    path.join(process.env.TMPDIR ?? "/tmp", "bridge-p4-config-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "data"), { recursive: true });
  const base = JSON.parse(JSON.stringify(defaultConfig));
  const instance = {
    instanceId: "napcat-main",
    moduleId: "napcat",
    enabled: false,
    namespace: "default",
    transport: {
      mode: "forward-ws",
      url: "ws://127.0.0.1:6901/onebot",
      token: "bridge-token",
    },
    accountBinding: { botAccountId: "9000" },
    verification: { required: true, expectedAccountId: "9000" },
    timeoutMs: 500,
    maxReconnectAttempts: 0,
  };
  base.bridges = { mode: "managed", qzoneInstanceId: "napcat-main", instances: [instance] };
  const configPath = path.join(root, "data", "config.json");
  await writeFile(configPath, JSON.stringify(base), "utf8");
  const loaded = await loadConfig(root);
  assert.equal(loaded.bridges.mode, "managed");
  assert.equal(loaded.bridges.instances[0].transport.token, "bridge-token");
  assert.equal(
    publicConfig(loaded).bridges.instances[0].transport.token,
    undefined,
  );

  const invalid = JSON.parse(JSON.stringify(base));
  invalid.bridges.instances[0].verification.required = false;
  await writeFile(configPath, JSON.stringify(invalid), "utf8");
  await assert.rejects(
    () => loadConfig(root),
    /verification.required 不能为 false/,
  );

  await writeFile(configPath, JSON.stringify(base), "utf8");
  const saved = await saveConfig(
    root,
    {
      bridges: {
        mode: "managed",
        qzoneInstanceId: "napcat-main",
        instances: [
          {
            ...instance,
            enabled: true,
            transport: { ...instance.transport, token: "" },
          },
        ],
      },
    },
    { expectedVersion: loaded.version },
  );
  assert.equal(saved.bridges.instances[0].transport.token, "bridge-token");
  await assert.rejects(
    () =>
      saveConfig(
        root,
        { bridges: { mode: "legacy" } },
        { expectedVersion: loaded.version },
      ),
    (error) => error.code === "VERSION_CONFLICT",
  );
});

test("P4 fence 只取消该真实账号的待合并批次，不取消其他账号", (t) => {
  const batcher = new MessageBatcher({
    handler: async () => {},
    silentMs: 5_000,
    timers: testTimers,
  });
  t.after(() => batcher.stop());
  const eventFor = (accountId, userId) => ({
    id: `event-${accountId}-${userId}`,
    channel: "onebot",
    scope: "private",
    conversationId: userId,
    userId,
    text: "在吗",
    fact: {
      route: {
        platform: "onebot",
        namespace: "default",
        botAccountId: accountId,
        conversationType: "private",
        conversationId: userId,
      },
    },
  });
  assert.equal(batcher.enqueue(eventFor("9000", "1")).status, "batched");
  assert.equal(batcher.enqueue(eventFor("9000", "2")).status, "batched");
  assert.equal(batcher.enqueue(eventFor("9100", "3")).status, "batched");
  assert.equal(batcher.cancelAccount("9000", { namespace: "default" }), 2);
  assert.equal(batcher.cancelAccount("9100", { namespace: "default" }), 1);
  assert.equal(batcher.cancelAccount("9200", { namespace: "default" }), 0);
});
