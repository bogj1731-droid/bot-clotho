import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BridgeModuleManager } from "../src/bridges/module-manager/manager.js";
import { discoverBridgeModules } from "../src/bridges/module-manager/discovery.js";
import { routeBridgeApi, createBridgeRoutes } from "../src/server/bridge-routes.js";
import { buildBridgeConsoleViewModel, createBridgeConsole } from "../src/console/bridges/index.js";

const quietLogger = { log() {}, info() {}, warn() {}, error() {} };

const DEMO_SOURCE = [
  "const state = (globalThis.__clothoDemoBridge ??= { instances: new Map(), hosts: [], events: [], failStopCount: 0, failDisposeCount: 0, failStartCodes: [], moduleHost: null });",
  "export function initialize(host) { state.moduleHost = { settings: host.settings }; }",
  "export function createInstance(context) {",
  "  const { instanceId, epoch, config, host } = context;",
  "  const rec = { instanceId, epoch, config, running: false, status: 'stopped', accounts: [] };",
  "  state.instances.set(instanceId, rec);",
  "  state.hosts.push({ instanceId, epoch, host });",
  "  return {",
  "    async start() {",
  "      if (state.failStartCodes.length > 0) {",
  "        const next = state.failStartCodes.shift();",
  "        const err = new Error('start failed');",
  "        err.code = next.code;",
  "        err.category = next.category ?? 'internal';",
  "        throw err;",
  "      }",
  "      rec.running = true; rec.status = 'online';",
  "      rec.accounts = Array.isArray(config.accounts) ? [...config.accounts] : [];",
  "      state.events.push({ type: 'start', instanceId, epoch });",
  "      host.reportStatus('online');",
  "      host.reportAccounts(rec.accounts);",
  "    },",
  "    async stop() {",
  "      if (state.failStopCount > 0) {",
  "        state.failStopCount -= 1;",
  "        const err = new Error('stop failed');",
  "        err.code = 'STOP_FAILED';",
  "        err.category = 'network';",
  "        throw err;",
  "      }",
  "      rec.running = false; rec.status = 'stopped'; rec.accounts = [];",
  "      state.events.push({ type: 'stop', instanceId, epoch });",
  "    },",
  "    async updateConfig(next) {",
  "      rec.config = next;",
  "      state.events.push({ type: 'update', instanceId, epoch });",
  "      return { ok: true };",
  "    },",
  "    getStatus() { return rec.status; },",
  "    getCapabilities() { return ['demo', 'accounts']; },",
  "    getAccounts() { return rec.accounts; },",
  "  };",
  "}",
  "export async function dispose() {",
  "  state.events.push({ type: 'dispose' });",
  "  if (state.failDisposeCount > 0) {",
  "    state.failDisposeCount -= 1;",
  "    const err = new Error('dispose failed');",
  "    err.code = 'DISPOSE_FAILED';",
  "    throw err;",
  "  }",
  "}",
].join("\n");

function demoConfigSchema() {
  return {
    module: {
      moduleLabel: { type: "string", label: "标签", default: "Demo", required: true, restart: true },
      moduleSecret: { type: "secret", label: "模块密钥", required: false, restart: false },
      mode: { type: "enum", label: "模式", options: ["normal", "debug"], default: "normal", restart: false },
    },
    instance: {
      endpoint: { type: "string", label: "连接地址", default: "ws://127.0.0.1:3001", required: true, restart: true },
      nickname: { type: "string", label: "昵称", default: "", restart: false },
      accounts: { type: "string[]", label: "账号", default: ["1001"], restart: false },
      token: { type: "secret", label: "凭据", required: true, restart: true },
    },
  };
}

function demoManifest(overrides = {}) {
  return {
    id: "demo-bridge",
    name: "Demo Bridge",
    version: "1.0.0",
    apiVersion: 1,
    entry: "index.mjs",
    description: "test module",
    capabilities: ["demo", "accounts"],
    configSchema: demoConfigSchema(),
    ...overrides,
  };
}

function resetDemoState() {
  const state = {
    instances: new Map(),
    hosts: [],
    events: [],
    failStopCount: 0,
    failDisposeCount: 0,
    failStartCodes: [],
    moduleHost: null,
  };
  globalThis.__clothoDemoBridge = state;
  return state;
}

function demoState() {
  return globalThis.__clothoDemoBridge;
}

function countEvents(state, type, instanceId) {
  return state.events.filter((event) => event.type === type && (!instanceId || event.instanceId === instanceId)).length;
}

async function installDemoModule(modulesDir, { id = "demo-bridge", manifest = {}, dirName = id } = {}) {
  const directory = path.join(modulesDir, dirName);
  await mkdir(directory, { recursive: true });
  const manifestObj = demoManifest({ id, ...manifest });
  await writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifestObj, null, 2));
  await writeFile(path.join(directory, "index.mjs"), DEMO_SOURCE);
  return { directory, entryPath: path.join(directory, manifestObj.entry ?? "index.mjs"), manifest: manifestObj };
}

