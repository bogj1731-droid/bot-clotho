import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ConfigVersionConflictError,
  defaultConfig,
  publicConfig,
} from "../src/config.js";
import { createWebServer, listenLocal } from "../src/server.js";

const TOKEN = "t18-extension-manage-test-token";
const SECRET_PATTERN =
  /t18-(?:ai|qq|onebot|asr|image|vector)-secret|t18-internal-secret-detail/;

const EXTENSION_CASES = [
  {
    extensionId: "vector",
    readEnabled: (config) => config.vector.enabled,
    patch: (enabled) => ({ vector: { enabled } }),
  },
  {
    extensionId: "qzone-space",
    readEnabled: (config) => config.qzoneSpace.enabled,
    patch: (enabled) => ({ qzoneSpace: { enabled } }),
  },
  {
    extensionId: "media-input",
    readEnabled: (config) => config.inputMedia.enabled,
    patch: (enabled) => ({ inputMedia: { enabled } }),
  },
  {
    extensionId: "media-generation",
    readEnabled: (config) => config.mediaGeneration.enabled,
    patch: (enabled) => ({ mediaGeneration: { enabled } }),
  },
];

function mergePlain(base, patch) {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    const current = base[key];
    next[key] =
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      current &&
      typeof current === "object" &&
      !Array.isArray(current)
        ? mergePlain(current, value)
        : value;
  }
  return next;
}

function createStore() {
  return {
    async memories() {
      return [];
    },
    async remember() {
      return { id: "memory-1" };
    },
    async forget() {
      return false;
    },
    async clearMemories() {
      return 0;
    },
    async memoryScopes() {
      return [];
    },
    async exportData() {
      return { version: 2 };
    },
    async importData() {
      return {};
    },
    async backup() {
      return "";
    },
  };
}

