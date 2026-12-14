// Clotho 01 MemoryStore 定向测试（T01）。
// 仅使用临时 SQLite 与合成数据；不触碰真实 data/napcat/账号/凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { MemoryStore, MemoryStoreError } from "../src/memory-store/index.js";
import { Store } from "../src/store.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T01",
  "tmp",
);
const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const PERSONA = "persona-xi";
const OTHER_PERSONA = "persona-alice";
const GROUP_ROUTE = "route-group-g1";
const OTHER_ROUTE = "route-group-g2";
const OWNER = "group:G1";
const GROUP_AUDIENCE = Object.freeze({ kind: "group", routeId: GROUP_ROUTE });

function makeTempDir(prefix = "clotho01-") {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, prefix));
}

async function createCase(t) {
  const dir = makeTempDir();
  const storage = new SqliteStorage(dir);
  await storage.init();
  const service = new SourceService(storage, {
    journalPath: path.join(dir, "revocations.jsonl"),
    now: () => NOW,
  });
  const memory = new MemoryStore(storage, { now: () => NOW });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, storage, service, memory };
}

const readAccess = (overrides = {}) => ({
  personaId: PERSONA,
  routeId: GROUP_ROUTE,
  purpose: "recall",
  ...overrides,
});

const writeAccess = (overrides = {}) => ({
  personaId: PERSONA,
  routeId: GROUP_ROUTE,
  purpose: "memory",
  ...overrides,
});

async function observeSource(service, routeId, messageId, audience) {
  const key = sourceKey({ routeId, platformMessageId: messageId });
  const result = await service.observe({
    key,
    eventId: null,
    routeId,
    audience,
  });
  assert.equal(result.ok, true, `observe failed: ${JSON.stringify(result)}`);
  return result.value;
}

const snapshotOf = (...refs) => ({
  sources: refs.map((ref) => ({ key: ref.key, version: ref.version })),
});

function claimValue(predicate, typedValue, subjectRef = "subject:test") {
  return { subjectRef, predicate, typedValue, speakerRef: "user:U1" };
}

function singleSourceSet(setId, source, extra = {}) {
  return {
    setId,
    evidenceKind: "chat_message",
    locators: [
      {
        sourceKey: source.key,
        sourceVersion: source.version,
        speakerRef: "user:U1",
      },
    ],
    ...extra,
  };
}

async function createClaim(memory, access, { opId, source, value, ...proposalExtra }) {
  return memory.apply(access, {
    opId,
    action: "create",
    sourceSnapshot: snapshotOf(source),
    proposal: {
      kind: "claim",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value,
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("S1", source)],
      ...proposalExtra,
    },
  });
}

test("017 迁移注册、表/触发器齐全且年库不参与记忆结构", async (t) => {
  const { storage } = await createCase(t);
  const db = storage.main;
  const versions = db
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => Number(row.version));
  assert.ok(versions.includes(17), "schema_migrations 应包含 17");
  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  for (const name of [
    "mem_objects",
    "mem_revisions",
    "mem_support_sets",
    "mem_parents",
    "mem_edges",
    "mem_profile_fields",
    "mem_legacy_map",
    "mem_legacy_targets",
    "mem_write_ops",
    "mem_revision_invalidations",
    "mem_migration_state",
    "store_memories",
  ]) {
    assert.ok(tables.has(name), `缺少表 ${name}`);
  }
  const triggers = new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
      .all()
      .map((row) => row.name),
  );
  for (const name of [
    "trg_mem_revisions_identity_immutable",
    "trg_mem_revisions_content_immutable",
    "trg_mem_objects_head_rev_step",
  ]) {
    assert.ok(triggers.has(name), `缺少触发器 ${name}`);
  }
  assert.deepEqual(storage.listYears(), []);
  assert.deepEqual(readdirSync(path.join(storage.dataDir, "events")), []);
  const yearDb = storage.year(2026);
  const yearMemoryTables = yearDb
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'mem_%'",
    )
    .all();
  assert.deepEqual(yearMemoryTables, [], "年库不应出现 mem_ 记忆表");
});