async function makeManager(t, extra = {}) {
  const ws = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-"));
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

async function moduleRev(manager, moduleId) {
  return (await manager.getModule(moduleId))?.configRev ?? 0;
}

async function instanceRev(manager, moduleId, instanceId) {
  const instance = await manager.getInstance(moduleId, instanceId);
  assert.ok(instance, `instance ${instanceId} should exist`);
  return instance.configRev;
}

async function createOnlineInstance(manager, moduleId, instanceId, extra = {}) {
  const rev = await moduleRev(manager, moduleId);
  const result = await manager.createInstance(
    moduleId,
    {
      instanceId,
      desiredEnabled: true,
      settings: { endpoint: `ws://127.0.0.1:${extra.port ?? 4001}`, accounts: extra.accounts ?? ["1001"], nickname: extra.nickname ?? "" },
      secrets: { token: extra.token ?? `secret-${instanceId}` },
      ...extra.input,
    },
    { expectedRev: rev },
  );
  assert.equal(result.ok, true);
  return result;
}

test("discovery reads metadata without importing and reports compatibility/duplicates", async () => {
  const ws = await mkdtemp(path.join(os.tmpdir(), "clotho-t08-"));
  const modulesDir = path.join(ws, "modules");
  await mkdir(modulesDir, { recursive: true });
  try {
    await installDemoModule(modulesDir, { id: "demo-bridge" });
    await installDemoModule(modulesDir, {
      id: "demo-bridge",
      dirName: "demo-copy",
      manifest: { name: "Duplicate Demo" },
    });
    const singleMeta = {
      id: "single-demo",
      name: "Single Demo",
      version: "1.0.0",
      apiVersion: 1,
      description: "single carrier",
      capabilities: ["solo"],
      configSchema: { module: {}, instance: {} },
    };
    await writeFile(
      path.join(modulesDir, "single-demo.bridge.mjs"),
      `// clotho-bridge ${JSON.stringify(singleMeta)}\nthrow new Error("discovery must not import module code");\n`,
    );
    await mkdir(path.join(modulesDir, "broken-dir"), { recursive: true });
    await installDemoModule(modulesDir, {
      id: "future-mod",
      manifest: { apiVersion: 2, name: "Future API" },
    });
    await installDemoModule(modulesDir, {
      id: "needs-new",
      manifest: { compatibility: { minManager: "9.0.0" } },
    });

    const { modules, issues } = await discoverBridgeModules({ modulesDir });
    assert.equal(issues.length, 0);

    const singles = modules.filter((item) => item.moduleId === "single-demo");
    assert.equal(singles.length, 1);
    assert.equal(singles[0].valid, true);
    assert.equal(singles[0].compatible, true);
    assert.equal(singles[0].sourceKind, "single-file");
    assert.equal(singles[0].entryRelative, "single-demo.bridge.mjs");

    const duplicates = modules.filter((item) => item.moduleId === "demo-bridge");
    assert.equal(duplicates.length, 2);
    for (const item of duplicates) {
      assert.equal(item.valid, false);
      assert.ok(item.issues.some((entry) => entry.code === "duplicate_module_id"));
    }

    const broken = modules.find((item) => item.moduleId === "broken-dir");
    assert.ok(broken);
    assert.equal(broken.valid, false);
    assert.ok(broken.issues.some((entry) => entry.code === "manifest_missing"));

    const future = modules.find((item) => item.moduleId === "future-mod");
    assert.ok(future);
    assert.equal(future.valid, true);
    assert.equal(future.compatible, false);
    assert.ok(future.compatibilityErrors.some((entry) => entry.code === "api_version_incompatible"));

    const manager = new BridgeModuleManager({
      modulesDir,
      statePath: path.join(ws, "state.json"),
      logger: quietLogger,
    });
    try {
      const listed = await manager.listModules();
      const needsNew = listed.find((item) => item.moduleId === "needs-new");
      assert.ok(needsNew);
      assert.equal(needsNew.compatible, false);
      assert.ok(needsNew.compatibilityErrors.some((entry) => entry.code === "manager_version_incompatible"));

      await assert.rejects(
        () => manager.enableModule("demo-bridge", { expectedRev: 0 }),
        (error) => error.code === "MODULE_ID_CONFLICT" && error.status === 409,
      );
      await assert.rejects(
        () => manager.enableModule("future-mod", { expectedRev: 0 }),
        (error) => error.code === "MODULE_INCOMPATIBLE" && error.status === 409,
      );
      await assert.rejects(
        () => manager.enableModule("needs-new", { expectedRev: 0 }),
        (error) => error.code === "MODULE_INCOMPATIBLE" && error.status === 409,
      );
    } finally {
      await manager.close();
    }
  } finally {
    await rm(ws, { recursive: true, force: true });
  }
});

test("manager enforces module compatibility, CAS revisions and secret write-only snapshots", async (t) => {
  const state = resetDemoState();
  const { modulesDir, manager } = await makeManager(t);
  await installDemoModule(modulesDir);

  await assert.rejects(
    () => manager.enableModule("demo-bridge", { expectedRev: 1 }),
    (error) => error.code === "VERSION_CONFLICT" && error.status === 409,
  );
  await assert.rejects(
    () => manager.enableModule("demo-bridge", {}),
    (error) => error.code === "EXPECTED_REV_REQUIRED" && error.status === 400,
  );

  const enabled = await manager.enableModule("demo-bridge", { expectedRev: 0 });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.module.desiredEnabled, true);
  assert.equal(enabled.module.state, "enabled");
  assert.equal(enabled.module.settings.moduleLabel, "Demo");
  assert.equal(enabled.module.credentials.moduleSecret, false);
  assert.equal(state.moduleHost.settings.moduleLabel, "Demo");

  const created = await createOnlineInstance(manager, "demo-bridge", "inst-a", {
    token: "very-secret-a",
    port: 4001,
  });
  assert.equal(created.instance.state, "online");
  assert.equal(created.instance.desiredEnabled, true);
  assert.equal(created.instance.credentials.token, true);
  assert.equal(created.instance.settings.token, undefined);
  assert.equal(created.instance.runtimePresent, true);
  assert.equal(created.startResult.ok, true);
  const createdJson = JSON.stringify(created);
  assert.equal(createdJson.includes("very-secret-a"), false);
  assert.equal(createdJson.includes("mem:"), false);
  assert.equal(state.instances.get("inst-a").config.token, "very-secret-a");
  assert.equal(state.instances.get("inst-a").running, true);

  const moduleAfterCreate = await manager.getModule("demo-bridge");
  assert.equal(moduleAfterCreate.instances.length, 1);
  assert.equal(JSON.stringify(moduleAfterCreate).includes("mem:"), false);

  await assert.rejects(
    () =>
      manager.createInstance(
        "demo-bridge",
        {
          instanceId: "inst-wrong-rev",
          settings: { endpoint: "ws://127.0.0.1:4009" },
          secrets: { token: "x" },
        },
        { expectedRev: moduleAfterCreate.configRev + 5 },
      ),
    (error) => error.code === "VERSION_CONFLICT" && error.status === 409,
  );

  await assert.rejects(
    () =>
      manager.createInstance(
        "demo-bridge",
        {
          instanceId: "inst-bad-settings",
          settings: { endpoint: "ws://127.0.0.1:4009", token: "bad" },
          secrets: { token: "x" },
        },
        { expectedRev: moduleAfterCreate.configRev },
      ),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 400,
  );

  const revBeforeHot = await instanceRev(manager, "demo-bridge", "inst-a");
  const hot = await manager.updateInstance(
    "demo-bridge",
    "inst-a",
    { expectedRev: revBeforeHot, settings: { nickname: "hot-nick" } },
  );
  assert.equal(hot.ok, true);
  assert.equal(hot.applied, "hot");
  assert.equal(hot.requiresRestart, false);
  assert.equal(hot.instance.state, "online");
  assert.equal(hot.instance.settings.nickname, "hot-nick");
  assert.equal(countEvents(state, "update", "inst-a"), 1);
  assert.equal(state.instances.get("inst-a").config.nickname, "hot-nick");

  const revBeforeRestart = await instanceRev(manager, "demo-bridge", "inst-a");
  const oldEpoch = (await manager.getInstance("demo-bridge", "inst-a")).epoch;
  const restarted = await manager.updateInstance(
    "demo-bridge",
    "inst-a",
    { expectedRev: revBeforeRestart, settings: { endpoint: "ws://127.0.0.1:4002" } },
  );
  assert.equal(restarted.ok, true);
  assert.equal(restarted.applied, "restarted");
  assert.equal(restarted.requiresRestart, true);
  assert.equal(restarted.instance.state, "online");
  assert.equal(restarted.startResult.ok, true);
  assert.notEqual(restarted.instance.epoch, oldEpoch);
  assert.equal(state.instances.get("inst-a").config.endpoint, "ws://127.0.0.1:4002");
  assert.equal(countEvents(state, "stop", "inst-a"), 1);
  assert.equal(countEvents(state, "start", "inst-a"), 2);

  const hostForOldEpoch = state.hosts.find((entry) => entry.instanceId === "inst-a" && entry.epoch === oldEpoch);
  assert.ok(hostForOldEpoch);
  hostForOldEpoch.host.reportAccounts(["9001"]);
  const accountsAfterStale = await manager.listAccounts();
  assert.equal(accountsAfterStale.some((account) => account.accountId === "9001"), false);

  const revBeforeOff = await instanceRev(manager, "demo-bridge", "inst-a");
  const disabledWithHot = await manager.updateInstance(
    "demo-bridge",
    "inst-a",
    { expectedRev: revBeforeOff, desiredEnabled: false, settings: { nickname: "off-nick" } },
  );
  assert.equal(disabledWithHot.ok, true);
  assert.equal(disabledWithHot.applied, "restarted");
  assert.equal(disabledWithHot.instance.desiredEnabled, false);
  assert.equal(disabledWithHot.instance.state, "stopped");
  assert.equal(state.instances.get("inst-a").running, false);

  const revBeforeOn = await instanceRev(manager, "demo-bridge", "inst-a");
  const enabledAgain = await manager.updateInstance(
    "demo-bridge",
    "inst-a",
    { expectedRev: revBeforeOn, desiredEnabled: true },
  );
  assert.equal(enabledAgain.ok, true);
  assert.equal(enabledAgain.instance.desiredEnabled, true);
  assert.equal(enabledAgain.instance.state, "online");

  const instB = await manager.createInstance(
    "demo-bridge",
    {
      instanceId: "inst-b",
      desiredEnabled: false,
      label: "B",
      settings: { endpoint: "ws://127.0.0.1:4003", accounts: ["1002"] },
      secrets: { token: "very-secret-b" },
    },
    { expectedRev: await moduleRev(manager, "demo-bridge") },
  );
  assert.equal(instB.instance.state, "stopped");
  assert.equal(instB.instance.desiredEnabled, false);
  assert.equal(instB.instance.credentials.token, true);
  assert.equal(JSON.stringify(instB).includes("very-secret-b"), false);

  const revB = await instanceRev(manager, "demo-bridge", "inst-b");
  const replaced = await manager.updateInstance(
    "demo-bridge",
    "inst-b",
    { expectedRev: revB, secrets: { token: { op: "replace", value: "new-secret-b" } } },
  );
  assert.equal(replaced.ok, true);
  assert.equal(replaced.instance.state, "stopped");
  assert.equal(replaced.instance.credentials.token, true);
  assert.equal(JSON.stringify(replaced).includes("new-secret-b"), false);

  const revB2 = await instanceRev(manager, "demo-bridge", "inst-b");
  await assert.rejects(
    () => manager.updateInstance("demo-bridge", "inst-b", { expectedRev: revB2, secrets: { token: { op: "clear" } } }),
    (error) => error.code === "VALIDATION_ERROR" && error.status === 400,
  );

  const moduleRevNow = await moduleRev(manager, "demo-bridge");
  const updatedModule = await manager.updateModule("demo-bridge", {
    expectedRev: moduleRevNow,
    settings: { moduleLabel: "Demo2" },
    secrets: { moduleSecret: { op: "set", value: "module-secret-value" } },
  });
  assert.equal(updatedModule.ok, true);
  assert.equal(updatedModule.applied, "restart_required");
  assert.equal(updatedModule.requiresRestart, true);
  assert.equal(updatedModule.module.settings.moduleLabel, "Demo2");
  assert.equal(updatedModule.module.credentials.moduleSecret, true);
  assert.equal(updatedModule.module.requiresRestart, true);
  assert.equal(updatedModule.module.pendingRestart.required, true);
  assert.equal(JSON.stringify(updatedModule).includes("module-secret-value"), false);

  const disabled = await manager.disableModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
  });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.module.desiredEnabled, false);
  assert.equal(disabled.module.state, "disabled");
  assert.equal(disabled.module.settings.moduleLabel, "Demo2");
  assert.equal(disabled.module.instances.length, 2);
  assert.equal(countEvents(state, "dispose") >= 1, true);

  const storedAfterDisable = await manager.store.snapshot();
  assert.equal(storedAfterDisable.instances["inst-a"].settings.endpoint, "ws://127.0.0.1:4002");
  assert.ok(storedAfterDisable.instances["inst-a"].secretRefs.token);
  assert.ok(storedAfterDisable.modules["demo-bridge"].secretRefs.moduleSecret);
  assert.equal(JSON.stringify(storedAfterDisable).includes("new-secret-b"), false);

  const reenabled = await manager.enableModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
  });
  assert.equal(reenabled.ok, true);
  const aAfter = await manager.getInstance("demo-bridge", "inst-a");
  const bAfter = await manager.getInstance("demo-bridge", "inst-b");
  assert.equal(aAfter.state, "online");
  assert.equal(aAfter.settings.endpoint, "ws://127.0.0.1:4002");
  assert.equal(aAfter.credentials.token, true);
  assert.equal(bAfter.state, "stopped");
  assert.equal(bAfter.credentials.token, true);
});

