// T03 定向测试：持久黑白名单（A1-lists）与授权读取纯规则（A2-access）。
//
// 只使用合成数据与自己的临时目录；不启动应用、不读真实 data/、不导入兄弟任务
// 模块。001–009 已由 sqlite.js 注册；本测试额外验证 005 迁移 SQL 可重复执行。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  filterVisible,
  intersectAudiences,
  canRead,
  makeAccessContext,
} from "../src/security/access.js";
import { ListService } from "../src/security/lists.js";
import { mainSql, yearSql } from "../src/storage/migrations/005-lists.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const BASE_TIME = 1_700_000_000_000;

async function createHarness(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "t03-lists-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  // 001–009 由 SqliteStorage.init 应用；005 由测试显式执行，验证独立迁移。
  storage.transaction((db) => db.exec(mainSql));
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  const service = new ListService(storage, { now: () => BASE_TIME });
  return { root, storage, service };
}

function ref(externalId, platform = "qq", namespace = "default") {
  return { platform, namespace, externalId };
}

function routeOf(conversationId, conversationType = "group") {
  return {
    platform: "qq",
    namespace: "default",
    botAccountId: "bot-1",
    conversationType,
    conversationId,
  };
}

const ROUTE = routeOf("group-1");
const OTHER_ROUTE = routeOf("group-2");
const PRIVATE_ROUTE = routeOf("private-1", "private");

function makeAccess(overrides = {}) {
  return makeAccessContext({
    actor: {
      identityId: "identity-1",
      linkId: "link-1",
      refs: [ref("user-1")],
    },
    route: ROUTE,
    purpose: "chat",
    identityVersion: 3,
    permissionVersion: 7,
    ...overrides,
  });
}

function publicRecord(extra = {}) {
  return {
    audience: { kind: "public" },
    source: { status: "active" },
    ...extra,
  };
}

test("001–017 已注册且 005 迁移 SQL 可重复执行", async (t) => {
  const { storage } = await createHarness(t);
  const versions = storage.main
    .prepare("SELECT version FROM schema_migrations ORDER BY version ASC")
    .all()
    .map((row) => row.version);
  assert.deepEqual(versions, [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20,
  ]);

  const tables = storage.main
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN " +
        "('identities', 'platform_links', 'store_meta', 'list_entries', " +
        "'list_ref_evidence', 'list_settings', 'list_operations', 'list_meta') " +
        "ORDER BY name ASC",
    )
    .all()
    .map((row) => row.name);
  assert.deepEqual(tables, [
    "identities",
    "list_entries",
    "list_meta",
    "list_operations",
    "list_ref_evidence",
    "list_settings",
    "platform_links",
    "store_meta",
  ]);

  // 同一迁移重复执行不报错（IF NOT EXISTS），且没有冒充已注册的迁移版本。
  storage.transaction((db) => db.exec(mainSql));
  assert.equal(yearSql.trim(), "SELECT 1;");
});