test("G1：证据组/父版本/边失效与受众隔离，修订正文不可就地改", async (t) => {
  const { storage, memory, service } = await createCase(t);
  const write = writeAccess();
  const read = readAccess();

  const s1 = await observeSource(service, GROUP_ROUTE, "m-g1-1", GROUP_AUDIENCE);
  const s2 = await observeSource(service, GROUP_ROUTE, "m-g1-2", GROUP_AUDIENCE);
  const s3 = await observeSource(service, GROUP_ROUTE, "m-g1-3", GROUP_AUDIENCE);

  const anchor = await memory.apply(write, {
    opId: "op-anchor",
    action: "create",
    sourceSnapshot: snapshotOf(s1),
    proposal: {
      kind: "anchor",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: { subjectRef: "anchor:zijinshan", label: "紫金山约拍" },
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("s1", s1)],
    },
  });
  assert.equal(anchor.outcome, "applied");
  assert.equal(anchor.rev, 1);
  assert.match(anchor.id, /^mem_[0-9a-f]{32}$/);
  assert.ok(!anchor.id.includes(PERSONA), "稳定 ID 不应编码 persona");
  assert.ok(!anchor.id.includes("G1"), "稳定 ID 不应编码 owner/route");

  const location = await createClaim(memory, write, {
    opId: "op-location",
    source: s1,
    value: {
      subjectRef: anchor.id,
      predicate: "location",
      typedValue: "紫金山",
      speakerRef: "user:U1",
    },
  });

  const date1 = await memory.apply(write, {
    opId: "op-date-1",
    action: "create",
    sourceSnapshot: snapshotOf(s1),
    proposal: {
      kind: "claim",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: {
        subjectRef: anchor.id,
        predicate: "scheduledDay",
        typedValue: "周六",
        speakerRef: "user:U1",
      },
      factState: "planned",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("s1", s1)],
    },
  });
  assert.equal(date1.outcome, "applied");
  assert.equal(date1.rev, 1);

  const date2 = await memory.apply(write, {
    opId: "op-date-2",
    action: "revise",
    targetId: date1.id,
    expectedRev: 1,
    sourceSnapshot: snapshotOf(s1, s2),
    proposal: {
      value: {
        subjectRef: anchor.id,
        predicate: "scheduledDay",
        typedValue: "周日",
        speakerRef: "user:U2",
      },
      factState: "planned",
      basisKind: "self_statement",
      dispositionOfOld: "changed",
      supportSets: [
        {
          setId: "set-a",
          evidenceKind: "multi_source",
          locators: [
            { sourceKey: s1.key, sourceVersion: 1, speakerRef: "user:U1" },
            { sourceKey: s2.key, sourceVersion: 1, speakerRef: "user:U2" },
          ],
          parents: [{ parentId: anchor.id, parentRev: 1 }],
        },
      ],
    },
  });
  assert.equal(date2.outcome, "applied");
  assert.equal(date2.rev, 2);

  const u2 = await memory.apply(write, {
    opId: "op-u2",
    action: "create",
    sourceSnapshot: snapshotOf(s3),
    proposal: {
      kind: "entity",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: { ref: "user:U2", label: "阿远" },
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("s3", s3)],
    },
  });
  assert.equal(u2.outcome, "applied");

  const edge = await memory.apply(write, {
    opId: "op-edge",
    action: "create",
    sourceSnapshot: snapshotOf(s3),
    proposal: {
      kind: "edge",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      factState: "planned",
      basisKind: "self_statement",
      edge: {
        fromId: u2.id,
        predicate: "plans_to_join",
        toId: anchor.id,
        weight: 0.8,
      },
      supportSets: [singleSourceSet("s3", s3)],
    },
  });
  assert.equal(edge.outcome, "applied");
  assert.equal(edge.kind, "edge");

  const listed = await memory.eligible(read, { ownerKeys: [OWNER] });
  assert.deepEqual(
    listed.map((item) => item.id).sort(),
    [anchor.id, location.id, date1.id, u2.id, edge.id].sort(),
  );
  const dateMeta = listed.find((item) => item.id === date1.id);
  assert.equal(dateMeta.rev, 2);
  assert.equal(dateMeta.supportSet.setId, "set-a");
  assert.deepEqual(dateMeta.parentRefs, [{ parentId: anchor.id, parentRev: 1 }]);
  assert.equal(
    dateMeta.sourceSnapshot.sources.find((entry) => entry.key === s1.key).version,
    1,
  );
  assert.equal(
    dateMeta.sourceSnapshot.sources.find((entry) => entry.key === s2.key).version,
    1,
  );
  assert.ok(!("value" in dateMeta), "eligible 只返回元数据，不返回正文");
  const edgeMeta = listed.find((item) => item.id === edge.id);
  assert.equal(edgeMeta.supportSet.setId, "s3");

  const dateRead = await memory.read(read, { id: date1.id });
  assert.equal(dateRead.rev, 2);
  assert.equal(dateRead.value.typedValue, "周日");

  // 过滤与隔离
  assert.deepEqual(await memory.eligible(read, { ownerKeys: ["user:U1"] }), []);
  assert.deepEqual(await memory.eligible(readAccess({ routeId: OTHER_ROUTE })), []);
  assert.deepEqual(
    await memory.eligible(readAccess({ personaId: OTHER_PERSONA })),
    [],
  );
  assert.equal(
    await memory.read(readAccess({ personaId: OTHER_PERSONA }), {
      id: location.id,
    }),
    null,
  );
  assert.deepEqual(
    await memory.eligible(readAccess({ allowedOwnerKeys: ["user:U1"] }), {
      ownerKeys: [OWNER],
    }),
    [],
  );
  await assert.rejects(
    () =>
      memory.apply(readAccess({ readOnly: true }), {
        opId: "op-denied",
        action: "create",
        sourceSnapshot: snapshotOf(s1),
        proposal: {
          kind: "claim",
          ownerKey: OWNER,
          audience: GROUP_AUDIENCE,
          value: claimValue("x", "y"),
          factState: "reported",
          basisKind: "self_statement",
          supportSets: [singleSourceSet("s1", s1)],
        },
      }),
    (error) => error instanceof MemoryStoreError && error.code === "ACCESS_DENIED",
  );

  // 修订正文/身份列不可就地改；head 只能每次 +1。
  assert.throws(
    () =>
      storage.main
        .prepare("UPDATE mem_revisions SET value_json = ? WHERE id = ? AND rev = 1")
        .run(JSON.stringify({ tampered: true }), date1.id),
    /MEM_REVISION_IMMUTABLE/,
  );
  assert.throws(
    () =>
      storage.main
        .prepare("UPDATE mem_objects SET head_rev = head_rev + 2 WHERE id = ?")
        .run(date1.id),
    /MEM_HEAD_REV_STEP/,
  );

  // 撤回 s2：当前日期不再可用；asOf 历史只剩旧计划版本（不会复活成当前）。
  const recall = await service.invalidate({
    operationId: "inv-s2",
    kind: "recall",
    sourceKeys: [s2.key],
    routeIds: [GROUP_ROUTE],
    metadata: {},
  });
  assert.equal(recall.ok, true);
  const afterRecall = await memory.eligible(read, { ownerKeys: [OWNER] });
  assert.ok(afterRecall.some((item) => item.id === location.id && item.rev === 1));
  assert.ok(!afterRecall.some((item) => item.id === date1.id));
  assert.ok(afterRecall.some((item) => item.id === edge.id));
  assert.equal(await memory.read(read, { id: date1.id }), null);
  const historic = await memory.eligible(read, {
    ownerKeys: [OWNER],
    asOf: NOW,
  });
  const historicDate = historic.find((item) => item.id === date1.id);
  assert.equal(historicDate.rev, 1);
  const historicRead = await memory.read(read, {
    id: date1.id,
    asOf: NOW,
  });
  assert.equal(historicRead.rev, 1);
  assert.equal(historicRead.value.typedValue, "周六");
  const recallAgain = await service.invalidate({
    operationId: "inv-s2",
    kind: "recall",
    sourceKeys: [s2.key],
    routeIds: [GROUP_ROUTE],
    metadata: {},
  });
  assert.equal(recallAgain.ok, true);
  assert.equal(recallAgain.value.seq, recall.value.seq);
});