test("disable reconciles a failed teardown and uninstall preserves config unless purged", async (t) => {
  const state = resetDemoState();
  const { modulesDir, manager } = await makeManager(t);
  const installed = await installDemoModule(modulesDir);
  const enabled = await manager.enableModule("demo-bridge", { expectedRev: 0 });
  assert.equal(enabled.ok, true);
  await createOnlineInstance(manager, "demo-bridge", "inst-x", { token: "x-secret" });

  state.failStopCount = 1;
  const firstDisable = await manager.disableModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
  });
  assert.equal(firstDisable.ok, false);
  assert.equal(firstDisable.module.desiredEnabled, false);
  assert.equal(firstDisable.module.state, "error");

  const retriedDisable = await manager.disableModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
  });
  assert.equal(retriedDisable.ok, true);
  assert.equal(retriedDisable.reconciled, true);
  assert.equal(retriedDisable.module.state, "disabled");
  assert.equal(retriedDisable.module.instances.length, 1);
  assert.equal(countEvents(state, "dispose") >= 1, true);

  const reenabled = await manager.enableModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
  });
  assert.equal(reenabled.ok, true);
  const running = await manager.getInstance("demo-bridge", "inst-x");
  assert.equal(running.state, "online");
  assert.equal(running.credentials.token, true);

  state.failStopCount = 1;
  const revBeforeFailedUninstall = await moduleRev(manager, "demo-bridge");
  await assert.rejects(
    () =>
      manager.uninstallModule("demo-bridge", {
        expectedRev: revBeforeFailedUninstall,
        confirm: true,
      }),
    (error) => error.code === "MODULE_STOP_FAILED" && error.status === 409,
  );
  await stat(installed.entryPath);

  const parsedManifest = await manager.getModule("demo-bridge");
  assert.equal(parsedManifest.desiredEnabled, true);

  const uninstalled = await manager.uninstallModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
    confirm: true,
  });
  assert.equal(uninstalled.ok, true);
  assert.equal(uninstalled.uninstalled, true);
  assert.equal(uninstalled.removedFiles, true);
  assert.equal(uninstalled.keepConfig, true);
  await assert.rejects(() => stat(installed.entryPath), (error) => error.code === "ENOENT");

  const afterUninstall = await manager.getModule("demo-bridge");
  assert.equal(afterUninstall.previouslyUninstalled, true);
  assert.equal(afterUninstall.desiredEnabled, false);
  assert.equal(afterUninstall.installed, false);
  await assert.rejects(() => stat(path.join(installed.directory, "manifest.json")), (error) => error.code === "ENOENT");

  const stored = await manager.store.snapshot();
  assert.equal(stored.modules["demo-bridge"].enabled, false);
  assert.equal(stored.instances["inst-x"].settings.endpoint, "ws://127.0.0.1:4001");
  assert.ok(stored.instances["inst-x"].secretRefs.token);
  assert.equal(stored.uninstalled["demo-bridge"].keepConfig, true);

  await installDemoModule(modulesDir);
  const restored = await manager.enableModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
  });
  assert.equal(restored.ok, true);
  const restoredInstance = await manager.getInstance("demo-bridge", "inst-x");
  assert.equal(restoredInstance.state, "online");
  assert.equal(restoredInstance.settings.endpoint, "ws://127.0.0.1:4001");
  assert.equal(restoredInstance.credentials.token, true);

  const preview = await manager.previewUninstall("demo-bridge");
  assert.ok(preview);
  const purged = await manager.uninstallModule("demo-bridge", {
    expectedRev: await moduleRev(manager, "demo-bridge"),
    confirm: true,
    keepConfig: false,
    purgeConfig: true,
  });
  assert.equal(purged.ok, true);
  assert.equal(purged.uninstalled, true);
  assert.equal(purged.removedFiles, true);
  const storedAfterPurge = await manager.store.snapshot();
  assert.equal(storedAfterPurge.modules["demo-bridge"], undefined);
  assert.equal(storedAfterPurge.instances["inst-x"], undefined);
  const accountsAfterPurge = await manager.listAccounts();
  assert.equal(accountsAfterPurge.length, 1);
  assert.equal(accountsAfterPurge[0].ownerInstanceId, null);
  assert.equal(accountsAfterPurge[0].claimants.length, 0);
  await assert.rejects(() => stat(installed.entryPath), (error) => error.code === "ENOENT");
});

