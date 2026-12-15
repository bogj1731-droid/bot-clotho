import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { createWebServer, listenLocal } from "../src/server.js";

const TOKEN = "t13-restore-flow-test-token";

const RESTORE_BODY = {
  backupDir: path.join(tmpdir(), "t13-restore-flow-never-created-backup"),
  targetRoot: path.join(tmpdir(), "t13-restore-flow-never-created-target"),
  revocationsPath: path.join(tmpdir(), "t13-restore-flow-never-created-revocations.jsonl"),
  operationId: "restore-op-1",
  maintenance: {
    confirmed: true,
    writersStopped: true,
    writerFence: "fence-1",
  },
};

function createCutoverService(calls, { httpRestoreEnabled = false } = {}) {
  return {
    httpRestoreEnabled,
    async status() {
      calls.cutover.push(["status"]);
      return { ok: true, value: { revision: 1, backup: null } };
    },
    async backupNow(input) {
      calls.cutover.push(["backupNow", input]);
      return { ok: true, value: { backup: { scheduleId: "backup-1" } } };
    },
    async previewMigration(input) {
      calls.cutover.push(["previewMigration", input]);
      return { ok: true, value: { preview: { steps: [] } } };
    },
    async cutover(input) {
      calls.cutover.push(["cutover", input]);
      return { ok: true, value: { switched: true } };
    },
    async rollback(input) {
      calls.cutover.push(["rollback", input]);
      return { ok: true, value: { rolledBack: true } };
    },
    async validateRestoreUpload(input) {
      calls.cutover.push(["validateRestoreUpload", input]);
      if (!input.resourceId) {
        return {
          ok: false,
          code: "VALIDATION_ERROR",
          message: "resourceId 不能为空",
        };
      }
      return { ok: true, value: { valid: true, resourceId: input.resourceId } };
    },
    async restoreToNewTarget(input) {
      calls.cutover.push(["restoreToNewTarget", input]);
      throw new Error("测试中不应真正恢复");
    },
  };
}

function createBackupManager(calls) {
  return {
    async status() {
      calls.backup.push(["status"]);
      return { ok: true, backups: [] };
    },
    async validate(input) {
      calls.backup.push(["validate", input]);
      return { valid: true, resourceId: input.resourceId };
    },
    async request(input) {
      calls.backup.push(["request", input]);
      return { schedule: { id: "schedule-1" } };
    },
    async upload(input) {
      calls.backup.push(["upload", input]);
      return { resourceId: "resource-1" };
    },
  };
}

async function createApp(t, options = {}) {
  const calls = {
    cutover: [],
    backup: [],
    store: [],
    saveConfig: [],
  };
  let config = structuredClone(defaultConfig);
  const cutoverService = createCutoverService(calls, options.cutover ?? {});
  const backupManager = createBackupManager(calls);
  const server = createWebServer({
    root: path.join(tmpdir(), `t13-restore-flow-root-${randomUUID()}`),
    publicDir: path.join(tmpdir(), `t13-restore-flow-public-${randomUUID()}`),
    token: TOKEN,
    getConfig: () => config,
    saveConfig: async (_root, patch, { expectedVersion } = {}) => {
      calls.saveConfig.push({ patch, expectedVersion });
      config = {
        ...config,
        ...patch,
        version: config.version + 1,
        policy: { ...config.policy, ...(patch.policy ?? {}) },
      };
      return config;
    },
    store: {
      async memories(key) {
        calls.store.push(["memories", key]);
        return [];
      },
      async remember() {
        calls.store.push(["remember"]);
        return { id: "unexpected" };
      },
      async forget() {
        calls.store.push(["forget"]);
        return true;
      },
      async clearMemories() {
        calls.store.push(["clearMemories"]);
        return 0;
      },
      async memoryScopes() {
        calls.store.push(["memoryScopes"]);
        return [];
      },
      async exportData() {
        calls.store.push(["exportData"]);
        return {};
      },
      async importData() {
        calls.store.push(["importData"]);
        return {};
      },
      async backup() {
        calls.store.push(["backup"]);
        return "";
      },
    },
    engine: {
      async handle() {
        return { text: "", faces: [], images: [] };
      },
      async status() {
        return {};
      },
    },
    cutoverService,
    backupManager,
    consoleScopes: options.consoleScopes,
    logger: { error() {} },
  });
  const address = await listenLocal(server, 0);
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  );
  return {
    base: `http://127.0.0.1:${address.port}`,
    calls,
    getConfig: () => config,
  };
}

