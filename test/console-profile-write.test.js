// T16：POST /api/console/profiles 控制台画像写入切片的定向测试。
// 仅使用本机临时回环端口、合成数据、假/真实 ProfileService 与临时 SQLite，
// 不接触真实 data/、账号、网络，不运行全量测试。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { ProfileService } from "../src/memory/profile-service.js";
import { createWebServer, listenLocal } from "../src/server.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TOKEN = "t16-console-profile-write-test-token";

const DEFAULT_RESULTS = {
  ingest: { outcome: "created", fieldId: "field-1", rev: 1, status: "active" },
  correct: { outcome: "changed", fieldId: "field-1", rev: 2, status: "active" },
  forget: {
    outcome: "forgotten",
    fieldId: "field-1",
    rev: 3,
    status: "forgotten",
  },
};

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
      return [];
    },
  };
}

function createFakeProfileService(calls, options = {}) {
  const service = {
    async view(access, input) {
      calls.profile.push(["view", access, input]);
      return { fields: [], rendered: "" };
    },
    async history(access, input) {
      calls.profile.push(["history", access, input]);
      return { field: null, versions: [], evidence: [] };
    },
    async explain(access, input) {
      calls.profile.push(["explain", access, input]);
      return { fieldId: input.fieldId, explanation: "合成解释" };
    },
  };
  for (const action of ["ingest", "correct", "forget"]) {
    service[action] = async (access, input) => {
      calls.profile.push([action, access, input]);
      if (options.handler) return options.handler(action, access, input);
      return { ...DEFAULT_RESULTS[action] };
    };
  }
  return service;
}

async function createApp(t, options = {}) {
  const calls = { store: [], profile: [] };
  let config = structuredClone(defaultConfig);
  const profileService =
    options.profileService === undefined
      ? createFakeProfileService(calls, options)
      : options.profileService;
  const server = createWebServer({
    root: "/tmp/t16-console-profile-write-unused-root",
    publicDir: "/tmp/t16-console-profile-write-unused-public",
    token: TOKEN,
    getConfig: () => config,
    saveConfig: async () => config,
    store: createStore(calls),
    engine: {
      async handle() {
        return { text: "", faces: [], images: [] };
      },
      async status() {
        return {};
      },
    },
    profileService,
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
  };
}

async function api(
  base,
  route,
  { method = "GET", body, token = TOKEN, headers = {} } = {},
) {
  const requestHeaders = {
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...headers,
  };
  const init = { method, headers: requestHeaders };
  if (body !== undefined) {
    requestHeaders["content-type"] =
      requestHeaders["content-type"] ?? "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${route}`, init);
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

function withoutAction(body) {
  const expected = { ...body };
  delete expected.action;
  return expected;
}

test("POST /api/console/profiles 缺 profile:write scope 时 403 且不调用画像服务", async (t) => {
  const app = await createApp(t, { consoleScopes: ["profile:read"] });
  const response = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "ingest",
      kind: "personal",
      subjectKey: "user:u1",
      fieldKey: "nickname",
      category: "self_report",
      value: "合成昵称",
    },
  });
  assert.equal(response.status, 403);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, "FORBIDDEN_SCOPE");
  assert.deepEqual(app.calls.profile, []);

  const read = await api(app.base, "/api/console/profiles?subjectKey=user:u1");
  assert.equal(read.status, 200);
  assert.deepEqual(
    app.calls.profile.map(([name]) => name),
    ["view"],
  );
});