test("V02：证据组备选、CAS 冲突、幂等重放、epoch 与不复活", async (t) => {
  const { storage, memory, service } = await createCase(t);
  const write = writeAccess();
  const read = readAccess();
  const sa = await observeSource(service, GROUP_ROUTE, "m-v02-a", GROUP_AUDIENCE);
  const sb = await observeSource(service, GROUP_ROUTE, "m-v02-b", GROUP_AUDIENCE);
  const sc = await observeSource(service, GROUP_ROUTE, "m-v02-c", GROUP_AUDIENCE);
  const xValue = {
    subjectRef: "ref:x",
    predicate: "note",
    typedValue: "first",
    speakerRef: "user:U1",
  };
  const yValue = {
    subjectRef: "ref:y",
    predicate: "note",
    typedValue: "second",
    speakerRef: "user:U1",
  };

  const x = await memory.apply(write, {
    opId: "op-x-1",
    action: "create",
    sourceSnapshot: snapshotOf(sa, sb),
    proposal: {
      kind: "claim",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: xValue,
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [
        {
          setId: "A",
          evidenceKind: "multi",
          locators: [
            { sourceKey: sa.key, sourceVersion: 1 },
            { sourceKey: sb.key, sourceVersion: 1 },
          ],
        },
      ],
    },
  });
  const y = await memory.apply(write, {
    opId: "op-y-1",
    action: "create",
    sourceSnapshot: snapshotOf(sb),
    proposal: {
      kind: "claim",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: yValue,
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("B", sb)],
    },
  });
  assert.equal(x.outcome, "applied");
  assert.equal(y.outcome, "applied");
  assert.deepEqual(
    (await memory.eligible(read, { ownerKeys: [OWNER] }))
      .map((item) => item.id)
      .sort(),
    [x.id, y.id].sort(),
  );

  const recall = await service.invalidate({
    operationId: "inv-v02-b",
    kind: "recall",
    sourceKeys: [sb.key],
    routeIds: [GROUP_ROUTE],
    metadata: {},
  });
  assert.equal(recall.ok, true);
  assert.deepEqual(await memory.eligible(read, { ownerKeys: [OWNER] }), []);
  assert.equal(await memory.read(read, { id: x.id }), null);
  assert.equal(await memory.read(read, { id: y.id }), null);

  // 给 X 另一个独立完整组 B={c}：通过新修订提交。
  const x2 = await memory.apply(write, {
    opId: "op-x-2",
    action: "revise",
    targetId: x.id,
    expectedRev: 1,
    sourceSnapshot: snapshotOf(sc),
    proposal: {
      value: xValue,
      factState: "reported",
      basisKind: "self_statement",
      dispositionOfOld: "changed",
      supportSets: [singleSourceSet("B", sc)],
    },
  });
  assert.equal(x2.outcome, "applied");
  assert.equal(x2.rev, 2);
  const afterB = await memory.eligible(read, { ownerKeys: [OWNER] });
  assert.deepEqual(afterB.map((item) => item.id), [x.id]);
  assert.equal(afterB[0].rev, 2);
  assert.equal(afterB[0].supportSet.setId, "B");
  assert.equal(await memory.read(read, { id: y.id }), null);

  const correctionBase = {
    action: "revise",
    targetId: x.id,
    expectedRev: 2,
    sourceSnapshot: snapshotOf(sc),
    proposal: {
      value: { ...xValue, typedValue: "corrected" },
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("C", sc)],
    },
  };
  const correction1 = { opId: "op-x-3a", ...correctionBase };
  const correction2 = {
    opId: "op-x-3b",
    ...correctionBase,
    proposal: {
      ...correctionBase.proposal,
      value: { ...xValue, typedValue: "second-writer" },
    },
  };
  const r1 = await memory.apply(write, correction1);
  assert.equal(r1.outcome, "applied");
  assert.equal(r1.rev, 3);
  const r2 = await memory.apply(write, correction2);
  assert.equal(r2.outcome, "stale");
  assert.equal(r2.reason, "VERSION_CONFLICT");
  assert.equal(r2.rev, 3);
  assert.equal(
    Number(
      storage.main
        .prepare("SELECT head_rev FROM mem_objects WHERE id = ?")
        .get(x.id).head_rev,
    ),
    3,
  );
  assert.equal(
    Number(
      storage.main
        .prepare("SELECT COUNT(*) AS n FROM mem_revisions WHERE id = ?")
        .get(x.id).n,
    ),
    3,
  );
  const current = await memory.read(read, { id: x.id });
  assert.equal(current.rev, 3);
  assert.equal(current.value.typedValue, "corrected");

  // 成功 op 重放 → duplicate，版本只增一次。
  const replay = await memory.apply(write, correction1);
  assert.equal(replay.outcome, "duplicate");
  assert.equal(replay.rev, 3);
  assert.deepEqual(replay.original, r1);
  assert.equal(
    Number(
      storage.main
        .prepare("SELECT head_rev FROM mem_objects WHERE id = ?")
        .get(x.id).head_rev,
    ),
    3,
  );
  // stale 结果也按原结果重放。
  const staleReplay = await memory.apply(write, correction2);
  assert.equal(staleReplay.outcome, "stale");
  assert.equal(staleReplay.reason, "VERSION_CONFLICT");
  // 同键异内容 → OP_CONFLICT。
  await assert.rejects(
    () =>
      memory.apply(write, {
        ...correction1,
        proposal: {
          ...correction1.proposal,
          value: { ...xValue, typedValue: "conflict" },
        },
      }),
    (error) => error instanceof MemoryStoreError && error.code === "OP_CONFLICT",
  );

  // epoch 不匹配 → held，不写对象；重放原结果；epoch 对齐后新 opId 才可写。
  const epochScope = "learning:group:G1";
  const zProposal = {
    kind: "claim",
    ownerKey: OWNER,
    audience: GROUP_AUDIENCE,
    value: {
      subjectRef: "ref:z",
      predicate: "note",
      typedValue: "z",
      speakerRef: "user:U1",
    },
    factState: "reported",
    basisKind: "self_statement",
    supportSets: [singleSourceSet("S", sc)],
  };
  const zReq = {
    opId: "op-z-1",
    action: "create",
    sourceSnapshot: snapshotOf(sc),
    expectedEpochs: [{ scopeKey: epochScope, epoch: 1 }],
    proposal: zProposal,
  };
  const beforeCount = Number(
    storage.main
      .prepare("SELECT COUNT(*) AS n FROM mem_objects WHERE owner_key = ?")
      .get(OWNER).n,
  );
  const held = await memory.apply(write, zReq);
  assert.equal(held.outcome, "held");
  assert.equal(held.reason, "EPOCH_MISMATCH");
  assert.equal(held.actualEpoch, 0);
  assert.equal(
    Number(
      storage.main
        .prepare("SELECT COUNT(*) AS n FROM mem_objects WHERE owner_key = ?")
        .get(OWNER).n,
    ),
    beforeCount,
  );
  storage.main
    .prepare(
      "INSERT INTO learning_epochs (scope_key, epoch, reason, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run(epochScope, 1, "test", NOW);
  const heldReplay = await memory.apply(write, zReq);
  assert.equal(heldReplay.outcome, "held");
  assert.equal(heldReplay.reason, "EPOCH_MISMATCH");
  const zApplied = await memory.apply(write, { ...zReq, opId: "op-z-2" });
  assert.equal(zApplied.outcome, "applied");
  assert.equal(zApplied.status, "confirmed");
});