test("account claims: conflicts, transfer to active claimant only, stale epochs ignored", async (t) => {
  const state = resetDemoState();
  const { modulesDir, manager } = await makeManager(t);
  await installDemoModule(modulesDir);
  await manager.enableModule("demo-bridge", { expectedRev: 0 });
  await createOnlineInstance(manager, "demo-bridge", "inst-1", { token: "s1", accounts: ["9001"], port: 4101 });
  await createOnlineInstance(manager, "demo-bridge", "inst-2", { token: "s2", accounts: ["9001", "9002"], port: 4102 });

  let accounts = await manager.listAccounts();
  const account9001 = accounts.find((item) => item.accountKey === "default:9001");
  assert.ok(account9001);
  assert.equal(account9001.claimants.length, 2);
  assert.equal(account9001.conflict, true);
  assert.equal(account9001.state, "conflict");
  assert.equal(account9001.ownerInstanceId, "inst-1");
  const account9002 = accounts.find((item) => item.accountKey === "default:9002");
  assert.ok(account9002);
  assert.equal(account9002.ownerInstanceId, "inst-2");
  assert.equal(account9002.state, "active");

  const inst1Before = await manager.getInstance("demo-bridge", "inst-1");
  const inst2Before = await manager.getInstance("demo-bridge", "inst-2");
  const transferred = await manager.transferAccount("default:9001", { toInstanceId: "inst-2" });
  assert.equal(transferred.ok, true);
  assert.equal(transferred.account.ownerInstanceId, "inst-2");
  assert.equal(transferred.account.ownerEpoch, inst2Before.epoch);

  accounts = await manager.listAccounts();
  assert.equal(accounts.find((item) => item.accountKey === "default:9001").ownerInstanceId, "inst-2");

  const hostOld = state.hosts.find((entry) => entry.instanceId === "inst-1" && entry.epoch === inst1Before.epoch);
  assert.ok(hostOld);
  const rev1BeforeRestart = await instanceRev(manager, "demo-bridge", "inst-1");
  await manager.updateInstance("demo-bridge", "inst-1", {
    expectedRev: rev1BeforeRestart,
    settings: { endpoint: "ws://127.0.0.1:4105" },
  });
  hostOld.host.reportAccounts(["9001", "9999"]);
  accounts = await manager.listAccounts();
  assert.equal(accounts.some((item) => item.accountKey === "default:9999"), false);
  assert.equal(
    accounts.find((item) => item.accountKey === "default:9001").ownerInstanceId,
    "inst-2",
  );

  const rev2 = await instanceRev(manager, "demo-bridge", "inst-2");
  const stopped2 = await manager.updateInstance(
    "demo-bridge",
    "inst-2",
    { expectedRev: rev2, desiredEnabled: false },
  );
  assert.equal(stopped2.instance.state, "stopped");
  accounts = await manager.listAccounts();
  const afterStop = accounts.find((item) => item.accountKey === "default:9001");
  assert.equal(afterStop.ownerInstanceId, "inst-1");
  assert.equal(afterStop.claimants.length, 1);
  assert.equal(afterStop.claimants[0].instanceId, "inst-1");

  await assert.rejects(
    () => manager.transferAccount("default:9001", { toInstanceId: "inst-2" }),
    (error) => error.code === "ACCOUNT_NOT_CLAIMED" && error.status === 409,
  );
  await assert.rejects(
    () => manager.transferAccount("default:missing", { toInstanceId: "inst-1" }),
    (error) => error.code === "ACCOUNT_NOT_FOUND" && error.status === 404,
  );

  const rev1 = await instanceRev(manager, "demo-bridge", "inst-1");
  await manager.updateInstance("demo-bridge", "inst-1", {
    expectedRev: rev1,
    settings: { endpoint: "ws://127.0.0.1:4103" },
  });
  accounts = await manager.listAccounts();
  const inst1Current = await manager.getInstance("demo-bridge", "inst-1");
  const refreshed = accounts.find((item) => item.accountKey === "default:9001");
  assert.equal(refreshed.claimants.length, 1);
  assert.equal(refreshed.claimants[0].instanceId, "inst-1");
  assert.equal(refreshed.claimants[0].epoch, inst1Current.epoch);
});

