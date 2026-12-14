// Clotho 12-Cutover 定向测试：只使用 T12 临时根与合成文件，不启动服务、
// 不读取真实 data/、NapCat、凭据或账号信息，不连接网络。
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { applyRestoreGovernance } from "../src/hub/restore-governance.js";
import {
  readRestoreMarker,
  restoreGateFacts,
  writeRestoreMarker,
} from "../src/hub/restore-state.js";
import { loadRuntimeGate } from "../src/hub/runtime-policy.js";
import { readPointerSync } from "../src/cutover/control-plane.js";
import { readCutoverStateSync } from "../src/cutover/cutover-state.js";
import { CutoverService } from "../src/cutover/service.js";
import {
  createCutoverRoutes,
  CutoverRouteError,
  routeCutoverApi,
} from "../src/server/cutover-routes.js";
import {
  createBackup,
  resolveBackupIncludes,
  restoreBackup,
  validateBackup,
} from "../src/storage/backup.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/runs/clotho-development-v1.0/T12/tmp/clotho-12-cutover-tests",
);
const NOW = Date.parse("2026-12-14T12:00:00Z");
const MAINTENANCE = Object.freeze({
  confirmed: true,
  writersStopped: true,
  writerFence: "t12-test-writer-fence",
});
const MIGRATION = Object.freeze({ imported: 2, held: 0, blocked: 0 });

let caseSeq = 0;

async function caseRoot(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

function journalText(entries) {
  return entries
    .map(
      ({ seq, operationId }) =>
        `${JSON.stringify({
          seq,
          operationId,
          kind: "revoke",
          sourceKeys: [],
          routeIds: [],
          metadata: { reason: "synthetic-t12" },
          createdAt: NOW + seq,
        })}\n`,
    )
    .join("");
}

async function writeJournal(file, entries) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, journalText(entries), { encoding: "utf8", mode: 0o600 });
}

function chainEntries(count, { gap = false, duplicate = false } = {}) {
  const entries = [];
  for (let index = 1; index <= count; index += 1) {
    entries.push({
      seq: gap && index > 1 ? index + 1 : index,
      operationId: duplicate && index > 1 ? "op-1" : `op-${index}`,
    });
  }
  return entries;
}

async function seedAuthorityRoot(
  root,
  {
    revocations = 1,
    writeJournalFile = true,
    memory = true,
    projectionState = "completed",
    journalEntries = null,
  } = {},
) {
  await mkdir(root, { recursive: true });
  const storage = new SqliteStorage(root);
  await storage.init();
  try {
    const insertRevocation = storage.main.prepare(
      `INSERT INTO revocations
         (operation_id, kind, journal_seq, source_keys_json, route_ids_json,
          affected_route_ids_json, affected_artifact_ids_json, metadata_json,
          projection_state, created_at, completed_at)
       VALUES (?, 'revoke', ?, '[]', '[]', '[]', '[]', ?, ?, ?, ?)`,
    );
    for (let index = 1; index <= revocations; index += 1) {
      insertRevocation.run(
        `op-${index}`,
        index,
        '{"reason":"synthetic-t12"}',
        projectionState,
        NOW + index,
        projectionState === "completed" ? NOW + index : null,
      );
    }
    if (memory) {
      storage.main
        .prepare(
          `INSERT INTO mem_objects
             (id, persona_id, kind, owner_key, scope_key, audience_json,
              head_rev, protected, protection_reason, created_at, updated_at)
           VALUES ('mem-1', 'xi', 'claim', 'owner-1', 'scope-1', ?, 1, 0, NULL, ?, ?)`,
        )
        .run('{"kind":"private"}', NOW, NOW);
      storage.main
        .prepare(
          `INSERT INTO mem_revisions
             (id, rev, value_json, fact_state, basis_kind, importance,
              learned_at, disposition, status, created_at)
           VALUES ('mem-1', 1, ?, 'reported', 'self_statement', 7, ?, 'active', 'confirmed', ?)`,
        )
        .run('{"value":"synthetic-secret-never-surface"}', NOW, NOW);
      storage.main
        .prepare(
          `INSERT INTO mem_support_sets
             (id, rev, set_id, artifact_id, audience_json, evidence_kind,
              locators_json, created_at)
           VALUES ('mem-1', 1, 'set-1', 'artifact-1', ?, 'typed', '[]', ?)`,
        )
        .run('{"kind":"private"}', NOW);
    }
  } finally {
    await storage.close();
  }
  if (writeJournalFile) {
    const entries = journalEntries ?? chainEntries(revocations);
    await writeJournal(path.join(root, "data", "revocations.jsonl"), entries);
  }
  return root;
}