test("V01 旧记忆迁移：旧键单向处置、可重放、快照锁定、年库不搬运", async (t) => {
  const { storage, service, memory } = await createCase(t);
  const db = storage.main;
  const read = readAccess();
  const legacySource = await observeSource(
    service,
    GROUP_ROUTE,
    "m-legacy-1",
    GROUP_AUDIENCE,
  );
  const insertLegacy = (id, text, { status = "candidate" } = {}) => {
    db.prepare(
      `INSERT INTO store_memories
        (key, id, text, type, importance, source, created_at, updated_at,
         last_accessed_at, status, version, audience_json)
       VALUES (?, ?, ?, 'fact', 6, 'auto', ?, ?, ?, ?, 1, ?)`,
    ).run(
      "legacy-scope",
      id,
      text,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      status,
      JSON.stringify(GROUP_AUDIENCE),
    );
  };
  insertLegacy("legacy-single", "小林周六去紫金山");
  insertLegacy("legacy-mixed", "阿远喜欢猫也喜欢狗");
  insertLegacy("legacy-blocked", "已删除旧内容", { status: "deleted" });
  const attach = await service.attachEvidence({
    memoryKey: "legacy-scope",
    memoryId: "legacy-single",
    sourceKeys: [legacySource.key],
  });
  assert.equal(attach.ok, true);
  assert.equal(attach.value.status, "confirmed");

  const oldBefore = db
    .prepare(
      "SELECT key, id, text, status, version, audience_json FROM store_memories ORDER BY key, id",
    )
    .all();
  const eventsBefore = readdirSync(path.join(storage.dataDir, "events"));
  const options = {
    personaId: PERSONA,
    ownerKey: OWNER,
    snapshotRef: "snap-v1",
    batchSize: 2,
    inspect: (record) => (record.id === "legacy-mixed" ? { mixed: true } : null),
  };

  const preview = await memory.previewLegacyMigration(options);
  assert.equal(preview.oldRows, 3);
  assert.equal(preview.alreadyMapped, 0);
  assert.equal(preview.imported, 1);
  assert.equal(preview.held, 1);
  assert.equal(preview.blocked, 1);
  assert.equal(preview.newObjects, 1);
  const previewById = new Map(preview.items.map((item) => [item.oldId, item]));
  assert.equal(previewById.get("legacy-single").disposition, "imported");
  assert.equal(previewById.get("legacy-mixed").reason, "mixed_item");
  assert.equal(previewById.get("legacy-blocked").reason, "legacy_deleted");
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM mem_objects").get().n),
    0,
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM mem_legacy_map").get().n),
    0,
  );

  const applied = await memory.applyLegacyMigration(options);
  assert.equal(applied.oldRows, 3);
  assert.equal(applied.imported, 1);
  assert.equal(applied.held, 1);
  assert.equal(applied.blocked, 1);
  assert.equal(applied.newObjects, 1);
  const appliedById = new Map(applied.items.map((item) => [item.oldId, item]));
  const single = appliedById.get("legacy-single");
  assert.equal(single.disposition, "imported");
  assert.equal(single.objectIds.length, 1);
  const newId = single.objectIds[0];

  const mapRows = db
    .prepare(
      "SELECT old_id, disposition, reason, persona_id, snapshot_ref FROM mem_legacy_map ORDER BY old_id",
    )
    .all();
  assert.equal(mapRows.length, 3);
  const mapById = new Map(mapRows.map((row) => [row.old_id, row]));
  assert.equal(mapById.get("legacy-single").disposition, "imported");
  assert.equal(mapById.get("legacy-single").persona_id, PERSONA);
  assert.equal(mapById.get("legacy-single").snapshot_ref, "snap-v1");
  assert.equal(mapById.get("legacy-mixed").disposition, "held");
  assert.equal(mapById.get("legacy-mixed").reason, "mixed_item");
  assert.equal(mapById.get("legacy-blocked").disposition, "blocked");
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM mem_legacy_targets").get().n),
    1,
  );

  // 旧 ID 回查与人格隔离。
  const resolved = await memory.resolveLegacyId(read, {
    oldScope: "legacy-scope",
    oldId: "legacy-single",
  });
  assert.equal(resolved.disposition, "imported");
  assert.equal(resolved.personaId, PERSONA);
  assert.equal(resolved.snapshotRef, "snap-v1");
  assert.deepEqual(resolved.targetIds, [newId]);
  assert.equal(
    await memory.resolveLegacyId(
      readAccess({ personaId: OTHER_PERSONA }),
      { oldScope: "legacy-scope", oldId: "legacy-single" },
    ),
    null,
  );
  const heldMap = await memory.resolveLegacyId(read, {
    oldScope: "legacy-scope",
    oldId: "legacy-mixed",
  });
  assert.equal(heldMap.disposition, "held");
  assert.equal(heldMap.reason, "mixed_item");
  assert.deepEqual(heldMap.targetIds, []);
  const blockedMap = await memory.resolveLegacyId(read, {
    oldScope: "legacy-scope",
    oldId: "legacy-blocked",
  });
  assert.equal(blockedMap.disposition, "blocked");
  assert.deepEqual(blockedMap.targetIds, []);

  // 新对象可读，保留旧文/证据与范围；来源只读治理元数据。
  const object = await memory.read(read, { id: newId });
  assert.equal(object.value.typedValue.text, "小林周六去紫金山");
  assert.equal(object.value.predicate, "legacy_memory");
  assert.equal(object.value.legacy.source, "store_memories");
  assert.equal(object.factState, "reported");
  assert.equal(object.importance, 6);
  assert.equal(object.supportSet.setId, "legacy-1");
  assert.equal(object.supportSet.locators[0].sourceKey, legacySource.key);
  assert.equal(object.supportSet.locators[0].sourceVersion, 1);
  assert.equal(
    object.sourceSnapshot.sources.find((entry) => entry.key === legacySource.key)
      .version,
    1,
  );
  const revisionRow = db
    .prepare(
      "SELECT basis_kind, fact_state, importance, learned_at FROM mem_revisions WHERE id = ? AND rev = 1",
    )
    .get(newId);
  assert.equal(revisionRow.basis_kind, "legacy_unknown");
  assert.equal(revisionRow.fact_state, "reported");
  assert.equal(Number(revisionRow.importance), 6);
  assert.equal(Number(revisionRow.learned_at), Date.parse("2026-01-01T00:00:00.000Z"));

  // 旧 ID 可重放：重跑不新增对象，只累计 alreadyMapped。
  const again = await memory.applyLegacyMigration(options);
  assert.equal(again.alreadyMapped, 3);
  assert.equal(again.imported, 0);
  assert.equal(again.held, 0);
  assert.equal(again.blocked, 0);
  assert.equal(again.newObjects, 0);
  assert.deepEqual(again.items, []);
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM mem_objects").get().n),
    1,
  );
  assert.equal(
    Number(db.prepare("SELECT COUNT(*) AS n FROM mem_legacy_map").get().n),
    3,
  );

  // 换快照需重新核对；preview 只报告，apply 拒绝。
  const previewConflict = await memory.previewLegacyMigration({
    ...options,
    snapshotRef: "snap-v2",
  });
  assert.equal(previewConflict.snapshotConflict, true);
  assert.equal(previewConflict.snapshotRef, "snap-v1");
  await assert.rejects(
    () => memory.applyLegacyMigration({ ...options, snapshotRef: "snap-v2" }),
    (error) =>
      error instanceof MemoryStoreError &&
      error.code === "MIGRATION_SNAPSHOT_CHANGED",
  );

  // 旧表与年库未被搬运或改写。
  assert.deepEqual(
    db
      .prepare(
        "SELECT key, id, text, status, version, audience_json FROM store_memories ORDER BY key, id",
      )
      .all(),
    oldBefore,
  );
  assert.deepEqual(
    readdirSync(path.join(storage.dataDir, "events")),
    eventsBefore,
  );
});

