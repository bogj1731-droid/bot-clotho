// T17：人格草稿控制台路由（/api/console/persona/drafts*）的定向测试。
// 仅使用本机回环端口、临时 SQLite 与合成数据；不接触真实 data/、账号或网络。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { PersonaDraftService } from "../src/persona/studio/draft-service.js";
import { createWebServer, listenLocal } from "../src/server.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TOKEN = "t17-console-persona-drafts-test-token";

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

function createFakeDraftService(calls, overrides = {}) {
  return {
    async listDrafts(input) {
      calls.drafts.push(["listDrafts", input]);
      if (overrides.listDrafts) return overrides.listDrafts(input);
      return { ok: true, value: [{ id: "draft-1", state: "draft" }] };
    },
    async createDraft(input) {
      calls.drafts.push(["createDraft", input]);
      if (overrides.createDraft) return overrides.createDraft(input);
      return {
        ok: true,
        value: { id: input.id ?? "draft-1", draftRev: 1, state: "draft" },
      };
    },
    async getDraft(draftId) {
      calls.drafts.push(["getDraft", draftId]);
      if (overrides.getDraft) return overrides.getDraft(draftId);
      return {
        ok: true,
        value: { id: draftId, draftRev: 1, state: "draft", fields: [] },
      };
    },
    async getDraftMaterials(draftId) {
      calls.drafts.push(["getDraftMaterials", draftId]);
      if (overrides.getDraftMaterials) return overrides.getDraftMaterials(draftId);
      return {
        ok: true,
        value: [{ id: "m1", kind: "text", content: "合成素材" }],
      };
    },
    async updateDraft(draftId, input) {
      calls.drafts.push(["updateDraft", draftId, input]);
      if (overrides.updateDraft) return overrides.updateDraft(draftId, input);
      return { ok: true, value: { id: draftId, draftRev: 2, state: "draft" } };
    },
    async approveDraft(draftId, input) {
      calls.drafts.push(["approveDraft", draftId, input]);
      if (overrides.approveDraft) return overrides.approveDraft(draftId, input);
      return {
        ok: true,
        value: {
          draftId,
          draftRev: input.expectedRev,
          state: "approved",
          contentHash: "hash-1",
        },
      };
    },
  };
}