async function makeBackup(root, destination, { includeJournal = true } = {}) {
  const storage = new SqliteStorage(root);
  await storage.init();
  try {
    let includePaths = resolveBackupIncludes(root);
    if (!includeJournal) {
      includePaths = includePaths.filter(
        (relative) => relative !== "data/revocations.jsonl",
      );
    }
    return await createBackup(storage, { destination, root, includePaths });
  } finally {
    await storage.close();
  }
}

function makeFakeResponse() {
  return {
    status: null,
    body: null,
    writableEnded: false,
    writeHead(status) {
      this.status = status;
    },
    end(text) {
      this.body = text ? JSON.parse(text) : null;
      this.writableEnded = true;
    },
  };
}

test("备份清单记录新权威类别与撤权水位；恢复拒绝缺段/旧日志/重复 operationId，完成后仍默认禁发", async (t) => {
  const base = await caseRoot("backup-restore-authority");
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const root = await seedAuthorityRoot(path.join(base, "active"), {
    revocations: 2,
  });
  const backupDir = path.join(base, "backup");
  const created = await makeBackup(root, backupDir);
  assert.equal(created.ok, true, created.message);
  const validated = await validateBackup(backupDir);
  assert.equal(validated.ok, true, validated.message);
  const manifest = validated.value.manifest;
  assert.equal(manifest.version, 2);
  assert.equal(
    manifest.authority.storageVersion,
    "legacy",
    "尚未切换的根仍标记 legacy 活动权威，但新表和撤权水位必须进入清单",
  );
  assert.equal(
    manifest.authority.governance.watermark.journalLastSeq,
    2,
    "备份必须记录独立撤权日志水位",
  );
  assert.equal(manifest.authority.governance.journal.included, true);
  assert.ok(
    typeof manifest.authority.governance.journal.checksum === "string" &&
      manifest.authority.governance.journal.checksum.length > 0,
  );
  assert.ok(
    manifest.authority.dataClasses.some(
      (entry) => entry.id === "memory" && entry.present === true,
    ),
  );
  assert.ok(
    manifest.entries.some((entry) => entry.path === "data/revocations.jsonl"),
  );
  const backupText = await readFile(
    path.join(backupDir, "manifest.json"),
    "utf8",
  );
  assert.equal(
    backupText.includes("synthetic-secret-never-surface"),
    false,
    "备份清单不得包含正文",
  );

  const restoreNoJournal = await restoreBackup({
    backupDir,
    targetRoot: path.join(base, "restore-no-journal"),
  });
  assert.equal(restoreNoJournal.ok, false);
  assert.equal(restoreNoJournal.code, "GOVERNANCE_LOG_REQUIRED");
  assert.equal(
    existsSync(path.join(base, "restore-no-journal")),
    false,
    "治理计划失败时不得创建恢复目标",
  );

  const missingJournal = path.join(base, "missing.jsonl");
  const restoreMissing = await restoreBackup({
    backupDir,
    targetRoot: path.join(base, "restore-missing-journal"),
    revocationsPath: missingJournal,
  });
  assert.equal(restoreMissing.ok, false);
  assert.equal(restoreMissing.code, "REVOCATIONS_MISSING");

  const staleJournal = path.join(base, "stale.jsonl");
  await writeJournal(staleJournal, chainEntries(1));
  const restoreStale = await restoreBackup({
    backupDir,
    targetRoot: path.join(base, "restore-stale-journal"),
    revocationsPath: staleJournal,
  });
  assert.equal(restoreStale.ok, false);
  assert.equal(restoreStale.code, "REVOCATIONS_STALE");

  const gapJournal = path.join(base, "gap.jsonl");
  await writeJournal(
    gapJournal,
    chainEntries(2, { gap: true }),
  );
  const restoreGap = await restoreBackup({
    backupDir,
    targetRoot: path.join(base, "restore-gap-journal"),
    revocationsPath: gapJournal,
  });
  assert.equal(restoreGap.ok, false);
  assert.equal(restoreGap.code, "REVOCATIONS_INVALID");

  const duplicateJournal = path.join(base, "duplicate.jsonl");
  await writeJournal(
    duplicateJournal,
    chainEntries(2, { duplicate: true }),
  );
  const restoreDuplicate = await restoreBackup({
    backupDir,
    targetRoot: path.join(base, "restore-duplicate-journal"),
    revocationsPath: duplicateJournal,
  });
  assert.equal(restoreDuplicate.ok, false);
  assert.equal(restoreDuplicate.code, "REVOCATIONS_INVALID");

  const validJournal = path.join(base, "valid.jsonl");
  await writeJournal(validJournal, chainEntries(2));
  const target = path.join(base, "restore-ok");
  const restored = await restoreBackup({
    backupDir,
    targetRoot: target,
    revocationsPath: validJournal,
  });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(restored.value.governance.status, "pending");
  assert.equal(restored.value.governance.backupWatermark, 2);
  const pendingMarker = await readRestoreMarker(target);
  assert.equal(pendingMarker.version, 2);
  assert.equal(pendingMarker.outboundDisabled, true);
  assert.equal(pendingMarker.governance.status, "pending");
  assert.equal(restoreGateFacts(pendingMarker).governanceComplete, false);
  const pendingGate = await loadRuntimeGate(target);
  pendingGate.setReady(true);
  assert.equal(
    pendingGate.isBusinessReadEnabled(),
    false,
    "治理未完成时普通读必须关闭",
  );
  assert.equal(
    pendingGate.isOutboundEnabled({ policy: { paused: false } }),
    false,
    "治理未完成时外发必须关闭",
  );

  const governed = await applyRestoreGovernance({
    targetRoot: target,
    revocationsPath: validJournal,
    now: () => NOW + 10,
    logger: { error() {} },
  });
  assert.equal(governed.ok, true, governed.message);
  assert.equal(governed.value.lastSeq, 2);
  const doneMarker = await readRestoreMarker(target);
  assert.equal(doneMarker.governance.status, "complete");
  assert.equal(doneMarker.outboundDisabled, true);
  const doneGate = await loadRuntimeGate(target);
  doneGate.setReady(true);
  assert.equal(doneGate.isBusinessReadEnabled(), true);
  assert.equal(
    doneGate.isOutboundEnabled({ policy: { paused: false } }),
    false,
    "治理完成后仍必须默认禁发",
  );
});