async function createApp(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "t18-extension-manage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "public"));
  const calls = {
    saveConfig: [],
    configChanged: [],
    extensions: [],
  };
  let config = structuredClone(defaultConfig);
  config.ai.apiKey = "t18-ai-secret";
  config.qq.secret = "t18-qq-secret";
  config.onebot.token = "t18-onebot-secret";
  config.inputMedia.asr.apiKey = "t18-asr-secret";
  config.mediaGeneration.image.apiKey = "t18-image-secret";
  config.vector.remote = { apiKey: "t18-vector-secret" };

  const extensionCapabilities = options.extensionCapabilities ?? {
    list() {
      calls.extensions.push(["list"]);
      return [];
    },
  };

  const server = createWebServer({
    root,
    publicDir: path.join(root, "public"),
    token: TOKEN,
    getConfig: () => config,
    saveConfig: async (_root, patch, { expectedVersion } = {}) => {
      calls.saveConfig.push({ patch, expectedVersion });
      if (options.saveConfigError) {
        throw typeof options.saveConfigError === "function"
          ? options.saveConfigError(patch, expectedVersion)
          : options.saveConfigError;
      }
      if (expectedVersion !== undefined && expectedVersion !== config.version) {
        throw new ConfigVersionConflictError(expectedVersion, config.version);
      }
      config = mergePlain(config, patch);
      config.version = config.version + 1;
      return config;
    },
    configChanged: async (saved) => {
      calls.configChanged.push(saved.version);
    },
    store: createStore(),
    engine: {
      async handle() {
        return { text: "", faces: [], images: [] };
      },
      async status() {
        return {};
      },
    },
    extensionCapabilities,
    debugSessions: options.debugSessions,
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

async function api(
  base,
  route,
  { method = "GET", body, token = TOKEN } = {},
) {
  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const init = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${route}`, init);
  const text = await response.text();
  return { status: response.status, text, json: text ? JSON.parse(text) : null };
}

test("PATCH /api/console/extensions 映射四个扩展 ID 到既有配置并返回公开配置", async (t) => {
  const app = await createApp(t);
  let expectedVersion = app.getConfig().version;

  for (const entry of EXTENSION_CASES) {
    const result = await api(app.base, "/api/console/extensions", {
      method: "PATCH",
      body: {
        expectedVersion,
        extensionId: entry.extensionId,
        enabled: true,
      },
    });
    assert.equal(result.status, 200, entry.extensionId);
    assert.equal(result.json.ok, true, entry.extensionId);
    assert.equal(result.json.extensionId, entry.extensionId);
    assert.equal(result.json.enabled, true);
    assert.equal(result.json.version, expectedVersion + 1);
    assert.deepEqual(Object.keys(result.json).sort(), [
      "config",
      "effectiveAt",
      "enabled",
      "extensionId",
      "ok",
      "version",
    ]);
    assert.match(
      result.json.effectiveAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    assert.equal(entry.readEnabled(result.json.config), true, entry.extensionId);
    assert.equal(entry.readEnabled(app.getConfig()), true, entry.extensionId);
    assert.deepEqual(result.json.config, publicConfig(app.getConfig()));
    assert.doesNotMatch(result.text, SECRET_PATTERN);
    assert.doesNotMatch(result.text, /"apiKey"/);

    const saved = app.calls.saveConfig.at(-1);
    assert.equal(saved.expectedVersion, expectedVersion);
    assert.deepEqual(saved.patch, entry.patch(true));
    expectedVersion += 1;
  }

  assert.deepEqual(app.calls.configChanged, [2, 3, 4, 5]);

  const disabled = await api(app.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion, extensionId: "vector", enabled: false },
  });
  assert.equal(disabled.status, 200);
  assert.equal(disabled.json.enabled, false);
  assert.equal(disabled.json.config.vector.enabled, false);
  assert.deepEqual(app.calls.saveConfig.at(-1).patch, {
    vector: { enabled: false },
  });
  assert.deepEqual(app.calls.configChanged, [2, 3, 4, 5, 6]);
  assert.deepEqual(app.calls.extensions, []);
});

test("PATCH /api/console/extensions 对非法请求体返回 400 VALIDATION_ERROR 且不写配置", async (t) => {
  const app = await createApp(t);
  const badBodies = [
    ["非对象数组", []],
    ["null", null],
    ["非对象字符串", JSON.stringify("not-an-object")],
    ["非对象布尔", JSON.stringify(true)],
    ["缺少 extensionId", { expectedVersion: 1, enabled: true }],
    ["未知 extensionId", { expectedVersion: 1, extensionId: "unknown", enabled: true }],
    ["原型键 extensionId", { expectedVersion: 1, extensionId: "__proto__", enabled: true }],
    ["enabled 非布尔", { expectedVersion: 1, extensionId: "vector", enabled: "true" }],
    ["enabled 缺失", { expectedVersion: 1, extensionId: "vector" }],
    ["expectedVersion 缺失", { extensionId: "vector", enabled: true }],
    ["expectedVersion 为 0", { expectedVersion: 0, extensionId: "vector", enabled: true }],
    ["expectedVersion 为小数", { expectedVersion: 1.5, extensionId: "vector", enabled: true }],
    ["expectedVersion 为字符串", { expectedVersion: "1", extensionId: "vector", enabled: true }],
    [
      "多余字段",
      { expectedVersion: 1, extensionId: "vector", enabled: true, extra: true },
    ],
  ];

  for (const [label, body] of badBodies) {
    const result = await api(app.base, "/api/console/extensions", {
      method: "PATCH",
      body,
    });
    assert.equal(result.status, 400, label);
    assert.equal(result.json.ok, false, label);
    assert.equal(result.json.code, "VALIDATION_ERROR", label);
  }

  const malformed = await api(app.base, "/api/console/extensions", {
    method: "PATCH",
    body: "not-an-object",
  });
  assert.equal(malformed.status, 400);
  assert.equal(malformed.json.ok, false);
  assert.equal(malformed.json.code, "BAD_JSON");

  assert.deepEqual(app.calls.saveConfig, []);
  assert.deepEqual(app.calls.configChanged, []);
  assert.equal(app.getConfig().version, 1);
  assert.equal(app.getConfig().vector.enabled, false);
});

test("PATCH /api/console/extensions 映射版本冲突、TypeError 与其它异常", async (t) => {
  const conflictApp = await createApp(t);
  const stale = await api(conflictApp.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion: 99, extensionId: "vector", enabled: true },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.ok, false);
  assert.equal(stale.json.code, "VERSION_CONFLICT");
  assert.equal(conflictApp.calls.saveConfig.length, 1);
  assert.deepEqual(conflictApp.calls.saveConfig[0], {
    patch: { vector: { enabled: true } },
    expectedVersion: 99,
  });
  assert.deepEqual(conflictApp.calls.configChanged, []);
  assert.equal(conflictApp.getConfig().version, 1);
  assert.equal(conflictApp.getConfig().vector.enabled, false);

  const typeApp = await createApp(t, {
    saveConfigError: new TypeError(
      "inputMedia.enabled 为 true 时至少启用 asr 或 vision，不能空开",
    ),
  });
  const invalid = await api(typeApp.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion: 1, extensionId: "media-input", enabled: true },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, "VALIDATION_ERROR");
  assert.deepEqual(typeApp.calls.configChanged, []);

  const errorApp = await createApp(t, {
    saveConfigError: new Error("t18-internal-secret-detail"),
  });
  const failed = await api(errorApp.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion: 1, extensionId: "vector", enabled: true },
  });
  assert.equal(failed.status, 500);
  assert.equal(failed.json.ok, false);
  assert.equal(failed.json.code, "INTERNAL_ERROR");
  assert.doesNotMatch(failed.text, SECRET_PATTERN);
  assert.deepEqual(errorApp.calls.configChanged, []);
});

test("debug 会话激活时 PATCH /api/console/extensions 返回 409 DEBUG_CONFIG_LOCKED", async (t) => {
  const app = await createApp(t, {
    debugSessions: {
      async start() {
        return {};
      },
      async status() {
        return { ok: true, value: { active: true } };
      },
    },
  });
  const locked = await api(app.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion: 1, extensionId: "vector", enabled: true },
  });
  assert.equal(locked.status, 409);
  assert.equal(locked.json.ok, false);
  assert.equal(locked.json.code, "DEBUG_CONFIG_LOCKED");
  assert.deepEqual(app.calls.saveConfig, []);
  assert.deepEqual(app.calls.configChanged, []);
  assert.equal(app.getConfig().vector.enabled, false);
});

test("PATCH /api/console/extensions 的 scope、401 与方法 405 语义", async (t) => {
  const readOnly = await createApp(t, { consoleScopes: ["extension:read"] });
  const read = await api(readOnly.base, "/api/console/extensions");
  assert.equal(read.status, 200);
  assert.deepEqual(read.json, { ok: true, extensions: [] });
  assert.deepEqual(readOnly.calls.extensions, [["list"]]);
  const forbidden = await api(readOnly.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion: 1, extensionId: "vector", enabled: true },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.ok, false);
  assert.equal(forbidden.json.code, "FORBIDDEN_SCOPE");
  assert.deepEqual(readOnly.calls.saveConfig, []);
  assert.deepEqual(readOnly.calls.configChanged, []);
  assert.deepEqual(readOnly.calls.extensions, [["list"]]);

  const manageOnly = await createApp(t, { consoleScopes: ["extension:manage"] });
  const readDenied = await api(manageOnly.base, "/api/console/extensions");
  assert.equal(readDenied.status, 403);
  assert.equal(readDenied.json.code, "FORBIDDEN_SCOPE");
  const allowed = await api(manageOnly.base, "/api/console/extensions", {
    method: "PATCH",
    body: { expectedVersion: 1, extensionId: "qzone-space", enabled: true },
  });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.json.extensionId, "qzone-space");
  assert.equal(allowed.json.enabled, true);
  assert.deepEqual(manageOnly.calls.extensions, []);

  const anonymous = await api(manageOnly.base, "/api/console/extensions", {
    method: "PATCH",
    token: null,
    body: { expectedVersion: 2, extensionId: "vector", enabled: true },
  });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.ok, false);
  assert.equal(anonymous.json.code, "UNAUTHORIZED");
  assert.equal(manageOnly.calls.saveConfig.length, 1);

  const defaultApp = await createApp(t);
  for (const method of ["POST", "PUT", "DELETE"]) {
    const response = await api(defaultApp.base, "/api/console/extensions", {
      method,
    });
    assert.equal(response.status, 405, method);
    assert.equal(response.json.ok, false, method);
    assert.equal(response.json.code, "METHOD_NOT_ALLOWED", method);
  }
  assert.deepEqual(defaultApp.calls.saveConfig, []);
  assert.deepEqual(defaultApp.calls.configChanged, []);
});