test("黑白独立开关、空 allow 拒绝、deny 优先且关闭保留 entries", async (t) => {
  const { service } = await createHarness(t);
  const initial = await service.getState();
  assert.equal(initial.ok, true);
  assert.equal(initial.value.allowlist.enabled, false);
  assert.equal(initial.value.denylist.enabled, false);
  assert.deepEqual(initial.value.allowlist.entries, []);
  assert.equal(initial.value.permissionVersion, 0);

  // 启用空白名单：拒绝，而不是默认放行。
  const enabled = await service.setEnabled({ allowlist: true });
  assert.equal(enabled.ok, true);
  assert.equal(enabled.value.allowlist.enabled, true);
  assert.equal(enabled.value.permissionVersion, 1);
  const emptyAllow = await service.evaluate({ ref: ref("user-1") });
  assert.equal(emptyAllow.value.allowed, false);
  assert.equal(emptyAllow.value.reason, "allowlist_empty");

  // 关闭后两个名单都关：允许，且不提升版本（内容未变）。
  const disabled = await service.setEnabled({ allowlist: false });
  assert.equal(disabled.value.permissionVersion, 2);
  const allClosed = await service.evaluate({ ref: ref("user-1") });
  assert.equal(allClosed.value.allowed, true);
  assert.equal(allClosed.value.reason, "lists_disabled");

  // 写 allow 条目并显式开启名单；写入条目本身不自动开启开关。
  const allow = await service.putEntry({
    list: "allow",
    refs: [ref("user-1")],
    reason: "friend",
  });
  assert.equal(allow.ok, true);
  assert.equal(allow.value.changed, true);
  assert.equal(allow.value.allowlist.entries.length, 1);
  const enableAfterEntry = await service.setEnabled({ allowlist: true });
  const afterAllow = enableAfterEntry.value.permissionVersion;
  const deny = await service.putEntry({
    list: "deny",
    refs: [ref("user-1")],
    reason: "blocked user",
  });
  assert.equal(deny.ok, true);
  assert.equal(deny.value.permissionVersion, afterAllow + 1);
  const denyEnabled = await service.setEnabled({ denylist: true });
  assert.equal(denyEnabled.value.denylist.enabled, true);

  const allowed = await service.evaluate({ ref: ref("user-2") });
  assert.equal(allowed.value.allowed, false);
  assert.equal(allowed.value.reason, "allowlist_miss");

  // deny 命中优先，即使 allow 也命中。
  const both = await service.evaluate({ ref: ref("user-1") });
  assert.equal(both.value.allowed, false);
  assert.equal(both.value.reason, "denylist_match");
  assert.deepEqual(both.value.matchedAllowIds, []);
  assert.equal(both.value.matchedDenyIds.length, 1);

  // 关闭 allow 只改开关，条目与 deny 判定保留。
  const closed = await service.setEnabled({ allowlist: false });
  assert.equal(closed.value.allowlist.enabled, false);
  assert.equal(closed.value.allowlist.entries.length, 1);
  assert.equal((await service.evaluate({ ref: ref("user-1") })).value.reason, "denylist_match");
  assert.equal((await service.evaluate({ ref: ref("user-2") })).value.allowed, true);
  assert.equal((await service.evaluate({ ref: ref("user-2") })).value.reason, "denylist_miss");
});

test("permissionVersion 幂等与操作冲突", async (t) => {
  const { service } = await createHarness(t);
  const put = await service.putEntry(
    { list: "allow", refs: [ref("user-1")] },
    { operationId: "op-put-1" },
  );
  assert.equal(put.value.permissionVersion, 1);
  assert.equal(put.value.changed, true);

  const replay = await service.putEntry(
    { list: "allow", refs: [ref("user-1")] },
    { operationId: "op-put-1" },
  );
  assert.equal(replay.ok, true);
  assert.equal(replay.value.replayed, true);
  assert.equal(replay.value.changed, false);
  assert.equal(replay.value.permissionVersion, 1);

  const conflict = await service.putEntry(
    { list: "deny", refs: [ref("user-1")] },
    { operationId: "op-put-1" },
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "OPERATION_CONFLICT");

  const noopEnabled = await service.setEnabled({ allowlist: false });
  assert.equal(noopEnabled.value.changed, false);
  assert.equal(noopEnabled.value.permissionVersion, 1);

  const missing = await service.removeEntry("missing-entry");
  assert.equal(missing.ok, true);
  assert.equal(missing.value.removed, false);
  assert.equal(missing.value.changed, false);
  assert.equal(missing.value.permissionVersion, 1);

  const invalid = await service.putEntry({ list: "allow", refs: [] });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "INVALID_ARGUMENT");
  assert.equal((await service.getState()).value.permissionVersion, 1);
});