test("旧格式兼容：无撤权日志的 legacy 备份仍可用 v1 标记恢复；有日志却未入清单则拒绝", async (t) => {
  const base = await caseRoot("backup-legacy-and-include");
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const legacyRoot = await seedAuthorityRoot(path.join(base, "legacy"), {
    revocations: 0,
    writeJournalFile: false,
    memory: false,
  });
  const legacyBackup = path.join(base, "legacy-backup");
  const createdLegacy = await makeBackup(legacyRoot, legacyBackup);
  assert.equal(createdLegacy.ok, true, createdLegacy.message);
  const validatedLegacy = await validateBackup(legacyBackup);
  assert.equal(validatedLegacy.ok, true, validatedLegacy.message);
  assert.equal(validatedLegacy.value.manifest.authority.storageVersion, "legacy");
  const restoredLegacy = await restoreBackup({
    backupDir: legacyBackup,
    targetRoot: path.join(base, "legacy-restore"),
  });
  assert.equal(restoredLegacy.ok, true, restoredLegacy.message);
  const legacyMarker = await readRestoreMarker(path.join(base, "legacy-restore"));
  assert.equal(legacyMarker.version, 1);
  assert.equal(legacyMarker.outboundDisabled, true);

  const journalRoot = await seedAuthorityRoot(path.join(base, "with-journal"), {
    revocations: 1,
  });
  const missingInclude = await makeBackup(
    journalRoot,
    path.join(base, "backup-without-journal"),
    { includeJournal: false },
  );
  assert.equal(missingInclude.ok, false);
  assert.equal(
    missingInclude.code,
    "INVALID_MANIFEST",
    "独立撤权日志存在时未列入备份清单必须拒绝",
  );
});

