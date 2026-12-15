import assert from "node:assert/strict";
import test from "node:test";

import { defaultConfig, ConfigVersionConflictError } from "../src/config.js";
import { requiredScopeForRoute } from "../src/console/permissions.js";
import { createWebServer, listenLocal } from "../src/server.js";

const TOKEN = "t13-console-permissions-test-token";
const OWNER_KEY = JSON.stringify(["private-memory", "local", "local-owner"]);
const GROUP_KEY = JSON.stringify(["group-memory", "onebot", "group-1"]);

function createStore(calls) {
  return {
    async memories(key) {
      calls.store.push(["memories", key]);
      return [];
    },
    async remember(key, text, meta) {
      calls.store.push(["remember", key, text, meta]);
      return { id: "store-memory-1" };
    },
    async forget(key, id) {
      calls.store.push(["forget", key, id]);
      return true;
    },
    async clearMemories(key) {
      calls.store.push(["clearMemories", key]);
      return 0;
    },
    async memoryScopes() {
      calls.store.push(["memoryScopes"]);
      return [GROUP_KEY];
    },
    async exportData() {
      calls.store.push(["exportData"]);
      return { version: 2 };
    },
    async importData() {
      calls.store.push(["importData"]);
      return {};
    },
    async backup() {
      calls.store.push(["backup"]);
      return "";
    },
  };
}

function createMemoryService(calls, results = {}) {
  return {
    async read(access, input) {
      calls.memory.push(["read", input]);
      if (results.readResult !== undefined) return results.readResult;
      return {
        items: input.keys.map((key) => ({
          memoryId: `mem-${key}`,
          text: "合成记忆",
          type: "fact",
          importance: 8,
          source: "manual",
          revision: 1,
        })),
        partial: false,
      };
    },
    async apply(access, input) {
      calls.memory.push(["apply", input]);
      return (
        results.applyResult ?? {
          status: "applied",
          memoryId: "memory-1",
          revision: 3,
        }
      );
    },
    async forget(access, input) {
      calls.memory.push(["forget", input]);
      return results.forgetResult ?? { status: "applied", removed: true };
    },
    async clear(access, input) {
      calls.memory.push(["clear", input]);
      return results.clearResult ?? { status: "applied", removedCount: 2 };
    },
  };
}

function createProfileService(calls) {
  return {
    async view(access, input) {
      calls.profile.push(["view", input]);
      return { fields: [{ fieldId: "field-1" }], rendered: "合成画像" };
    },
    async history(access, input) {
      calls.profile.push(["history", input]);
      return { fieldId: input.fieldId, entries: [] };
    },
    async explain(access, input) {
      calls.profile.push(["explain", input]);
      return { fieldId: input.fieldId, explanation: "合成解释" };
    },
  };
}

function createCandidateService(calls) {
  return {
    async viewAll(...args) {
      calls.tasks.push(["viewAll", ...args]);
      return {
        at: "2026-01-01T00:00:00.000Z",
        producers: [{ producerId: "producer-1", candidates: [] }],
      };
    },
    async evaluate() {
      calls.tasks.push(["evaluate"]);
      throw new Error("任务执行方法不应被调用");
    },
    async run() {
      calls.tasks.push(["run"]);
      throw new Error("任务执行方法不应被调用");
    },
    async execute() {
      calls.tasks.push(["execute"]);
      throw new Error("任务执行方法不应被调用");
    },
  };
}

function createExtensionCapabilities(calls, listResult) {
  return {
    list() {
      calls.extensions.push(["list"]);
      return (
        listResult ?? [{ id: "qzone", available: false, reason: "disabled" }]
      );
    },
    async install() {
      calls.extensions.push(["install"]);
      throw new Error("扩展写方法不应被调用");
    },
    async enable() {
      calls.extensions.push(["enable"]);
      throw new Error("扩展写方法不应被调用");
    },
  };
}