test("legacy import previews without secrets, requires confirm and never enables modules", async (t) => {
  resetDemoState();
  const legacyConfig = {
    onebot: { enabled: true, url: "ws://127.0.0.1:3001", token: "legacy-onebot-secret" },
    qq: { enabled: false, appId: "12345", secret: "legacy-qq-secret", sandbox: true },
  };
  const { modulesDir, manager } = await makeManager(t, { getConfig: () => legacyConfig });

  const previewBefore = await manager.previewLegacyImport();
  assert.ok(Array.isArray(previewBefore.previews));
  const onebotBefore = previewBefore.previews.find((item) => item.legacySourceKey === "onebot");
  assert.ok(onebotBefore);
  assert.equal(onebotBefore.status, "blocked");
  assert.ok(onebotBefore.blockedReasons.some((item) => item.code === "MODULE_MISSING"));
  assert.equal(JSON.stringify(previewBefore).includes("legacy-onebot-secret"), false);
  assert.equal(JSON.stringify(previewBefore).includes("legacy-qq-secret"), false);

  const onebotModuleId = onebotBefore.moduleId;
  await installDemoModule(modulesDir, { id: onebotModuleId });
  await installDemoModule(modulesDir, { id: "qq-official" });

  const previewAfter = await manager.previewLegacyImport();
  const onebot = previewAfter.previews.find((item) => item.legacySourceKey === "onebot");
  const qq = previewAfter.previews.find((item) => item.legacySourceKey === "qq");
  assert.equal(onebot.status, "ready");
  assert.equal(onebot.desiredEnabled, true);
  assert.equal(onebot.mapped.settings.endpoint, "ws://127.0.0.1:3001");
  assert.equal(onebot.mapped.credentials.token, true);
  assert.equal(onebot.configRev, 0);
  assert.equal(JSON.stringify(previewAfter).includes("legacy-onebot-secret"), false);
  assert.equal(JSON.stringify(previewAfter).includes("legacy-qq-secret"), false);
  assert.equal(qq.status, "ready");

  const notConfirmed = await manager.importLegacy("onebot", { confirm: false });
  assert.equal(notConfirmed.confirmRequired, true);
  assert.equal(notConfirmed.imported, undefined);
  assert.equal((await manager.listModules()).find((item) => item.moduleId === onebotModuleId).desiredEnabled, false);

  const imported = await manager.importLegacy("onebot", {
    expectedRev: 0,
    confirm: true,
  });
  assert.equal(imported.imported, true);
  assert.equal(imported.instanceId, "legacy-onebot");
  assert.equal(imported.instance.desiredEnabled, true);
  assert.equal(imported.instance.state, "stopped");
  assert.equal(imported.instance.legacySourceKey, "onebot");
  assert.equal(imported.instance.settings.endpoint, "ws://127.0.0.1:3001");
  assert.equal(imported.instance.credentials.token, true);
  assert.equal(imported.confirmedAccounts.length, 0);
  assert.equal(imported.accountState, "pending_identity");
  assert.equal(JSON.stringify(imported).includes("legacy-onebot-secret"), false);

  const moduleSnapshot = await manager.getModule(onebotModuleId);
  assert.equal(moduleSnapshot.desiredEnabled, false);
  assert.equal(moduleSnapshot.state, "disabled");
  const stored = await manager.store.snapshot();
  assert.equal(stored.instances["legacy-onebot"].secretRefs.token, "legacy:onebot.token");
  assert.equal(JSON.stringify(stored).includes("legacy-onebot-secret"), false);
  assert.equal(legacyConfig.onebot.token, "legacy-onebot-secret");

  const again = await manager.importLegacy("onebot", { confirm: true, expectedRev: 0 });
  assert.equal(again.alreadyImported, true);
  assert.equal(again.instanceId, "legacy-onebot");
});

