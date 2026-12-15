// T15：POST /api/console/persona 控制台发布切片的定向测试。
// 仅使用临时 SQLite/本机回环端口与合成数据、假/真实发布服务，不接触真实
// data/、账号、网络，不运行全量测试。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { PersonaService } from "../src/persona/identity-service.js";
import { PersonaPublishService } from "../src/persona/publish-service.js";
import { PersonaDraftService } from "../src/persona/studio/draft-service.js";
import { PersonaSnapshotService } from "../src/persona/studio/snapshot-service.js";
import { createWebServer, listenLocal } from "../src/server.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TOKEN = "t15-console-persona-publish-test-token";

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

function defaultPublishValue(input) {
  return {
    ok: true,
    value: {
      createdPersona: false,
      personaId: "persona-1",
      displayName: "合成人格",
      packageId: "pkg-1",
      packageRev: 2,
      previousVersion: input.expectedVersion,
      contentHash: "hash-2",
      approvalHash: "approval-hash",
      draftId: input.draftId,
      draftRev: input.expectedDraftRev ?? 1,
      affectedAccounts: ["account-1"],
    },
  };
}

function createFakePublishService(calls, handler) {
  return {
    async publish(input) {
      calls.publish.push(input);
      return handler ? handler(input) : defaultPublishValue(input);
    },
  };
}

async function createApp(t, options = {}) {
  const calls = {
    store: [],
    publish: [],
  };
  let config = structuredClone(defaultConfig);
  const personaPublishService =
    options.personaPublishService === undefined
      ? createFakePublishService(calls, options.publishHandler)
      : options.personaPublishService;
  const server = createWebServer({
    root: "/tmp/t15-console-persona-publish-unused-root",
    publicDir: "/tmp/t15-console-persona-publish-unused-public",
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
    personaPublishService,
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

test("POST /api/console/persona 缺 persona:publish scope 时 403 且不调用发布服务", async (t) => {
  const app = await createApp(t, { consoleScopes: ["persona:read"] });
  const response = await api(app.base, "/api/console/persona", {
    method: "POST",
    body: { draftId: "draft-1", expectedVersion: 1 },
  });
  assert.equal(response.status, 403);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, "FORBIDDEN_SCOPE");
  assert.deepEqual(app.calls.publish, []);
});

test("POST /api/console/persona 原样透传 body 给 publish 并返回 200 与服务结果", async (t) => {
  const app = await createApp(t, { consoleScopes: ["persona:publish"] });
  const body = {
    draftId: "draft-1",
    expectedVersion: 1,
    expectedDraftRev: 3,
  };
  const response = await api(
    app.base,
    "/api/console/persona?draftId=query-draft&expectedVersion=99",
    { method: "POST", body },
  );
  assert.equal(response.status, 200);
  assert.equal(response.json.ok, true);
  assert.equal(response.json.createdPersona, false);
  assert.equal(response.json.personaId, "persona-1");
  assert.equal(response.json.packageRev, 2);
  assert.equal(response.json.previousVersion, 1);
  assert.equal(response.json.draftId, "draft-1");
  assert.deepEqual(app.calls.publish, [body]);
});

test("POST /api/console/persona 保留服务失败码并按 status/404/400 映射", async (t) => {
  const conflictApp = await createApp(t, {
    consoleScopes: ["persona:publish"],
    publishHandler: () => ({
      ok: false,
      code: "APPROVAL_STALE",
      message: "草稿当前版本未批准或已被修改；请重新审核后再发布",
      retryable: false,
      status: 409,
    }),
  });
  const conflict = await api(conflictApp.base, "/api/console/persona", {
    method: "POST",
    body: { draftId: "draft-1", expectedVersion: 1 },
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.ok, false);
  assert.equal(conflict.json.code, "APPROVAL_STALE");
  assert.match(conflict.json.message, /请重新审核后再发布/);
  assert.equal(conflictApp.calls.publish.length, 1);

  const notFoundApp = await createApp(t, {
    consoleScopes: ["persona:publish"],
    publishHandler: () => ({
      ok: false,
      code: "DRAFT_NOT_FOUND",
      message: "草稿不存在",
      retryable: false,
    }),
  });
  const notFound = await api(notFoundApp.base, "/api/console/persona", {
    method: "POST",
    body: { draftId: "missing", expectedVersion: 1 },
  });
  assert.equal(notFound.status, 404);
  assert.equal(notFound.json.ok, false);
  assert.equal(notFound.json.code, "DRAFT_NOT_FOUND");

  const invalidApp = await createApp(t, {
    consoleScopes: ["persona:publish"],
    publishHandler: () => ({
      ok: false,
      code: "INVALID_PUBLISH",
      message: "expectedVersion 必须是非负整数",
      retryable: false,
    }),
  });
  const invalid = await api(invalidApp.base, "/api/console/persona", {
    method: "POST",
    body: { draftId: "draft-1", expectedVersion: -1 },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, "INVALID_PUBLISH");
});

test("POST /api/console/persona 未装配发布服务时 503", async (t) => {
  const app = await createApp(t, {
    consoleScopes: ["persona:publish"],
    personaPublishService: null,
  });
  const response = await api(app.base, "/api/console/persona", {
    method: "POST",
    body: { draftId: "draft-1", expectedVersion: 1 },
  });
  assert.equal(response.status, 503);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.code, "PERSONA_PUBLISH_UNAVAILABLE");
  assert.deepEqual(app.calls.publish, []);
});

test("GET /api/console/persona 保持只读且无 Bearer 被拒绝", async (t) => {
  const app = await createApp(t, { consoleScopes: ["persona:read"] });
  const read = await api(app.base, "/api/console/persona");
  assert.equal(read.status, 200);
  assert.equal(read.json.ok, true);
  assert.deepEqual(app.calls.publish, []);

  const noBearer = await api(app.base, "/api/console/persona", {
    method: "POST",
    token: null,
    body: { draftId: "draft-1", expectedVersion: 1 },
  });
  assert.equal(noBearer.status, 401);
  assert.equal(noBearer.json.code, "UNAUTHORIZED");
  assert.deepEqual(app.calls.publish, []);
});

async function createRealPublishFixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "t15-persona-publish-"));
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const personaService = new PersonaService(storage);
  const drafts = new PersonaDraftService(storage);
  const snapshots = new PersonaSnapshotService(storage);
  const publishService = new PersonaPublishService(storage, {
    personaService,
    snapshotService: snapshots,
  });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { storage, drafts, publishService };
}