async function createApp(t, options = {}) {
  const calls = {
    store: [],
    drafts: [],
  };
  let config = structuredClone(defaultConfig);
  const personaDraftService =
    options.personaDraftService === undefined
      ? createFakeDraftService(calls, options.draftOverrides ?? {})
      : options.personaDraftService;
  const server = createWebServer({
    root: "/tmp/t17-console-persona-drafts-unused-root",
    publicDir: "/tmp/t17-console-persona-drafts-unused-public",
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
    personaDraftService,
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
  return { base: `http://127.0.0.1:${address.port}`, calls };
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

test("草稿路由按 persona:read / persona:publish 检查 scope 且在业务前拒绝", async (t) => {
  const readApp = await createApp(t, { consoleScopes: ["persona:read"] });
  for (const route of [
    "/api/console/persona/drafts",
    "/api/console/persona/drafts/draft-1",
    "/api/console/persona/drafts/draft-1/materials",
  ]) {
    const allowed = await api(readApp.base, route);
    assert.equal(allowed.status, 200, route);
    assert.equal(allowed.json.ok, true, route);
  }
  for (const [method, route, body] of [
    ["POST", "/api/console/persona/drafts", { id: "draft-2" }],
    [
      "PATCH",
      "/api/console/persona/drafts/draft-1",
      { expectedRev: 1, edits: [] },
    ],
    ["POST", "/api/console/persona/drafts/draft-1/approve", { expectedRev: 1 }],
  ]) {
    const denied = await api(readApp.base, route, { method, body });
    assert.equal(denied.status, 403, `${method} ${route}`);
    assert.equal(denied.json.ok, false, `${method} ${route}`);
    assert.equal(denied.json.code, "FORBIDDEN_SCOPE", `${method} ${route}`);
  }
  assert.deepEqual(
    readApp.calls.drafts.map(([name]) => name),
    ["listDrafts", "getDraft", "getDraftMaterials"],
  );

  const writeApp = await createApp(t, { consoleScopes: ["persona:publish"] });
  for (const route of [
    "/api/console/persona/drafts",
    "/api/console/persona/drafts/draft-1",
    "/api/console/persona/drafts/draft-1/materials",
  ]) {
    const denied = await api(writeApp.base, route);
    assert.equal(denied.status, 403, route);
    assert.equal(denied.json.code, "FORBIDDEN_SCOPE", route);
  }
  assert.deepEqual(writeApp.calls.drafts, []);
});

test("未装配 PersonaDraftService 或缺少方法时草稿路由 503", async (t) => {
  const app = await createApp(t, { personaDraftService: null });
  const checks = [
    ["GET", "/api/console/persona/drafts"],
    ["POST", "/api/console/persona/drafts", { id: "draft-1" }],
    ["GET", "/api/console/persona/drafts/draft-1"],
    ["GET", "/api/console/persona/drafts/draft-1/materials"],
    [
      "PATCH",
      "/api/console/persona/drafts/draft-1",
      { expectedRev: 1, edits: [] },
    ],
    ["POST", "/api/console/persona/drafts/draft-1/approve", { expectedRev: 1 }],
  ];
  for (const [method, route, body] of checks) {
    const response = await api(app.base, route, { method, body });
    assert.equal(response.status, 503, `${method} ${route}`);
    assert.equal(response.json.ok, false, `${method} ${route}`);
    assert.equal(response.json.code, "PERSONA_DRAFTS_UNAVAILABLE", `${method} ${route}`);
    assert.match(response.json.error, /PersonaDraftService/, `${method} ${route}`);
  }

  const partialApp = await createApp(t, {
    personaDraftService: {
      async listDrafts() {
        return { ok: true, value: [] };
      },
    },
  });
  const partialList = await api(partialApp.base, "/api/console/persona/drafts");
  assert.equal(partialList.status, 200);
  const partialGet = await api(partialApp.base, "/api/console/persona/drafts/draft-1");
  assert.equal(partialGet.status, 503);
  assert.equal(partialGet.json.code, "PERSONA_DRAFTS_UNAVAILABLE");
});

test("GET 草稿列表仅在 personaId 去空白后非空时传过滤条件", async (t) => {
  const app = await createApp(t);
  const all = await api(app.base, "/api/console/persona/drafts");
  assert.equal(all.status, 200);
  assert.equal(all.json.ok, true);
  assert.deepEqual(all.json.value, [{ id: "draft-1", state: "draft" }]);

  const blank = await api(app.base, "/api/console/persona/drafts?personaId=%20%20");
  assert.equal(blank.status, 200);

  const filtered = await api(
    app.base,
    "/api/console/persona/drafts?personaId=%20persona-1%20&ignored=1",
  );
  assert.equal(filtered.status, 200);

  assert.deepEqual(app.calls.drafts, [
    ["listDrafts", {}],
    ["listDrafts", {}],
    ["listDrafts", { personaId: "persona-1" }],
  ]);
});

test("草稿创建/读取/素材/修改/批准路由解码 ID、透传 body 并映射成功形状", async (t) => {
  const app = await createApp(t);
  const createBody = {
    id: "draft-created",
    personaId: null,
    materials: ["合成素材"],
    fields: [{ path: "displayName", value: "合成" }],
    extra: { kept: true },
  };
  const created = await api(app.base, "/api/console/persona/drafts", {
    method: "POST",
    body: createBody,
  });
  assert.equal(created.status, 200);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.id, "draft-created");
  assert.equal(created.json.draftRev, 1);

  const fetched = await api(app.base, "/api/console/persona/drafts/draft%2D1");
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.ok, true);
  assert.equal(fetched.json.id, "draft-1");
  assert.ok(Array.isArray(fetched.json.fields));

  const materials = await api(
    app.base,
    "/api/console/persona/drafts/draft-1/materials",
  );
  assert.equal(materials.status, 200);
  assert.deepEqual(materials.json, {
    ok: true,
    value: [{ id: "m1", kind: "text", content: "合成素材" }],
  });

  const updateBody = {
    expectedRev: 1,
    edits: [{ path: "displayName", action: "edit", value: "改名" }],
    extra: "kept",
  };
  const updated = await api(app.base, "/api/console/persona/drafts/draft-1", {
    method: "PATCH",
    body: updateBody,
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.json.ok, true);
  assert.equal(updated.json.draftRev, 2);

  const approveBody = { expectedRev: 2, note: "kept" };
  const approved = await api(
    app.base,
    "/api/console/persona/drafts/draft-1/approve",
    { method: "POST", body: approveBody },
  );
  assert.equal(approved.status, 200);
  assert.equal(approved.json.ok, true);
  assert.equal(approved.json.state, "approved");

  assert.deepEqual(app.calls.drafts, [
    ["createDraft", createBody],
    ["getDraft", "draft-1"],
    ["getDraftMaterials", "draft-1"],
    ["updateDraft", "draft-1", updateBody],
    ["approveDraft", "draft-1", approveBody],
  ]);
});

test("草稿服务失败按 status / NOT_FOUND / 400 映射并保留字段", async (t) => {
  const conflictApp = await createApp(t, {
    draftOverrides: {
      updateDraft: () => ({
        ok: false,
        code: "DRAFT_VERSION_CONFLICT",
        message: "草稿版本已变化",
        retryable: false,
        status: 409,
      }),
    },
  });
  const conflict = await api(
    conflictApp.base,
    "/api/console/persona/drafts/draft-1",
    { method: "PATCH", body: { expectedRev: 1, edits: [] } },
  );
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.json, {
    ok: false,
    code: "DRAFT_VERSION_CONFLICT",
    message: "草稿版本已变化",
    retryable: false,
  });

  const notFoundApp = await createApp(t, {
    draftOverrides: {
      getDraft: () => ({
        ok: false,
        code: "DRAFT_NOT_FOUND",
        message: "草稿不存在",
        retryable: false,
      }),
    },
  });
  const notFound = await api(
    notFoundApp.base,
    "/api/console/persona/drafts/missing",
  );
  assert.equal(notFound.status, 404);
  assert.deepEqual(notFound.json, {
    ok: false,
    code: "DRAFT_NOT_FOUND",
    message: "草稿不存在",
    retryable: false,
  });

  const invalidApp = await createApp(t, {
    draftOverrides: {
      approveDraft: () => ({
        ok: false,
        code: "INVALID_DRAFT",
        message: "expectedRev 必须是正整数",
        retryable: false,
      }),
    },
  });
  const invalid = await api(
    invalidApp.base,
    "/api/console/persona/drafts/draft-1/approve",
    { method: "POST", body: { expectedRev: 0 } },
  );
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, "INVALID_DRAFT");

  const fallbackApp = await createApp(t, {
    draftOverrides: {
      listDrafts: () => ({ ok: false, status: 700 }),
    },
  });
  const fallback = await api(fallbackApp.base, "/api/console/persona/drafts");
  assert.equal(fallback.status, 400);
  assert.equal(fallback.json.ok, false);
  assert.equal(fallback.json.code, "PERSONA_DRAFT_FAILED");
  assert.equal(fallback.json.message, "人格草稿操作失败");
  assert.equal(Object.hasOwn(fallback.json, "retryable"), false);
});