function createBackupManager(calls) {
  return {
    async status() {
      calls.backup.push(["status"]);
      return { ok: true, backups: [], latest: null };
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

function auth(token = TOKEN) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

async function createApp(t, options = {}) {
  const calls = {
    store: [],
    memory: [],
    profile: [],
    tasks: [],
    extensions: [],
    backup: [],
    saveConfig: [],
  };
  let config = structuredClone(defaultConfig);
  const memoryServiceFactory =
    options.memoryService ?? ((callsRef) => createMemoryService(callsRef));
  const profileServiceFactory =
    options.profileService ?? ((callsRef) => createProfileService(callsRef));
  const candidateServiceFactory =
    options.candidateService ?? ((callsRef) => createCandidateService(callsRef));
  const extensionCapabilitiesFactory =
    options.extensionCapabilities ??
    ((callsRef) => createExtensionCapabilities(callsRef));
  const backupManagerFactory =
    options.backupManager ?? ((callsRef) => createBackupManager(callsRef));

  const server = createWebServer({
    root: "/tmp/t13-console-permissions-unused-root",
    publicDir: "/tmp/t13-console-permissions-unused-public",
    token: TOKEN,
    getConfig: () => config,
    saveConfig: async (_root, patch, { expectedVersion } = {}) => {
      if (expectedVersion !== undefined && expectedVersion !== config.version) {
        throw new ConfigVersionConflictError(expectedVersion, config.version);
      }
      calls.saveConfig.push({ patch, expectedVersion });
      config = {
        ...config,
        ...patch,
        version: config.version + 1,
        policy: { ...config.policy, ...(patch.policy ?? {}) },
      };
      return config;
    },
    store: createStore(calls),
    engine: {
      async handle() {
        return { text: "", faces: [], images: [] };
      },
      async status() {
        return {};
      },
    },
    memoryService: memoryServiceFactory(calls),
    profileService: profileServiceFactory(calls),
    candidateService: candidateServiceFactory(calls),
    extensionCapabilities: extensionCapabilitiesFactory(calls),
    backupManager: backupManagerFactory(calls),
    cutoverService: options.cutoverService ? options.cutoverService(calls) : null,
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

async function api(base, route, { method = "GET", body, token = TOKEN, headers = {} } = {}) {
  const requestHeaders = { ...auth(token), ...headers };
  const init = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders["content-type"] = requestHeaders["content-type"] ?? "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${route}`, init);
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

test("新控制台端点无 Bearer 时返回 401 且不调用服务", async (t) => {
  const app = await createApp(t, { consoleScopes: ["console:read"] });
  const routes = [
    ["GET", "/api/console/memory"],
    ["POST", "/api/console/memory", { text: "不应写入" }],
    ["GET", "/api/console/profiles?subjectKey=person-1"],
    ["GET", "/api/console/persona"],
    ["GET", "/api/console/persona/drafts"],
    ["POST", "/api/console/persona/drafts", { id: "draft-1" }],
    ["GET", "/api/console/persona/drafts/draft-1"],
    ["GET", "/api/console/persona/drafts/draft-1/materials"],
    ["PATCH", "/api/console/persona/drafts/draft-1", { expectedRev: 1, edits: [] }],
    ["POST", "/api/console/persona/drafts/draft-1/approve", { expectedRev: 1 }],
    ["GET", "/api/console/tasks"],
    ["GET", "/api/console/extensions"],
    [
      "PATCH",
      "/api/console/extensions",
      { expectedVersion: 1, extensionId: "vector", enabled: false },
    ],
    ["GET", "/api/memories"],
    ["POST", "/api/pause", { paused: true }],
  ];
  for (const [method, route, body] of routes) {
    const response = await api(app.base, route, { method, body, token: null });
    assert.equal(response.status, 401, `${method} ${route}`);
    assert.equal(response.json.ok, false, `${method} ${route}`);
    assert.equal(response.json.code, "UNAUTHORIZED", `${method} ${route}`);
  }
  assert.deepEqual(app.calls.memory, []);
  assert.deepEqual(app.calls.profile, []);
  assert.deepEqual(app.calls.tasks, []);
  assert.deepEqual(app.calls.extensions, []);
  assert.deepEqual(app.calls.store, []);
  assert.deepEqual(app.calls.saveConfig, []);
});

test("受限 consoleScopes 在业务调用前返回 403 FORBIDDEN_SCOPE", async (t) => {
  const app = await createApp(t, { consoleScopes: ["console:read"] });
  const checks = [
    ["GET", `/api/console/memory?key=${encodeURIComponent(OWNER_KEY)}`],
    ["POST", "/api/console/memory", { key: OWNER_KEY, text: "不应写入" }],
    ["DELETE", `/api/console/memory?key=${encodeURIComponent(OWNER_KEY)}&memoryId=memory-1`],
    ["GET", "/api/console/profiles?subjectKey=person-1"],
    ["GET", "/api/console/profiles/field-1/history"],
    ["GET", "/api/console/persona"],
    ["GET", "/api/console/persona/drafts"],
    ["POST", "/api/console/persona/drafts", { id: "draft-1" }],
    ["GET", "/api/console/persona/drafts/draft-1"],
    ["GET", "/api/console/persona/drafts/draft-1/materials"],
    ["PATCH", "/api/console/persona/drafts/draft-1", { expectedRev: 1, edits: [] }],
    ["POST", "/api/console/persona/drafts/draft-1/approve", { expectedRev: 1 }],
    ["GET", "/api/console/tasks"],
    ["GET", "/api/console/extensions"],
    [
      "PATCH",
      "/api/console/extensions",
      { expectedVersion: 1, extensionId: "vector", enabled: false },
    ],
    ["GET", "/api/settings"],
    ["PATCH", "/api/settings", { expectedVersion: 1, patch: { policy: { paused: true } } }],
    ["GET", "/api/bridges"],
    ["GET", "/api/cutover/status"],
    [
      "POST",
      "/api/cutover/restore",
      {
        backupDir: "/tmp/t13-unused-backup",
        targetRoot: "/tmp/t13-unused-target",
        revocationsPath: "/tmp/t13-unused-revocations.jsonl",
        operationId: "restore-op-1",
        maintenance: { confirmed: true, writersStopped: true, writerFence: "fence-1" },
      },
    ],
    ["GET", "/api/backups"],
    ["POST", "/api/backup", { kind: "manual" }],
    ["POST", "/api/restore/validate", { resourceId: "resource-1" }],
    ["GET", "/api/memories"],
    ["POST", "/api/memories", { text: "不应写入" }],
    ["DELETE", `/api/memories?key=${encodeURIComponent(OWNER_KEY)}`],
    ["POST", "/api/pause", { paused: true }],
    ["GET", "/api/ledger"],
  ];
  for (const [method, route, body] of checks) {
    const response = await api(app.base, route, { method, body });
    assert.equal(response.status, 403, `${method} ${route}`);
    assert.equal(response.json.ok, false, `${method} ${route}`);
    assert.equal(response.json.code, "FORBIDDEN_SCOPE", `${method} ${route}`);
  }
  assert.deepEqual(app.calls.memory, []);
  assert.deepEqual(app.calls.profile, []);
  assert.deepEqual(app.calls.tasks, []);
  assert.deepEqual(app.calls.extensions, []);
  assert.deepEqual(app.calls.backup, []);
  assert.deepEqual(app.calls.store, []);
  assert.deepEqual(app.calls.saveConfig, []);
});

test("默认全 scope 时新端点调用对应服务，旧 /api/memories 形状保持兼容", async (t) => {
  const app = await createApp(t);

  const memoryRead = await api(
    app.base,
    `/api/console/memory?key=${encodeURIComponent(GROUP_KEY)}&limit=5`,
  );
  assert.equal(memoryRead.status, 200);
  assert.equal(memoryRead.json.key, GROUP_KEY);
  assert.equal(memoryRead.json.count, 1);
  assert.equal(memoryRead.json.memories[0].text, "合成记忆");
  assert.ok(
    app.calls.memory.some(
      ([name, input]) =>
        name === "read" &&
        input.limit === 5 &&
        input.keys?.[0] === GROUP_KEY &&
        input.includeCandidate === true,
    ),
  );
  assert.equal(
    app.calls.store.some(([name]) => name === "memories"),
    false,
  );

  const created = await api(app.base, "/api/console/memory", {
    method: "POST",
    body: { key: GROUP_KEY, text: "合成偏好", type: "preference", importance: 7 },
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.key, GROUP_KEY);
  assert.equal(created.json.memory.text, "合成偏好");
  assert.equal(created.json.memory.status, "confirmed");
  assert.equal(created.json.memory.source, "manual");
  assert.equal(created.json.memory.revision, 3);
  const applyCall = app.calls.memory.find(([name]) => name === "apply");
  assert.ok(applyCall);
  assert.equal(applyCall[1].key, GROUP_KEY);
  assert.deepEqual(applyCall[1].memory, {
    content: "合成偏好",
    type: "preference",
    importance: 7,
    source: "manual",
  });
  assert.equal(
    app.calls.store.some(
      ([name]) => name === "remember" || name === "forget" || name === "clearMemories",
    ),
    false,
  );

  const forgotten = await api(
    app.base,
    `/api/console/memory?key=${encodeURIComponent(GROUP_KEY)}&memoryId=memory-1`,
    { method: "DELETE" },
  );
  assert.equal(forgotten.status, 200);
  assert.deepEqual(forgotten.json, { ok: true, key: GROUP_KEY });
  const forgetCall = app.calls.memory.find(([name]) => name === "forget");
  assert.ok(forgetCall);
  assert.equal(forgetCall[1].memoryId, "memory-1");
  assert.equal(forgetCall[1].key, GROUP_KEY);
  assert.equal(app.calls.store.some(([name]) => name === "forget"), false);

  const cleared = await api(
    app.base,
    `/api/console/memory?key=${encodeURIComponent(GROUP_KEY)}`,
    { method: "DELETE" },
  );
  assert.equal(cleared.status, 200);
  assert.deepEqual(cleared.json, { ok: true, key: GROUP_KEY, removed: 2 });
  assert.equal(app.calls.store.some(([name]) => name === "clearMemories"), false);

  const profiles = await api(
    app.base,
    "/api/console/profiles?subjectKey=person-1&scenario=daily&limit=3&kinds=self_report,preference",
  );
  assert.equal(profiles.status, 200);
  assert.equal(profiles.json.ok, true);
  assert.deepEqual(profiles.json.fields, [{ fieldId: "field-1" }]);
  const viewCall = app.calls.profile.find(([name]) => name === "view");
  assert.ok(viewCall);
  assert.deepEqual(viewCall[1], {
    subjectKey: "person-1",
    scenario: "daily",
    limit: 3,
    kinds: ["self_report", "preference"],
  });

  const explain = await api(app.base, "/api/console/profiles/field-1/explain");
  assert.equal(explain.status, 200);
  assert.equal(explain.json.ok, true);
  assert.equal(explain.json.fieldId, "field-1");
  assert.deepEqual(app.calls.profile.at(-1), ["explain", { fieldId: "field-1" }]);

  const history = await api(app.base, "/api/console/profiles/field-1/history");
  assert.equal(history.status, 200);
  assert.equal(history.json.ok, true);
  assert.deepEqual(app.calls.profile.at(-1), ["history", { fieldId: "field-1" }]);

  const tasks = await api(app.base, "/api/console/tasks");
  assert.equal(tasks.status, 200);
  assert.equal(tasks.json.ok, true);
  assert.deepEqual(
    tasks.json.producers.map((producer) => producer.producerId),
    ["producer-1"],
  );
  assert.deepEqual(app.calls.tasks, [["viewAll"]]);

  const extensions = await api(app.base, "/api/console/extensions");
  assert.equal(extensions.status, 200);
  assert.deepEqual(extensions.json.extensions, [
    { id: "qzone", available: false, reason: "disabled" },
  ]);
  assert.deepEqual(app.calls.extensions, [["list"]]);

  const persona = await api(app.base, "/api/console/persona");
  assert.equal(persona.status, 200);
  assert.equal(persona.json.ok, true);

  const legacy = await api(app.base, "/api/memories");
  assert.equal(legacy.status, 200);
  assert.equal(legacy.json.key, OWNER_KEY);
  assert.ok(Array.isArray(legacy.json.memories));
  assert.ok(Array.isArray(legacy.json.scopes));
  assert.equal(legacy.json.count, legacy.json.memories.length);
  assert.ok(
    legacy.json.scopes.some(
      (scope) => scope.key === OWNER_KEY && scope.owner === true && scope.label,
    ),
  );
  assert.equal(
    app.calls.store.some(([name]) => name === "memories"),
    false,
  );

  const pauseMissingVersion = await api(app.base, "/api/pause", {
    method: "POST",
    body: { paused: true },
  });
  assert.equal(pauseMissingVersion.status, 400);
  assert.equal(pauseMissingVersion.json.code, "VALIDATION_ERROR");
  assert.equal(app.calls.saveConfig.length, 0);

  const pauseStale = await api(app.base, "/api/pause", {
    method: "POST",
    body: { paused: true, expectedVersion: 99 },
  });
  assert.equal(pauseStale.status, 409);
  assert.equal(pauseStale.json.code, "VERSION_CONFLICT");
  assert.equal(app.calls.saveConfig.length, 0);

  const pause = await api(app.base, "/api/pause", {
    method: "POST",
    body: { paused: true, expectedVersion: 1 },
  });
  assert.equal(pause.status, 200);
  assert.deepEqual(pause.json, { ok: true, paused: true });
  assert.equal(app.calls.saveConfig.length, 1);
  assert.equal(app.calls.saveConfig[0].expectedVersion, 1);
  assert.deepEqual(app.calls.saveConfig[0].patch, { policy: { paused: true } });

  const settings = await api(app.base, "/api/settings");
  assert.equal(settings.status, 200);
  assert.equal(settings.json.ok, true);
});

test("受限 scope 只放行已授予的能力", async (t) => {
  const app = await createApp(t, { consoleScopes: ["memory:read"] });
  const read = await api(
    app.base,
    `/api/console/memory?key=${encodeURIComponent(OWNER_KEY)}`,
  );
  assert.equal(read.status, 200);

  const write = await api(app.base, "/api/console/memory", {
    method: "POST",
    body: { text: "不应写入" },
  });
  assert.equal(write.status, 403);
  assert.equal(write.json.code, "FORBIDDEN_SCOPE");

  const tasks = await api(app.base, "/api/console/tasks");
  assert.equal(tasks.status, 403);
  assert.equal(tasks.json.code, "FORBIDDEN_SCOPE");

  assert.equal(
    app.calls.memory.some(([name]) => name === "apply"),
    false,
  );
  assert.deepEqual(app.calls.tasks, []);
});

test("缺失服务时新路由返回稳定 503 错误码", async (t) => {
  const app = await createApp(t, {
    memoryService: () => ({}),
    profileService: () => null,
    candidateService: () => null,
    extensionCapabilities: () => null,
    backupManager: () => null,
  });
  const checks = [
    ["/api/console/memory", "MEMORY_UNAVAILABLE"],
    ["/api/console/profiles?subjectKey=person-1", "PROFILE_UNAVAILABLE"],
    ["/api/console/profiles/field-1/history", "PROFILE_UNAVAILABLE"],
    ["/api/console/tasks", "CANDIDATE_UNAVAILABLE"],
    ["/api/console/extensions", "EXTENSION_UNAVAILABLE"],
    ["/api/backups", "BACKUP_UNAVAILABLE"],
  ];
  for (const [route, code] of checks) {
    const response = await api(app.base, route);
    assert.equal(response.status, 503, route);
    assert.equal(response.json.ok, false, route);
    assert.equal(response.json.code, code, route);
  }
  const cutover = await api(app.base, "/api/cutover/status");
  assert.equal(cutover.status, 503);
  assert.equal(cutover.json.ok, false);
  assert.equal(cutover.json.error.code, "CUTOVER_UNAVAILABLE");
});

test("extensions 服务返回非数组时诚实 503", async (t) => {
  const app = await createApp(t, {
    extensionCapabilities: (calls) => ({
      list() {
        calls.extensions.push(["list"]);
        return { not: "an array" };
      },
    }),
  });
  const response = await api(app.base, "/api/console/extensions");
  assert.equal(response.status, 503);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, "EXTENSION_UNAVAILABLE");
});

test("profile 参数错误与 memory 写拒绝返回稳定错误码", async (t) => {
  const conflictApp = await createApp(t, {
    memoryService: (calls) =>
      createMemoryService(calls, { applyResult: { status: "conflict" } }),
  });

  const missingSubject = await api(conflictApp.base, "/api/console/profiles");
  assert.equal(missingSubject.status, 400);
  assert.equal(missingSubject.json.code, "VALIDATION_ERROR");
  const blankSubject = await api(
    conflictApp.base,
    "/api/console/profiles?subjectKey=%20%20",
  );
  assert.equal(blankSubject.status, 400);
  assert.equal(blankSubject.json.code, "VALIDATION_ERROR");
  const badLimit = await api(
    conflictApp.base,
    "/api/console/profiles?subjectKey=person-1&limit=abc",
  );
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.json.code, "VALIDATION_ERROR");
  const badBudget = await api(
    conflictApp.base,
    "/api/console/profiles?subjectKey=person-1&charBudget=0",
  );
  assert.equal(badBudget.status, 400);
  assert.equal(badBudget.json.code, "VALIDATION_ERROR");
  assert.deepEqual(conflictApp.calls.profile, []);

  const conflict = await api(conflictApp.base, "/api/console/memory", {
    method: "POST",
    body: { text: "合成记忆" },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.code, "MEMORY_WRITE_REJECTED");
  assert.equal(
    conflictApp.calls.store.some(([name]) => name === "remember"),
    false,
  );

  const rejectedApp = await createApp(t, {
    memoryService: (calls) =>
      createMemoryService(calls, { applyResult: { status: "rejected" } }),
  });
  const rejected = await api(rejectedApp.base, "/api/memories", {
    method: "POST",
    body: { text: "合成记忆" },
  });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.json.code, "MEMORY_WRITE_REJECTED");
});

test("扩展管理路由 scope 映射：GET 只读、PATCH 管理，既有映射不变", () => {
  assert.equal(requiredScopeForRoute("GET", "/api/console/extensions"), "extension:read");
  assert.equal(requiredScopeForRoute("HEAD", "/api/console/extensions"), "extension:read");
  assert.equal(requiredScopeForRoute("PATCH", "/api/console/extensions"), "extension:manage");
  assert.equal(requiredScopeForRoute("POST", "/api/console/extensions"), "extension:manage");
  assert.equal(requiredScopeForRoute("DELETE", "/api/console/extensions"), "extension:manage");
  assert.equal(requiredScopeForRoute("GET", "/api/settings"), "config:read");
  assert.equal(requiredScopeForRoute("PATCH", "/api/settings"), "config:write");
});

test("人格草稿路由 scope 映射：GET 只读、非 GET 发布，既有映射不变", () => {
  assert.equal(requiredScopeForRoute("GET", "/api/console/persona/drafts"), "persona:read");
  assert.equal(
    requiredScopeForRoute("GET", "/api/console/persona/drafts/draft-1"),
    "persona:read",
  );
  assert.equal(
    requiredScopeForRoute("GET", "/api/console/persona/drafts/draft-1/materials"),
    "persona:read",
  );
  assert.equal(requiredScopeForRoute("POST", "/api/console/persona/drafts"), "persona:publish");
  assert.equal(
    requiredScopeForRoute("PATCH", "/api/console/persona/drafts/draft-1"),
    "persona:publish",
  );
  assert.equal(
    requiredScopeForRoute("POST", "/api/console/persona/drafts/draft-1/approve"),
    "persona:publish",
  );
  assert.equal(
    requiredScopeForRoute("DELETE", "/api/console/persona/drafts/draft-1"),
    "persona:publish",
  );
  assert.equal(requiredScopeForRoute("GET", "/api/console/persona"), "persona:read");
  assert.equal(requiredScopeForRoute("POST", "/api/console/persona"), "persona:publish");
  assert.equal(requiredScopeForRoute("GET", "/api/console/persona/effective"), "console:read");
  assert.equal(requiredScopeForRoute("GET", "/api/console/tasks"), "task:read");
});

test("createWebServer 拒绝未知 scope，避免拼写错误静默改变权限", () => {
  assert.throws(
    () =>
      createWebServer({
        root: "/tmp/t13-console-permissions-unused-root",
        token: TOKEN,
        getConfig: () => structuredClone(defaultConfig),
        saveConfig: async () => defaultConfig,
        store: { async memories() { return []; } },
        engine: { async handle() { return {}; } },
        consoleScopes: ["memory:read", "not-a-scope"],
      }),
    /未知控制台权限 scope/,
  );
});
