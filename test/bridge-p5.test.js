/**
 * Bridge P5 定向验收：现有设置页/鉴权 API 接线、CAS/脱敏与真实业务返回。
 *
 * 只用前端纯函数、fake manager 与直接 HTTP handler；不监听端口、不连接真实
 * 后端、不启动应用。真实平台/浏览器/账号仍未验证。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { createWebServer } from "../src/server.js";
import {
  defaultConfig,
  loadConfig,
  publicConfig,
  saveConfig,
} from "../src/config.js";
import {
  BRIDGE_MODULE_IDS,
  BRIDGE_MODULE_LABELS,
  bridgeActionOutcome,
  bridgeBaselineConfig,
  bridgeConfigPatch,
  bridgeInstanceDraftsFromConfig,
  bridgeInstancesPatch,
  bridgeStatusView,
  defaultBridgeInstanceDraft,
  normalizeBridgeSecretInput,
} from "../public/bridge-helpers.js";

const TOKEN = "p5-test-console-token-123456";
const quiet = { debug() {}, info() {}, warn() {}, error() {} };

function createServer({
  root,
  manager = null,
  save = saveConfig,
  debugSessions = null,
  configChanged = null,
}) {
  return createWebServer({
    root,
    stateRoot: root,
    token: TOKEN,
    publicDir: path.join(root, "public"),
    getConfig: () => loadConfig(root),
    saveConfig: save,
    store: {},
    engine: { handle: async () => ({}) },
    adapters: manager ? { onebot: manager } : {},
    debugSessions,
    configChanged,
    logger: quiet,
  });
}

async function callApi(server, { method = "GET", url, body } = {}) {
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = Readable.from(payload ? [payload] : []);
  req.method = method;
  req.url = url;
  req.headers = {
    host: "127.0.0.1:3210",
    authorization: `Bearer ${TOKEN}`,
  };
  if (payload) {
    req.headers["content-type"] = "application/json";
    req.headers["content-length"] = String(payload.length);
  }
  req.socket = { localPort: 3210 };
  const res = {
    statusCode: 0,
    headers: null,
    body: "",
    writableEnded: false,
    writeHead(status, headers) {
      this.statusCode = status;
      this.headers = headers;
    },
    end(chunk) {
      if (chunk !== undefined) {
        this.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      }
      this.writableEnded = true;
    },
  };
  await server.listeners("request")[0](req, res);
  return {
    status: res.statusCode,
    headers: res.headers,
    body: res.body ? JSON.parse(res.body) : null,
    text: res.body,
  };
}

function managerWith({
  status,
  configEffective = { mode: "managed", qzoneInstanceId: "", instances: [] },
  startInstance,
  stopInstance,
  switchTo,
}) {
  return {
    status: async () => status,
    configEffective: async () => configEffective,
    ...(startInstance ? { startInstance } : {}),
    ...(stopInstance ? { stopInstance } : {}),
    ...(switchTo ? { switchTo } : {}),
  };
}

test("P5 helper：新实例默认关闭、空白/遮敏 token 与 managed 空态", () => {
  assert.deepEqual([...BRIDGE_MODULE_IDS], ["napcat", "luckylillia", "lagrange"]);
  assert.equal(BRIDGE_MODULE_LABELS.luckylillia, "LLBot");
  assert.equal(defaultConfig.bridges.mode, "legacy");
  assert.deepEqual(defaultConfig.bridges.instances, []);

  const draft = defaultBridgeInstanceDraft(2);
  assert.equal(draft.instanceId, "bridge-2");
  assert.equal(draft.enabled, false);
  assert.equal(draft.token, "");

  const baseline = [
    {
      instanceId: "llbot-main",
      timeoutMs: 15000,
      maxReconnectAttempts: 3,
      botUserIds: ["10001"],
      verification: { required: true, mode: "readonly" },
    },
  ];
  const [instance] = bridgeInstancesPatch(
    [
      {
        ...draft,
        baseInstanceId: "llbot-main",
        instanceId: "llbot-main",
        url: "ws://127.0.0.1:3001",
        token: "********",
        expectedAccountId: "10001",
      },
    ],
    baseline,
  );
  assert.equal(instance.enabled, false);
  assert.equal(instance.transport.token, "");
  assert.equal(instance.timeoutMs, 15000);
  assert.equal(instance.maxReconnectAttempts, 3);
  assert.deepEqual(instance.botUserIds, ["10001"]);
  assert.equal(instance.verification.mode, "readonly");
  assert.equal(instance.accountBinding.botAccountId, "10001");

  assert.equal(normalizeBridgeSecretInput("[redacted]"), "");
  assert.equal(normalizeBridgeSecretInput("••••"), "");
  assert.equal(normalizeBridgeSecretInput("   "), "");
  assert.equal(normalizeBridgeSecretInput("real-token"), "real-token");

  const [fromConfig] = bridgeInstanceDraftsFromConfig({
    instances: [
      {
        instanceId: "napcat-main",
        moduleId: "napcat",
        transport: { url: "ws://127.0.0.1:3001", token: "hidden" },
        verification: { expectedAccountId: "10001" },
      },
    ],
  });
  assert.equal(fromConfig.token, "");

  const view = bridgeStatusView({
    available: true,
    mode: "managed",
    status: { mode: "managed", instances: [] },
    declared: { mode: "managed", instances: [] },
    modules: [],
  });
  assert.equal(view.rows.length, 0);
  assert.match(view.note, /不会回落到 legacy/);

  const patch = bridgeConfigPatch(
    { mode: "managed", qzoneInstanceId: "" },
    [draft],
  );
  assert.equal(patch.mode, "managed");
  assert.equal(patch.instances[0].enabled, false);
  assert.equal(patch.instances[0].transport.token, "");

  const baselinePatch = bridgeBaselineConfig({
    mode: "managed",
    qzoneInstanceId: "",
    instances: [
      {
        instanceId: "llbot-main",
        moduleId: "luckylillia",
        transport: { url: "ws://127.0.0.1:3001", token: "real-secret" },
      },
    ],
  });
  assert.equal(baselinePatch.instances[0].transport.token, "");
});

test("P5 helper：HTTP ok 之外按真实业务结果判定成功/失败", () => {
  const start = bridgeActionOutcome("start", {
    ok: true,
    ready: false,
    instanceId: "llbot-main",
    instance: { lastError: { code: "BRIDGE_TARGET_NOT_READY" } },
  });
  assert.equal(start.ok, false);
  assert.match(start.message, /未视为成功/);

  const stop = bridgeActionOutcome("stop", {
    ok: true,
    running: true,
    instanceId: "llbot-main",
  });
  assert.equal(stop.ok, false);

  const failedSwitch = bridgeActionOutcome("switch", {
    ok: true,
    result: {
      status: "failed",
      reason: "BRIDGE_SWITCH_TARGET_NOT_READY",
      oldInFlightUnknown: true,
    },
  });
  assert.equal(failedSwitch.ok, false);
  assert.match(failedSwitch.message, /未重放/);

  const switched = bridgeActionOutcome("switch", {
    ok: true,
    result: {
      status: "switched",
      toInstanceId: "llbot-main",
      oldInFlightUnknown: false,
    },
  });
  assert.equal(switched.ok, true);

  assert.equal(bridgeActionOutcome("restart", { ok: true }).ok, false);
});

test("P5 API：GET /api/bridges 返回 managed 空态且公开配置不含 token", async (t) => {
  const root = await mkdtemp(
    path.join(process.env.TMPDIR ?? "/tmp", "bridge-p5-http-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const secret = "super-secret-token";
  const server = createServer({
    root,
    manager: managerWith({
      status: { mode: "managed", instances: [], activeAccounts: [] },
      configEffective: {
        mode: "managed",
        qzoneInstanceId: "",
        instances: [
          {
            instanceId: "llbot-main",
            moduleId: "luckylillia",
            enabled: true,
            namespace: "default",
            transport: {
              mode: "forward-ws",
              url: "ws://127.0.0.1:3001",
              token: secret,
              hasToken: true,
            },
            accountBinding: { botAccountId: "10001" },
            verification: {
              required: true,
              mode: "readonly",
              expectedAccountIdConfigured: true,
            },
          },
        ],
      },
    }),
  });

  const response = await callApi(server, { url: "/api/bridges" });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.mode, "managed");
  assert.deepEqual(response.body.status.instances, []);
  assert.equal(
    response.body.declared.instances[0].transport.token,
    undefined,
  );
  assert.equal(response.text.includes(secret), false);
  assert.ok(
    response.body.modules.some((item) => item.moduleId === "luckylillia"),
  );

  const view = bridgeStatusView(response.body);
  assert.equal(view.rows.length, 0);
  assert.match(view.note, /不会回落到 legacy/);
});

test("P5 API：start/switch 只按真实状态报成功，失败保留原因", async (t) => {
  const root = await mkdtemp(
    path.join(process.env.TMPDIR ?? "/tmp", "bridge-p5-action-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const status = {
    mode: "managed",
    instances: [
      {
        instanceId: "llbot-main",
        moduleId: "luckylillia",
        enabled: true,
        running: true,
        ready: false,
        state: "starting",
        lastError: {
          code: "BRIDGE_TARGET_NOT_READY",
          message: "账号尚未核验",
        },
      },
    ],
  };
  const switchResult = {
    status: "failed",
    reason: "BRIDGE_SWITCH_TARGET_NOT_READY",
    fromInstanceId: "napcat-main",
    toInstanceId: "llbot-main",
    oldInFlightUnknown: true,
  };
  const server = createServer({
    root,
    manager: managerWith({
      status,
      startInstance: async (id) => {
        assert.equal(id, "llbot-main");
        return status;
      },
      switchTo: async (id, options) => {
        assert.equal(id, "llbot-main");
        assert.deepEqual(options, { expectedAccountId: "10001" });
        return switchResult;
      },
    }),
  });

  const start = await callApi(server, {
    method: "POST",
    url: "/api/bridges/instances/llbot-main/start",
  });
  assert.equal(start.status, 200);
  assert.equal(start.body.ok, true);
  assert.equal(start.body.ready, false);
  assert.equal(bridgeActionOutcome("start", start.body).ok, false);

  const switched = await callApi(server, {
    method: "POST",
    url: "/api/bridges/instances/llbot-main/switch",
    body: { expectedAccountId: "10001" },
  });
  assert.equal(switched.status, 200);
  assert.equal(switched.body.ok, false);
  assert.equal(switched.body.result.status, "failed");
  const outcome = bridgeActionOutcome("switch", switched.body);
  assert.equal(outcome.ok, false);
  assert.match(outcome.message, /未重放/);
});

test("P5 API：CAS/debug 冲突不覆写，空白 token 保留且公开配置脱敏", async (t) => {
  const root = await mkdtemp(
    path.join(process.env.TMPDIR ?? "/tmp", "bridge-p5-config-"),
  );
  t.after(() => rm(root, { recursive: true, force: true }));

  const v2 = await saveConfig(
    root,
    {
      bridges: { mode: "managed", qzoneInstanceId: "", instances: [] },
    },
    { expectedVersion: 1 },
  );
  assert.equal(v2.version, 2);

  const server = createServer({ root });
  const conflict = await callApi(server, {
    method: "PATCH",
    url: "/api/settings",
    body: {
      expectedVersion: 1,
      patch: {
        bridges: { mode: "legacy", qzoneInstanceId: "", instances: [] },
      },
    },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, "VERSION_CONFLICT");
  const afterConflict = await loadConfig(root);
  assert.equal(afterConflict.version, 2);
  assert.equal(afterConflict.bridges.mode, "managed");

  const instance = {
    instanceId: "llbot-main",
    moduleId: "luckylillia",
    enabled: false,
    namespace: "default",
    transport: {
      mode: "forward-ws",
      url: "ws://127.0.0.1:3001",
      token: "real-secret",
    },
    accountBinding: { botAccountId: "10001" },
    verification: {
      required: true,
      mode: "readonly",
      expectedAccountId: "10001",
    },
  };
  const v3 = await saveConfig(
    root,
    { bridges: { instances: [instance] } },
    { expectedVersion: 2 },
  );
  assert.equal(v3.version, 3);
  const v4 = await saveConfig(
    root,
    {
      bridges: {
        instances: [
          { ...instance, transport: { ...instance.transport, token: "" } },
        ],
      },
    },
    { expectedVersion: 3 },
  );
  assert.equal(v4.version, 4);
  assert.equal(v4.bridges.instances[0].transport.token, "real-secret");
  assert.equal(
    publicConfig(v4).bridges.instances[0].transport.token,
    undefined,
  );

  let saveCalls = 0;
  const lockedServer = createServer({
    root,
    save: async (...args) => {
      saveCalls += 1;
      return saveConfig(...args);
    },
    debugSessions: {
      start() {},
      status: async () => ({ ok: true, value: { active: true } }),
    },
  });
  const locked = await callApi(lockedServer, {
    method: "PATCH",
    url: "/api/settings",
    body: {
      expectedVersion: 4,
      patch: {
        bridges: { mode: "legacy", qzoneInstanceId: "", instances: [] },
      },
    },
  });
  assert.equal(locked.status, 409);
  assert.equal(locked.body.code, "DEBUG_CONFIG_LOCKED");
  assert.equal(saveCalls, 0);
});
