/**
 * T01 定向自测：身份解析/归并/拆分、显式共享、旧映射、双端绑定与辅助资料。
 *
 * 只使用合成身份与临时 SQLite（T01/tmp），不导入旧运行入口、不启动服务、
 * 不访问网络，也不改动 001/002/003 之外的 schema。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { identityKey, routeKey } from "../src/core/keys.js";
import { BindingService } from "../src/identity/binding.js";
import { IdentityService } from "../src/identity/service.js";
import {
  mainSql as identitySql,
  yearSql as identityYearSql,
} from "../src/storage/migrations/003-identity.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TEST_FILE = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.dirname(path.dirname(TEST_FILE));
const TASK_DIR = path.join(
  PROJECT_ROOT,
  ".harness",
  "runs",
  "20261108-stage2-foundation",
  "T01",
);
const WORK_ROOT = path.join(TASK_DIR, "tmp", "identity-tests");

let sequence = 0;

function valueOf(result) {
  assert.equal(result.ok, true, result.message ?? String(result.code));
  return result.value;
}

async function openStorage(label) {
  sequence += 1;
  const dir = path.join(WORK_ROOT, `${label}-${process.pid}-${sequence}`);
  mkdirSync(path.join(dir, "data"), { recursive: true, mode: 0o700 });
  const storage = new SqliteStorage(dir, { dataDir: path.join(dir, "data") });
  await storage.init();
  storage.main.exec(identitySql);
  storage.main.exec(identityYearSql);
  return { storage, dir };
}

function closeStorage(t, storage, dir) {
  t.after(async () => {
    await storage.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
}

function insertRoute(storage, route) {
  const id = routeKey(route);
  storage.main
    .prepare(
      `INSERT INTO routes (
         id, platform, namespace, bot_account_id, kind, external_id, enabled
       ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      id,
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );
  return id;
}

function privateRoute(botAccountId, conversationId) {
  return {
    platform: "qq",
    namespace: "default",
    botAccountId,
    conversationType: "private",
    conversationId,
  };
}

function groupRoute(botAccountId, conversationId) {
  return {
    platform: "qq",
    namespace: "default",
    botAccountId,
    conversationType: "group",
    conversationId,
  };
}

function ref(externalId, platform = "qq") {
  return { platform, namespace: "default", externalId };
}

test("resolve 幂等、沿用既有 link ID，且不创建路由", async (t) => {
  const { storage, dir } = await openStorage("resolve");
  closeStorage(t, storage, dir);
  const service = new IdentityService(storage, { now: () => 1_700_000_000_000 });

  const first = valueOf(await service.resolve(ref("10001")));
  assert.equal(first.linkId, identityKey(ref("10001")));
  assert.equal(first.identityId, first.linkId);
  assert.equal(first.identityVersion, 1);
  assert.equal(first.linkVersion, 1);

  const second = valueOf(await service.resolve(ref("10001")));
  assert.deepEqual(second, first);

  const onebot = valueOf(
    await service.resolve(ref("10001", "onebot")),
  );
  assert.notEqual(onebot.identityId, first.identityId);

  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM platform_links").get().count,
    2,
  );
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM routes").get().count,
    0,
  );
  assert.equal(
    storage.main
      .prepare(
        "SELECT COUNT(*) AS count FROM identity_link_history WHERE link_id = ?",
      )
      .get(first.linkId).count,
    1,
  );
});

test("重启后复用既有 link，保留历史任意 link ID 不重编号", async (t) => {
  const first = await openStorage("restart");
  const serviceA = new IdentityService(first.storage, {
    now: () => 1_700_000_000_000,
  });
  const before = valueOf(await serviceA.resolve(ref("20001")));

  first.storage.main
    .prepare(
      "INSERT INTO identities (id, created_at, status, version) VALUES (?, ?, 'active', 1)",
    )
    .run("legacy-identity", 1_600_000_000_000);
  first.storage.main
    .prepare(
      `INSERT INTO platform_links (
         id, platform, namespace, external_id, identity_id, version, status
       ) VALUES (?, 'qq', 'default', '20002', ?, 3, 'active')`,
    )
    .run("legacy-link", "legacy-identity");
  await first.storage.close();

  const storage = new SqliteStorage(first.dir, {
    dataDir: path.join(first.dir, "data"),
  });
  await storage.init();
  storage.main.exec(identitySql);
  closeStorage(t, storage, first.dir);
  const serviceB = new IdentityService(storage, {
    now: () => 1_700_000_000_000,
  });
  const after = valueOf(await serviceB.resolve(ref("20001")));
  assert.deepEqual(after, before);

  const legacy = valueOf(await serviceB.resolve(ref("20002")));
  assert.equal(legacy.linkId, "legacy-link");
  assert.equal(legacy.identityId, "legacy-identity");
  assert.equal(legacy.linkVersion, 3);
});

test("merge/split 只追加归属历史，不改事件，且撤销相关共享", async (t) => {
  const { storage, dir } = await openStorage("merge-split");
  closeStorage(t, storage, dir);
  const clock = 1_700_000_000_000;
  const service = new IdentityService(storage, { now: () => clock });

  const a = valueOf(await service.resolve(ref("1")));
  const b = valueOf(await service.resolve(ref("2")));
  const routeA = insertRoute(storage, privateRoute("bot-a", "1"));
  const routeAOtherBot = insertRoute(storage, privateRoute("bot-a2", "1"));
  const routeB = insertRoute(storage, privateRoute("bot-b", "2"));
  insertRoute(storage, groupRoute("bot-a", "g1"));
  storage.main
    .prepare(
      `INSERT INTO event_locator (
         event_id, dedupe_key, year, local_seq, route_id, sender_link_id,
         occurred_at, process_state
       ) VALUES ('event-1', 'dedupe-1', 2026, 1, ?, ?, ?, 'handled')`,
    )
    .run(routeA, a.linkId, clock);

  const sharing = valueOf(
    await service.setSharing(a.identityId, [routeA]),
  );
  assert.deepEqual(sharing.routeIds, [routeA]);
  assert.deepEqual(
    valueOf(await service.getSharing(a.identityId)).routeIds,
    [routeA],
  );
  const identityVersionBeforeMerge = sharing.identityVersion;

  const merged = valueOf(
    await service.merge([a.linkId, b.linkId], { operationId: "merge-op-1" }),
  );
  assert.equal(merged.identityId, a.identityId);
  assert.deepEqual(merged.affectedLinkIds, [a.linkId, b.linkId]);
  assert.equal(merged.identityVersion, identityVersionBeforeMerge + 1);

  const linksAfterMerge = valueOf(await service.getLinks(a.identityId));
  assert.equal(linksAfterMerge.links.length, 2);
  assert.equal(
    valueOf(await service.getLinks(b.identityId)).status,
    "merged",
  );

  const event = storage.main
    .prepare("SELECT sender_link_id FROM event_locator WHERE event_id = 'event-1'")
    .get();
  assert.equal(event.sender_link_id, a.linkId);

  const sameMerge = valueOf(
    await service.merge([a.linkId, b.linkId], { operationId: "merge-op-1" }),
  );
  assert.deepEqual(sameMerge, merged);
  const conflict = await service.merge([a.linkId, b.linkId], {
    operationId: "merge-op-1",
    reason: "other",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "OP_CONFLICT");

  assert.deepEqual(
    valueOf(await service.getSharing(a.identityId)).routeIds,
    [routeA],
  );
  const sharingAfterMerge = valueOf(
    await service.setSharing(a.identityId, [routeA, routeB]),
  );
  assert.deepEqual(sharingAfterMerge.routeIds.sort(), [routeA, routeB].sort());
  assert.equal(sharingAfterMerge.routeIds.includes(routeAOtherBot), false);

  const split = valueOf(
    await service.split(b.linkId, { operationId: "split-op-1" }),
  );
  assert.deepEqual(split.affectedLinkIds, [b.linkId]);
  assert.notEqual(split.identityId, a.identityId);
  assert.equal(split.identityVersion, 1);
  assert.equal(
    valueOf(await service.getSharing(a.identityId)).routeIds.includes(routeB),
    false,
  );
  assert.equal(valueOf(await service.getSharing(a.identityId)).routeIds.includes(routeA), true);
  assert.deepEqual(valueOf(await service.getSharing(split.identityId)).routeIds, []);

  const sameSplit = valueOf(
    await service.split(b.linkId, { operationId: "split-op-1" }),
  );
  assert.deepEqual(sameSplit, split);

  const history = storage.main
    .prepare(
      `SELECT identity_id, valid_to FROM identity_link_history
        WHERE link_id = ? ORDER BY valid_from, rowid`,
    )
    .all(b.linkId);
  assert.equal(history.length, 3);
  assert.equal(history.at(-1).identity_id, split.identityId);
  assert.equal(history.at(-1).valid_to, null);
  assert.equal(
    storage.main
      .prepare(
        `SELECT COUNT(*) AS count FROM identity_link_history
          WHERE link_id = ? AND valid_to IS NULL`,
      )
      .get(b.linkId).count,
    1,
  );
  assert.equal(
    storage.main
      .prepare("SELECT sender_link_id FROM event_locator WHERE event_id = 'event-1'")
      .get().sender_link_id,
    a.linkId,
  );
});

test("importLegacy 仅接受 qq/onebot+default，同 alias 归并，拒绝项记 restricted", async (t) => {
  const { storage, dir } = await openStorage("legacy");
  closeStorage(t, storage, dir);
  const service = new IdentityService(storage, { now: () => 1_700_000_000_000 });

  const mapping = {
    "qq:9001": "alice",
    "onebot:9001": "alice",
    "qq:9002": "bob",
    "discord:9001": "alice",
  };
  const imported = valueOf(await service.importLegacy(mapping));
  assert.equal(imported.imported, 3);
  assert.equal(imported.aliases, 2);
  assert.equal(imported.linkIds.length, 3);
  assert.deepEqual(imported.restricted, [
    { key: "discord:9001", reason: "unsupported-channel" },
  ]);

  const qq = valueOf(await service.resolve(ref("9001")));
  const onebot = valueOf(await service.resolve(ref("9001", "onebot")));
  const bob = valueOf(await service.resolve(ref("9002")));
  assert.equal(qq.identityId, onebot.identityId);
  assert.notEqual(qq.linkId, onebot.linkId);
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM identity_aliases").get().count,
    3,
  );
  assert.deepEqual(
    storage.main
      .prepare("SELECT DISTINCT identity_id FROM identity_aliases")
      .all()
      .map((row) => row.identity_id)
      .sort(),
    [qq.identityId, bob.identityId].sort(),
  );
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM binding_requests").get().count,
    0,
  );

  const replay = valueOf(await service.importLegacy(mapping));
  assert.deepEqual(replay, imported);
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM identity_aliases").get().count,
    3,
  );

  const conflict = await service.importLegacy(
    { "qq:9001": "alice" },
    { operationId: "legacy-identity-links-v1" },
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "OP_CONFLICT");

  const unknown = valueOf(await service.resolve(ref("9003")));
  assert.notEqual(unknown.identityId, qq.identityId);
});

test("绑定 start/claim/confirm 双端确认后合并；令牌只存摘要且不能重用", async (t) => {
  const { storage, dir } = await openStorage("binding-happy");
  closeStorage(t, storage, dir);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const identities = new IdentityService(storage, { now });
  const bindings = new BindingService(identities, { now });
  const alice = ref("alice");
  const bob = ref("bob");
  const routeAlice = privateRoute("bot-a", "alice");
  const routeBob = privateRoute("bot-b", "bob");
  insertRoute(storage, routeAlice);
  insertRoute(storage, routeBob);

  const aliceBefore = valueOf(await identities.resolve(alice));
  const bobBefore = valueOf(await identities.resolve(bob));

  const start = valueOf(
    await bindings.start({ initiator: alice, route: routeAlice }),
  );
  assert.equal(typeof start.token, "string");
  assert.ok(start.token.length > 20);
  assert.equal(start.expiresAt, clock + 600000);

  const claim = valueOf(
    await bindings.claim({ token: start.token, claimant: bob, route: routeBob }),
  );
  assert.equal(claim.requestId, start.requestId);
  assert.equal(
    valueOf(await identities.resolve(alice)).identityId,
    aliceBefore.identityId,
  );
  assert.equal(
    valueOf(await identities.resolve(bob)).identityId,
    bobBefore.identityId,
  );

  const row = storage.main
    .prepare("SELECT * FROM binding_requests WHERE id = ?")
    .get(start.requestId);
  const digest = createHash("sha256").update(start.token).digest("hex");
  assert.equal(row.token_digest, digest);
  assert.equal(JSON.stringify(row).includes(start.token), false);
  assert.equal(row.state, "pending");
  assert.equal(row.initiator_confirmed, 0);
  assert.equal(row.claimant_confirmed, 0);

  const firstConfirm = valueOf(
    await bindings.confirm({ requestId: start.requestId, actor: alice }),
  );
  assert.equal(firstConfirm.status, "pending");

  const secondConfirm = valueOf(
    await bindings.confirm({ requestId: start.requestId, actor: bob }),
  );
  assert.equal(secondConfirm.status, "completed");
  assert.equal(secondConfirm.identityId, aliceBefore.identityId);

  const aliceAfter = valueOf(await identities.resolve(alice));
  const bobAfter = valueOf(await identities.resolve(bob));
  assert.equal(aliceAfter.identityId, aliceBefore.identityId);
  assert.equal(bobAfter.identityId, aliceBefore.identityId);

  const retry = valueOf(
    await bindings.confirm({ requestId: start.requestId, actor: alice }),
  );
  assert.deepEqual(retry, secondConfirm);
  assert.equal(
    storage.main
      .prepare(
        "SELECT COUNT(*) AS count FROM identity_operations WHERE operation_id = ?",
      )
      .get(`binding:${start.requestId}`).count,
    1,
  );
  const completed = storage.main
    .prepare("SELECT * FROM binding_requests WHERE id = ?")
    .get(start.requestId);
  assert.equal(completed.state, "completed");
  assert.equal(completed.completed_identity_id, aliceBefore.identityId);

  const reuse = await bindings.claim({
    token: start.token,
    claimant: bob,
    route: routeBob,
  });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.code, "BINDING_COMPLETED");
});

test("绑定拒绝群/非本人路由/同端/重复认领/过期/超限/非参与者", async (t) => {
  const { storage, dir } = await openStorage("binding-reject");
  closeStorage(t, storage, dir);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const identities = new IdentityService(storage, { now });
  const bindings = new BindingService(identities, {
    now,
    ttlMs: 600000,
    maxAttempts: 2,
  });
  const alice = ref("alice");
  const bob = ref("bob");
  const carol = ref("carol");
  const routeAlice = privateRoute("bot-a", "alice");
  const routeAliceOtherBot = privateRoute("bot-a2", "alice");
  const routeBob = privateRoute("bot-b", "bob");
  const group = groupRoute("bot-a", "group-1");

  assert.equal(
    (await bindings.start({ initiator: alice, route: group })).code,
    "BINDING_PRIVATE_ONLY",
  );
  assert.equal(
    (
      await bindings.start({
        initiator: alice,
        route: privateRoute("bot-a", "not-alice"),
      })
    ).code,
    "ROUTE_NOT_OWNED",
  );

  const request = valueOf(
    await bindings.start({ initiator: alice, route: routeAlice }),
  );
  assert.equal(
    (await bindings.confirm({ requestId: request.requestId, actor: alice })).code,
    "BINDING_NOT_CLAIMED",
  );
  valueOf(
    await bindings.claim({ token: request.token, claimant: bob, route: routeBob }),
  );
  const duplicate = await bindings.claim({
    token: request.token,
    claimant: bob,
    route: routeBob,
  });
  assert.equal(duplicate.code, "ALREADY_CLAIMED");
  const limited = await bindings.claim({
    token: request.token,
    claimant: bob,
    route: routeBob,
  });
  assert.equal(limited.code, "TOO_MANY_ATTEMPTS");

  const selfRequest = valueOf(
    await bindings.start({ initiator: alice, route: routeAlice }),
  );
  const selfClaim = await bindings.claim({
    token: selfRequest.token,
    claimant: alice,
    route: routeAliceOtherBot,
  });
  assert.equal(selfClaim.code, "SAME_IDENTITY");

  const expiring = valueOf(
    await bindings.start({ initiator: alice, route: routeAlice }),
  );
  clock = expiring.expiresAt + 1;
  const expired = await bindings.claim({
    token: expiring.token,
    claimant: bob,
    route: routeBob,
  });
  assert.equal(expired.code, "BINDING_EXPIRED");
  assert.equal(
    (await bindings.confirm({ requestId: expiring.requestId, actor: alice })).code,
    "BINDING_EXPIRED",
  );

  clock = 1_700_000_000_000;
  const active = valueOf(
    await bindings.start({ initiator: alice, route: routeAlice }),
  );
  valueOf(await bindings.claim({ token: active.token, claimant: bob, route: routeBob }));
  const outsider = await bindings.confirm({
    requestId: active.requestId,
    actor: carol,
  });
  assert.equal(outsider.code, "NOT_PARTICIPANT");
  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM routes").get().count,
    0,
  );
});

test("辅助资料按 route 域隔离、过期不返回正文，且不写可信记忆", async (t) => {
  const { storage, dir } = await openStorage("profiles");
  closeStorage(t, storage, dir);
  let clock = 1_700_000_000_000;
  const now = () => clock;
  const service = new IdentityService(storage, { now });
  const alice = ref("alice");
  const group1 = groupRoute("bot-a", "g1");
  const group2 = groupRoute("bot-a", "g2");
  const privateChat = privateRoute("bot-a", "alice");
  const expiresAt = clock + 1000;

  valueOf(
    await service.upsertProfile(alice, {
      route: group1,
      fields: { nickname: "Alice", groupCard: "群名片" },
      source: "group-card",
      fetchedAt: clock,
      expiresAt,
    }),
  );
  const groupView = valueOf(
    await service.getProfiles(alice, { route: group1, now: clock + 500 }),
  );
  assert.deepEqual(
    groupView.fields.map((item) => [item.field, item.value, item.source]).sort(),
    [
      ["groupCard", "群名片", "group-card"],
      ["nickname", "Alice", "group-card"],
    ],
  );
  assert.ok(groupView.fields.every((item) => item.routeId === routeKey(group1)));
  assert.deepEqual(
    valueOf(await service.getProfiles(alice, { route: group2, now: clock + 500 }))
      .fields,
    [],
  );
  assert.deepEqual(
    valueOf(await service.getProfiles(alice, { route: privateChat, now: clock + 500 }))
      .fields,
    [],
  );
  assert.deepEqual(
    valueOf(await service.getProfiles(alice, { now: clock + 500 })).fields,
    [],
  );

  valueOf(
    await service.upsertProfile(alice, {
      fields: { bio: "global" },
      source: "manual",
    }),
  );
  valueOf(
    await service.upsertProfile(alice, {
      route: privateChat,
      fields: { bio: "private" },
      source: "manual",
    }),
  );
  const privateView = valueOf(
    await service.getProfiles(alice, { route: privateChat, now: clock + 500 }),
  );
  assert.deepEqual(
    privateView.fields.map((item) => [item.field, item.value]),
    [["bio", "private"]],
  );
  const globalView = valueOf(await service.getProfiles(alice, { now: clock + 500 }));
  assert.deepEqual(
    globalView.fields.map((item) => [item.field, item.value]),
    [["bio", "global"]],
  );

  clock += 2000;
  const expiredGroup = valueOf(
    await service.getProfiles(alice, { route: group1, now: clock }),
  );
  assert.deepEqual(
    expiredGroup.fields.map((item) => [item.field, item.value]),
    [["bio", "global"]],
  );

  const unknown = valueOf(
    await service.getProfiles(ref("nobody"), { now: clock }),
  );
  assert.equal(unknown.linkId, null);
  assert.deepEqual(unknown.fields, []);

  assert.equal(
    storage.main.prepare("SELECT COUNT(*) AS count FROM store_memories").get().count,
    0,
  );
  assert.ok(
    storage.main
      .prepare("SELECT COUNT(*) AS count FROM auxiliary_profiles")
      .get().count >= 3,
  );
});
