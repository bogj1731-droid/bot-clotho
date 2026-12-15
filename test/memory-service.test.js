// Clotho 03 MemoryService 契约测试。
// 仅使用临时 SQLite 与合成访问上下文；不触碰真实 data/napcat/账号/凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { MemoryService } from "../src/memory/service.js";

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
const PERSONA = "persona-xi";
const GROUP_ROUTE = "route-group-g1";
const OTHER_ROUTE = "route-private-p2";
const CONSOLE_ROUTE = "route-console";
const GROUP_ROUTE_REF = Object.freeze({
  platform: "qq",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "group",
  conversationId: "g1",
});
const PRIVATE_ROUTE_REF = Object.freeze({
  platform: "qq",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "p2",
});
const CONSOLE_ROUTE_REF = Object.freeze({
  platform: "local",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "console",
});
const GROUP_AUDIENCE = Object.freeze({ kind: "group", routeId: GROUP_ROUTE });
const GROUP_KEY = JSON.stringify(["group-memory", "clotho", "g1"]);
const PRIVATE_KEY = JSON.stringify(["private-memory", "qq", "p2"]);

function makeTempDir(prefix = "clotho03-memory-") {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, prefix));
}

async function createCase(t) {
  const dir = makeTempDir();
  const storage = new SqliteStorage(dir);
  await storage.init();
  const sources = new SourceService(storage, {
    journalPath: path.join(dir, "revocations.jsonl"),
    now: () => NOW,
  });
  const memory = new MemoryService({ storage, sources, now: () => NOW });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, storage, sources, memory };
}

function accessFor(routeId, route, actorId, overrides = {}) {
  return Object.freeze({
    personaId: PERSONA,
    routeId,
    route,
    actor: Object.freeze({ identityId: actorId, refs: Object.freeze([]) }),
    purpose: "memory",
    identityVersion: 1,
    permissionVersion: 1,
    writeAllowed: true,
    readOnly: false,
    sharedRouteIds: Object.freeze([]),
    ...overrides,
  });
}

function groupAccess(overrides = {}) {
  return accessFor(GROUP_ROUTE, GROUP_ROUTE_REF, "person-1", overrides);
}

function otherAccess(overrides = {}) {
  return accessFor(OTHER_ROUTE, PRIVATE_ROUTE_REF, "person-2", overrides);
}

function adminAccess(overrides = {}) {
  return accessFor(CONSOLE_ROUTE, CONSOLE_ROUTE_REF, "local-owner", {
    purpose: "admin_audit",
    ...overrides,
  });
}

async function observeSource(sources, routeId, messageId, audience) {
  const key = sourceKey({ routeId, platformMessageId: messageId });
  const result = await sources.observe({
    key,
    eventId: null,
    routeId,
    audience,
  });
  assert.equal(result.ok, true, `observe failed: ${JSON.stringify(result)}`);
  return result.value;
}

function evidenceFor(access, source) {
  return {
    evidence: [
      {
        evidenceKind: "chat_message",
        locators: [
          {
            sourceKey: source.key,
            sourceVersion: source.version,
            speakerRef: `user:${access.actor.identityId}`,
          },
        ],
      },
    ],
    sourceSnapshot: {
      sources: [{ key: source.key, version: source.version }],
    },
  };
}

async function applyText(service, access, options) {
  const {
    opId,
    key,
    text,
    source = null,
    importance = 5,
    type = "preference",
    expectedRev,
    memoryId,
  } = options;
  const input = {
    opId,
    key,
    memory: { content: text, type, importance },
    ...(expectedRev === undefined ? {} : { expectedRev }),
    ...(memoryId ? { memoryId } : {}),
    ...(source ? evidenceFor(access, source) : {}),
  };
  return service.apply(access, input);
}

