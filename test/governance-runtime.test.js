// 阶段2 运行治理定向测试：身份/名单权威、来源墓碑、撤回投影、绑定控制面。
// 只使用合成目录；不启动应用、不读真实 data/、不连接 QQ/OneBot。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { identityKey, routeKey } from "../src/core/keys.js";
import { BindingCommandRouter } from "../src/hub/binding-commands.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { BindingService } from "../src/identity/binding.js";
import { IdentityService } from "../src/identity/service.js";
import { ListService } from "../src/security/lists.js";
import { SourceService } from "../src/sources/service.js";
import { sourceKey } from "../src/sources/keys.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage2-runtime/RUNTIME-RETRY/tmp/governance-tests",
);
const NOW = Date.parse("2026-11-08T02:00:00Z");

const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
});
const ROUTE_ID = routeKey(ROUTE);
const OTHER_ROUTE_ID = routeKey({ ...ROUTE, conversationId: "user-2" });

let caseSeq = 0;

function privateRoute(userId) {
  return { ...ROUTE, conversationId: userId };
}

function fact(overrides = {}) {
  return {
    route: ROUTE,
    platformEventId: "msg-1",
    kind: "message",
    direction: "in",
    senderId: "user-1",
    ...overrides,
  };
}

function recallFact(overrides = {}) {
  return {
    ...fact(),
    kind: "recall",
    platformEventId: "msg-1",
    metadata: { noticeType: "friend_recall" },
    ...overrides,
  };
}

function config(overrides = {}) {
  return {
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
    access: { allowlist: { enabled: null }, denylist: { enabled: null } },
    friendRequests: { denyAction: "ignore" },
    collection: undefined,
    ...overrides,
  };
}

