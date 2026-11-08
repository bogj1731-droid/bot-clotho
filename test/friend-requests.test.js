// 阶段2 好友申请最小事实与幂等定向测试。
// 只使用合成目录与假适配器；不启动 OneBot，不保存 flag。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { FriendRequestService } from "../src/hub/friend-requests.js";
import { IdentityService } from "../src/identity/service.js";
import { ListService } from "../src/security/lists.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage2-runtime/RUNTIME-RETRY/tmp/friend-request-tests",
);
const NOW = Date.parse("2026-11-08T02:00:00Z");

let caseSeq = 0;

function fact(applicantId, requestId, extra = {}) {
  return {
    platform: "onebot",
    namespace: "default",
    botAccountId: "bot-1",
    applicantId,
    requestId,
    requestType: "friend",
    subType: "add",
    receivedAt: NOW,
    ...extra,
  };
}

function config(overrides = {}) {
  return {
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
    access: { allowlist: { enabled: null }, denylist: { enabled: null } },
    friendRequests: { denyAction: "ignore" },
    ...overrides,
  };
}

function gate(overrides = {}) {
  return {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
    ...overrides,
  };
}

function createAdapter(behavior = () => {}) {
  const calls = [];
  return {
    calls,
    async decideFriendRequest({ requestId, approve }) {
      calls.push({ requestId, approve });
      return behavior({ requestId, approve });
    },
  };
}

async function allowEntry(lists, ref, id = `allow-${ref.externalId}`) {
  const result = await lists.putEntry(
    {
      id,
      list: "allow",
      refs: [ref],
      reason: "test",
    },
    { operationId: `op-${id}` },
  );
  assert.equal(result.ok, true, result.message);
  await lists.setEnabled({ allowlist: true }, { operationId: `op-enable-${id}` });
}