test("MemoryService 写入幂等、同键多条与修订 CAS 冲突", async (t) => {
  const { sources, memory } = await createCase(t);
  const access = groupAccess();
  const sourceA = await observeSource(sources, GROUP_ROUTE, "msg-a", GROUP_AUDIENCE);
  const sourceB = await observeSource(sources, GROUP_ROUTE, "msg-b", GROUP_AUDIENCE);
  const sourceC = await observeSource(sources, GROUP_ROUTE, "msg-c", GROUP_AUDIENCE);

  const created = await applyText(memory, access, {
    opId: "op-create-1",
    key: GROUP_KEY,
    text: "喜欢热茶",
    source: sourceA,
    importance: 8,
  });
  assert.equal(created.status, "applied");
  assert.equal(created.revision, 1);
  assert.ok(created.memoryId);

  const replay = await applyText(memory, access, {
    opId: "op-create-1",
    key: GROUP_KEY,
    text: "喜欢热茶",
    source: sourceA,
    importance: 8,
  });
  assert.equal(replay.status, "applied");
  assert.equal(replay.duplicate, true);
  assert.equal(replay.memoryId, created.memoryId);
  assert.equal(replay.revision, 1);

  const second = await applyText(memory, access, {
    opId: "op-create-2",
    key: GROUP_KEY,
    text: "周末常去公园",
    source: sourceB,
    importance: 4,
  });
  assert.equal(second.status, "applied");
  assert.notEqual(second.memoryId, created.memoryId);

  const before = await memory.read(access, { keys: [GROUP_KEY], limit: null });
  assert.equal(before.items.length, 2);
  assert.equal(before.partial, false);

  const revised = await applyText(memory, access, {
    opId: "op-revise-1",
    key: GROUP_KEY,
    text: "喜欢热茶与乌龙",
    source: sourceC,
    importance: 9,
    memoryId: created.memoryId,
    expectedRev: 1,
  });
  assert.equal(revised.status, "applied");
  assert.equal(revised.memoryId, created.memoryId);
  assert.equal(revised.revision, 2);

  const conflict = await applyText(memory, access, {
    opId: "op-revise-stale",
    key: GROUP_KEY,
    text: "不应覆盖",
    source: sourceC,
    memoryId: created.memoryId,
    expectedRev: 1,
  });
  assert.equal(conflict.status, "conflict");
  assert.equal(conflict.reason, "revision_mismatch");

  const after = await memory.read(access, { keys: [GROUP_KEY], limit: null });
  const revisedItem = after.items.find((item) => item.memoryId === created.memoryId);
  assert.equal(revisedItem.revision, 2);
  assert.equal(revisedItem.content, "喜欢热茶与乌龙");
  assert.equal(after.items.some((item) => item.content === "不应覆盖"), false);
});

test("MemoryService 无证据候选不伪装 confirmed 且不可被读出门面复活", async (t) => {
  const { memory } = await createCase(t);
  const access = groupAccess();
  const created = await applyText(memory, access, {
    opId: "op-candidate",
    key: GROUP_KEY,
    text: "尚未确认的候选偏好",
    importance: 6,
  });
  assert.equal(created.status, "candidate");
  assert.ok(created.memoryId);

  const hidden = await memory.read(access, { keys: [GROUP_KEY], limit: null });
  assert.equal(hidden.items.length, 0);

  const stillHidden = await memory.read(access, {
    keys: [GROUP_KEY],
    limit: null,
    includeCandidate: true,
  });
  assert.equal(stillHidden.items.length, 0);
});

test("MemoryService 权限过滤先于请求顺序截断，且不泄露他主存在", async (t) => {
  const { sources, memory } = await createCase(t);
  const group = groupAccess();
  const other = otherAccess();
  const sourceA = await observeSource(sources, GROUP_ROUTE, "msg-high", GROUP_AUDIENCE);
  const sourceB = await observeSource(sources, GROUP_ROUTE, "msg-low", GROUP_AUDIENCE);
  const sourceOther = await observeSource(
    sources,
    OTHER_ROUTE,
    "msg-other",
    { kind: "private", routeIds: [OTHER_ROUTE] },
  );

  const high = await applyText(memory, group, {
    opId: "op-high",
    key: GROUP_KEY,
    text: "本组高重要度记忆",
    source: sourceA,
    importance: 9,
  });
  await applyText(memory, group, {
    opId: "op-low",
    key: GROUP_KEY,
    text: "本组低重要度记忆",
    source: sourceB,
    importance: 5,
  });
  const foreign = await applyText(memory, other, {
    opId: "op-foreign",
    key: PRIVATE_KEY,
    text: "外组高重要度秘密",
    source: sourceOther,
    importance: 10,
  });
  assert.equal(high.status, "applied");
  assert.equal(foreign.status, "applied");

  const limited = await memory.read(group, {
    keys: [PRIVATE_KEY, "missing-key"],
    limit: 1,
  });
  assert.equal(limited.items.length, 0);
  assert.equal(limited.items.some((item) => item.memoryId === foreign.memoryId), false);

  const own = await memory.read(group, { keys: [GROUP_KEY], limit: 1 });
  assert.equal(own.items.length, 1);
  assert.equal(own.items.some((item) => item.memoryId === foreign.memoryId), false);

  const denied = await memory.read(group, { keys: [PRIVATE_KEY], limit: 5 });
  assert.equal(denied.items.length, 0);
});