test("切换：维护/迁移/CAS/治理失败保留旧活动根；成功后双写禁止且状态提供条目版本与依据", async (t) => {
  const base = await caseRoot("cutover-success-and-failures");
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const source = await seedAuthorityRoot(path.join(base, "source"), {
    revocations: 1,
  });
  const target = await seedAuthorityRoot(path.join(base, "target"), {
    revocations: 1,
  });
  const staleTarget = await seedAuthorityRoot(path.join(base, "stale-target"), {
    revocations: 2,
    journalEntries: chainEntries(1),
  });
  const pendingTarget = await seedAuthorityRoot(
    path.join(base, "pending-target"),
    { revocations: 1, projectionState: "pending" },
  );
  const controlDir = path.join(base, "control");
  const service = new CutoverService({
    root: source,
    controlDir,
    now: () => NOW,
  });

  const noMaintenance = await service.cutover({
    targetRoot: target,
    expectedRevision: 0,
    operationId: "cut-no-maintenance",
    maintenance: { confirmed: true },
    migration: MIGRATION,
  });
  assert.equal(noMaintenance.ok, false);
  assert.equal(noMaintenance.code, "MAINTENANCE_REQUIRED");

  const noMigration = await service.cutover({
    targetRoot: target,
    expectedRevision: 0,
    operationId: "cut-no-migration",
    maintenance: MAINTENANCE,
    migration: null,
  });
  assert.equal(noMigration.ok, false);
  assert.equal(noMigration.code, "MIGRATION_REQUIRED");

  const wrongRevision = await service.cutover({
    targetRoot: target,
    expectedRevision: 5,
    operationId: "cut-wrong-revision",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(wrongRevision.ok, false);
  assert.equal(wrongRevision.code, "CUTOVER_CONFLICT");

  const staleGovernance = await service.cutover({
    targetRoot: staleTarget,
    expectedRevision: 0,
    operationId: "cut-stale-governance",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(staleGovernance.ok, false);
  assert.equal(staleGovernance.code, "CUTOVER_GOVERNANCE_STALE");

  const pendingGovernance = await service.cutover({
    targetRoot: pendingTarget,
    expectedRevision: 0,
    operationId: "cut-pending-governance",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(pendingGovernance.ok, false);
  assert.equal(pendingGovernance.code, "CUTOVER_GOVERNANCE_PENDING");

  let pointer = readPointerSync(controlDir);
  assert.equal(pointer.ok, true, pointer.message);
  assert.equal(pointer.value.exists, false, "失败切换不得写入活动根指针");
  assert.equal(
    existsSync(path.join(source, "data", "cutover-state.json")),
    false,
  );

  const cut = await service.cutover({
    targetRoot: target,
    expectedRevision: 0,
    operationId: "cut-1",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(cut.ok, true, cut.message);
  assert.equal(cut.value.revision, 1);
  assert.equal(cut.value.storageVersion, "memory-v1");
  assert.equal(cut.value.singleWriter, true);
  assert.equal(cut.value.dualWriteAllowed, false);
  pointer = readPointerSync(controlDir);
  assert.equal(pointer.ok, true, pointer.message);
  assert.equal(pointer.value.exists, true);
  assert.equal(pointer.value.pointer.revision, 1);
  assert.equal(pointer.value.pointer.activeRoot, path.resolve(target));
  assert.equal(pointer.value.pointer.previousRoot, path.resolve(source));
  assert.equal(
    existsSync(path.join(source, "data", "cutover-state.json")),
    false,
    "旧根不得被改写为新权威",
  );
  const targetState = readCutoverStateSync(target);
  assert.equal(targetState.ok, true, targetState.message);
  assert.equal(targetState.value.state.status, "active");
  assert.equal(targetState.value.state.oldPaths.legacyWrites, false);

  const idempotent = await service.cutover({
    targetRoot: target,
    expectedRevision: 0,
    operationId: "cut-1",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(idempotent.ok, true, idempotent.message);
  assert.equal(idempotent.value.idempotent, true);
  assert.equal(idempotent.value.revision, 1);

  const conflict = await service.cutover({
    targetRoot: target,
    expectedRevision: 1,
    operationId: "cut-1",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "CUTOVER_OPERATION_CONFLICT");

  const snapshotResult = await service.status();
  assert.equal(snapshotResult.ok, true, snapshotResult.message);
  const snapshot = snapshotResult.value;
  assert.equal(snapshot.control.revision, 1);
  assert.equal(snapshot.control.cutoverId, cut.value.cutoverId);
  assert.equal(snapshot.storage.storageVersion, "memory-v1");
  assert.equal(snapshot.storage.singleWriter, true);
  assert.equal(snapshot.storage.dualWriteAllowed, false);
  assert.equal(snapshot.storage.legacyWritePolicy.allowed, false);
  const item = snapshot.items.entries.find((entry) => entry.id === "mem-1");
  assert.ok(item, "管理快照必须返回条目版本");
  assert.equal(item.version, 1);
  assert.equal(item.basis.revision, 1);
  assert.equal(item.basis.basisKind, "self_statement");
  assert.equal(item.basis.supportSets, 1);
  assert.equal(
    JSON.stringify(snapshot).includes("synthetic-secret-never-surface"),
    false,
    "管理快照不得暴露记忆正文",
  );
  const migrationTask = snapshot.tasks.find(
    (task) => task.id === "memory-migration",
  );
  assert.ok(migrationTask, "管理快照必须返回迁移任务");
  const governanceTask = snapshot.tasks.find(
    (task) => task.id === "governance-revocations",
  );
  assert.equal(governanceTask.status, "complete");
  const restoreHttp = snapshot.features.find(
    (feature) => feature.id === "restore-http",
  );
  assert.equal(restoreHttp.enabled, false);
  const legacyWrite = snapshot.features.find(
    (feature) => feature.id === "legacy-write",
  );
  assert.equal(legacyWrite.enabled, false);
  assert.equal(snapshot.signals.outboundAllowed, false);

  const cutoverBackupDir = path.join(base, "backup-after-cutover");
  const cutoverBackup = await makeBackup(target, cutoverBackupDir);
  assert.equal(cutoverBackup.ok, true, cutoverBackup.message);
  const cutoverValidated = await validateBackup(cutoverBackupDir);
  assert.equal(cutoverValidated.ok, true, cutoverValidated.message);
  assert.equal(
    cutoverValidated.value.manifest.authority.storageVersion,
    "memory-v1",
  );
  assert.equal(
    cutoverValidated.value.manifest.authority.cutover.cutoverId,
    cut.value.cutoverId,
  );
  assert.equal(
    cutoverValidated.value.manifest.authority.governance.watermark.journalLastSeq,
    1,
  );
});

test("回滚：活动根发生写入时拒绝并保留新根；无写入时回滚旧根；未知/缺省降级", async (t) => {
  const base = await caseRoot("rollback");
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const source = await seedAuthorityRoot(path.join(base, "source"), {
    revocations: 1,
  });
  const target = await seedAuthorityRoot(path.join(base, "target"), {
    revocations: 1,
  });
  const controlDir = path.join(base, "control");
  const service = new CutoverService({
    root: source,
    controlDir,
    now: () => NOW,
  });
  const cut = await service.cutover({
    targetRoot: target,
    expectedRevision: 0,
    operationId: "cut-rb",
    maintenance: MAINTENANCE,
    migration: MIGRATION,
  });
  assert.equal(cut.ok, true, cut.message);

  const dirtyStorage = new SqliteStorage(target);
  await dirtyStorage.init();
  try {
    dirtyStorage.main
      .prepare(
        `INSERT INTO mem_objects
           (id, persona_id, kind, owner_key, scope_key, audience_json,
            head_rev, protected, protection_reason, created_at, updated_at)
         VALUES ('mem-dirty', 'xi', 'claim', 'owner-1', 'scope-1', '{}', 0, 0, NULL, ?, ?)`,
      )
      .run(NOW, NOW);
  } finally {
    await dirtyStorage.close();
  }
  const dirtyRollback = await service.rollback({
    expectedRevision: 1,
    operationId: "rb-1",
    maintenance: MAINTENANCE,
    confirmOldRootGoverned: true,
  });
  assert.equal(dirtyRollback.ok, false);
  assert.equal(dirtyRollback.code, "CUTOVER_ROLLBACK_DIRTY");
  let pointer = readPointerSync(controlDir);
  assert.equal(pointer.ok, true, pointer.message);
  assert.equal(pointer.value.pointer.activeRoot, path.resolve(target));
  assert.equal(pointer.value.pointer.revision, 1);

  const cleanup = new SqliteStorage(target);
  await cleanup.init();
  try {
    cleanup.main.prepare("DELETE FROM mem_objects WHERE id = 'mem-dirty'").run();
  } finally {
    await cleanup.close();
  }
  const rolledBack = await service.rollback({
    expectedRevision: 1,
    operationId: "rb-1",
    maintenance: MAINTENANCE,
    confirmOldRootGoverned: true,
  });
  assert.equal(rolledBack.ok, true, rolledBack.message);
  assert.equal(rolledBack.value.rolledBack, true);
  assert.equal(rolledBack.value.revision, 2);
  pointer = readPointerSync(controlDir);
  assert.equal(pointer.ok, true, pointer.message);
  assert.equal(pointer.value.pointer.activeRoot, path.resolve(source));
  assert.equal(pointer.value.pointer.previousRoot, null);
  const rolledState = readCutoverStateSync(target);
  assert.equal(rolledState.ok, true, rolledState.message);
  assert.equal(rolledState.value.state.status, "rolled-back");

  const missingRoot = path.join(base, "missing-root");
  await mkdir(missingRoot, { recursive: true });
  await writeRestoreMarker(missingRoot, {
    version: 2,
    outboundDisabled: true,
    restoredAt: new Date(NOW).toISOString(),
    governance: {
      status: "pending",
      journalPath: null,
      lastSeq: 0,
      appliedAt: null,
      error: "REVOCATIONS_MISSING",
    },
  });
  const degradedService = new CutoverService({
    root: missingRoot,
    controlDir: path.join(base, "control-missing"),
    now: () => NOW,
  });
  const degraded = await degradedService.status();
  assert.equal(degraded.ok, true, degraded.message);
  assert.equal(degraded.value.storage.storageVersion, "legacy");
  assert.equal(degraded.value.signals.databaseReadable, false);
  assert.ok(
    degraded.value.degraded.some(
      (entry) => entry.code === "ACTIVE_DATABASE_MISSING",
    ),
    "主库缺失必须显式降级",
  );
  assert.equal(degraded.value.restore.gate.readsAllowed, false);
  assert.equal(degraded.value.restore.gate.outboundAllowed, false);
});

test("恢复入口：只写新目标、校验独立日志、重复 operationId 幂等且不切换活动根", async (t) => {
  const base = await caseRoot("service-restore");
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const source = await seedAuthorityRoot(path.join(base, "source"), {
    revocations: 2,
  });
  const backupDir = path.join(base, "backup");
  const created = await makeBackup(source, backupDir);
  assert.equal(created.ok, true, created.message);

  const activeRoot = await seedAuthorityRoot(path.join(base, "active"), {
    revocations: 1,
  });
  const controlDir = path.join(base, "control");
  const service = new CutoverService({
    root: activeRoot,
    controlDir,
    now: () => NOW,
  });
  const staleJournal = path.join(base, "stale.jsonl");
  await writeJournal(staleJournal, chainEntries(1));
  const missingJournal = path.join(base, "missing.jsonl");
  const validJournal = path.join(base, "valid.jsonl");
  await writeJournal(validJournal, chainEntries(2));

  const staleResult = await service.restoreToNewTarget({
    backupDir,
    targetRoot: path.join(base, "restore-stale"),
    revocationsPath: staleJournal,
    operationId: "restore-1",
    maintenance: MAINTENANCE,
  });
  assert.equal(staleResult.ok, false);
  assert.equal(staleResult.code, "REVOCATIONS_STALE");
  assert.equal(existsSync(path.join(base, "restore-stale")), false);

  const missingResult = await service.restoreToNewTarget({
    backupDir,
    targetRoot: path.join(base, "restore-missing"),
    revocationsPath: missingJournal,
    operationId: "restore-1",
    maintenance: MAINTENANCE,
  });
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.code, "REVOCATIONS_MISSING");

  const restoreTarget = path.join(base, "restore-new");
  const restored = await service.restoreToNewTarget({
    backupDir,
    targetRoot: restoreTarget,
    revocationsPath: validJournal,
    operationId: "restore-1",
    maintenance: MAINTENANCE,
  });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(restored.value.restored, true);
  assert.equal(restored.value.governanceComplete, true);
  assert.equal(restored.value.readsAllowed, true);
  assert.equal(restored.value.outboundAllowed, false);
  assert.equal(restored.value.outboundDefaultDisabled, true);
  assert.equal(restored.value.activeRootChanged, false);
  assert.equal(restored.value.lastSeq, 2);
  const marker = await readRestoreMarker(restoreTarget);
  assert.equal(marker.version, 2);
  assert.equal(marker.governance.status, "complete");
  assert.equal(marker.outboundDisabled, true);
  const pointer = readPointerSync(controlDir);
  assert.equal(pointer.ok, true, pointer.message);
  assert.equal(pointer.value.exists, false, "恢复不得切换活动根");

  const replay = await service.restoreToNewTarget({
    backupDir,
    targetRoot: restoreTarget,
    revocationsPath: validJournal,
    operationId: "restore-1",
    maintenance: MAINTENANCE,
  });
  assert.equal(replay.ok, true, replay.message);
  assert.equal(replay.value.idempotent, true);
  assert.equal(replay.value.targetRootSet, true);

  const conflict = await service.restoreToNewTarget({
    backupDir,
    targetRoot: path.join(base, "other-target"),
    revocationsPath: validJournal,
    operationId: "restore-1",
    maintenance: MAINTENANCE,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "CUTOVER_OPERATION_CONFLICT");
});

test("管理面路由：复用授权、默认关闭 HTTP 恢复、未知路径与非法方法稳定报错", async (t) => {
  const base = await caseRoot("routes");
  t.after(async () => {
    await rm(base, { recursive: true, force: true });
  });
  const service = new CutoverService({
    root: path.join(base, "missing-root"),
    controlDir: path.join(base, "control"),
    providers: {
      previewMigration: async () => ({
        ok: true,
        imported: 1,
        held: 0,
        blocked: 0,
      }),
    },
    now: () => NOW,
  });

  const statusResponse = await routeCutoverApi(service, {
    method: "GET",
    pathname: "/api/cutover/status",
  });
  assert.equal(statusResponse.status, 200);
  assert.equal(statusResponse.body.ok, true);
  assert.equal(statusResponse.body.signals.outboundAllowed, false);

  const previewResponse = await routeCutoverApi(service, {
    method: "POST",
    pathname: "/api/cutover/preview-migration",
    body: {},
  });
  assert.equal(previewResponse.status, 200);
  assert.equal(previewResponse.body.preview.imported, 1);

  const restoreDisabled = await routeCutoverApi(service, {
    method: "POST",
    pathname: "/api/cutover/restore",
    body: {},
  });
  assert.equal(restoreDisabled.status, 403);
  assert.equal(restoreDisabled.body.error.code, "RESTORE_HTTP_DISABLED");

  const invalidSwitch = await routeCutoverApi(service, {
    method: "POST",
    pathname: "/api/cutover/switch",
    body: {},
  });
  assert.equal(invalidSwitch.status, 400);
  assert.equal(invalidSwitch.body.error.code, "INVALID_OPERATION_ID");

  await assert.rejects(
    () =>
      routeCutoverApi(service, {
        method: "GET",
        pathname: "/api/cutover/unknown",
      }),
    (error) => error instanceof CutoverRouteError && error.code === "ROUTE_NOT_FOUND",
  );

  assert.throws(
    () => createCutoverRoutes({ service }),
    /authorize/,
    "HTTP 适配器不能跳过现有授权",
  );

  const handler = createCutoverRoutes({
    service,
    authorize: (req) => req.headers?.authorization === "Bearer synthetic-token",
    readJsonBody: async () => ({}),
  });
  const unhandledRes = makeFakeResponse();
  assert.equal(
    await handler(
      { url: "/api/other", method: "GET", headers: {} },
      unhandledRes,
    ),
    false,
  );
  assert.equal(unhandledRes.status, null);

  const unauthorizedRes = makeFakeResponse();
  assert.equal(
    await handler(
      { url: "/api/cutover/status", method: "GET", headers: {} },
      unauthorizedRes,
    ),
    true,
  );
  assert.equal(unauthorizedRes.status, 401);
  assert.equal(unauthorizedRes.body.error.code, "UNAUTHORIZED");

  const authorizedRes = makeFakeResponse();
  assert.equal(
    await handler(
      {
        url: "/api/cutover/status",
        method: "GET",
        headers: { authorization: "Bearer synthetic-token" },
      },
      authorizedRes,
    ),
    true,
  );
  assert.equal(authorizedRes.status, 200);
  assert.equal(authorizedRes.body.ok, true);
  assert.equal(authorizedRes.body.storage.storageVersion, "legacy");
});