test("旧 Store 在 017 后保持兼容读/写", async (t) => {
  const dir = makeTempDir("clotho01-store-");
  const store = new Store(dir);
  t.after(async () => {
    try {
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  await store.init();
  await store.remember("legacy-smoke", "旧接口仍可用", {
    type: "preference",
    importance: 7,
    source: "manual",
    now: new Date(NOW).toISOString(),
    audience: GROUP_AUDIENCE,
  });
  const list = await store.memories("legacy-smoke");
  assert.equal(list.length, 1);
  assert.equal(list[0].text, "旧接口仍可用");
  assert.equal(list[0].importance, 7);
});

test("项级失效投影幂等、冲突与历史/当前规则", async (t) => {
  const { memory, service } = await createCase(t);
  const write = writeAccess();
  const read = readAccess();
  const s = await observeSource(service, GROUP_ROUTE, "m-mark-1", GROUP_AUDIENCE);
  const item = await createClaim(memory, write, {
    opId: "op-mark-item",
    source: s,
    value: claimValue("note", "会被失效"),
  });
  const applied = await memory.markInvalidation(write, {
    operationId: "mark-1",
    objectId: item.id,
    throughRev: 1,
    mode: "invalidate_current",
    reason: "改期",
  });
  assert.equal(applied.outcome, "applied");
  assert.equal(await memory.read(read, { id: item.id }), null);
  const historical = await memory.read(read, { id: item.id, asOf: NOW });
  assert.equal(historical.rev, 1);
  const duplicate = await memory.markInvalidation(write, {
    operationId: "mark-1",
    objectId: item.id,
    throughRev: 1,
    mode: "invalidate_current",
    reason: "重放",
  });
  assert.equal(duplicate.outcome, "duplicate");
  await assert.rejects(
    () =>
      memory.markInvalidation(write, {
        operationId: "mark-1",
        objectId: item.id,
        throughRev: 1,
        mode: "wrong",
      }),
    (error) => error instanceof MemoryStoreError && error.code === "OP_CONFLICT",
  );
  const wrong = await memory.markInvalidation(write, {
    operationId: "mark-2",
    objectId: item.id,
    throughRev: 1,
    mode: "wrong",
    reason: "纠错",
  });
  assert.equal(wrong.outcome, "applied");
  assert.equal(await memory.read(read, { id: item.id, asOf: NOW }), null);
  await assert.rejects(
    () =>
      memory.markInvalidation(readAccess({ readOnly: true }), {
        operationId: "mark-3",
        objectId: item.id,
        throughRev: 1,
        mode: "invalidate_current",
      }),
    (error) => error instanceof MemoryStoreError && error.code === "ACCESS_DENIED",
  );
});

test("容量上限：保护项不淘汰，满额 hold，淘汰项失去资格", async (t) => {
  const { memory, service, storage } = await createCase(t);
  const write = writeAccess();
  const read = readAccess();
  const s = await observeSource(service, GROUP_ROUTE, "m-cap-1", GROUP_AUDIENCE);
  const make = (opId, typedValue, extra = {}) =>
    memory.apply(write, {
      opId,
      action: "create",
      sourceSnapshot: snapshotOf(s),
      maxPerScope: extra.maxPerScope,
      proposal: {
        kind: "claim",
        ownerKey: OWNER,
        audience: GROUP_AUDIENCE,
        value: claimValue("note", typedValue),
        factState: "reported",
        basisKind: "self_statement",
        supportSets: [singleSourceSet("S1", s)],
        importance: extra.importance ?? 5,
        protected: extra.protected === true,
        protectionReason: extra.protectionReason,
      },
    });

  const p1 = await make("op-cap-1", "protected", {
    maxPerScope: 1,
    protected: true,
    protectionReason: "用户明确订正",
  });
  assert.equal(p1.outcome, "applied");
  const p2 = await make("op-cap-2", "overflow", { maxPerScope: 1 });
  assert.equal(p2.outcome, "held");
  assert.equal(p2.reason, "CAPACITY_FULL");
  assert.equal(
    Number(
      storage.main
        .prepare("SELECT COUNT(*) AS n FROM mem_objects WHERE owner_key = ?")
        .get(OWNER).n,
    ),
    1,
  );
  const p3 = await make("op-cap-3", "low", { maxPerScope: 2, importance: 3 });
  assert.equal(p3.outcome, "applied");
  const p4 = await make("op-cap-4", "new", { maxPerScope: 2, importance: 8 });
  assert.equal(p4.outcome, "applied");

  const p3Row = storage.main
    .prepare("SELECT disposition, status FROM mem_revisions WHERE id = ? AND rev = 1")
    .get(p3.id);
  assert.equal(p3Row.disposition, "capacity_evicted");
  assert.equal(p3Row.status, "blocked");
  assert.equal(await memory.read(read, { id: p3.id }), null);
  const ids = (await memory.eligible(read, { ownerKeys: [OWNER] }))
    .map((item) => item.id)
    .sort();
  assert.deepEqual(ids, [p1.id, p4.id].sort());
});

test("父子派生：父失效使子不可用，派生成环被拒绝", async (t) => {
  const { memory, service } = await createCase(t);
  const write = writeAccess();
  const read = readAccess();
  const sp = await observeSource(service, GROUP_ROUTE, "m-parent-1", GROUP_AUDIENCE);
  const sc = await observeSource(service, GROUP_ROUTE, "m-child-1", GROUP_AUDIENCE);
  const parent = await memory.apply(write, {
    opId: "op-parent",
    action: "create",
    sourceSnapshot: snapshotOf(sp),
    proposal: {
      kind: "anchor",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: { label: "父" },
      factState: "reported",
      basisKind: "self_statement",
      supportSets: [singleSourceSet("P", sp)],
    },
  });
  assert.equal(parent.outcome, "applied");
  const child = await memory.apply(write, {
    opId: "op-child",
    action: "create",
    sourceSnapshot: snapshotOf(sc),
    proposal: {
      kind: "claim",
      ownerKey: OWNER,
      audience: GROUP_AUDIENCE,
      value: claimValue("derivedFrom", "父"),
      factState: "reported",
      basisKind: "reported_by_other",
      supportSets: [
        {
          setId: "C",
          evidenceKind: "derived",
          locators: [
            { sourceKey: sc.key, sourceVersion: sc.version, speakerRef: "user:U2" },
          ],
          parents: [{ parentId: parent.id, parentRev: 1 }],
        },
      ],
    },
  });
  assert.equal(child.outcome, "applied");
  const before = await memory.read(read, { id: child.id });
  assert.deepEqual(before.parentRefs, [{ parentId: parent.id, parentRev: 1 }]);

  // 成环：父的新修订依赖子。
  await assert.rejects(
    () =>
      memory.apply(write, {
        opId: "op-parent-cycle",
        action: "revise",
        targetId: parent.id,
        expectedRev: 1,
        sourceSnapshot: snapshotOf(sp, sc),
        proposal: {
          value: { label: "父2" },
          factState: "reported",
          basisKind: "self_statement",
          supportSets: [
            {
              setId: "P2",
              evidenceKind: "derived",
              locators: [
                { sourceKey: sp.key, sourceVersion: sp.version },
                { sourceKey: sc.key, sourceVersion: sc.version },
              ],
              parents: [{ parentId: child.id, parentRev: 1 }],
            },
          ],
        },
      }),
    (error) =>
      error instanceof MemoryStoreError && error.code === "INVALID_PARENT",
  );

  // 撤回父来源：父失效连带子失效（子的自身来源仍 active）。
  const recall = await service.invalidate({
    operationId: "inv-parent",
    kind: "recall",
    sourceKeys: [sp.key],
    routeIds: [GROUP_ROUTE],
    metadata: {},
  });
  assert.equal(recall.ok, true);
  assert.equal(await memory.read(read, { id: parent.id }), null);
  assert.equal(await memory.read(read, { id: child.id }), null);
  assert.deepEqual(await memory.eligible(read, { ownerKeys: [OWNER] }), []);
});