test("原平台 ref 依据在解绑/身份拆分后仍匹配", async (t) => {
  const { service } = await createHarness(t);
  await service.setEnabled({ allowlist: true });
  const created = await service.putEntry({
    id: "entry-1",
    list: "allow",
    identityId: "identity-1",
    refs: [ref("user-1", "qq"), ref("user-9", "onebot")],
    reason: "configured account",
  });
  assert.equal(created.ok, true);
  assert.equal(created.value.entry.refs.length, 2);

  // 身份关联命中。
  const byIdentity = await service.evaluate({ identityId: "identity-1" });
  assert.equal(byIdentity.value.allowed, true);
  assert.equal(byIdentity.value.reason, "allowlist_match");
  assert.deepEqual(byIdentity.value.matchedAllowIds, ["entry-1"]);

  // 解绑/拆分：identityId 关联不再指向该条目，但平台原 ID 证据仍在。
  const unbound = await service.putEntry({
    id: "entry-1",
    list: "allow",
    identityId: null,
    refs: [ref("user-1", "qq"), ref("user-9", "onebot")],
    reason: "configured account",
  });
  assert.equal(unbound.ok, true);
  assert.equal(unbound.value.changed, true);

  assert.equal((await service.evaluate({ identityId: "identity-1" })).value.allowed, false);
  assert.equal(
    (await service.evaluate({ identityId: "identity-1" })).value.reason,
    "allowlist_miss",
  );
  for (const [platform, externalId] of [
    ["qq", "user-1"],
    ["onebot", "user-9"],
  ]) {
    const byRef = await service.evaluate({ ref: ref(externalId, platform) });
    assert.equal(byRef.value.allowed, true, platform);
    assert.deepEqual(byRef.value.matchedAllowIds, ["entry-1"], platform);
  }
  assert.equal((await service.evaluate({ ref: ref("user-1", "napcat") })).value.allowed, false);
  // 删除后才失去证据。
  await service.removeEntry("entry-1");
  assert.equal((await service.evaluate({ ref: ref("user-1", "qq") })).value.allowed, false);
});

test("legacy allowedUsers 只迁一次、空默认关、显式开关优先", async (t) => {
  const { storage, service } = await createHarness(t);
  const first = await service.importLegacy({
    allowedUsers: ["10001", "10002"],
    platforms: ["qq", "onebot"],
    namespace: "default",
  });
  assert.equal(first.ok, true);
  assert.equal(first.value.migrated, true);
  assert.equal(first.value.importedCount, 2);
  assert.equal(first.value.allowlist.enabled, true);
  assert.equal(first.value.allowlist.entries.length, 2);
  const legacyEntry = first.value.allowlist.entries[0];
  assert.equal(legacyEntry.reason, "legacy allowedUsers");
  const platforms = new Set(legacyEntry.refs.map((item) => item.platform));
  assert.deepEqual([...platforms].sort(), ["onebot", "qq"]);
  for (const item of legacyEntry.refs) assert.equal(item.namespace, "default");
  assert.equal((await service.evaluate({ ref: ref("10001") })).value.allowed, true);

  const versionAfterImport = first.value.permissionVersion;
  const second = await service.importLegacy({
    allowedUsers: ["10001", "10002"],
    platforms: ["qq", "onebot"],
    namespace: "default",
  });
  assert.equal(second.value.migrated, false);
  assert.equal(second.value.importedCount, 0);
  assert.equal(second.value.allowlist.entries.length, 2);
  assert.equal(second.value.permissionVersion, versionAfterImport);

  // 重开名单后重启：不会因为 importLegacy 又自动打开。
  await service.setEnabled({ allowlist: false });
  const restarted = new ListService(storage, { now: () => BASE_TIME });
  const afterRestart = await restarted.importLegacy({
    allowedUsers: ["10001", "10002"],
    platforms: ["qq", "onebot"],
  });
  assert.equal(afterRestart.value.migrated, false);
  assert.equal(afterRestart.value.allowlist.enabled, false);
  assert.equal(afterRestart.value.allowlist.entries.length, 2);

  // 空旧 allow 默认关闭；显式开关优先于默认推断。
  const emptyRoot = mkdtempSync(path.join(os.tmpdir(), "t03-empty-"));
  const emptyStorage = new SqliteStorage(emptyRoot, { dataDir: "data" });
  await emptyStorage.init();
  emptyStorage.transaction((db) => db.exec(mainSql));
  t.after(async () => {
    await emptyStorage.close();
    rmSync(emptyRoot, { recursive: true, force: true });
  });
  const emptyService = new ListService(emptyStorage, { now: () => BASE_TIME });
  const empty = await emptyService.importLegacy({ allowedUsers: [] });
  assert.equal(empty.value.allowlist.enabled, false);
  assert.equal(empty.value.allowlist.entries.length, 0);

  const overrideRoot = mkdtempSync(path.join(os.tmpdir(), "t03-override-"));
  const overrideStorage = new SqliteStorage(overrideRoot, { dataDir: "data" });
  await overrideStorage.init();
  overrideStorage.transaction((db) => db.exec(mainSql));
  t.after(async () => {
    await overrideStorage.close();
    rmSync(overrideRoot, { recursive: true, force: true });
  });
  const overrideService = new ListService(overrideStorage, {
    now: () => BASE_TIME,
  });
  const overridden = await overrideService.importLegacy({
    allowedUsers: ["10001"],
    allowlistEnabled: false,
    denylistEnabled: true,
  });
  assert.equal(overridden.value.allowlist.enabled, false);
  assert.equal(overridden.value.denylist.enabled, true);
  assert.equal(overridden.value.allowlist.entries.length, 1);
  assert.equal(
    (await overrideService.evaluate({ ref: ref("10001") })).value.allowed,
    true,
  );
});

