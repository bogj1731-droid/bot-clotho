// Clotho 03 ProfileService 契约测试。
// 仅使用临时 SQLite 与合成画像数据；不触碰真实 data/napcat/账号/凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { SourceService } from "../src/sources/service.js";
import { routeKey } from "../src/core/keys.js";
import { ProfileService } from "../src/memory/profile-service.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "20261215-clotho-v2-impl",
  "T03",
  "tmp",
);
const NOW = Date.UTC(2026, 11, 15, 0, 0, 0);
const ROUTE = Object.freeze({
  platform: "qq",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "10001",
});
const ROUTE_ID = routeKey(ROUTE);

function makeTempDir(prefix = "clotho03-profile-") {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, prefix));
}

function makeAccess(overrides = {}) {
  return Object.freeze({
    personaId: "persona-xi",
    routeId: ROUTE_ID,
    route: ROUTE,
    actor: Object.freeze({ identityId: "u1", refs: Object.freeze([]) }),
    purpose: "memory",
    identityVersion: 1,
    permissionVersion: 1,
    writeAllowed: true,
    readOnly: false,
    sharedRouteIds: Object.freeze([]),
    ...overrides,
  });
}

async function createCase(t) {
  const dir = makeTempDir();
  const storage = new SqliteStorage(dir);
  await storage.init();
  const sources = new SourceService(storage, {
    journalPath: path.join(dir, "revocations.jsonl"),
    now: () => NOW,
  });
  const profiles = new ProfileService(storage, { sources, now: () => NOW });
  await profiles.init();
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, storage, sources, profiles };
}

test("ProfileService 自述写入、读取用途、遗忘水位与重开不复活", async (t) => {
  const { storage, sources, profiles } = await createCase(t);
  const access = makeAccess();
  const created = await profiles.ingest(access, {
    kind: "personal",
    subjectKey: "user:u1",
    fieldKey: "nickname",
    category: "self_report",
    label: "称呼",
    value: "小汐",
    evidence: [{ selfReport: true }],
  });
  assert.equal(created.outcome, "created");
  assert.equal(created.status, "active");
  assert.ok(created.fieldId);

  const viewed = await profiles.view(access, {
    subjectKeys: ["user:u1"],
    kinds: ["personal"],
    scenario: "",
    query: "称呼",
    charBudget: 500,
    limit: 4,
  });
  assert.equal(viewed.fields.length, 1);
  assert.equal(viewed.fields[0].fieldId, created.fieldId);
  assert.equal(viewed.fields[0].value, "小汐");
  assert.match(viewed.rendered, /小汐/);

  const adminView = await profiles.view(makeAccess({ purpose: "admin_audit" }), {
    subjectKeys: ["user:u1"],
    kinds: ["personal"],
    scenario: "",
    query: "称呼",
    charBudget: 500,
    limit: 4,
  });
  assert.equal(adminView.fields.length, 1);

  const forgotten = await profiles.forgetForUser("u1", { reason: "user_cleared" });
  assert.ok(forgotten.affectedFieldIds.includes(created.fieldId));

  const afterForget = await profiles.view(access, {
    subjectKeys: ["user:u1"],
    kinds: ["personal"],
    scenario: "",
    query: "称呼",
    charBudget: 500,
    limit: 4,
  });
  assert.equal(afterForget.fields.length, 0);

  await profiles.init();
  const reopened = new ProfileService(storage, { sources, now: () => NOW });
  await reopened.init();
  const afterReopen = await reopened.view(access, {
    subjectKeys: ["user:u1"],
    kinds: ["personal"],
    scenario: "",
    query: "称呼",
    charBudget: 500,
    limit: 4,
  });
  assert.equal(afterReopen.fields.length, 0);
  assert.equal(afterReopen.rendered.includes("小汐"), false);
});
