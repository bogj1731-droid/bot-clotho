import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { routeKey } from "../src/core/keys.js";
import {
  mainSql as sourcesMainSql,
  yearSql as sourcesYearSql,
} from "../src/storage/migrations/004-sources.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { SourceService, sourceKey } from "../src/sources/service.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
// 合成数据库/日志只写本任务目录，不触碰真实 data/ 或仓库外路径。
const outputRoot = path.resolve(
  testDir,
  "../.harness/runs/20261108-stage2-foundation/T02/tmp",
);
await mkdir(outputRoot, { recursive: true });

const FIXED_NOW = Date.parse("2026-11-08T01:00:00Z");

function routeFor(botAccountId, conversationId) {
  return routeKey({
    platform: "onebot",
    namespace: "stage2",
    botAccountId,
    conversationType: "private",
    conversationId,
  });
}

const ROUTE_A = routeFor("bot-a", "chat-a");
const ROUTE_B = routeFor("bot-b", "chat-b");
const ROUTE_C = routeFor("bot-a", "chat-c");

let caseSeq = 0;

async function createCase(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  const storage = new SqliteStorage(dir);
  await storage.init();
  storage.main.exec(sourcesMainSql);
  const journalPath = path.join(dir, "revocations.jsonl");
  const service = new SourceService(storage, {
    journalPath,
    now: () => FIXED_NOW,
  });
  return {
    dir,
    storage,
    journalPath,
    service,
    async close() {
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function observe(service, routeId, messageId) {
  const key = sourceKey({ routeId, platformMessageId: messageId });
  const result = await service.observe({
    key,
    eventId: null,
    routeId,
    audience: { kind: "private", routeIds: [routeId] },
  });
  assert.equal(result.ok, true, result.message);
  return { key, ref: result.value };
}

test("sourceKey 使用完整 route 与平台消息 ID，不同 bot/强弱来源不混用", () => {
  const routeA = routeFor("bot-a", "same-chat");
  const routeB = routeFor("bot-b", "same-chat");
  const strongA = sourceKey({ routeId: routeA, platformMessageId: "m-1" });
  const strongB = sourceKey({ routeId: routeB, platformMessageId: "m-1" });
  assert.notEqual(strongA, strongB);
  assert.equal(
    strongA,
    sourceKey({ routeId: routeA, platformMessageId: "m-1" }),
  );
  const weak = sourceKey({ routeId: routeA, eventId: "event-1" });
  assert.notEqual(weak, strongA);
  assert.equal(weak, sourceKey({ routeId: routeA, eventId: "event-1" }));
  assert.throws(() => sourceKey({ routeId: routeA }), TypeError);
  assert.throws(
    () => sourceKey({ routeId: "", platformMessageId: "m-1" }),
    TypeError,
  );
});

test("来源首次 active、快照旧版本失效、operationId 幂等与投影阻断", async () => {
  const c = await createCase("snapshot");
  try {
    const init = await c.service.init();
    assert.equal(init.ok, true, init.message);
    const key = sourceKey({ routeId: ROUTE_A, platformMessageId: "m-observe" });
    const audience = { kind: "private", routeIds: [ROUTE_A] };
    const first = await c.service.observe({
      key,
      eventId: null,
      routeId: ROUTE_A,
      audience,
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(first.value.status, "active");
    assert.equal(first.value.version, 1);
    assert.equal(first.value.audience.kind, "private");

    const again = await c.service.observe({
      key,
      eventId: null,
      routeId: ROUTE_A,
      audience,
    });
    assert.equal(again.value.version, 1);

    const got = await c.service.get(key);
    assert.equal(got.value.status, "active");

    const unknownKey = sourceKey({
      routeId: ROUTE_A,
      platformMessageId: "m-unknown",
    });
    const snapshot = await c.service.snapshot([key, unknownKey]);
    assert.deepEqual(snapshot.value, {
      sources: [
        { key, version: 1 },
        { key: unknownKey, version: 0 },
      ],
    });
    const unknownCheck = await c.service.isCurrent(snapshot.value);
    assert.equal(unknownCheck.value.current, false);
    assert.deepEqual(unknownCheck.value.staleKeys, [unknownKey]);

    const invalidated = await c.service.invalidate({
      operationId: "op-recall-1",
      kind: "recall",
      sourceKeys: [key],
      routeIds: [ROUTE_A],
      metadata: { reason: "operator-recall" },
    });
    assert.equal(invalidated.ok, true, invalidated.message);
    assert.ok(invalidated.value.seq >= 1);
    assert.deepEqual(invalidated.value.affectedRouteIds, [ROUTE_A]);

    const after = await c.service.get(key);
    assert.equal(after.value.status, "recalled");
    assert.equal(after.value.version, 2);
    const staleCheck = await c.service.isCurrent(snapshot.value);
    assert.equal(staleCheck.value.current, false);
    assert.deepEqual(staleCheck.value.staleKeys, [key, unknownKey]);

    const repeat = await c.service.invalidate({
      operationId: "op-recall-1",
      kind: "recall",
      sourceKeys: [key],
      routeIds: [ROUTE_A],
      metadata: { reason: "operator-recall" },
    });
    assert.equal(repeat.ok, true, repeat.message);
    assert.equal(repeat.value.seq, invalidated.value.seq);
    assert.equal((await c.service.get(key)).value.version, 2);

    const conflict = await c.service.invalidate({
      operationId: "op-recall-1",
      kind: "delete",
      sourceKeys: [key],
      routeIds: [ROUTE_A],
      metadata: {},
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "OPERATION_CONFLICT");

    const pending = await c.service.pendingOperations();
    assert.equal(pending.value.length, 1);
    assert.equal(pending.value[0].operationId, "op-recall-1");
    assert.equal(pending.value[0].state, "pending");
    assert.deepEqual((await c.service.blockedRoutes()).value, [ROUTE_A]);

    const done = await c.service.completeProjection("op-recall-1");
    assert.equal(done.ok, true);
    assert.equal(done.value.status, "completed");
    assert.deepEqual((await c.service.blockedRoutes()).value, []);
    assert.equal((await c.service.pendingOperations()).value.length, 0);
    const doneAgain = await c.service.completeProjection("op-recall-1");
    assert.equal(doneAgain.ok, true);
    assert.equal(doneAgain.value.completedAt, done.value.completedAt);
  } finally {
    await c.close();
  }
});

test("撤回先于原文：未知来源先建墓碑，observe 永不复活", async () => {
  const c = await createCase("tombstone");
  try {
    const key = sourceKey({ routeId: ROUTE_B, platformMessageId: "m-late" });
    const early = await c.service.invalidate({
      operationId: "op-early",
      kind: "recall",
      sourceKeys: [key],
      routeIds: [ROUTE_B],
      metadata: { recallNoticeId: "notice-1" },
    });
    assert.equal(early.ok, true, early.message);

    const tombstone = await c.service.get(key);
    assert.equal(tombstone.value.status, "recalled");
    assert.equal(tombstone.value.routeId, ROUTE_B);
    assert.equal(tombstone.value.version, 1);

    const observed = await c.service.observe({
      key,
      eventId: null,
      routeId: ROUTE_B,
      audience: { kind: "private", routeIds: [ROUTE_B] },
    });
    assert.equal(observed.ok, true, observed.message);
    assert.equal(observed.value.status, "recalled");
    assert.equal(observed.value.version, 1);
    assert.equal((await c.service.get(key)).value.status, "recalled");

    const snapshot = await c.service.snapshot([key]);
    assert.deepEqual(snapshot.value.sources, [{ key, version: 0 }]);
    const current = await c.service.isCurrent(snapshot.value);
    assert.equal(current.value.current, false);
    assert.deepEqual(current.value.staleKeys, [key]);
  } finally {
    await c.close();
  }
});

test("记忆证据：独立有效来源保留、仅撤回证据转 retracted_pending、重复绑定不增证据", async () => {
  const c = await createCase("evidence");
  try {
    const one = await observe(c.service, ROUTE_A, "m-evi-1");
    const two = await observe(c.service, ROUTE_A, "m-evi-2");
    const three = await observe(c.service, ROUTE_B, "m-evi-3");

    c.storage.main
      .prepare(
        `INSERT INTO store_memories
           (key, id, text, type, importance, source, created_at, updated_at, last_accessed_at)
         VALUES ('scope-a', 'mem-1', 'text', 'fact', 1, 'legacy',
                 '2026-11-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z',
                 '2026-11-01T00:00:00.000Z')`,
      )
      .run();

    const attached = await c.service.attachEvidence({
      memoryKey: "scope-a",
      memoryId: "mem-1",
      sourceKeys: [one.key, two.key],
    });
    assert.equal(attached.value.status, "confirmed");
    assert.equal(attached.value.activeEvidenceCount, 2);

    // bot 复述沿用原 sourceKeys：重复绑定不制造新的独立证据。
    const restated = await c.service.attachEvidence({
      memoryKey: "scope-a",
      memoryId: "mem-1",
      sourceKeys: [one.key, two.key],
    });
    assert.equal(restated.value.activeEvidenceCount, 2);
    const stored = c.storage.main
      .prepare(
        "SELECT status, version FROM store_memories WHERE key = 'scope-a' AND id = 'mem-1'",
      )
      .get();
    assert.equal(stored.status, "confirmed");
    assert.ok(stored.version >= 2);

    await c.service.invalidate({
      operationId: "op-evi-recall-1",
      kind: "recall",
      sourceKeys: [one.key],
      routeIds: [ROUTE_A],
      metadata: {},
    });
    const retained = await c.service.memoryState("scope-a", "mem-1");
    assert.equal(retained.value.status, "confirmed");
    assert.equal(retained.value.activeEvidenceCount, 1);

    const onlyTwo = await c.service.attachEvidence({
      memoryKey: "scope-a",
      memoryId: "mem-2",
      sourceKeys: [three.key],
    });
    assert.equal(onlyTwo.value.status, "confirmed");
    await c.service.invalidate({
      operationId: "op-evi-recall-3",
      kind: "recall",
      sourceKeys: [three.key],
      routeIds: [ROUTE_B],
      metadata: {},
    });
    const retracted = await c.service.memoryState("scope-a", "mem-2");
    assert.equal(retracted.value.status, "retracted_pending");
    assert.equal(retracted.value.activeEvidenceCount, 0);

    const empty = await c.service.memoryState("scope-a", "mem-3");
    assert.deepEqual(empty.value, {
      status: "candidate",
      activeEvidenceCount: 0,
    });

    const ghostKey = sourceKey({
      routeId: ROUTE_C,
      platformMessageId: "m-ghost",
    });
    const ghost = await c.service.attachEvidence({
      memoryKey: "scope-a",
      memoryId: "mem-4",
      sourceKeys: [ghostKey],
    });
    assert.equal(ghost.ok, false);
    assert.equal(ghost.code, "INVALID_EVIDENCE");
  } finally {
    await c.close();
  }
});

test("派生依赖追踪来源；来源失效后整体 stale，晚到无效来源不写可信产物", async () => {
  const c = await createCase("derived");
  try {
    const a = await observe(c.service, ROUTE_A, "m-derived-1");
    const b = await observe(c.service, ROUTE_B, "m-derived-2");

    const registered = await c.service.registerDerived({
      artifactId: "summary-1",
      kind: "summary",
      sourceKeys: [a.key, b.key],
    });
    assert.deepEqual(registered.value, {
      artifactId: "summary-1",
      status: "active",
    });
    const got = await c.service.getDerived("summary-1");
    assert.equal(got.value.status, "active");
    assert.equal(got.value.sources.length, 2);

    const invalidated = await c.service.invalidate({
      operationId: "op-derived-recall",
      kind: "recall",
      sourceKeys: [a.key],
      routeIds: [ROUTE_A],
      metadata: {},
    });
    assert.deepEqual(invalidated.value.affectedArtifactIds, ["summary-1"]);
    assert.equal((await c.service.getDerived("summary-1")).value.status, "stale");

    const late = await c.service.registerDerived({
      artifactId: "summary-2",
      kind: "summary",
      sourceKeys: [a.key],
    });
    assert.deepEqual(late.value, { artifactId: "summary-2", status: "stale" });
    const missing = await c.service.getDerived("summary-2");
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "DERIVED_NOT_FOUND");

    const conflict = await c.service.registerDerived({
      artifactId: "summary-1",
      kind: "summary",
      sourceKeys: [b.key],
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "DERIVED_CONFLICT");
  } finally {
    await c.close();
  }
});

test("route 级删除扩展已知来源；无 route 的未知墓碑不伪造受影响路由", async () => {
  const c = await createCase("route-scope");
  try {
    const a = await observe(c.service, ROUTE_A, "m-route-1");
    const b = await observe(c.service, ROUTE_C, "m-route-2");

    const deleted = await c.service.invalidate({
      operationId: "op-delete-route",
      kind: "delete",
      routeIds: [ROUTE_A],
      metadata: { requestedBy: "admin" },
    });
    assert.equal(deleted.ok, true, deleted.message);
    assert.deepEqual(deleted.value.affectedRouteIds, [ROUTE_A]);
    const aAfter = await c.service.get(a.key);
    assert.equal(aAfter.value.status, "deleted");
    assert.equal(aAfter.value.version, 2);
    const bAfter = await c.service.get(b.key);
    assert.equal(bAfter.value.status, "active");
    assert.equal(bAfter.value.version, 1);
    assert.deepEqual((await c.service.blockedRoutes()).value, [ROUTE_A]);

    const orphan = sourceKey({
      routeId: ROUTE_B,
      platformMessageId: "m-orphan",
    });
    const revoked = await c.service.invalidate({
      operationId: "op-orphan-revoke",
      kind: "revoke",
      sourceKeys: [orphan],
      metadata: {},
    });
    assert.equal(revoked.ok, true, revoked.message);
    const orphanRef = await c.service.get(orphan);
    assert.equal(orphanRef.value.status, "revoked");
    assert.equal(orphanRef.value.routeId, null);
    assert.deepEqual((await c.service.blockedRoutes()).value, [ROUTE_A]);
  } finally {
    await c.close();
  }
});

test("独立日志恢复：未投影治理重建、待投影保留、重放幂等且冲突明确", async () => {
  const c = await createCase("journal-recovery");
  try {
    const lateKey = sourceKey({
      routeId: ROUTE_A,
      platformMessageId: "m-journal-late",
    });
    const journalEntries = [
      {
        seq: 1,
        operationId: "op-journal-1",
        kind: "recall",
        sourceKeys: [lateKey],
        routeIds: [ROUTE_A],
        metadata: { recallNoticeId: "r-1" },
        createdAt: FIXED_NOW,
      },
      {
        seq: 2,
        operationId: "op-journal-2",
        kind: "revoke",
        sourceKeys: [],
        routeIds: [ROUTE_B],
        metadata: { unbind: { linkId: "link-7" } },
        createdAt: FIXED_NOW + 1,
      },
    ];
    await writeFile(
      c.journalPath,
      `${journalEntries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );

    const init = await c.service.init();
    assert.equal(init.ok, true, init.message);
    assert.equal(init.value.recovered, 2);
    assert.equal((await c.service.get(lateKey)).value.status, "recalled");

    const pending = await c.service.pendingOperations();
    assert.equal(pending.value.length, 2);
    assert.deepEqual(
      pending.value.map((operation) => operation.operationId),
      ["op-journal-1", "op-journal-2"],
    );
    assert.deepEqual(pending.value[1].routeIds, [ROUTE_B]);
    assert.equal(pending.value[1].metadata.unbind.linkId, "link-7");
    assert.deepEqual((await c.service.blockedRoutes()).value, [
      ROUTE_A,
      ROUTE_B,
    ]);

    const replay = await c.service.replayJournal(c.journalPath);
    assert.equal(replay.ok, true, replay.message);
    assert.equal(replay.value.applied, 0);
    assert.equal(replay.value.lastSeq, 2);
    assert.deepEqual(
      replay.value.operations.map((operation) => operation.operationId),
      ["op-journal-1", "op-journal-2"],
    );

    const conflict = await c.service.invalidate({
      operationId: "op-journal-2",
      kind: "delete",
      routeIds: [ROUTE_B],
      metadata: { unbind: { linkId: "link-7" } },
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, "OPERATION_CONFLICT");

    assert.equal((await c.service.completeProjection("op-journal-1")).ok, true);
    assert.deepEqual((await c.service.blockedRoutes()).value, [ROUTE_B]);
    assert.equal((await c.service.pendingOperations()).value.length, 1);

    const externalPath = path.join(c.dir, "external-journal.jsonl");
    const externalKey = sourceKey({
      routeId: ROUTE_C,
      platformMessageId: "m-external",
    });
    await writeFile(
      externalPath,
      `${JSON.stringify({
        seq: 1,
        operationId: "op-external-1",
        kind: "delete",
        sourceKeys: [externalKey],
        routeIds: [ROUTE_C],
        metadata: { deletedBy: "admin" },
        createdAt: FIXED_NOW + 2,
      })}\n`,
    );
    const externalReplay = await c.service.replayJournal(externalPath);
    assert.equal(externalReplay.ok, true, externalReplay.message);
    assert.equal(externalReplay.value.applied, 1);
    assert.equal(externalReplay.value.operations[0].operationId, "op-external-1");
    assert.equal(externalReplay.value.lastSeq, 1);
    assert.equal((await c.service.get(externalKey)).value.status, "deleted");
    assert.deepEqual(
      (await c.service.blockedRoutes()).value,
      [ROUTE_B, ROUTE_C].sort(),
    );

    const conflictPath = path.join(c.dir, "conflict-journal.jsonl");
    await writeFile(
      conflictPath,
      `${JSON.stringify({
        seq: 1,
        operationId: "op-external-1",
        kind: "recall",
        sourceKeys: [],
        routeIds: [ROUTE_C],
        metadata: {},
        createdAt: FIXED_NOW + 3,
      })}\n`,
    );
    const externalConflict = await c.service.replayJournal(conflictPath);
    assert.equal(externalConflict.ok, false);
    assert.equal(externalConflict.code, "OPERATION_CONFLICT");
  } finally {
    await c.close();
  }
});

test("日志缺号必须失败，不能静默跳过", async () => {
  const c = await createCase("journal-gap");
  try {
    const key = sourceKey({ routeId: ROUTE_A, platformMessageId: "m-gap" });
    const lines = [
      {
        seq: 1,
        operationId: "op-gap-1",
        kind: "recall",
        sourceKeys: [key],
        routeIds: [ROUTE_A],
        metadata: {},
        createdAt: FIXED_NOW,
      },
      {
        seq: 3,
        operationId: "op-gap-3",
        kind: "recall",
        sourceKeys: [key],
        routeIds: [ROUTE_A],
        metadata: {},
        createdAt: FIXED_NOW,
      },
    ];
    await writeFile(
      c.journalPath,
      `${lines.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
    const init = await c.service.init();
    assert.equal(init.ok, false);
    assert.equal(init.code, "JOURNAL_GAP");
    assert.match(init.message, /缺号/);
  } finally {
    await c.close();
  }
});

test("004 迁移新增治理表/索引及 store_memories 治理列", async () => {
  const c = await createCase("schema");
  try {
    const tables = c.storage.main
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name);
    for (const name of [
      "source_status",
      "source_events",
      "revocations",
      "revocation_targets",
      "derived_sources",
      "memory_evidence",
      "source_governance",
    ]) {
      assert.ok(tables.includes(name), `缺少表 ${name}`);
    }

    const indexes = c.storage.main
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
      .all()
      .map((row) => row.name);
    for (const name of [
      "idx_source_status_route",
      "idx_source_status_status",
      "idx_source_events_key_seq",
      "idx_revocations_projection",
      "idx_revocation_targets_target",
      "idx_derived_sources_source",
      "idx_memory_evidence_source",
      "idx_store_memories_status",
    ]) {
      assert.ok(indexes.includes(name), `缺少索引 ${name}`);
    }

    const memoryColumns = c.storage.main
      .prepare("PRAGMA table_info(store_memories)")
      .all()
      .map((row) => row.name);
    for (const name of ["status", "version", "audience_json"]) {
      assert.ok(memoryColumns.includes(name), `store_memories 缺少列 ${name}`);
    }

    const revocationColumns = c.storage.main
      .prepare("PRAGMA table_info(revocations)")
      .all()
      .map((row) => row.name);
    for (const name of [
      "operation_id",
      "journal_seq",
      "projection_state",
      "affected_route_ids_json",
    ]) {
      assert.ok(revocationColumns.includes(name), `revocations 缺少列 ${name}`);
    }

    assert.equal(sourcesYearSql.trim(), "SELECT 1;");
  } finally {
    await c.close();
  }
});