test("POST /api/console/profiles ingest 去 action 后透传 body，并使用 consoleMemoryAccess", async (t) => {
  const app = await createApp(t, { consoleScopes: ["profile:write"] });
  const body = {
    action: "ingest",
    kind: "personal",
    subjectKey: "user:u1",
    fieldKey: "nickname",
    category: "self_report",
    label: "称呼",
    value: "合成昵称",
    access: { purpose: "chat", actor: { identityId: "attacker" } },
  };
  const response = await api(
    app.base,
    "/api/console/profiles?subjectKey=user:other&action=forget&purpose=chat",
    { method: "POST", body },
  );
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.outcome, "created");
  assert.equal(response.json.fieldId, "field-1");
  assert.equal(response.json.rev, 1);
  assert.equal(response.json.status, "active");
  assert.equal(app.calls.profile.length, 1);
  const [name, access, input] = app.calls.profile[0];
  assert.equal(name, "ingest");
  assert.equal(access.purpose, "admin_audit");
  assert.equal(access.actor.identityId, "local-owner");
  assert.equal(access.route.platform, "local");
  assert.equal(access.route.namespace, "local");
  assert.equal(access.route.botAccountId, "local");
  assert.equal(access.route.conversationType, "private");
  assert.equal(access.route.conversationId, "local-owner");
  assert.deepEqual(input, withoutAction(body));
});

test("POST /api/console/profiles ingest blocked 返回 409 且保留原因不冒充成功", async (t) => {
  for (const reason of [
    "SOURCE_ROUTE_DENIED",
    "SOURCE_RETRACTED",
    "SOURCE_NOT_CURRENT",
  ]) {
    const app = await createApp(t, {
      consoleScopes: ["profile:write"],
      handler: () => ({
        outcome: "blocked",
        reason,
        fieldId: null,
        rev: null,
      }),
    });
    const response = await api(app.base, "/api/console/profiles", {
      method: "POST",
      body: {
        action: "ingest",
        kind: "personal",
        subjectKey: "user:u1",
        fieldKey: "nickname",
        category: "self_report",
        value: "合成昵称",
      },
    });
    assert.equal(response.status, 409, reason);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.outcome, "blocked");
    assert.equal(response.json.code, reason);
    assert.equal(response.json.reason, reason);
    assert.equal(response.json.fieldId, null);
    assert.equal(response.json.rev, null);
    assert.equal(app.calls.profile.length, 1);
  }
});

test("POST /api/console/profiles correct 透传参数并映射业务 outcome", async (t) => {
  const results = {
    "field-conflict": {
      outcome: "conflict",
      reason: "REVISION_MISMATCH",
      fieldId: "field-conflict",
      rev: 5,
    },
    "field-missing": {
      outcome: "not_found",
      reason: "FIELD_NOT_FOUND",
      fieldId: "field-missing",
      rev: null,
    },
    "field-denied": {
      outcome: "forbidden",
      reason: "ACCESS_DENIED",
      fieldId: "field-denied",
      rev: null,
    },
    "field-invalid": {
      outcome: "invalid",
      reason: "VALUE_REQUIRED",
      fieldId: "field-invalid",
      rev: 2,
    },
  };
  const app = await createApp(t, {
    consoleScopes: ["profile:write"],
    handler: (action, access, input) => {
      if (action === "correct" && results[input.fieldId]) {
        return results[input.fieldId];
      }
      return {
        outcome: "changed",
        fieldId: input.fieldId,
        rev: 3,
        status: "active",
      };
    },
  });
  const body = {
    action: "correct",
    fieldId: "field-ok",
    expectedRev: 2,
    intent: "change",
    value: "合成新值",
    reason: "合成更正",
  };
  const ok = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.outcome, "changed");
  assert.equal(ok.json.rev, 3);
  assert.equal(app.calls.profile.length, 1);
  const [name, access, input] = app.calls.profile[0];
  assert.equal(name, "correct");
  assert.equal(access.purpose, "admin_audit");
  assert.deepEqual(input, withoutAction(body));

  const conflict = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "correct",
      fieldId: "field-conflict",
      expectedRev: 1,
      intent: "change",
      value: "合成",
    },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.outcome, "conflict");
  assert.equal(conflict.json.reason, "REVISION_MISMATCH");
  assert.equal(conflict.json.code, "REVISION_MISMATCH");
  assert.equal(conflict.json.fieldId, "field-conflict");
  assert.equal(conflict.json.rev, 5);

  const missing = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "correct",
      fieldId: "field-missing",
      expectedRev: 1,
      intent: "change",
      value: "合成",
    },
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.outcome, "not_found");
  assert.equal(missing.json.reason, "FIELD_NOT_FOUND");
  assert.equal(missing.json.code, "FIELD_NOT_FOUND");
  assert.equal(missing.json.fieldId, "field-missing");
  assert.equal(missing.json.rev, null);

  const denied = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "correct",
      fieldId: "field-denied",
      expectedRev: 1,
      intent: "change",
      value: "合成",
    },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.json.ok, false);
  assert.equal(denied.json.outcome, "forbidden");
  assert.equal(denied.json.reason, "ACCESS_DENIED");
  assert.equal(denied.json.code, "ACCESS_DENIED");

  const invalid = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "correct",
      fieldId: "field-invalid",
      expectedRev: 2,
      intent: "confirm",
    },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.outcome, "invalid");
  assert.equal(invalid.json.reason, "VALUE_REQUIRED");
  assert.equal(invalid.json.code, "VALUE_REQUIRED");
  assert.equal(invalid.json.rev, 2);

  const before = app.calls.profile.length;
  for (const bad of [
    { action: "correct", fieldId: "field-ok", intent: "change", value: "合成" },
    {
      action: "correct",
      fieldId: "field-ok",
      expectedRev: 0,
      intent: "change",
      value: "合成",
    },
    {
      action: "correct",
      fieldId: "field-ok",
      expectedRev: -1,
      intent: "change",
      value: "合成",
    },
    {
      action: "correct",
      fieldId: "field-ok",
      expectedRev: "1",
      intent: "change",
      value: "合成",
    },
    {
      action: "correct",
      fieldId: "field-ok",
      expectedRev: 1.5,
      intent: "change",
      value: "合成",
    },
    {
      action: "correct",
      fieldId: "field-ok",
      expectedRev: null,
      intent: "change",
      value: "合成",
    },
  ]) {
    const response = await api(app.base, "/api/console/profiles", {
      method: "POST",
      body: bad,
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.code, "VALIDATION_ERROR");
  }
  assert.equal(app.calls.profile.length, before);
});