async function api(base, route, { method = "GET", body, token = TOKEN } = {}) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${route}`, init);
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

async function assertNotExists(target) {
  await assert.rejects(
    () => access(target),
    (error) => error.code === "ENOENT",
    `${target} 不应被创建`,
  );
}

test("恢复/校验路由的 scope 门先于正文解析与业务调用", async (t) => {
  const app = await createApp(t, { consoleScopes: ["cutover:read"] });

  const deniedRestore = await api(app.base, "/api/cutover/restore", {
    method: "POST",
    body: "{",
  });
  assert.equal(deniedRestore.status, 403);
  assert.equal(deniedRestore.json.code, "FORBIDDEN_SCOPE");

  const deniedCutoverValidate = await api(
    app.base,
    "/api/cutover/backup/validate",
    { method: "POST", body: "{" },
  );
  assert.equal(deniedCutoverValidate.status, 403);
  assert.equal(deniedCutoverValidate.json.code, "FORBIDDEN_SCOPE");

  const deniedBackupValidate = await api(app.base, "/api/restore/validate", {
    method: "POST",
    body: "{",
  });
  assert.equal(deniedBackupValidate.status, 403);
  assert.equal(deniedBackupValidate.json.code, "FORBIDDEN_SCOPE");

  const status = await api(app.base, "/api/cutover/status");
  assert.equal(status.status, 200);
  assert.deepEqual(app.calls.cutover, [["status"]]);
  assert.deepEqual(app.calls.backup, []);
  assert.deepEqual(app.calls.store, []);
  assert.deepEqual(app.calls.saveConfig, []);
});

test("缺少 restore:execute 时即使 HTTP 恢复关闭也先返回 403 FORBIDDEN_SCOPE", async (t) => {
  const app = await createApp(t, { consoleScopes: ["console:read"] });
  const response = await api(app.base, "/api/cutover/restore", {
    method: "POST",
    body: RESTORE_BODY,
  });
  assert.equal(response.status, 403);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, "FORBIDDEN_SCOPE");
  assert.notEqual(response.json.error?.code, "RESTORE_HTTP_DISABLED");
  assert.deepEqual(app.calls.cutover, []);
  assert.deepEqual(app.calls.backup, []);
  await assertNotExists(RESTORE_BODY.backupDir);
  await assertNotExists(RESTORE_BODY.targetRoot);
  await assertNotExists(RESTORE_BODY.revocationsPath);
});

test("默认 httpRestoreEnabled=false 时恢复入口返回 403 RESTORE_HTTP_DISABLED 且不调用恢复", async (t) => {
  const app = await createApp(t);
  const before = structuredClone(app.getConfig());

  const response = await api(app.base, "/api/cutover/restore", {
    method: "POST",
    body: RESTORE_BODY,
  });
  assert.equal(response.status, 403);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.error.code, "RESTORE_HTTP_DISABLED");
  assert.equal(response.json.error.retryable, false);

  assert.deepEqual(app.calls.cutover, []);
  assert.deepEqual(app.calls.backup, []);
  assert.deepEqual(app.calls.store, []);
  assert.deepEqual(app.calls.saveConfig, []);
  assert.deepEqual(app.getConfig(), before);
  await assertNotExists(RESTORE_BODY.backupDir);
  await assertNotExists(RESTORE_BODY.targetRoot);
  await assertNotExists(RESTORE_BODY.revocationsPath);
});

test("validate 路由只调用校验方法，不触发恢复或切换", async (t) => {
  const app = await createApp(t);
  const before = structuredClone(app.getConfig());

  const cutoverValidate = await api(app.base, "/api/cutover/backup/validate", {
    method: "POST",
    body: { resourceId: "resource-1" },
  });
  assert.equal(cutoverValidate.status, 200);
  assert.deepEqual(cutoverValidate.json, {
    ok: true,
    validation: { valid: true, resourceId: "resource-1" },
  });

  const legacyValidate = await api(app.base, "/api/restore/validate", {
    method: "POST",
    body: { resourceId: "resource-2" },
  });
  assert.equal(legacyValidate.status, 200);
  assert.deepEqual(legacyValidate.json, {
    ok: true,
    result: { valid: true, resourceId: "resource-2" },
  });

  assert.deepEqual(app.calls.cutover, [
    ["validateRestoreUpload", { resourceId: "resource-1" }],
  ]);
  assert.deepEqual(app.calls.backup, [
    ["validate", { resourceId: "resource-2" }],
  ]);
  assert.equal(
    app.calls.cutover.some(([name]) =>
      ["backupNow", "cutover", "rollback", "restoreToNewTarget", "previewMigration"].includes(
        name,
      ),
    ),
    false,
  );
  assert.deepEqual(app.calls.saveConfig, []);
  assert.deepEqual(app.getConfig(), before);
  await assertNotExists(RESTORE_BODY.backupDir);
  await assertNotExists(RESTORE_BODY.targetRoot);
  await assertNotExists(RESTORE_BODY.revocationsPath);

  const missingResource = await api(app.base, "/api/restore/validate", {
    method: "POST",
    body: {},
  });
  assert.equal(missingResource.status, 400);
  assert.equal(missingResource.json.code, "VALIDATION_ERROR");
  assert.equal(app.calls.backup.length, 1);

  const missingCutoverResource = await api(
    app.base,
    "/api/cutover/backup/validate",
    { method: "POST", body: {} },
  );
  assert.equal(missingCutoverResource.status, 400);
  assert.equal(
    missingCutoverResource.json.error?.code ?? missingCutoverResource.json.code,
    "VALIDATION_ERROR",
  );
  assert.deepEqual(app.calls.cutover, [
    ["validateRestoreUpload", { resourceId: "resource-1" }],
    ["validateRestoreUpload", { resourceId: undefined }],
  ]);
  assert.equal(
    app.calls.cutover.some(([name]) =>
      ["backupNow", "cutover", "rollback", "restoreToNewTarget", "previewMigration"].includes(
        name,
      ),
    ),
    false,
  );
});

test("恢复与校验路由无 Bearer 时返回 401 且不调用服务", async (t) => {
  const app = await createApp(t);
  const routes = [
    ["POST", "/api/cutover/restore", RESTORE_BODY],
    ["POST", "/api/cutover/backup/validate", { resourceId: "resource-1" }],
    ["POST", "/api/restore/validate", { resourceId: "resource-1" }],
    ["GET", "/api/cutover/status"],
  ];
  for (const [method, route, body] of routes) {
    const response = await api(app.base, route, { method, body, token: null });
    assert.equal(response.status, 401, `${method} ${route}`);
    assert.equal(response.json.ok, false, `${method} ${route}`);
    assert.equal(response.json.code, "UNAUTHORIZED", `${method} ${route}`);
  }
  assert.deepEqual(app.calls.cutover, []);
  assert.deepEqual(app.calls.backup, []);
  assert.deepEqual(app.calls.store, []);
  assert.deepEqual(app.calls.saveConfig, []);
});