test("真实 PersonaPublishService：首次发布 200，重复提交 409 且不生成第二个包", async (t) => {
  const fixture = await createRealPublishFixture(t);
  const draftId = "draft-t15-real";
  const created = await fixture.drafts.createDraft({
    id: draftId,
    materials: [],
  });
  assert.equal(created.ok, true, created.message);
  const updated = await fixture.drafts.updateDraft(draftId, {
    expectedRev: created.value.draftRev,
    edits: [
      {
        path: "displayName",
        action: "edit",
        value: "T15 合成人格",
        decision: "accepted",
      },
      {
        path: "sections.identity",
        action: "edit",
        value: "T15 合成身份描述",
        decision: "accepted",
      },
    ],
  });
  assert.equal(updated.ok, true, updated.message);
  const approved = await fixture.drafts.approveDraft(draftId, {
    expectedRev: updated.value.draftRev,
  });
  assert.equal(approved.ok, true, approved.message);

  const app = await createApp(t, {
    consoleScopes: ["persona:publish"],
    personaPublishService: fixture.publishService,
  });
  const body = {
    draftId,
    expectedVersion: 0,
    expectedDraftRev: updated.value.draftRev,
  };
  const published = await api(app.base, "/api/console/persona", {
    method: "POST",
    body,
  });
  assert.equal(published.status, 200);
  assert.equal(published.json.ok, true);
  assert.equal(published.json.createdPersona, true);
  assert.equal(published.json.displayName, "T15 合成人格");
  assert.equal(published.json.draftId, draftId);
  assert.equal(published.json.packageRev, 1);
  assert.equal(published.json.previousVersion, 0);
  assert.equal(published.json.draftRev, updated.value.draftRev);
  assert.equal(typeof published.json.personaId, "string");
  assert.ok(published.json.personaId);

  const countPackages = () =>
    fixture.storage.main
      .prepare("SELECT COUNT(*) AS count FROM persona_packages")
      .get().count;
  assert.equal(countPackages(), 1);

  const repeated = await api(app.base, "/api/console/persona", {
    method: "POST",
    body,
  });
  assert.equal(repeated.status, 409);
  assert.equal(repeated.json.ok, false);
  assert.equal(repeated.json.code, "APPROVAL_STALE");
  assert.equal(countPackages(), 1);

  const invalid = await api(app.base, "/api/console/persona", {
    method: "POST",
    body: { expectedVersion: 0 },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.json.ok, false);
  assert.equal(invalid.json.code, "INVALID_PUBLISH");
  assert.equal(countPackages(), 1);
});