test("POST /api/console/profiles forget 要求显式 expectedRev 并调用 forget", async (t) => {
  const app = await createApp(t, {
    consoleScopes: ["profile:write"],
    handler: (action, access, input) => {
      if (input.fieldId === "field-conflict") {
        return {
          outcome: "conflict",
          reason: "REVISION_MISMATCH",
          fieldId: "field-conflict",
          rev: 5,
        };
      }
      return {
        outcome: "forgotten",
        fieldId: input.fieldId,
        rev: input.expectedRev + 1,
        status: "forgotten",
      };
    },
  });
  const ok = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "forget",
      fieldId: "field-1",
      expectedRev: 2,
      reason: "用户要求遗忘",
    },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.ok, true);
  assert.equal(ok.json.outcome, "forgotten");
  assert.equal(ok.json.rev, 3);
  assert.equal(app.calls.profile.length, 1);
  const [name, access, input] = app.calls.profile[0];
  assert.equal(name, "forget");
  assert.equal(access.purpose, "admin_audit");
  assert.deepEqual(input, {
    fieldId: "field-1",
    expectedRev: 2,
    reason: "用户要求遗忘",
  });

  const conflict = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: { action: "forget", fieldId: "field-conflict", expectedRev: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.outcome, "conflict");
  assert.equal(conflict.json.reason, "REVISION_MISMATCH");
  assert.equal(conflict.json.rev, 5);

  const before = app.calls.profile.length;
  for (const bad of [
    { action: "forget", fieldId: "field-1" },
    { action: "forget", fieldId: "field-1", expectedRev: 0 },
    { action: "forget", fieldId: "field-1", expectedRev: "1" },
  ]) {
    const response = await api(app.base, "/api/console/profiles", {
      method: "POST",
      body: bad,
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.code, "VALIDATION_ERROR");
  }
  assert.equal(app.calls.profile.length, before);
});