test("AccessContext 冻结、purpose 与字段校验、版本必填", () => {
  const access = makeAccess();
  assert.equal(Object.isFrozen(access), true);
  assert.equal(Object.isFrozen(access.actor), true);
  assert.equal(Object.isFrozen(access.actor.refs), true);
  assert.equal(Object.isFrozen(access.route), true);
  assert.equal(access.purpose, "chat");
  assert.equal(access.identityVersion, 3);
  assert.equal(access.permissionVersion, 7);
  assert.equal(access.routeId, JSON.stringify(["qq", "default", "bot-1", "group", "group-1"]));
  assert.equal(access.postKey, null);

  const shared = makeAccess({ sharedRouteIds: [access.routeId, access.routeId] });
  assert.deepEqual(shared.sharedRouteIds, [access.routeId]);

  assert.throws(() => makeAccess({ purpose: "model_choice" }), TypeError);
  assert.throws(() => makeAccess({ purpose: null }), TypeError);
  assert.throws(() => makeAccess({ identityVersion: undefined }), TypeError);
  assert.throws(() => makeAccess({ permissionVersion: -1 }), TypeError);
  assert.throws(
    () => makeAccess({ actor: { identityId: "identity-1", refs: [{ platform: "qq" }] } }),
    TypeError,
  );
  assert.throws(() => makeAccess({ postKey: "" }), TypeError);
  assert.throws(() => makeAccess({ sharedRouteIds: [""] }), TypeError);
});

test("private/group/source_post/public 边界且同 identity 不扩 route", () => {
  const access = makeAccess();
  const sameIdentityOtherRoute = makeAccess({ route: OTHER_ROUTE, actor: access.actor });

  const privateOwn = {
    audience: { kind: "private", routeIds: [access.routeId] },
    source: { status: "active" },
  };
  const privateOther = {
    audience: { kind: "private", routeIds: [sameIdentityOtherRoute.routeId] },
    source: { status: "active" },
  };
  assert.equal(canRead(access, privateOwn), true);
  assert.equal(canRead(access, privateOther), false);
  assert.equal(canRead(sameIdentityOtherRoute, privateOther), true);
  // 显式共享 route 才可读；identity 相同本身不是授权。
  const sharedAccess = makeAccess({ sharedRouteIds: [privateOther.audience.routeIds[0]] });
  assert.equal(canRead(sharedAccess, privateOther), true);
  assert.equal(canRead(sharedAccess, publicRecord()), true);

  const groupOwn = {
    audience: { kind: "group", routeId: access.routeId },
    source: { status: "active" },
  };
  const groupOther = {
    audience: { kind: "group", routeId: sameIdentityOtherRoute.routeId },
    source: { status: "active" },
  };
  assert.equal(canRead(access, groupOwn), true);
  assert.equal(canRead(access, groupOther), false);

  const post = {
    audience: { kind: "source_post", postKey: "post-1" },
    source: { status: "active" },
  };
  assert.equal(canRead(access, post), false);
  const withPost = makeAccess({ postKey: "post-1" });
  assert.equal(canRead(withPost, post), true);
  assert.equal(canRead(withPost, { ...post, audience: { kind: "source_post", postKey: "post-2" } }), false);
  assert.equal(canRead(withPost, { ...post, audience: { kind: "source_post", postKey: null } }), false);

  assert.equal(canRead(access, publicRecord()), true);
  assert.equal(canRead(access, { audience: { kind: "none" }, source: { status: "active" } }), false);
  assert.equal(canRead(access, { audience: { kind: "mystery" }, source: { status: "active" } }), false);
  assert.equal(canRead(access, { audience: { kind: "private", routeIds: [] }, source: { status: "active" } }), false);
});

