/**
 * T08 定向自测：内置 OneBot 模块发现、OneBot 运行时包装、账号声明桥接、
 * 管理器账号回调/close 停止清理，以及 config bridges.controlPlane 校验。
 *
 * 全部使用临时目录/合成账号/假 adapter；不启动真实服务、不连接网络、
 * 不读取真实 data/ 或凭据。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BridgeModuleManager } from "../src/bridges/module-manager/manager.js";
import { discoverBridgeModules } from "../src/bridges/module-manager/discovery.js";
import { createOneBotModuleRuntime } from "../src/bridges/modules/onebot-runtime.js";
import { createBridgeAccountBridge } from "../src/bridges/account-bridge.js";
import { AccountService } from "../src/identity/account-service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { defaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { createWebServer, listenLocal } from "../src/server.js";

const PROJECT_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BUILTIN_MODULES_DIR = path.join(PROJECT_ROOT, "src", "bridges", "modules");
const quietLogger = { log() {}, info() {}, warn() {}, error() {} };

const DEMO_SOURCE = [
  "const state = (globalThis.__clothoT08Compat ??= { events: [], claims: null });",
  "export function initialize() {}",
  "export function createInstance({ instanceId, config, host }) {",
  "  let running = false;",
  "  const accounts = [{ accountId: '1001', platform: 'onebot', namespace: 'default', displayName: '测试账号' }];",
  "  return {",
  "    async start() {",
  "      running = true;",
  "      host.reportStatus('online');",
  "      host.reportAccounts(accounts);",
  "      host.emit({ kind: 'adapter-status', status: { ready: true } });",
  "    },",
  "    async stop() {",
  "      running = false;",
  "      state.events.push({ type: 'stop', instanceId });",
  "    },",
  "    getStatus() { return running ? 'online' : 'stopped'; },",
  "    getCapabilities() { return ['demo']; },",
  "    getAccounts() { return running ? accounts : []; },",
  "  };",
  "}",
  "export function dispose() { globalThis.__clothoT08Compat.events.push({ type: 'dispose' }); }",
].join("\n");

async function makeManager(t, extra = {}) {
  const ws = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-compat-"));
  const modulesDir = path.join(ws, "modules");
  await mkdir(modulesDir, { recursive: true });
  const manager = new BridgeModuleManager({
    modulesDir,
    statePath: path.join(ws, "bridge-modules.json"),
    logger: quietLogger,
    ...extra,
  });
  t.after(async () => {
    await manager.close().catch(() => {});
    await rm(ws, { recursive: true, force: true });
  });
  return { ws, modulesDir, manager };
}

async function installDemoModule(modulesDir, id = "demo-bridge") {
  const directory = path.join(modulesDir, id);
  await mkdir(directory, { recursive: true });
  const manifest = {
    id,
    name: "Demo Bridge",
    version: "1.0.0",
    apiVersion: 1,
    entry: "index.mjs",
    description: "T08 compat test module",
    capabilities: ["demo"],
    configSchema: {
      module: {},
      instance: {
        endpoint: { type: "string", required: true, default: "ws://127.0.0.1:3001" },
        token: { type: "secret", required: false },
      },
    },
  };
  await writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
  await writeFile(path.join(directory, "index.mjs"), DEMO_SOURCE);
}

test("built-in napcat/onebot11 manifests are discoverable, valid, compatible and enableable", async (t) => {
  const { modules, issues } = await discoverBridgeModules({ modulesDir: BUILTIN_MODULES_DIR });
  assert.equal(issues.length, 0);
  for (const moduleId of ["napcat", "onebot11"]) {
    const found = modules.filter((item) => item.moduleId === moduleId);
    assert.equal(found.length, 1, `${moduleId} should be discovered once`);
    assert.equal(found[0].valid, true, `${moduleId} should be valid`);
    assert.equal(found[0].compatible, true, `${moduleId} should be compatible`);
    assert.equal(found[0].sourceKind, "directory");
    assert.equal(found[0].entryPath, path.join(BUILTIN_MODULES_DIR, moduleId, "index.js"));
    assert.ok(found[0].capabilities.includes("onebot-forward-ws"));
  }

  const ws = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-builtin-"));
  const manager = new BridgeModuleManager({
    modulesDir: BUILTIN_MODULES_DIR,
    statePath: path.join(ws, "bridge-modules.json"),
    logger: quietLogger,
  });
  t.after(async () => {
    await manager.close().catch(() => {});
    await rm(ws, { recursive: true, force: true });
  });
  const enabled = await manager.enableModule("napcat", { expectedRev: 0 });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.module.state, "enabled");
  assert.equal(enabled.module.moduleId, "napcat");
});

test("onebot runtime wraps a single adapter, emits legacy events and reports verified account", async () => {
  let capturedOptions = null;
  let fakeAdapter = null;
  const runtime = createOneBotModuleRuntime({
    moduleId: "onebot11",
    platform: "onebot",
    createAdapter: (options) => {
      capturedOptions = options;
      fakeAdapter = {
        state: "stopped",
        ready: false,
        verified: false,
        accountId: "1001",
        frHandler: null,
        onMessage: null,
        get observedAccountId() {
          return this.verified ? this.accountId : null;
        },
        status() {
          return {
            channel: "onebot",
            state: this.state,
            ready: this.ready,
            selfId: this.verified ? this.accountId : null,
            lastError: null,
          };
        },
        target() {
          return {
            instanceId: "inst-1",
            moduleId: "onebot11",
            namespace: "default",
            platform: "onebot",
          };
        },
        capabilities() {
          return { text: { support: "supported" }, image: { support: "unsupported" } };
        },
        setFriendRequestHandler(fn) {
          this.frHandler = fn;
        },
        async start(onMessage) {
          this.onMessage = onMessage;
          this.state = "connecting";
          options.onStateChange?.({ state: "connecting" });
          this.ready = true;
          this.verified = true;
          this.state = "online";
          options.onStateChange?.({ state: "online" });
        },
        async stop() {
          this.ready = false;
          this.verified = false;
          this.state = "stopped";
          options.onStateChange?.({ state: "stopped" });
        },
      };
      return fakeAdapter;
    },
  });

  const statuses = [];
  const accountReports = [];
  const emitted = [];
  const host = {
    moduleId: "onebot11",
    log() {},
    reportStatus(status) {
      statuses.push(status);
    },
    reportAccounts(accounts) {
      accountReports.push(accounts);
    },
    emit(event) {
      emitted.push(event);
    },
    forInstance() {
      return host;
    },
  };
  runtime.initialize();
  const instance = await runtime.createInstance({
    instanceId: "inst-1",
    epoch: 3,
    config: {
      url: "ws://127.0.0.1:3001",
      accountId: "1001",
      namespace: "default",
      token: "secret-token",
      timeoutMs: 5000,
      maxReconnectAttempts: 2,
    },
    host,
  });

  assert.ok(capturedOptions);
  const adapterConfig = capturedOptions.instanceConfig();
  assert.equal(adapterConfig.enabled, true);
  assert.equal(adapterConfig.transport.url, "ws://127.0.0.1:3001");
  assert.equal(adapterConfig.transport.token, "secret-token");
  assert.equal(adapterConfig.verification.required, true);
  assert.equal(adapterConfig.verification.expectedAccountId, "1001");
  assert.equal(typeof capturedOptions.onStateChange, "function");

  assert.equal(instance.getCapabilities().join(","), "text");
  assert.deepEqual(await instance.getAccounts(), []);

  await instance.start();
  assert.deepEqual(await instance.getAccounts(), [
    { accountId: "1001", platform: "onebot", namespace: "default" },
  ]);
  assert.ok(accountReports.some((report) => report.length === 1 && report[0].accountId === "1001"));
  assert.ok(statuses.some((status) => status && status.state === "online"));
  assert.ok(emitted.some((event) => event.kind === "adapter-status" && event.adapter === fakeAdapter));

  fakeAdapter.onMessage({ channel: "onebot", fact: { kind: "message", route: { botAccountId: "1001" } } });
  const legacyEvent = emitted.find((event) => event.kind === "legacy-event");
  assert.ok(legacyEvent);
  assert.equal(legacyEvent.adapter, fakeAdapter);
  assert.equal(legacyEvent.legacyEvent.fact.kind, "message");

  fakeAdapter.frHandler({ kind: "friend_request", platform: "onebot" });
  const friendEvent = emitted.find((event) => event.kind === "friend-request");
  assert.ok(friendEvent);
  assert.equal(friendEvent.adapter, fakeAdapter);

  assert.equal(await instance.updateConfig(), "restart_required");

  await instance.stop();
  assert.equal(fakeAdapter.ready, false);
  assert.deepEqual(accountReports.at(-1), []);
  assert.equal(emitted.at(-1).adapter, fakeAdapter);
  runtime.dispose();
});

test("account bridge registers accounts idempotently and never writes persona bindings", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-account-"));
  await mkdir(path.join(dir, "data"), { recursive: true, mode: 0o700 });
  const storage = new SqliteStorage(dir, { dataDir: path.join(dir, "data") });
  await storage.init();
  t.after(async () => {
    await storage.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  const accountService = new AccountService(storage);
  let switchCalls = 0;
  const originalSwitch = accountService.switchBinding.bind(accountService);
  accountService.switchBinding = async (...args) => {
    switchCalls += 1;
    return originalSwitch(...args);
  };
  const bridge = createBridgeAccountBridge({ accountService });

  const claim = {
    platform: "onebot",
    namespace: "default",
    accountId: "1001",
    nativeId: "1001",
    displayName: "测试账号",
    connectionInstanceId: "inst-1",
    epoch: 1,
  };
  const first = await bridge.onAccountClaim(claim);
  assert.equal(first.ok, true);
  assert.equal(first.value.nativeId, "1001");
  const second = await bridge.onAccountClaim({ ...claim, displayName: "另一个名字" });
  assert.equal(second.ok, true);
  assert.equal(second.value.accountId, first.value.accountId);
  assert.equal(switchCalls, 0);

  const bindings = await accountService.listBindings(first.value.accountId);
  assert.equal(bindings.ok, true);
  assert.equal(bindings.value.length, 0);

  const route = {
    platform: "onebot",
    namespace: "default",
    botAccountId: "1001",
    conversationId: "1001",
    conversationType: "qzone_thread",
  };
  const unresolved = await bridge.resolveRouteForBridge(route);
  assert.equal(unresolved.ok, false);
  assert.equal(unresolved.code, "BINDING_REQUIRED");

  const fakeCalls = [];
  const fakeService = {
    async registerAccount(input) {
      fakeCalls.push(["registerAccount", input]);
      return { ok: true, value: { accountId: "acc-1", ...input } };
    },
    async resolveAccountForRoute(input) {
      fakeCalls.push(["resolveAccountForRoute", input]);
      return {
        ok: true,
        value: {
          accountId: "acc-1",
          platform: "onebot",
          namespace: "default",
          nativeId: "1001",
        },
      };
    },
    async getCurrentBinding(accountId) {
      fakeCalls.push(["getCurrentBinding", accountId]);
      return {
        ok: true,
        value: {
          accountId,
          bindingRev: 7,
          personaId: "persona-1",
          validFrom: 1,
          validTo: null,
          active: true,
        },
      };
    },
  };
  const fakeBridge = createBridgeAccountBridge({ accountService: fakeService });
  const resolved = await fakeBridge.resolveRouteForBridge(route);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.value.accountId, "acc-1");
  assert.equal(resolved.value.personaId, "persona-1");
  assert.equal(resolved.value.bindingRev, 7);
  assert.equal(resolved.value.bindingActive, true);
  assert.equal(resolved.value.packageRev, null);
  assert.equal(resolved.value.routeId, routeKey(route));
  assert.deepEqual(
    fakeCalls.map((item) => item[0]),
    ["resolveAccountForRoute", "getCurrentBinding"],
  );
  const invalid = await fakeBridge.onAccountClaim({ platform: "", accountId: "" });
  assert.equal(invalid.ok, false);
  assert.equal(fakeCalls.filter((item) => item[0] === "registerAccount").length, 0);
});

test("manager account claim hook receives owner metadata and close stops instances", async (t) => {
  const claims = [];
  const { ws, modulesDir, manager } = await makeManager(t, {
    onAccountClaim: (claim) => {
      claims.push(claim);
    },
  });
  await installDemoModule(modulesDir);
  await manager.enableModule("demo-bridge", { expectedRev: 0 });
  const created = await manager.createInstance(
    "demo-bridge",
    {
      instanceId: "inst-claim",
      desiredEnabled: true,
      settings: { endpoint: "ws://127.0.0.1:3001" },
    },
    { expectedRev: 1 },
  );
  assert.equal(created.ok, true);
  assert.equal(created.instance.state, "online");
  assert.equal(claims.length >= 1, true);
  const claim = claims.at(-1);
  assert.equal(claim.platform, "onebot");
  assert.equal(claim.namespace, "default");
  assert.equal(claim.nativeId, "1001");
  assert.equal(claim.connectionInstanceId, "inst-claim");
  assert.equal(claim.moduleId, "demo-bridge");
  assert.equal(claim.displayName, "测试账号");

  const closed = await manager.close();
  assert.equal(closed.ok, true);
  const state = globalThis.__clothoT08Compat;
  assert.ok(state.events.some((event) => event.type === "stop" && event.instanceId === "inst-claim"));
  assert.ok(state.events.some((event) => event.type === "dispose"));
  const persisted = await manager.store.snapshot();
  assert.equal(persisted.instances["inst-claim"].desiredEnabled, true);
  await stat(path.join(ws, "bridge-modules.json"));
});

test("server mounts module routes only in modules control plane after auth and never runs legacy inline handler", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-server-"));
  await mkdir(path.join(root, "public"), { recursive: true });
  await writeFile(path.join(root, "public", "index.html"), "<!doctype html><title>t08</title>");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const config = structuredClone(defaultConfig);
  config.bridges.controlPlane = "modules";
  const calls = [];
  const manager = {
    managerVersion: "1.0.0",
    async listModules() {
      calls.push("listModules");
      return [{ moduleId: "napcat", state: "enabled" }];
    },
    async listAccounts() {
      calls.push("listAccounts");
      return [];
    },
  };
  let legacyCalled = false;
  const token = "test-console-token-1234567890";
  const server = createWebServer({
    root,
    stateRoot: root,
    token,
    getConfig: () => config,
    saveConfig: async () => config,
    store: {},
    engine: {
      async handle() {
        return { text: "ok" };
      },
      async status() {
        return { aiReady: true };
      },
    },
    adapters: {
      onebot: {
        async status() {
          legacyCalled = true;
          return { mode: "legacy-inline" };
        },
      },
    },
    bridgeModuleManager: manager,
  });
  const address = await listenLocal(server, 0);
  const port = address.port;
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(resolve);
      }),
  );

  const unauthorized = await fetch(`http://127.0.0.1:${port}/api/bridges`);
  assert.equal(unauthorized.status, 401);
  const response = await fetch(`http://127.0.0.1:${port}/api/bridges`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.managerVersion, "1.0.0");
  assert.equal(body.modules[0].moduleId, "napcat");
  assert.deepEqual(calls, ["listModules", "listAccounts"]);
  assert.equal(legacyCalled, false);

  const legacyConfig = structuredClone(defaultConfig);
  legacyConfig.bridges.controlPlane = "legacy";
  const legacyCalls = [];
  const legacyServer = createWebServer({
    root,
    stateRoot: root,
    token,
    getConfig: () => legacyConfig,
    saveConfig: async () => legacyConfig,
    store: {},
    engine: {
      async handle() {
        return { text: "ok" };
      },
      async status() {
        return { aiReady: true };
      },
    },
    adapters: {
      onebot: {
        async status() {
          legacyCalls.push("legacyStatus");
          return { mode: "legacy-inline", ready: true };
        },
      },
    },
    bridgeModuleManager: manager,
  });
  const legacyAddress = await listenLocal(legacyServer, 0);
  const legacyPort = legacyAddress.port;
  t.after(
    () =>
      new Promise((resolve) => {
        legacyServer.closeAllConnections?.();
        legacyServer.close(resolve);
      }),
  );
  const legacyResponse = await fetch(`http://127.0.0.1:${legacyPort}/api/bridges`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(legacyResponse.status, 200);
  const legacyBody = await legacyResponse.json();
  assert.equal(legacyBody.body ?? legacyBody.status.mode, "legacy-inline");
  assert.deepEqual(legacyCalls, ["legacyStatus"]);
  assert.deepEqual(calls, ["listModules", "listAccounts"]);
});

test("config bridges.controlPlane defaults to legacy and accepts only legacy/modules", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-config-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const initial = await loadConfig(root);
  assert.equal(initial.bridges.controlPlane, "legacy");
  assert.equal(initial.bridges.mode, "legacy");

  const saved = await saveConfig(root, { bridges: { controlPlane: "modules" } });
  assert.equal(saved.bridges.controlPlane, "modules");
  assert.equal(saved.bridges.mode, "legacy");

  await assert.rejects(
    () => saveConfig(root, { bridges: { controlPlane: "bogus" } }),
    /bridges\.controlPlane 必须是 legacy 或 modules/,
  );
  const afterReject = await loadConfig(root);
  assert.equal(afterReject.bridges.controlPlane, "modules");
});