test("POST /api/console/profiles 拒绝缺失/未知 action 与非对象 body", async (t) => {
  const app = await createApp(t, { consoleScopes: ["profile:write"] });
  for (const body of [
    { kind: "personal", subjectKey: "user:u1", fieldKey: "nickname", value: "合成" },
    { action: "view", subjectKey: "user:u1" },
    { action: "list" },
    { action: 1, fieldId: "field-1", expectedRev: 1 },
    [],
  ]) {
    const response = await api(app.base, "/api/console/profiles", {
      method: "POST",
      body,
    });
    assert.equal(response.status, 400);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.code, "VALIDATION_ERROR");
  }
  assert.deepEqual(app.calls.profile, []);
});

test("POST /api/console/profiles 将服务 TypeError 映射为 400 且其它异常不泄露细节", async (t) => {
  const ingestBody = {
    action: "ingest",
    kind: "personal",
    subjectKey: "user:u1",
    fieldKey: "nickname",
    category: "self_report",
    value: "合成昵称",
  };

  const typeErrorApp = await createApp(t, {
    consoleScopes: ["profile:write"],
    handler: () => {
      throw new TypeError("合成参数错误");
    },
  });
  const bad = await api(typeErrorApp.base, "/api/console/profiles", {
    method: "POST",
    body: ingestBody,
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.code, "VALIDATION_ERROR");
  assert.match(bad.json.error, /合成参数错误/);

  const internalApp = await createApp(t, {
    consoleScopes: ["profile:write"],
    handler: () => {
      throw new Error("合成内部异常 sk-t16-secret");
    },
  });
  const internal = await api(internalApp.base, "/api/console/profiles", {
    method: "POST",
    body: ingestBody,
  });
  assert.equal(internal.status, 500);
  assert.equal(internal.json.ok, false);
  assert.equal(internal.json.code, "INTERNAL_ERROR");
  assert.equal(JSON.stringify(internal.json).includes("sk-t16-secret"), false);
  assert.equal(JSON.stringify(internal.json).includes("合成内部异常"), false);

  const nonObjectApp = await createApp(t, {
    consoleScopes: ["profile:write"],
    handler: () => "created",
  });
  const nonObject = await api(nonObjectApp.base, "/api/console/profiles", {
    method: "POST",
    body: ingestBody,
  });
  assert.equal(nonObject.status, 500);
  assert.equal(nonObject.json.ok, false);
  assert.equal(nonObject.json.code, "INTERNAL_ERROR");
});

test("POST /api/console/profiles 缺少 profileService 时返回 503", async (t) => {
  const app = await createApp(t, {
    consoleScopes: ["profile:read", "profile:write"],
    profileService: null,
  });
  const response = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "ingest",
      kind: "personal",
      subjectKey: "user:u1",
      fieldKey: "nickname",
      category: "self_report",
      value: "合成昵称",
    },
  });
  assert.equal(response.status, 503);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, "PROFILE_UNAVAILABLE");

  const read = await api(app.base, "/api/console/profiles?subjectKey=user:u1");
  assert.equal(read.status, 503);
  assert.equal(read.json.ok, false);
  assert.equal(read.json.code, "PROFILE_UNAVAILABLE");
});

test("GET 画像路由仍只读，且不接受写方法或绕过认证", async (t) => {
  const readOnlyApp = await createApp(t, { consoleScopes: ["profile:read"] });
  const list = await api(
    readOnlyApp.base,
    "/api/console/profiles?subjectKey=user:u1&action=forget",
  );
  assert.equal(list.status, 200);
  assert.equal(list.json.ok, true);
  const history = await api(
    readOnlyApp.base,
    "/api/console/profiles/field-1/history",
  );
  assert.equal(history.status, 200);
  assert.equal(history.json.ok, true);
  const explain = await api(
    readOnlyApp.base,
    "/api/console/profiles/field-1/explain",
  );
  assert.equal(explain.status, 200);
  assert.equal(explain.json.ok, true);
  assert.deepEqual(
    readOnlyApp.calls.profile.map(([name]) => name),
    ["view", "history", "explain"],
  );

  const writeApp = await createApp(t, { consoleScopes: ["profile:write"] });
  const put = await api(writeApp.base, "/api/console/profiles", {
    method: "PUT",
    body: { action: "forget", fieldId: "field-1", expectedRev: 1 },
  });
  assert.equal(put.status, 405);
  assert.equal(put.json.ok, false);
  assert.equal(put.json.code, "METHOD_NOT_ALLOWED");
  assert.deepEqual(writeApp.calls.profile, []);

  const anonymous = await api(writeApp.base, "/api/console/profiles", {
    method: "POST",
    token: null,
    body: { action: "forget", fieldId: "field-1", expectedRev: 1 },
  });
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.json.ok, false);
  assert.deepEqual(writeApp.calls.profile, []);
});

