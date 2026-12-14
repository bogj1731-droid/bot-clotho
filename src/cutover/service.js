/**
 * 12-Cutover 统一控制服务：切换、回滚、备份入口、恢复入口与管理快照。
 *
 * 边界：
 * - 切换只把已完整迁移、治理水位覆盖、schema 达标的新根写成活动根；
 *   旧根不被改写、不双写；CAS expectedRevision 与 operationId 幂等保护。
 * - 回滚前校验旧根治理已完成、新根写入指纹未变化；任何失败保持原活动根。
 * - 恢复只调用现有 backup.js/restore-governance.js：先写新目标、独立日志
 *   校验通过且治理 complete 后仍默认禁发；不切换活动根。
 * - 不保存正文/秘密；HTTP 管理面通过 cutover-routes.js 显式授权。
 */
import { createHash } from "node:crypto";
import { existsSync, lstatSync, rmSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { fail, ok } from "../core/contracts.js";
import { applyRestoreGovernance } from "../hub/restore-governance.js";
import { readRestoreMarker, restoreGateFacts } from "../hub/restore-state.js";
import { restoreBackup } from "../storage/backup.js";
import {
  AUTHORITY_MAX_READABLE_SCHEMA_VERSION,
  AUTHORITY_MIN_SCHEMA_VERSION,
  CONTROL_POINTER_VERSION,
  CUTOVER_STATE_VERSION,
  MEMORY_AUTHORITY_TABLES,
  STORAGE_VERSION_LEGACY,
  STORAGE_VERSION_MEMORY_V1,
} from "./constants.js";
import {
  checkOperationSync,
  operationDigest,
  readPointerSync,
  recordOperationSync,
  resolveControlDir,
  writePointerSync,
} from "./control-plane.js";
import {
  cutoverStateFile,
  isPlainObject,
  readCutoverStateSync,
  writeCutoverStateSync,
} from "./cutover-state.js";
import {
  computeWriteFingerprintSync,
  sameWriteFingerprint,
} from "./fingerprint.js";
import { inspectRevocationsJournal } from "./backup-authority.js";
import { collectManagementSnapshot } from "./management.js";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function overlaps(left, right) {
  const relative = path.relative(left, right);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function requireMaintenance(maintenance) {
  if (!isPlainObject(maintenance)) {
    return fail("MAINTENANCE_REQUIRED", "切换/恢复需要维护窗口确认");
  }
  if (maintenance.confirmed !== true) {
    return fail("MAINTENANCE_REQUIRED", "必须显式确认维护窗口");
  }
  if (maintenance.writersStopped !== true) {
    return fail("MAINTENANCE_REQUIRED", "必须确认写者已停止");
  }
  if (
    typeof maintenance.writerFence !== "string" ||
    maintenance.writerFence.trim() === "" ||
    maintenance.writerFence.length > 128
  ) {
    return fail("MAINTENANCE_REQUIRED", "必须提供写者栅栏标识");
  }
  return ok({
    confirmed: true,
    writersStopped: true,
    writerFence: maintenance.writerFence.trim(),
  });
}

function normalizeMigration(migration) {
  if (!isPlainObject(migration)) {
    return fail("MIGRATION_REQUIRED", "切换需要迁移计数证明");
  }
  const counts = {};
  for (const field of ["imported", "held", "blocked"]) {
    if (!isNonNegativeInt(migration[field])) {
      return fail("MIGRATION_COUNTS_INVALID", `迁移计数 ${field} 不合法`);
    }
    counts[field] = migration[field];
  }
  const total = counts.imported + counts.held + counts.blocked;
  if (migration.total !== undefined && migration.total !== total) {
    return fail("MIGRATION_COUNTS_INVALID", "迁移计数总和不一致");
  }
  if (migration.legacyWrites !== undefined && migration.legacyWrites !== 0) {
    return fail("MIGRATION_INCOMPLETE", "迁移证明仍有旧路径写入");
  }
  if (migration.sends !== undefined && migration.sends !== 0) {
    return fail("MIGRATION_INCOMPLETE", "迁移证明仍有外发");
  }
  return ok({
    imported: counts.imported,
    held: counts.held,
    blocked: counts.blocked,
    total,
    legacyWrites: 0,
    sends: 0,
  });
}

function markerRelativePath() {
  return path.join("data", "restore-state.json");
}

function inspectTargetDatabase(targetRoot) {
  const mainFile = path.join(targetRoot, "data", "main.sqlite");
  if (!existsSync(mainFile)) {
    return fail("TARGET_MISSING_DATABASE", "目标根缺少 data/main.sqlite");
  }
  let db;
  try {
    db = new DatabaseSync(mainFile, { readOnly: true });
  } catch (error) {
    return fail("TARGET_DATABASE_INVALID", "无法只读打开目标主库");
  }
  try {
    const versions = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => Number(row.version));
    if (versions.length === 0 || !versions.includes(1)) {
      return fail("TARGET_DATABASE_INVALID", "目标主库缺少迁移记录");
    }
    const schemaVersion = Math.max(...versions);
    if (schemaVersion < AUTHORITY_MIN_SCHEMA_VERSION) {
      return fail(
        "TARGET_SCHEMA_TOO_OLD",
        `目标主库 schema ${schemaVersion} 低于切换要求 ${AUTHORITY_MIN_SCHEMA_VERSION}`,
      );
    }
    if (schemaVersion > AUTHORITY_MAX_READABLE_SCHEMA_VERSION) {
      return fail(
        "TARGET_SCHEMA_UNSUPPORTED",
        `目标主库 schema ${schemaVersion} 高于本版本可读取上限`,
      );
    }
    const tables = new Set(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .all()
        .map((row) => String(row.name)),
    );
    for (const table of MEMORY_AUTHORITY_TABLES) {
      if (!tables.has(table)) {
        return fail(
          "TARGET_MEMORY_SCHEMA_INCOMPLETE",
          `目标主库缺少记忆权威表 ${table}`,
        );
      }
    }
    if (!tables.has("revocations")) {
      return fail("TARGET_MEMORY_SCHEMA_INCOMPLETE", "目标主库缺少 revocations 表");
    }
    const rows = db
      .prepare(
        "SELECT operation_id, journal_seq, projection_state FROM revocations ORDER BY seq ASC",
      )
      .all();
    const maxRow = db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM revocations")
      .get();
    return ok({
      schemaVersion,
      revocations: {
        count: rows.length,
        maxSeq: Number(maxRow.maxSeq ?? 0),
        rows,
      },
    });
  } catch {
    return fail("TARGET_DATABASE_INVALID", "目标主库结构读取失败");
  } finally {
    try {
      db.close();
    } catch {
      // 只读连接关闭失败不改变只读结论。
    }
  }
}

function governanceForTarget(targetRoot, databaseInfo) {
  const journalRead = inspectRevocationsJournal(targetRoot);
  if (!journalRead.ok) return journalRead;
  const journal = journalRead.value;
  let pendingRows = 0;
  for (const row of databaseInfo.revocations.rows) {
    const journalSeq = Number(row.journal_seq);
    if (!Number.isSafeInteger(journalSeq) || journalSeq < 1) {
      return fail("GOVERNANCE_LOG_INVALID", "目标数据库撤权记录缺少有效 journal_seq");
    }
    if (journal.byOperation.get(row.operation_id) !== journalSeq) {
      return fail(
        "CUTOVER_GOVERNANCE_STALE",
        "目标独立撤权日志未覆盖数据库撤权投影",
      );
    }
    if (row.projection_state !== "completed") pendingRows += 1;
  }
  if (journal.count < databaseInfo.revocations.count) {
    return fail("CUTOVER_GOVERNANCE_STALE", "目标独立撤权日志少于数据库撤权投影");
  }
  const pendingProjections =
    pendingRows + (journal.count - databaseInfo.revocations.count);
  if (pendingProjections > 0) {
    return fail(
      "CUTOVER_GOVERNANCE_PENDING",
      "目标治理投影尚未完成，拒绝切换",
    );
  }
  return ok({
    journalLastSeq: journal.lastSeq,
    revocationsSeq: databaseInfo.revocations.maxSeq,
    revocationsCount: databaseInfo.revocations.count,
  });
}

function operationIdFor(operationId, targetRoot) {
  return `cut-${createHash("sha256")
    .update(`${operationId}:${targetRoot}`)
    .digest("hex")
    .slice(0, 16)}`;
}

export class CutoverService {
  #root;
  #controlDir;
  #backupManager;
  #providers;
  #now;
  #queue = Promise.resolve();

  constructor({
    root,
    controlDir = null,
    backupManager = null,
    providers = null,
    now = Date.now,
  } = {}) {
    if (!isNonEmptyString(root)) {
      throw new TypeError("CutoverService 需要 root 路径");
    }
    this.#root = path.resolve(root);
    this.#controlDir = resolveControlDir(this.#root, controlDir);
    this.#backupManager = backupManager;
    this.#providers = isPlainObject(providers) ? providers : {};
    this.#now = typeof now === "function" ? now : Date.now;
  }

  get root() {
    return this.#root;
  }

  get httpRestoreEnabled() {
    return this.#providers.httpRestoreEnabled === true;
  }

  #enqueue(task) {
    const run = this.#queue.then(task, task);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #activeInfo() {
    const read = readPointerSync(this.#controlDir);
    if (!read.ok) return read;
    if (!read.value.exists) {
      return ok({
        revision: 0,
        activeRoot: this.#root,
        previousRoot: null,
        cutoverId: null,
        hasPointer: false,
      });
    }
    const pointer = read.value.pointer;
    return ok({
      revision: pointer.revision,
      activeRoot: path.resolve(pointer.activeRoot),
      previousRoot: pointer.previousRoot,
      cutoverId: pointer.cutoverId,
      hasPointer: true,
    });
  }

  describeActiveRoot() {
    const info = this.#activeInfo();
    if (!info.ok) return info;
    return ok({
      revision: info.value.revision,
      hasPointer: info.value.hasPointer,
      hasPreviousRoot: Boolean(info.value.previousRoot),
      cutoverId: info.value.cutoverId,
    });
  }

  async status() {
    try {
      const snapshot = await collectManagementSnapshot({
        root: this.#root,
        controlDir: this.#controlDir,
        backupManager: this.#backupManager,
        providers: { ...this.#providers, httpRestoreEnabled: this.httpRestoreEnabled },
        now: this.#now,
      });
      return ok(snapshot);
    } catch {
      return fail("STATUS_FAILED", "管理快照读取失败");
    }
  }

  async previewMigration(input = {}) {
    const provider = this.#providers.previewMigration;
    if (typeof provider !== "function") {
      return fail("MIGRATION_PREVIEW_UNAVAILABLE", "未配置迁移预览提供者");
    }
    try {
      const preview = await provider(input);
      if (!isPlainObject(preview)) {
        return fail("MIGRATION_PREVIEW_FAILED", "迁移预览结果不合法");
      }
      if (preview.ok === false) {
        return fail(
          String(preview.code ?? "MIGRATION_PREVIEW_FAILED"),
          String(preview.message ?? "迁移预览失败"),
        );
      }
      return ok({ preview });
    } catch (error) {
      return fail(
        "MIGRATION_PREVIEW_FAILED",
        `迁移预览失败：${String(error?.code ?? error?.message ?? "UNKNOWN").slice(0, 120)}`,
      );
    }
  }

  cutover({
    targetRoot,
    expectedRevision,
    operationId,
    maintenance,
    migration,
  } = {}) {
    return this.#enqueue(() =>
      this.#cutover({
        targetRoot,
        expectedRevision,
        operationId,
        maintenance,
        migration,
      }),
    );
  }

  async #cutover({
    targetRoot,
    expectedRevision,
    operationId,
    maintenance,
    migration,
  }) {
    if (!isNonEmptyString(operationId) || operationId.length > 128) {
      return fail("INVALID_OPERATION_ID", "operationId 必须是非空字符串且不超过 128 字符");
    }
    if (!isNonEmptyString(targetRoot)) {
      return fail("INVALID_TARGET_ROOT", "目标根必须是非空路径");
    }
    if (!isNonNegativeInt(expectedRevision)) {
      return fail("INVALID_EXPECTED_REVISION", "expectedRevision 必须是非负整数");
    }
    const maintenanceCheck = requireMaintenance(maintenance);
    if (!maintenanceCheck.ok) return maintenanceCheck;
    const migrationCheck = normalizeMigration(migration);
    if (!migrationCheck.ok) return migrationCheck;
    const targetPath = path.resolve(targetRoot);
    const digest = operationDigest({
      operation: "cutover",
      root: this.#root,
      targetRoot: targetPath,
      expectedRevision,
      migration: migrationCheck.value,
      maintenance: maintenanceCheck.value,
    });
    const prior = checkOperationSync(this.#controlDir, "cutover", operationId, digest);
    if (!prior.ok) return prior;
    if (prior.value.exists) {
      return ok({
        ...prior.value.record.result,
        operationId,
        idempotent: true,
      });
    }

    const active = this.#activeInfo();
    if (!active.ok) return active;
    if (active.value.revision !== expectedRevision) {
      return fail(
        "CUTOVER_CONFLICT",
        `活动根 revision 已变为 ${active.value.revision}，与期望 ${expectedRevision} 不一致`,
      );
    }
    const activeRoot = active.value.activeRoot;
    if (
      overlaps(targetPath, activeRoot) ||
      overlaps(targetPath, this.#controlDir) ||
      targetPath === this.#root
    ) {
      return fail("INVALID_TARGET_ROOT", "目标根不能与活动根或控制面重叠");
    }
    if (!existsSync(activeRoot)) {
      return fail("CUTOVER_SOURCE_MISSING", "当前活动根不存在");
    }
    const sourceState = readCutoverStateSync(activeRoot);
    if (!sourceState.ok) return sourceState;
    if (sourceState.value.exists) {
      return fail(
        "CUTOVER_SOURCE_ALREADY_MANAGED",
        "当前活动根已有切换状态，拒绝重复切换",
      );
    }
    let sourceMarker = null;
    try {
      sourceMarker = await readRestoreMarker(activeRoot);
    } catch {
      return fail("SOURCE_GOVERNANCE_INVALID", "当前活动根恢复标记无效");
    }
    if (sourceMarker && !restoreGateFacts(sourceMarker).governanceComplete) {
      return fail("SOURCE_GOVERNANCE_PENDING", "当前活动根恢复治理尚未完成");
    }

    let targetStats;
    try {
      targetStats = lstatSync(targetPath);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return fail("TARGET_MISSING", "目标根必须已存在并完成迁移");
      }
      return fail("TARGET_INVALID", "无法检查目标根");
    }
    if (!targetStats.isDirectory() || targetStats.isSymbolicLink()) {
      return fail("TARGET_INVALID", "目标根必须是普通目录");
    }

    const targetStateRead = readCutoverStateSync(targetPath);
    if (!targetStateRead.ok) return targetStateRead;
    const previousTargetState = targetStateRead.value.exists
      ? targetStateRead.value.state
      : null;
    if (previousTargetState?.status === "active") {
      return fail("TARGET_ALREADY_ACTIVE", "目标根已标记为活动切换状态");
    }

    let targetMarker = null;
    try {
      targetMarker = await readRestoreMarker(targetPath);
    } catch {
      return fail("TARGET_GOVERNANCE_INVALID", "目标根恢复标记无效");
    }
    if (
      targetMarker &&
      (targetMarker.version !== 2 ||
        targetMarker.governance.status !== "complete" ||
        targetMarker.outboundDisabled !== true)
    ) {
      return fail(
        "TARGET_GOVERNANCE_REQUIRED",
        "目标根若来自恢复，必须先完成治理且保持默认禁发",
      );
    }

    const databaseInfo = inspectTargetDatabase(targetPath);
    if (!databaseInfo.ok) return databaseInfo;
    const governanceCheck = governanceForTarget(targetPath, databaseInfo.value);
    if (!governanceCheck.ok) return governanceCheck;
    const fingerprint = computeWriteFingerprintSync(targetPath);
    if (!fingerprint.ok) return fingerprint;

    const newRevision = active.value.revision + 1;
    const cutoverId = operationIdFor(operationId, targetPath);
    const state = {
      version: CUTOVER_STATE_VERSION,
      status: "active",
      cutoverId,
      storageVersion: STORAGE_VERSION_MEMORY_V1,
      memoryStorageVersion: STORAGE_VERSION_MEMORY_V1,
      singleWriter: true,
      oldPaths: { storeMemories: "forbidden", legacyWrites: false },
      previousRoot: activeRoot,
      cutoverRevision: newRevision,
      migration: migrationCheck.value,
      governance: governanceCheck.value,
      writeFingerprint: fingerprint.value,
      createdAt: this.#now(),
    };
    const stateWritten = writeCutoverStateSync(targetPath, state);
    if (!stateWritten.ok) return stateWritten;

    const pointer = {
      version: CONTROL_POINTER_VERSION,
      revision: newRevision,
      activeRoot: targetPath,
      previousRoot: activeRoot,
      cutoverId,
      updatedAt: this.#now(),
    };
    const pointerWritten = writePointerSync(this.#controlDir, pointer);
    if (!pointerWritten.ok) {
      if (previousTargetState) {
        writeCutoverStateSync(targetPath, previousTargetState);
      } else {
        try {
          rmSync(cutoverStateFile(targetPath), { force: true });
        } catch {
          // 旧活动根指针未变化；目标残留状态会在检测时阻止再次使用。
        }
      }
      return pointerWritten;
    }

    const result = {
      operationId,
      cutoverId,
      revision: newRevision,
      storageVersion: STORAGE_VERSION_MEMORY_V1,
      memoryStorageVersion: STORAGE_VERSION_MEMORY_V1,
      singleWriter: true,
      dualWriteAllowed: false,
      previousRootSet: true,
      migration: migrationCheck.value,
    };
    const recorded = recordOperationSync(this.#controlDir, "cutover", {
      operationId,
      digest,
      result,
      at: this.#now(),
    });
    if (!recorded.ok) {
      return ok({ ...result, warning: "CUTOVER_OPERATION_LOG_FAILED" });
    }
    return ok(result);
  }

  rollback({
    expectedRevision,
    operationId,
    maintenance,
    confirmOldRootGoverned,
  } = {}) {
    return this.#enqueue(() =>
      this.#rollback({
        expectedRevision,
        operationId,
        maintenance,
        confirmOldRootGoverned,
      }),
    );
  }

  async #rollback({
    expectedRevision,
    operationId,
    maintenance,
    confirmOldRootGoverned,
  }) {
    if (!isNonEmptyString(operationId) || operationId.length > 128) {
      return fail("INVALID_OPERATION_ID", "operationId 必须是非空字符串且不超过 128 字符");
    }
    if (!isNonNegativeInt(expectedRevision)) {
      return fail("INVALID_EXPECTED_REVISION", "expectedRevision 必须是非负整数");
    }
    const maintenanceCheck = requireMaintenance(maintenance);
    if (!maintenanceCheck.ok) return maintenanceCheck;
    if (confirmOldRootGoverned !== true) {
      return fail(
        "OLD_ROOT_GOVERNANCE_NOT_CONFIRMED",
        "回滚前必须确认旧根治理已完成",
      );
    }
    const digest = operationDigest({
      operation: "rollback",
      root: this.#root,
      expectedRevision,
      confirmOldRootGoverned: true,
      maintenance: maintenanceCheck.value,
    });
    const prior = checkOperationSync(this.#controlDir, "cutover", operationId, digest);
    if (!prior.ok) return prior;
    if (prior.value.exists) {
      return ok({
        ...prior.value.record.result,
        operationId,
        idempotent: true,
      });
    }

    const active = this.#activeInfo();
    if (!active.ok) return active;
    if (active.value.revision !== expectedRevision) {
      return fail(
        "CUTOVER_CONFLICT",
        `活动根 revision 已变为 ${active.value.revision}，与期望 ${expectedRevision} 不一致`,
      );
    }
    if (!active.value.hasPointer || !active.value.previousRoot) {
      return fail("ROLLBACK_UNAVAILABLE", "当前活动根没有可回滚的旧根");
    }
    const currentRoot = active.value.activeRoot;
    const previousRoot = path.resolve(active.value.previousRoot);
    if (!existsSync(previousRoot) || !existsSync(currentRoot)) {
      return fail("ROLLBACK_UNAVAILABLE", "当前根或旧根不存在");
    }
    if (
      overlaps(currentRoot, previousRoot) ||
      overlaps(previousRoot, this.#controlDir)
    ) {
      return fail("ROLLBACK_UNAVAILABLE", "当前根与旧根路径重叠，拒绝回滚");
    }

    const currentStateRead = readCutoverStateSync(currentRoot);
    if (!currentStateRead.ok) return currentStateRead;
    if (!currentStateRead.value.exists) {
      return fail("ROLLBACK_UNAVAILABLE", "当前活动根缺少切换状态");
    }
    const currentState = currentStateRead.value.state;
    if (
      currentState.status !== "active" ||
      currentState.cutoverId !== active.value.cutoverId ||
      currentState.cutoverRevision !== active.value.revision
    ) {
      return fail("ROLLBACK_UNAVAILABLE", "当前活动根切换状态与指针不一致");
    }

    const previousStateRead = readCutoverStateSync(previousRoot);
    if (!previousStateRead.ok) return previousStateRead;
    if (previousStateRead.value.exists) {
      return fail("OLD_ROOT_NOT_LEGACY", "旧根存在切换状态，拒绝自动回滚");
    }
    let previousMarker = null;
    try {
      previousMarker = await readRestoreMarker(previousRoot);
    } catch {
      return fail("OLD_ROOT_GOVERNANCE_INVALID", "旧根恢复标记无效");
    }
    if (previousMarker && !restoreGateFacts(previousMarker).governanceComplete) {
      return fail("OLD_ROOT_GOVERNANCE_PENDING", "旧根恢复治理尚未完成");
    }

    const currentFingerprint = computeWriteFingerprintSync(currentRoot);
    if (!currentFingerprint.ok) {
      return fail(
        "CUTOVER_ROLLBACK_UNAVAILABLE",
        "无法校验当前活动根写入指纹，拒绝回滚",
      );
    }
    if (
      !sameWriteFingerprint(
        currentFingerprint.value,
        currentState.writeFingerprint,
      )
    ) {
      return fail(
        "CUTOVER_ROLLBACK_DIRTY",
        "当前活动根在切换后发生写入，拒绝回滚以保留新数据",
      );
    }

    const rolledBackState = {
      ...currentState,
      status: "rolled-back",
      rolledBackAt: this.#now(),
      rolledBackTo: previousRoot,
    };
    const rolledWritten = writeCutoverStateSync(currentRoot, rolledBackState);
    if (!rolledWritten.ok) return rolledWritten;
    const pointer = {
      version: CONTROL_POINTER_VERSION,
      revision: active.value.revision + 1,
      activeRoot: previousRoot,
      previousRoot: null,
      cutoverId: null,
      updatedAt: this.#now(),
    };
    const pointerWritten = writePointerSync(this.#controlDir, pointer);
    if (!pointerWritten.ok) {
      writeCutoverStateSync(currentRoot, currentState);
      return pointerWritten;
    }

    const result = {
      operationId,
      revision: pointer.revision,
      cutoverId: currentState.cutoverId,
      rolledBack: true,
      rolledBackToPrevious: true,
      storageVersion: STORAGE_VERSION_LEGACY,
      memoryStorageVersion: STORAGE_VERSION_LEGACY,
      singleWriter: true,
      dualWriteAllowed: false,
    };
    const recorded = recordOperationSync(this.#controlDir, "cutover", {
      operationId,
      digest,
      result,
      at: this.#now(),
    });
    if (!recorded.ok) {
      return ok({ ...result, warning: "CUTOVER_OPERATION_LOG_FAILED" });
    }
    return ok(result);
  }

  backupNow({ operationId, confirm } = {}) {
    return this.#enqueue(() => this.#backupNow({ operationId, confirm }));
  }

  async #backupNow({ operationId, confirm }) {
    if (!isNonEmptyString(operationId) || operationId.length > 128) {
      return fail("INVALID_OPERATION_ID", "operationId 必须是非空字符串且不超过 128 字符");
    }
    if (confirm !== true) {
      return fail("BACKUP_CONFIRM_REQUIRED", "备份入口需要显式确认");
    }
    if (
      !this.#backupManager ||
      typeof this.#backupManager.request !== "function"
    ) {
      return fail("BACKUP_UNAVAILABLE", "备份管理器未配置");
    }
    const digest = operationDigest({
      operation: "backup",
      root: this.#root,
      confirm: true,
    });
    const prior = checkOperationSync(this.#controlDir, "cutover", operationId, digest);
    if (!prior.ok) return prior;
    if (prior.value.exists) {
      return ok({
        ...prior.value.record.result,
        operationId,
        idempotent: true,
      });
    }
    let requested;
    try {
      requested = await this.#backupManager.request({ kind: "manual" });
    } catch (error) {
      return fail(
        String(error?.code ?? "BACKUP_REQUEST_FAILED"),
        String(error?.message ?? "备份请求失败").slice(0, 160),
      );
    }
    const result = {
      operationId,
      kind: "manual",
      jobId: typeof requested?.jobId === "string" ? requested.jobId : null,
      state: typeof requested?.state === "string" ? requested.state : null,
    };
    const recorded = recordOperationSync(this.#controlDir, "cutover", {
      operationId,
      digest,
      result,
      at: this.#now(),
    });
    if (!recorded.ok) {
      return ok({ ...result, warning: "CUTOVER_OPERATION_LOG_FAILED" });
    }
    return ok(result);
  }

  async validateRestoreUpload({ resourceId } = {}) {
    if (
      !this.#backupManager ||
      typeof this.#backupManager.validate !== "function"
    ) {
      return fail("BACKUP_UNAVAILABLE", "备份管理器未配置");
    }
    try {
      const validation = await this.#backupManager.validate({ resourceId });
      if (!isPlainObject(validation)) {
        return fail("BACKUP_VALIDATION_FAILED", "备份校验结果不合法");
      }
      return ok({
        ok: validation.ok === true,
        resourceId:
          typeof validation.resourceId === "string" ? validation.resourceId : null,
        validatedAt: isNonNegativeInt(validation.validatedAt)
          ? validation.validatedAt
          : null,
        summary: isPlainObject(validation.summary) ? validation.summary : null,
        errors: Array.isArray(validation.errors)
          ? validation.errors.map((error) => ({
              code: String(error?.code ?? "INVALID_BACKUP").slice(0, 64),
              message: String(error?.message ?? "").slice(0, 160),
            }))
          : [],
      });
    } catch (error) {
      return fail(
        String(error?.code ?? "BACKUP_VALIDATION_FAILED"),
        String(error?.message ?? "备份校验失败").slice(0, 160),
      );
    }
  }

  restoreToNewTarget({
    backupDir,
    targetRoot,
    revocationsPath,
    operationId,
    maintenance,
  } = {}) {
    return this.#enqueue(() =>
      this.#restoreToNewTarget({
        backupDir,
        targetRoot,
        revocationsPath,
        operationId,
        maintenance,
      }),
    );
  }

  async #restoreToNewTarget({
    backupDir,
    targetRoot,
    revocationsPath,
    operationId,
    maintenance,
  }) {
    if (!isNonEmptyString(operationId) || operationId.length > 128) {
      return fail("INVALID_OPERATION_ID", "operationId 必须是非空字符串且不超过 128 字符");
    }
    if (
      !isNonEmptyString(backupDir) ||
      !isNonEmptyString(targetRoot) ||
      !isNonEmptyString(revocationsPath)
    ) {
      return fail(
        "INVALID_RESTORE_INPUT",
        "恢复需要 backupDir、targetRoot 与独立 revocationsPath",
      );
    }
    const maintenanceCheck = requireMaintenance(maintenance);
    if (!maintenanceCheck.ok) return maintenanceCheck;
    const backupPath = path.resolve(backupDir);
    const targetPath = path.resolve(targetRoot);
    const journalPath = path.resolve(revocationsPath);
    const digest = operationDigest({
      operation: "restore",
      root: this.#root,
      backupDir: backupPath,
      targetRoot: targetPath,
      revocationsPath: journalPath,
      maintenance: maintenanceCheck.value,
    });
    const prior = checkOperationSync(this.#controlDir, "restore", operationId, digest);
    if (!prior.ok) return prior;
    if (prior.value.exists) {
      return ok({
        ...prior.value.record.result,
        operationId,
        idempotent: true,
      });
    }

    const active = this.#activeInfo();
    if (!active.ok) return active;
    const activeRoot = active.value.activeRoot;
    if (
      overlaps(targetPath, activeRoot) ||
      overlaps(targetPath, this.#controlDir) ||
      overlaps(targetPath, backupPath) ||
      targetPath === this.#root
    ) {
      return fail("INVALID_TARGET_ROOT", "恢复目标不能与活动根、备份或控制面重叠");
    }

    let restoreOutcome = await restoreBackup({
      backupDir: backupPath,
      targetRoot: targetPath,
      revocationsPath: journalPath,
    });
    let resumedPending = false;
    if (!restoreOutcome.ok && restoreOutcome.code === "TARGET_EXISTS") {
      let marker = null;
      try {
        marker = await readRestoreMarker(targetPath);
      } catch {
        return restoreOutcome;
      }
      if (
        marker?.version === 2 &&
        marker.governance?.status === "pending" &&
        typeof marker.governance.journalPath === "string" &&
        path.resolve(marker.governance.journalPath) === journalPath
      ) {
        resumedPending = true;
      } else {
        return restoreOutcome;
      }
    } else if (!restoreOutcome.ok) {
      return restoreOutcome;
    }

    const governanceOutcome = await applyRestoreGovernance({
      targetRoot: targetPath,
      revocationsPath: journalPath,
      now: this.#now,
    });
    if (!governanceOutcome.ok) {
      return fail(
        "RESTORE_GOVERNANCE_PENDING",
        `恢复目标已创建但治理未完成，读写保持关闭：${governanceOutcome.code ?? "RESTORE_GOVERNANCE_FAILED"}`,
        { retryable: true },
      );
    }
    let marker = null;
    try {
      marker = await readRestoreMarker(targetPath);
    } catch {
      return fail("RESTORE_GOVERNANCE_PENDING", "恢复标记无法读取，读写保持关闭");
    }
    const facts = restoreGateFacts(marker);
    if (
      !marker ||
      marker.version !== 2 ||
      !facts.governanceComplete ||
      marker.outboundDisabled !== true
    ) {
      return fail(
        "RESTORE_GOVERNANCE_PENDING",
        "恢复治理未达到 complete 或外发未默认关闭",
      );
    }

    const result = {
      operationId,
      restored: true,
      resumedPending,
      targetRootSet: true,
      governanceComplete: true,
      readsAllowed: true,
      outboundAllowed: false,
      outboundDefaultDisabled: true,
      markerVersion: marker.version,
      lastSeq: marker.governance.lastSeq,
      backupWatermark:
        Number.isSafeInteger(marker.governance.backupWatermark)
          ? marker.governance.backupWatermark
          : 0,
      activeRootChanged: false,
    };
    const recorded = recordOperationSync(this.#controlDir, "restore", {
      operationId,
      digest,
      result,
      at: this.#now(),
    });
    if (!recorded.ok) {
      return ok({ ...result, warning: "RESTORE_OPERATION_LOG_FAILED" });
    }
    return ok(result);
  }
}

export { markerRelativePath };