test("写路由要求普通对象 JSON body，否则 400 且不调用服务", async (t) => {
  const app = await createApp(t);
  for (const [method, route] of [
    ["POST", "/api/console/persona/drafts"],
    ["PATCH", "/api/console/persona/drafts/draft-1"],
    ["POST", "/api/console/persona/drafts/draft-1/approve"],
  ]) {
    const response = await api(app.base, route, {
      method,
      body: ["not", "object"],
    });
    assert.equal(response.status, 400, `${method} ${route}`);
    assert.equal(response.json.ok, false, `${method} ${route}`);
    assert.equal(response.json.code, "VALIDATION_ERROR", `${method} ${route}`);
  }
  assert.deepEqual(app.calls.drafts, []);
});

test("草稿路由方法不允许 405，非法 ID/嵌套/尾斜杠不调用服务", async (t) => {
  const app = await createApp(t);
  const methodChecks = [
    ["PUT", "/api/console/persona/drafts", { id: "draft-1" }],
    ["DELETE", "/api/console/persona/drafts/draft-1"],
    ["PUT", "/api/console/persona/drafts/draft-1", { expectedRev: 1 }],
    ["POST", "/api/console/persona/drafts/draft-1/materials", {}],
    ["GET", "/api/console/persona/drafts/draft-1/approve"],
  ];
  for (const [method, route, body] of methodChecks) {
    const response = await api(app.base, route, { method, body });
    assert.equal(response.status, 405, `${method} ${route}`);
    assert.equal(response.json.ok, false, `${method} ${route}`);
    assert.equal(response.json.code, "METHOD_NOT_ALLOWED", `${method} ${route}`);
  }

  const badEncoding = await api(
    app.base,
    "/api/console/persona/drafts/%E0%A4%A",
  );
  assert.equal(badEncoding.status, 400);
  assert.equal(badEncoding.json.code, "BAD_PATH");

  for (const route of [
    "/api/console/persona/drafts/%252e%252e",
    "/api/console/persona/drafts/...",
  ]) {
    const response = await api(app.base, route);
    assert.equal(response.status, 400, route);
    assert.equal(response.json.code, "VALIDATION_ERROR", route);
  }

  for (const route of [
    "/api/console/persona/drafts/",
    "/api/console/persona/drafts/draft-1/unknown",
    "/api/console/persona/drafts/draft-1/materials/extra",
  ]) {
    const response = await api(app.base, route);
    assert.equal(response.status, 404, route);
    assert.equal(response.json.ok, false, route);
    assert.equal(response.json.code, "NOT_FOUND", route);
  }
  assert.deepEqual(app.calls.drafts, []);
});