test("来源失效先于受众，撤回/候选仅审计用途例外", () => {
  const access = makeAccess();
  const audit = makeAccess({ purpose: "admin_audit" });
  for (const status of ["deleted", "recalled", "revoked"]) {
    const record = { audience: { kind: "public" }, source: { status } };
    assert.equal(canRead(access, record), false, status);
    assert.equal(canRead(audit, record), false, `${status} audit`);
  }
  for (const status of ["retracted_pending", "candidate"]) {
    const record = { audience: { kind: "public" }, source: { status } };
    assert.equal(canRead(access, record), false, status);
    assert.equal(canRead(audit, record), true, `${status} audit`);
  }
  const candidateElsewhere = {
    audience: { kind: "private", routeIds: [JSON.stringify(["qq", "default", "bot-1", "group", "group-2"])] },
    source: { status: "candidate" },
  };
  assert.equal(canRead(audit, candidateElsewhere), false);
  // 旧字段直接字符串状态同样识别；未识别的状态不放行。
  assert.equal(canRead(access, { audience: { kind: "public" }, status: "recalled" }), false);
  assert.equal(canRead(access, { audience: { kind: "public" }, status: "mystery" }), false);
  // 来源缺失按不足处理，不默认 public。
  assert.equal(canRead(access, { audience: { kind: "public" } }), false);
});

test("版本不匹配拒绝，匹配时允许", () => {
  const access = makeAccess();
  assert.equal(canRead(access, publicRecord({ identityVersion: 3 })), true);
  assert.equal(canRead(access, publicRecord({ identityVersion: 2 })), false);
  assert.equal(canRead(access, publicRecord({ permissionVersion: 7 })), true);
  assert.equal(canRead(access, publicRecord({ permissionVersion: 8 })), false);
  assert.equal(
    canRead(access, publicRecord({ identityVersion: 3, permissionVersion: 7 })),
    true,
  );
  assert.equal(
    canRead(access, publicRecord({ identityVersion: 3, permissionVersion: 6 })),
    false,
  );
});

test("复合来源逐项有效且各自受众内，未知旧来源不默认 public", () => {
  const access = makeAccess();
  const key = access.routeId;
  const otherKey = JSON.stringify(["qq", "default", "bot-1", "group", "group-2"]);
  const composite = {
    audience: { kind: "public" },
    source: { status: "active" },
    sources: [
      { audience: { kind: "private", routeIds: [key] }, source: { status: "active" } },
      { audience: { kind: "group", routeId: key }, source: { status: "active" } },
    ],
  };
  assert.equal(canRead(access, composite), true);
  assert.equal(
    canRead(access, {
      ...composite,
      sources: [...composite.sources, { audience: { kind: "group", routeId: otherKey }, source: { status: "active" } }],
    }),
    false,
  );
  assert.equal(
    canRead(access, {
      ...composite,
      sources: [...composite.sources, { audience: { kind: "group", routeId: key }, source: { status: "revoked" } }],
    }),
    false,
  );
  // 复合项为空数组也视为来源不足。
  assert.equal(canRead(access, { ...composite, sources: [] }), false);

  const legacy = {
    audience: { kind: "public" },
    source: { status: "active", kind: "legacy_unknown" },
  };
  assert.equal(canRead(access, legacy), false);
  assert.equal(canRead(access, { ...legacy, legacyAllowedRouteIds: [otherKey] }), false);
  assert.equal(canRead(access, { ...legacy, legacyAllowedRouteIds: [key] }), true);
  // legacy 白名单只保留原 route，不覆盖 private 范围检查。
  assert.equal(
    canRead(access, {
      ...legacy,
      audience: { kind: "private", routeIds: [otherKey] },
      legacyAllowedRouteIds: [key],
    }),
    false,
  );
  // 未识别的来源类型不放行。
  assert.equal(
    canRead(access, {
      audience: { kind: "public" },
      source: { status: "active", kind: "mystery" },
    }),
    false,
  );
});