async function createCase(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const storage = new SqliteStorage(dir);
  await storage.init();
  const identity = new IdentityService(storage);
  const sources = new SourceService(storage, { journalPath: path.join(dir, "revocations.jsonl"), now: () => NOW });
  await sources.init();
  const lists = new ListService(storage, { now: () => NOW });
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    logger: { warn() {}, error() {} },
    now: () => NOW,
  });
  await hub.init();
  return {
    dir,
    storage,
    identity,
    sources,
    lists,
    hub,
    async close() {
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function observe(hub, factValue, eventId) {
  const result = await hub.observeInbound({ fact: factValue, eventId });
  assert.equal(result.ok, true, result.message);
  return result.value;
}

function passThroughGate() {
  return {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
  };
}

test("旧 identityLinks 与 allowedUsers 只导入一次且名单门生效", async () => {
  const c = await createCase("legacy");
  try {
    const first = await c.hub.importLegacy({
      identityLinks: { "onebot:user-1": "alice", "onebot:user-2": "alice" },
      policy: { allowedUsers: ["user-1"] },
      access: {},
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(first.value.identity.imported >= 1, true);

    const links = await c.identity.resolve({
      platform: "onebot",
      namespace: "default",
      externalId: "user-1",
    });
    const group = await c.identity.getLinks(links.value.identityId);
    assert.equal(group.value.links.length, 2);

    assert.equal(
      c.hub.legacyMemoryKey({ channel: "onebot", userId: "user-1" }),
      JSON.stringify(["identity-memory", "alice"]),
    );
    assert.equal(
      c.hub.legacyMemoryKey({ channel: "onebot", userId: "user-9" }),
      JSON.stringify(["private-memory", "onebot", "user-9"]),
    );
    assert.equal(
      c.hub.legacyLinkId({ channel: "onebot", userId: "user-1" }),
      identityKey({
        platform: "onebot",
        namespace: "default",
        externalId: "user-1",
      }),
    );

    const state = await c.lists.getState();
    assert.equal(state.value.allowlist.enabled, true);
    assert.equal(state.value.allowlist.entries.length, 1);

    const allowed = await c.hub.canDeliver(
      { fact: fact() },
      { config: config(), gate: passThroughGate() },
    );
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.reason, "allowlist_match");

    const other = await c.hub.canDeliver(
      { fact: fact({ senderId: "user-3", route: privateRoute("user-3") }) },
      { config: config(), gate: passThroughGate() },
    );
    assert.equal(other.allowed, false);
    assert.equal(other.reason, "allowlist_miss");

    const second = await c.hub.importLegacy({
      identityLinks: { "onebot:user-1": "alice", "onebot:user-2": "alice" },
      policy: { allowedUsers: ["user-1"] },
      access: {},
    });
    assert.equal(second.ok, true);
    const after = await c.lists.getState();
    assert.equal(after.value.allowlist.entries.length, 1);
    assert.equal(after.value.permissionVersion, state.value.permissionVersion);

    const denied = await c.lists.putEntry(
      {
        id: "deny-user-1",
        list: "deny",
        refs: [{ platform: "onebot", namespace: "default", externalId: "user-1" }],
        reason: "test",
      },
      { operationId: "op-deny-1" },
    );
    assert.equal(denied.ok, true, denied.message);
    await c.lists.setEnabled({ denylist: true }, { operationId: "op-deny-enable" });
    const blocked = await c.hub.canDeliver(
      { fact: fact() },
      { config: config(), gate: passThroughGate() },
    );
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, "denylist_match");
  } finally {
    await c.close();
  }

});

test("撤回 notice 先于正文采集也能建立墓碑，后到原文不复活", async () => {
  const c = await createCase("recall");
  try {
    const collection = {
      enabled: true,
      routes: [{ ...ROUTE }],
    };
    const result = await c.hub.handleRecallNotice(recallFact(), {
      config: config({ collection }),
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.value.status, "invalidated");

    const key = sourceKey({ routeId: ROUTE_ID, platformMessageId: "msg-1" });
    const tombstone = await c.sources.get(key);
    assert.equal(tombstone.value.status, "recalled");
    assert.equal(tombstone.value.version >= 1, true);

    const observed = await observe(c.hub, fact(), "event-late");
    assert.equal(observed.status, "recalled");
    const after = await c.sources.get(key);
    assert.equal(after.value.status, "recalled");

    const pending = await c.sources.pendingOperations();
    assert.deepEqual(pending.value, []);
  } finally {
    await c.close();
  }

});

test("未授权 route 的撤回 notice 被忽略，不留下可在路径", async () => {
  const c = await createCase("recall-ignored");
  try {
    const result = await c.hub.handleRecallNotice(recallFact(), {
      config: config(),
    });
    assert.equal(result.ok, true, result.message);
    assert.equal(result.value.status, "ignored");
    const key = sourceKey({ routeId: ROUTE_ID, platformMessageId: "msg-1" });
    const source = await c.sources.get(key);
    assert.equal(source.value, null);
  } finally {
    await c.close();
  }

});

test("删除来源推进版本、记忆证据转待确认并在完成后清空 pending", async () => {
  const c = await createCase("delete");
  try {
    const observed = await observe(c.hub, fact(), "event-1");
    const key = sourceKey({ routeId: ROUTE_ID, platformMessageId: "msg-1" });
    c.storage.main
      .prepare(
        `INSERT INTO store_memories
           (key, id, text, type, importance, source, created_at, updated_at,
            last_accessed_at, status, version)
         VALUES (?, ?, ?, 'fact', 8, 'test', ?, ?, ?, 'confirmed', 1)`,
      )
      .run("memory-key", "memory-1", "被删除前的内容", NOW, NOW, NOW);
    c.storage.main
      .prepare(
        `INSERT INTO memory_evidence
           (memory_key, memory_id, source_key, source_version, created_at)
         VALUES ('memory-key', 'memory-1', ?, ?, ?)`,
      )
      .run(key, observed.version, NOW);

    const deleted = await c.hub.invalidateSources({
      operationId: "delete:test-1",
      kind: "delete",
      sourceKeys: [key],
      routeIds: [ROUTE_ID],
      reason: "admin-delete",
    });
    assert.equal(deleted.ok, true, deleted.message);

    const memory = c.storage.main
      .prepare("SELECT status, version FROM store_memories WHERE key = 'memory-key' AND id = 'memory-1'")
      .get();
    assert.equal(memory.status, "retracted_pending");
    assert.equal(memory.version, 2);

    const source = await c.sources.get(key);
    assert.equal(source.value.status, "deleted");
    const pending = await c.sources.pendingOperations();
    assert.deepEqual(pending.value, []);
  } finally {
    await c.close();
  }

});

test("投影钩子失败保留 pending 并阻断 route，移除后可重试完成", async () => {
  const c = await createCase("hook-failure");
  try {
    await observe(c.hub, fact({ platformEventId: "msg-2" }), "event-2");
    const key = sourceKey({ routeId: ROUTE_ID, platformMessageId: "msg-2" });
    const unregister = c.hub.registerProjectionHook("explode", () => {
      throw new Error("synthetic cleanup failure");
    });

    const failed = await c.hub.invalidateSources({
      operationId: "delete:test-hook",
      kind: "delete",
      sourceKeys: [key],
      routeIds: [ROUTE_ID],
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.retryable, true);

    const pending = await c.sources.pendingOperations();
    assert.equal(pending.value.length, 1);
    assert.equal(pending.value[0].operationId, "delete:test-hook");
    const blocked = await c.hub.blockedRoutes();
    assert.ok(blocked.value.includes(ROUTE_ID));

    const denied = await c.hub.canDeliver(
      { fact: fact() },
      { config: config(), gate: passThroughGate() },
    );
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "route_blocked");

    unregister();
    const retried = await c.hub.projectOperation("delete:test-hook");
    assert.equal(retried.ok, true, retried.message);
    const cleared = await c.sources.pendingOperations();
    assert.equal(cleared.value.length, 0);
    const unblocked = await c.hub.canDeliver(
      { fact: fact() },
      { config: config(), gate: passThroughGate() },
    );
    assert.equal(unblocked.allowed, true);
  } finally {
    await c.close();
  }
});

test("可信 AccessContext 的版本来自数据库，模型字段不能伪造", async () => {
  const c = await createCase("access");
  try {
    const observed = await observe(c.hub, fact(), "event-access");
    const access = await c.hub.trustedAccess({
      event: { fact: fact() },
      purpose: "chat",
    });
    assert.equal(access.ok, true, access.message);
    assert.equal(Number.isInteger(access.value.access.identityVersion), true);
    assert.equal(Number.isInteger(access.value.access.permissionVersion), true);
    assert.equal(access.value.access.routeId, ROUTE_ID);
    assert.equal(access.value.access.purpose, "chat");

    const readable = c.hub.canRead(access.value.access, {
      audience: { kind: "private", routeIds: [ROUTE_ID] },
      source: { status: "active", version: observed.version },
    });
    assert.equal(readable, true);
    assert.equal(
      c.hub.canRead(access.value.access, {
        audience: { kind: "private", routeIds: [OTHER_ROUTE_ID] },
        source: { status: "active" },
      }),
      false,
    );
  } finally {
    await c.close();
  }
});

test("私聊 /绑定 双端确认后合并，群聊不识别口令", async () => {
  const c = await createCase("binding");
  try {
    const binding = new BindingService(c.identity, { now: () => NOW });
    const sent = [];
    const adapter = {
      async send(event, reply) {
        sent.push({ event, text: reply.text });
        return { status: "sent" };
      },
    };
    const router = new BindingCommandRouter({
      binding,
      getConfig: () => config(),
      gate: passThroughGate(),
      canDeliver: () => ({ allowed: true }),
      logger: { warn() {} },
      now: () => NOW,
    });

    function eventFor(userId, id, text) {
      const route = privateRoute(userId);
      return {
        id,
        channel: "onebot",
        scope: "private",
        userId,
        conversationId: userId,
        text,
        fact: fact({
          route,
          senderId: userId,
          platformEventId: id,
          text,
        }),
      };
    }

    const start = await router.handle(adapter, eventFor("user-1", "e1", "/绑定 发起"));
    assert.equal(start.status, "sent");
    const token = /\/绑定 认领 (\S+)/u.exec(sent.at(-1).text)?.[1];
    assert.ok(token, "发起回复应包含一次性 token");
    const requestId = /申请号：(\S+)/u.exec(sent.at(-1).text)?.[1];
    assert.ok(requestId);

    const stored = c.storage.main
      .prepare("SELECT * FROM binding_requests WHERE id = ?")
      .get(requestId);
    assert.equal(
      stored.token_digest,
      createHash("sha256").update(token).digest("hex"),
    );
    assert.equal(JSON.stringify(stored).includes(token), false);

    const claim = await router.handle(
      adapter,
      eventFor("user-2", "e2", `/绑定 认领 ${token}`),
    );
    assert.equal(claim.status, "sent");
    const first = await router.handle(
      adapter,
      eventFor("user-1", "e3", `/绑定 确认 ${requestId}`),
    );
    assert.equal(first.status, "sent");
    const second = await router.handle(
      adapter,
      eventFor("user-2", "e4", `/绑定 确认 ${requestId}`),
    );
    assert.equal(second.status, "sent");

    const one = await c.identity.resolve({
      platform: "onebot",
      namespace: "default",
      externalId: "user-1",
    });
    const links = await c.identity.getLinks(one.value.identityId);
    assert.equal(links.value.links.length, 2);

    const groupEvent = {
      ...eventFor("user-1", "e5", "/绑定 认领 secret"),
      fact: fact({
        route: { ...ROUTE, conversationType: "group", conversationId: "group-1" },
        platformEventId: "e5",
      }),
    };
    assert.equal(router.isBindingShaped(groupEvent), true);
    assert.equal(router.match(groupEvent), null);
  } finally {
    await c.close();
  }
});