test("MemoryService 管理访问可读取、纠错、遗忘并清理组记忆", async (t) => {
  const { sources, memory } = await createCase(t);
  const group = groupAccess();
  const admin = adminAccess();
  const sourceA = await observeSource(sources, GROUP_ROUTE, "msg-admin-a", GROUP_AUDIENCE);
  const sourceB = await observeSource(sources, GROUP_ROUTE, "msg-admin-b", GROUP_AUDIENCE);

  const created = await applyText(memory, group, {
    opId: "op-admin-create",
    key: GROUP_KEY,
    text: "待控制台管理",
    source: sourceA,
    importance: 7,
  });
  assert.equal(created.status, "applied");

  const adminRead = await memory.read(admin, { keys: [GROUP_KEY], limit: null });
  assert.equal(adminRead.items.length, 1);
  assert.equal(adminRead.items[0].memoryId, created.memoryId);

  const corrected = await memory.correct(admin, {
    opId: "op-admin-correct",
    memoryId: created.memoryId,
    patch: { content: "控制台纠错后的内容" },
    ...evidenceFor(admin, sourceB),
  });
  assert.equal(corrected.status, "applied");
  assert.equal(corrected.revision, 2);

  const groupRead = await memory.read(group, { keys: [GROUP_KEY], limit: null });
  assert.equal(groupRead.items.length, 1);
  assert.equal(groupRead.items[0].content, "控制台纠错后的内容");

  const second = await applyText(memory, group, {
    opId: "op-admin-create-2",
    key: GROUP_KEY,
    text: "第二条待清理",
    source: sourceB,
    importance: 3,
  });
  assert.equal(second.status, "applied");

  const forgotten = await memory.forget(admin, {
    opId: "op-admin-forget",
    memoryId: created.memoryId,
    reason: "admin_forget",
  });
  assert.equal(forgotten.status, "applied");
  assert.equal(forgotten.removed, true);

  const afterForget = await memory.read(admin, { keys: [GROUP_KEY], limit: null });
  assert.equal(afterForget.items.some((item) => item.memoryId === created.memoryId), false);

  const cleared = await memory.clear(admin, { opId: "op-admin-clear", key: GROUP_KEY });
  assert.equal(cleared.status, "applied");
  assert.equal(cleared.removedCount, 1);

  const afterClear = await memory.read(admin, { keys: [GROUP_KEY], limit: null });
  assert.equal(afterClear.items.length, 0);
});

test("来源撤回后读不到旧正文，新写入被拒绝，派生投影按来源失效", async (t) => {
  const { sources, memory } = await createCase(t);
  const group = groupAccess();
  const sourceA = await observeSource(sources, GROUP_ROUTE, "msg-revoke-a", GROUP_AUDIENCE);
  const sourceB = await observeSource(sources, GROUP_ROUTE, "msg-derive-b", GROUP_AUDIENCE);

  const createdA = await applyText(memory, group, {
    opId: "op-revoke-create",
    key: GROUP_KEY,
    text: "撤回来源的旧记忆",
    source: sourceA,
  });
  const createdB = await applyText(memory, group, {
    opId: "op-derive-create",
    key: GROUP_KEY,
    text: "派生投影将失效的记忆",
    source: sourceB,
  });
  assert.equal(createdA.status, "applied");
  assert.equal(createdB.status, "applied");

  const invalidated = await memory.invalidateDerived({ sourceKeys: [sourceB.key] });
  assert.equal(invalidated.invalidated, 1);

  const revoked = await sources.invalidate({
    operationId: "op-revoke-source-a",
    kind: "recall",
    sourceKeys: [sourceA.key],
  });
  assert.equal(revoked.ok, true);

  const after = await memory.read(group, { keys: [GROUP_KEY], limit: null });
  assert.equal(after.items.length, 0);

  const rejected = await applyText(memory, group, {
    opId: "op-revoked-write",
    key: GROUP_KEY,
    text: "不应写入已撤回来源",
    source: sourceA,
  });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.reason, "source_invalid");
});