test("intersectAudiences 交集合规且不扩范围", () => {
  const key = JSON.stringify(["qq", "default", "bot-1", "group", "group-1"]);
  const otherKey = JSON.stringify(["qq", "default", "bot-1", "group", "group-2"]);
  assert.deepEqual(intersectAudiences([]), { kind: "public" });
  assert.deepEqual(intersectAudiences([{ kind: "public" }]), { kind: "public" });
  assert.deepEqual(
    intersectAudiences([{ kind: "public" }, { kind: "private", routeIds: [key] }]),
    { kind: "private", routeIds: [key] },
  );
  assert.deepEqual(
    intersectAudiences([
      { kind: "private", routeIds: [key, otherKey] },
      { kind: "private", routeIds: [key] },
    ]),
    { kind: "private", routeIds: [key] },
  );
  assert.deepEqual(
    intersectAudiences([
      { kind: "private", routeIds: [key] },
      { kind: "private", routeIds: [otherKey] },
    ]),
    { kind: "none" },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "group", routeId: key }, { kind: "group", routeId: key }]),
    { kind: "group", routeId: key },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "group", routeId: key }, { kind: "group", routeId: otherKey }]),
    { kind: "none" },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "private", routeIds: [key, otherKey] }, { kind: "group", routeId: key }]),
    { kind: "group", routeId: key },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "private", routeIds: [otherKey] }, { kind: "group", routeId: key }]),
    { kind: "none" },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "source_post", postKey: "p1" }, { kind: "source_post", postKey: "p1" }]),
    { kind: "source_post", postKey: "p1" },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "source_post", postKey: "p1" }, { kind: "source_post", postKey: "p2" }]),
    { kind: "none" },
  );
  // route 范围与单独 post 范围之间无可信归属事实，按无交集处理。
  assert.deepEqual(
    intersectAudiences([{ kind: "private", routeIds: [key] }, { kind: "source_post", postKey: "p1" }]),
    { kind: "none" },
  );
  assert.deepEqual(
    intersectAudiences([{ kind: "none" }, { kind: "public" }]),
    { kind: "none" },
  );
  assert.throws(() => intersectAudiences([{ kind: "mystery" }]), TypeError);
  assert.throws(() => intersectAudiences([{ kind: "private", routeIds: [] }]), TypeError);
  assert.throws(() => intersectAudiences("public"), TypeError);
});

test("filterVisible 保持原顺序且先过滤再排序/limit", () => {
  const access = makeAccess();
  const hiddenKey = JSON.stringify(["qq", "default", "bot-1", "group", "group-2"]);
  const records = [
    {
      id: "hidden",
      rank: 3,
      audience: { kind: "private", routeIds: [hiddenKey] },
      source: { status: "active" },
    },
    { id: "visible-1", rank: 2, ...publicRecord() },
    { id: "visible-2", rank: 1, ...publicRecord() },
    {
      id: "revoked",
      rank: 4,
      audience: { kind: "public" },
      source: { status: "revoked" },
    },
  ];
  const visible = filterVisible(access, records);
  assert.deepEqual(
    visible.map((record) => record.id),
    ["visible-1", "visible-2"],
  );
  // 调用方在过滤之后才排序/截断：隐藏的高 rank 记录不会占位。
  const top = [...visible].sort((a, b) => a.rank - b.rank).slice(0, 1);
  assert.deepEqual(top.map((record) => record.id), ["visible-2"]);
  assert.deepEqual(filterVisible(access, []), []);
  assert.throws(() => filterVisible(access, null), TypeError);
  assert.throws(() => filterVisible({}, []), TypeError);
});