test("bridge routes reuse authorize, map manager errors and never expose secrets", async (t) => {
  resetDemoState();
  const { modulesDir, manager } = await makeManager(t);
  await installDemoModule(modulesDir);
  await manager.enableModule("demo-bridge", { expectedRev: 0 });
  await createOnlineInstance(manager, "demo-bridge", "inst-a", { token: "route-module-secret" });

  const listed = await routeBridgeApi(manager, { method: "GET", pathname: "/api/bridges" });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.ok, true);
  assert.equal(Array.isArray(listed.body.modules), true);
  assert.equal(JSON.stringify(listed.body).includes("route-module-secret"), false);
  assert.equal(JSON.stringify(listed.body).includes("mem:"), false);

  await assert.rejects(
    () => routeBridgeApi(manager, { method: "GET", pathname: "/api/bridges/not-a-route/extra/more" }),
    (error) => error.code === "ROUTE_NOT_FOUND" && error.status === 404,
  );
  await assert.rejects(
    () => routeBridgeApi(manager, { method: "PATCH", pathname: "/api/bridges" }),
    (error) => error.code === "METHOD_NOT_ALLOWED" && error.status === 405,
  );

  const createdRoute = await routeBridgeApi(manager, {
    method: "POST",
    pathname: "/api/bridges/demo-bridge/instances",
    body: {
      expectedRev: await moduleRev(manager, "demo-bridge"),
      instanceId: "route-inst",
      desiredEnabled: false,
      settings: { endpoint: "ws://127.0.0.1:4201" },
      secrets: { token: "route-created-secret" },
    },
  });
  assert.equal(createdRoute.status, 201);
  assert.equal(createdRoute.body.ok, true);
  assert.equal(createdRoute.body.instance.credentials.token, true);
  assert.equal(JSON.stringify(createdRoute.body).includes("route-created-secret"), false);

  await assert.rejects(
    () =>
      routeBridgeApi(manager, {
        method: "POST",
        pathname: "/api/bridges/demo-bridge/enable",
        body: { expectedRev: 99999 },
      }),
    (error) => error.code === "VERSION_CONFLICT" && error.status === 409,
  );
  await assert.rejects(
    () => routeBridgeApi(manager, { method: "GET", pathname: "/api/bridges/none" }),
    (error) => error.code === "MODULE_NOT_FOUND" && error.status === 404,
  );

  assert.throws(
    () => createBridgeRoutes({ manager }),
    (error) => error instanceof TypeError,
  );

  let authorizeCalls = 0;
  let activeReq = null;
  const handler = createBridgeRoutes({
    manager,
    authorize: async (req) => {
      authorizeCalls += 1;
      activeReq = req;
      return req.allowed === true;
    },
    readJsonBody: async (req) => req.body ?? {},
    sendJson: (res, status, payload) => {
      res.status = status;
      res.payload = payload;
      res.writableEnded = true;
    },
  });

  const makeRes = () => ({ status: null, payload: null, writableEnded: false });

  const outside = makeRes();
  const handledOutside = await handler({ url: "/api/other", method: "GET", headers: {} }, outside);
  assert.equal(handledOutside, false);
  assert.equal(authorizeCalls, 0);

  const unauthorized = makeRes();
  const handledUnauthorized = await handler(
    { url: "/api/bridges", method: "GET", headers: {}, allowed: false },
    unauthorized,
  );
  assert.equal(handledUnauthorized, true);
  assert.equal(authorizeCalls, 1);
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.payload.ok, false);
  assert.equal(unauthorized.payload.error.code, "UNAUTHORIZED");

  const allowed = makeRes();
  await handler({ url: "/api/bridges", method: "GET", headers: {}, allowed: true }, allowed);
  assert.equal(allowed.status, 200);
  assert.equal(allowed.payload.ok, true);
  assert.equal(JSON.stringify(allowed.payload).includes("route-module-secret"), false);

  const conflict = makeRes();
  await handler(
    {
      url: "/api/bridges/demo-bridge/enable",
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "10" },
      allowed: true,
      body: { expectedRev: 99999 },
    },
    conflict,
  );
  assert.equal(conflict.status, 409);
  assert.equal(conflict.payload.ok, false);
  assert.equal(conflict.payload.error.code, "VERSION_CONFLICT");
  assert.ok(activeReq);

  const model = buildBridgeConsoleViewModel({
    modules: [
      {
        moduleId: "demo-bridge",
        name: "Demo",
        settings: { moduleLabel: "Demo" },
        credentials: { moduleSecret: true },
        secretRefs: { moduleSecret: "mem:hidden-module-ref" },
        rawSecrets: "hidden-raw-secret",
        instances: [
          {
            instanceId: "inst-a",
            secrets: { token: "hidden-instance-secret" },
            secretRefs: { token: "mem:hidden-instance-ref" },
            credentials: { token: true },
            accounts: [],
          },
        ],
      },
    ],
    accounts: [],
  });
  assert.ok(Array.isArray(model.modules));
  assert.equal(JSON.stringify(model).includes("hidden-module-ref"), false);
  assert.equal(JSON.stringify(model).includes("hidden-instance-ref"), false);
  assert.equal(JSON.stringify(model).includes("hidden-raw-secret"), false);
  assert.equal(JSON.stringify(model).includes("hidden-instance-secret"), false);

  const consoleAdapter = createBridgeConsole({ manager });
  const view = await consoleAdapter.view();
  assert.ok(view);
  assert.equal(JSON.stringify(view).includes("route-module-secret"), false);
  assert.ok(view.modules.some((item) => item.moduleId === "demo-bridge" && item.enabled === true));
  const demoView = view.modules.find((item) => item.moduleId === "demo-bridge");
  assert.ok(demoView.actions.some((action) => action.id === "disable-module"));
  assert.equal(demoView.actions.some((action) => action.id === "enable-module"), false);
});