async function denyEntry(lists, ref, id = `deny-${ref.externalId}`) {
  const result = await lists.putEntry(
    {
      id,
      list: "deny",
      refs: [ref],
      reason: "test",
    },
    { operationId: `op-${id}` },
  );
  assert.equal(result.ok, true, result.message);
  await lists.setEnabled({ denylist: true }, { operationId: `op-enable-${id}` });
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
  const lists = new ListService(storage, { now: () => NOW });
  let currentConfig = config();
  let currentGate = gate();
  const adapter = createAdapter();
  const service = new FriendRequestService({
    storage,
    identity,
    lists,
    getConfig: () => currentConfig,
    gate: {
      isOutboundEnabled: () => currentGate.isOutboundEnabled(),
      isBusinessReadEnabled: () => currentGate.isBusinessReadEnabled(),
    },
    adapter,
    logger: { warn() {}, error() {} },
    now: () => NOW,
  });
  await service.init();
  return {
    dir,
    storage,
    identity,
    lists,
    adapter,
    service,
    setConfig(value) {
      currentConfig = value;
    },
    setGate(value) {
      currentGate = value;
    },
    async close() {
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

test("白名单命中自动同意，重复 requestId 不重复调用", async () => {
  const c = await createCase("allow");
  try {
    const ref = { platform: "onebot", namespace: "default", externalId: "user-1" };
    await allowEntry(c.lists, ref);
    const result = await c.service.ingest(fact("user-1", "req-1", { flag: "secret-flag" }));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.value.status, "approved");
    assert.deepEqual(c.adapter.calls, [{ requestId: "req-1", approve: true }]);

    const row = c.service.get(result.value.id);
    assert.equal(row.ok, true);
    const payload = c.storage.main
      .prepare("SELECT payload_json FROM outbox_jobs WHERE id = ?")
      .get(result.value.id);
    assert.equal(payload.payload_json.includes("secret-flag"), false);
    assert.equal(payload.payload_json.includes("flag"), false);

    const duplicate = await c.service.ingest(fact("user-1", "req-1"));
    assert.equal(duplicate.ok, true);
    assert.equal(duplicate.value.status, "approved");
    assert.equal(duplicate.value.duplicate, true);
    assert.equal(c.adapter.calls.length, 1);
  } finally {
    await c.close();
  }
});

test("黑名单 ignore 不调用 API，reject 显式拒绝", async () => {
  const c = await createCase("deny");
  try {
    const ref = { platform: "onebot", namespace: "default", externalId: "user-2" };
    await denyEntry(c.lists, ref);
    const ignored = await c.service.ingest(fact("user-2", "req-ignore"));
    assert.equal(ignored.ok, true, ignored.message);
    assert.equal(ignored.value.status, "ignored");
    assert.equal(c.adapter.calls.length, 0);

    c.setConfig(config({ friendRequests: { denyAction: "reject" } }));
    const rejected = await c.service.ingest(fact("user-2", "req-reject"));
    assert.equal(rejected.ok, true, rejected.message);
    assert.equal(rejected.value.status, "rejected");
    assert.deepEqual(c.adapter.calls, [{ requestId: "req-reject", approve: false }]);
  } finally {
    await c.close();
  }
});

test("白名单未命中保持人工 pending，管理员可显式批准一次", async () => {
  const c = await createCase("manual");
  try {
    const ref = { platform: "onebot", namespace: "default", externalId: "user-3" };
    await allowEntry(c.lists, ref);
    const pending = await c.service.ingest(fact("user-4", "req-manual"));
    assert.equal(pending.ok, true, pending.message);
    assert.equal(pending.value.status, "pending");

    const decided = await c.service.decide({ id: pending.value.id, approve: true });
    assert.equal(decided.ok, true, decided.message);
    assert.equal(decided.value.status, "approved");
    assert.deepEqual(c.adapter.calls, [{ requestId: "req-manual", approve: true }]);

    const again = await c.service.decide({ id: pending.value.id, approve: true });
    assert.equal(again.ok, false);
    assert.equal(again.code, "FRIEND_REQUEST_NOT_PENDING");
    assert.equal(c.adapter.calls.length, 1);
  } finally {
    await c.close();
  }
});

test("普通 Error=unknown 且不自动重试；确认未执行=failed", async () => {
  const c = await createCase("unknown");
  try {
    const ref = { platform: "onebot", namespace: "default", externalId: "user-5" };
    await allowEntry(c.lists, ref);
    const cWithError = c;
    // 通过替换适配器行为模拟无分类普通错误。
    cWithError.adapter.decideFriendRequest = async ({ requestId, approve }) => {
      cWithError.adapter.calls.push({ requestId, approve });
      throw new Error("socket closed without certainty");
    };
    const unknown = await c.service.ingest(fact("user-5", "req-unknown"));
    assert.equal(unknown.ok, false);
    assert.equal(unknown.retryable, false);
    const row = c.storage.main
      .prepare("SELECT state, attempts FROM outbox_jobs WHERE source_key = 'friend_request:bot-1:req-unknown'")
      .get();
    assert.equal(row.state, "unknown");
    assert.equal(row.attempts, 1);

    const replay = await c.service.ingest(fact("user-5", "req-unknown"));
    assert.equal(replay.ok, true);
    assert.equal(replay.value.status, "unknown");
    assert.equal(replay.value.duplicate, true);
    assert.equal(c.adapter.calls.length, 1);

    c.adapter.decideFriendRequest = async ({ requestId, approve }) => {
      c.adapter.calls.push({ requestId, approve });
      throw Object.assign(new Error("bad request"), {
        code: "ONEBOT_API_REJECTED",
        category: "validation",
        confirmedNotExecuted: true,
      });
    };
    const failed = await c.service.ingest(fact("user-5", "req-failed"));
    assert.equal(failed.ok, false);
    assert.equal(failed.retryable, false);
    const failedRow = c.storage.main
      .prepare("SELECT state FROM outbox_jobs WHERE source_key = 'friend_request:bot-1:req-failed'")
      .get();
    assert.equal(failedRow.state, "failed");
  } finally {
    await c.close();
  }
});

test("暂停/gate 关闭时不执行，恢复 sending 一律 unknown", async () => {
  const c = await createCase("gate");
  try {
    const ref = { platform: "onebot", namespace: "default", externalId: "user-6" };
    await allowEntry(c.lists, ref);
    c.setGate({
      isOutboundEnabled: () => false,
      isBusinessReadEnabled: () => true,
    });
    const blocked = await c.service.ingest(fact("user-6", "req-gated"));
    assert.equal(blocked.ok, true);
    assert.equal(blocked.value.status, "pending");
    assert.equal(blocked.value.reason, "gate");
    assert.equal(c.adapter.calls.length, 0);

    c.storage.main
      .prepare(
        `INSERT INTO outbox_jobs
           (id, kind, source_key, payload_json, state, attempts, next_at)
         VALUES ('sending-id', 'friend_request', 'friend_request:bot-1:req-sending', '{}', 'sending', 1, ?)`,
      )
      .run(NOW);
    const recovered = await c.service.init();
    assert.equal(recovered.ok, true);
    assert.equal(recovered.value.recoveredUnknown, 1);
    const row = c.storage.main
      .prepare("SELECT state FROM outbox_jobs WHERE id = 'sending-id'")
      .get();
    assert.equal(row.state, "unknown");
  } finally {
    await c.close();
  }
});