async function createRealDraftFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t17-persona-drafts-"));
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const draftService = new PersonaDraftService(storage);
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { storage, draftService };
}

test("真实 PersonaDraftService：临时 SQLite 完成创建/列表/素材/修改/批准与错误映射", async (t) => {
  const fixture = await createRealDraftFixture(t);
  const app = await createApp(t, {
    personaDraftService: fixture.draftService,
  });
  const draftId = "draft-t17-real";

  const created = await api(app.base, "/api/console/persona/drafts", {
    method: "POST",
    body: { id: draftId, materials: ["T17 合成素材"] },
  });
  assert.equal(created.status, 200, JSON.stringify(created.json));
  assert.equal(created.json.ok, true);
  assert.equal(created.json.id, draftId);
  assert.equal(created.json.draftRev, 1);
  assert.equal(created.json.state, "draft");

  const filtered = await api(
    app.base,
    `/api/console/persona/drafts?personaId=${encodeURIComponent("missing-persona")}`,
  );
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.json, { ok: true, value: [] });

  const listed = await api(app.base, "/api/console/persona/drafts");
  assert.equal(listed.status, 200);
  assert.equal(listed.json.ok, true);
  assert.ok(Array.isArray(listed.json.value));
  assert.deepEqual(
    listed.json.value.map((draft) => draft.id),
    [draftId],
  );
  assert.equal(Object.hasOwn(listed.json.value[0], "fields"), false);

  const fetched = await api(
    app.base,
    `/api/console/persona/drafts/${draftId}`,
  );
  assert.equal(fetched.status, 200);
  assert.equal(fetched.json.ok, true);
  assert.equal(fetched.json.id, draftId);
  assert.equal(fetched.json.draftRev, 1);
  assert.equal(fetched.json.state, "draft");
  assert.ok(Array.isArray(fetched.json.fields));

  const materials = await api(
    app.base,
    `/api/console/persona/drafts/${draftId}/materials`,
  );
  assert.equal(materials.status, 200);
  assert.equal(materials.json.ok, true);
  assert.deepEqual(
    materials.json.value.map(({ id, kind, content }) => ({ id, kind, content })),
    [{ id: "m1", kind: "text", content: "T17 合成素材" }],
  );

  const updated = await api(
    app.base,
    `/api/console/persona/drafts/${draftId}`,
    {
      method: "PATCH",
      body: {
        expectedRev: 1,
        edits: [
          {
            path: "displayName",
            action: "edit",
            value: "T17 合成人格",
            decision: "accepted",
          },
          {
            path: "sections.identity",
            action: "edit",
            value: "T17 合成身份描述",
            decision: "accepted",
          },
        ],
      },
    },
  );
  assert.equal(updated.status, 200, JSON.stringify(updated.json));
  assert.equal(updated.json.ok, true);
  assert.equal(updated.json.draftRev, 2);

  const approved = await api(
    app.base,
    `/api/console/persona/drafts/${draftId}/approve`,
    { method: "POST", body: { expectedRev: 2 } },
  );
  assert.equal(approved.status, 200, JSON.stringify(approved.json));
  assert.equal(approved.json.ok, true);
  assert.equal(approved.json.draftId, draftId);
  assert.equal(approved.json.draftRev, 2);
  assert.equal(approved.json.state, "approved");
  assert.equal(typeof approved.json.contentHash, "string");

  const stale = await api(
    app.base,
    `/api/console/persona/drafts/${draftId}`,
    {
      method: "PATCH",
      body: {
        expectedRev: 1,
        edits: [{ path: "displayName", action: "edit", value: "旧版本" }],
      },
    },
  );
  assert.equal(stale.status, 409);
  assert.equal(stale.json.ok, false);
  assert.equal(stale.json.code, "DRAFT_VERSION_CONFLICT");

  const missing = await api(
    app.base,
    "/api/console/persona/drafts/draft-missing",
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.json.ok, false);
  assert.equal(missing.json.code, "DRAFT_NOT_FOUND");

  const invalid = await api(
    app.base,
    `/api/console/persona/drafts/${draftId}`,
    { method: "PATCH", body: { expectedRev: 2 } },
  );
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, "INVALID_DRAFT");
});