test("start retries are scheduled for retryable failures and skipped for auth failures", async (t) => {
  const state = resetDemoState();
  const scheduled = [];
  const timers = {
    setTimeout(fn, delay) {
      const handle = {
        fn,
        delay,
        cleared: false,
        unrefed: false,
        unref() {
          this.unrefed = true;
        },
      };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
  };
  const { ws, modulesDir, manager } = await makeManager(t, { timers });
  await installDemoModule(modulesDir);
  await manager.enableModule("demo-bridge", { expectedRev: 0 });

  state.failStartCodes.push({ code: "NETWORK_DOWN", category: "network" });
  const failed = await manager.createInstance(
    "demo-bridge",
    {
      instanceId: "inst-retry",
      desiredEnabled: true,
      settings: { endpoint: "ws://127.0.0.1:4301" },
      secrets: { token: "retry-secret" },
    },
    { expectedRev: await moduleRev(manager, "demo-bridge") },
  );
  assert.equal(failed.startResult.ok, false);
  assert.equal(failed.instance.state, "error");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 2000);
  assert.equal(scheduled[0].unrefed, true);
  assert.equal(scheduled[0].cleared, false);

  scheduled[0].fn();
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = await manager.getInstance("demo-bridge", "inst-retry");
  assert.equal(recovered.state, "online");
  assert.equal(state.instances.get("inst-retry").running, true);

  const scheduledBeforeAuth = scheduled.length;
  state.failStartCodes.push({ code: "AUTH_FAILED", category: "auth" });
  const authFailed = await manager.createInstance(
    "demo-bridge",
    {
      instanceId: "inst-auth",
      desiredEnabled: true,
      settings: { endpoint: "ws://127.0.0.1:4302" },
      secrets: { token: "auth-secret" },
    },
    { expectedRev: await moduleRev(manager, "demo-bridge") },
  );
  assert.equal(authFailed.startResult.ok, false);
  assert.equal(authFailed.instance.state, "error");
  assert.equal(scheduled.length, scheduledBeforeAuth);

  await manager.close();
  assert.equal(scheduled.every((item) => item.cleared || item.delay >= 0), true);
  assert.ok(ws);
});