test("真实 ProfileService 经路由完成合成画像的 ingest/correct/forget", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t16-profile-write-"));
  const storage = new SqliteStorage(dir);
  await storage.init();
  const profileService = new ProfileService(storage, {
    now: () => Date.UTC(2026, 11, 15, 12, 0, 0),
  });
  await profileService.init();
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const app = await createApp(t, {
    consoleScopes: ["profile:read", "profile:write"],
    profileService,
  });

  const ingest = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "ingest",
      kind: "personal",
      subjectKey: "user:u1",
      fieldKey: "nickname",
      category: "self_report",
      label: "称呼",
      value: "合成昵称",
    },
  });
  assert.equal(ingest.status, 200);
  assert.equal(ingest.json.ok, true);
  assert.equal(ingest.json.outcome, "created");
  assert.equal(ingest.json.rev, 1);
  assert.equal(ingest.json.status, "active");
  const fieldId = ingest.json.fieldId;
  assert.match(fieldId, /^pf_/);
  const rowAfterIngest = storage.main
    .prepare("SELECT rev, status, value FROM profile_fields WHERE field_id = ?")
    .get(fieldId);
  assert.deepEqual(
    { ...rowAfterIngest },
    { rev: 1, status: "active", value: "合成昵称" },
  );

  const correct = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "correct",
      fieldId,
      expectedRev: 1,
      intent: "change",
      value: "合成新昵称",
      reason: "用户更正",
    },
  });
  assert.equal(correct.status, 200);
  assert.equal(correct.json.ok, true);
  assert.equal(correct.json.outcome, "changed");
  assert.equal(correct.json.rev, 2);
  const rowAfterCorrect = storage.main
    .prepare("SELECT rev, status, value FROM profile_fields WHERE field_id = ?")
    .get(fieldId);
  assert.deepEqual(
    { ...rowAfterCorrect },
    { rev: 2, status: "active", value: "合成新昵称" },
  );

  const forget = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "forget",
      fieldId,
      expectedRev: 2,
      reason: "用户要求遗忘",
    },
  });
  assert.equal(forget.status, 200);
  assert.equal(forget.json.ok, true);
  assert.equal(forget.json.outcome, "forgotten");
  assert.equal(forget.json.rev, 3);
  assert.equal(forget.json.status, "forgotten");
  const rowAfterForget = storage.main
    .prepare("SELECT rev, status, value FROM profile_fields WHERE field_id = ?")
    .get(fieldId);
  assert.deepEqual(
    { ...rowAfterForget },
    { rev: 3, status: "forgotten", value: null },
  );

  const stale = await api(app.base, "/api/console/profiles", {
    method: "POST",
    body: {
      action: "correct",
      fieldId,
      expectedRev: 2,
      intent: "change",
      value: "不应写入",
    },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.ok, false);
  assert.equal(stale.json.outcome, "conflict");
  assert.equal(stale.json.reason, "REVISION_MISMATCH");
  assert.equal(stale.json.code, "REVISION_MISMATCH");
  assert.equal(stale.json.fieldId, fieldId);
  assert.equal(stale.json.rev, 3);
  const rowAfterStale = storage.main
    .prepare("SELECT rev, status, value FROM profile_fields WHERE field_id = ?")
    .get(fieldId);
  assert.deepEqual(
    { ...rowAfterStale },
    { rev: 3, status: "forgotten", value: null },
  );

  const history = await api(
    app.base,
    `/api/console/profiles/${fieldId}/history`,
  );
  assert.equal(history.status, 200);
  assert.equal(history.json.ok, true);
  assert.equal(Array.isArray(history.json.versions), true);
  assert.equal(history.json.versions.length, 3);
});
