/**
 * 12-Cutover 管理面快照：只读汇总条目版本、依据、任务、能力与降级状态。
 *
 * 不返回记忆正文、配置、日志路径、账号键或秘密；不可读/不一致降级为稳定
 * 错误码并关闭读写门，而不是回退到旧路径或伪造正常。
 */
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { readRestoreMarker, restoreGateFacts } from "../hub/restore-state.js";
import { inspectRevocationsJournal } from "./backup-authority.js";
import {
  STORAGE_VERSION_LEGACY,
  STORAGE_VERSION_MEMORY_V1,
} from "./constants.js";
import { readPointerSync, resolveControlDir } from "./control-plane.js";
import { readCutoverStateSync } from "./cutover-state.js";

const ITEM_LIMIT = 100;
const PROFILE_LIMIT = 100;
const TERMINAL_JOB_STATES = new Set([
  "done",
  "completed",
  "failed",
  "cancelled",
  "canceled",
]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function safeString(value, max = 120) {
  return typeof value === "string" ? value.slice(0, max) : null;
}

function tableExists(db, name) {
  const row = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    )
    .get(name);
  return Boolean(row);
}

function readJournalRows(db) {
  if (!tableExists(db, "revocations")) {
    return {
      count: 0,
      pending: 0,
      rows: [],
    };
  }
  const rows = db
    .prepare(
      "SELECT operation_id, journal_seq, projection_state FROM revocations ORDER BY seq ASC",
    )
    .all();
  return {
    count: rows.length,
    pending: rows.filter((row) => row.projection_state !== "completed").length,
    rows,
  };
}

function readMemoryItems(db) {
  const required = ["mem_objects", "mem_revisions", "mem_support_sets"];
  if (!required.every((table) => tableExists(db, table))) {
    return {
      available: false,
      entries: [],
      total: 0,
      truncated: false,
      profiles: [],
      profilesTotal: 0,
      profilesTruncated: false,
    };
  }
  const support = new Map();
  const supportRows = db
    .prepare(
      "SELECT id, rev, COUNT(*) AS supportSets FROM mem_support_sets GROUP BY id, rev",
    )
    .all();
  for (const row of supportRows) {
    support.set(`${row.id}@${row.rev}`, Number(row.supportSets));
  }
  const totalRow = db.prepare("SELECT COUNT(*) AS count FROM mem_objects").get();
  const rows = db
    .prepare(
      `SELECT o.id, o.persona_id, o.kind, o.head_rev, o.protected, o.updated_at,
              r.rev, r.fact_state, r.basis_kind, r.importance, r.status,
              r.disposition, r.learned_at
         FROM mem_objects o
         LEFT JOIN mem_revisions r ON r.id = o.id AND r.rev = o.head_rev
        ORDER BY o.updated_at DESC, o.id ASC
        LIMIT ?`,
    )
    .all(ITEM_LIMIT + 1);
  const entries = rows.slice(0, ITEM_LIMIT).map((row) => {
    const version = Number(row.head_rev);
    const hasRevision = row.rev !== null && row.rev !== undefined;
    return {
      id: String(row.id),
      personaId: String(row.persona_id),
      kind: String(row.kind),
      version,
      protected: Number(row.protected) === 1,
      updatedAt: Number(row.updated_at),
      basis: hasRevision
        ? {
            revision: Number(row.rev),
            factState: row.fact_state ?? null,
            basisKind: row.basis_kind ?? null,
            importance: row.importance === null ? null : Number(row.importance),
            status: row.status ?? null,
            disposition: row.disposition ?? null,
            learnedAt: row.learned_at === null ? null : Number(row.learned_at),
            supportSets: support.get(`${row.id}@${row.rev}`) ?? 0,
          }
        : null,
    };
  });

  let profiles = [];
  let profilesTotal = 0;
  let profilesTruncated = false;
  if (tableExists(db, "mem_profile_fields")) {
    profilesTotal = Number(
      db.prepare("SELECT COUNT(*) AS count FROM mem_profile_fields").get().count,
    );
    const profileRows = db
      .prepare(
        `SELECT p.persona_id, p.profile_kind, p.field_key, p.field_category,
                p.object_id, p.updated_at, o.head_rev
           FROM mem_profile_fields p
           LEFT JOIN mem_objects o ON o.id = p.object_id
          ORDER BY p.updated_at DESC, p.object_id ASC
          LIMIT ?`,
      )
      .all(PROFILE_LIMIT + 1);
    profilesTruncated = profileRows.length > PROFILE_LIMIT;
    profiles = profileRows.slice(0, PROFILE_LIMIT).map((row) => ({
      objectId: String(row.object_id),
      personaId: String(row.persona_id),
      profileKind: String(row.profile_kind),
      fieldKey: String(row.field_key),
      fieldCategory: String(row.field_category),
      version: row.head_rev === null ? null : Number(row.head_rev),
      updatedAt: Number(row.updated_at),
    }));
  }
  return {
    available: true,
    entries,
    total: Number(totalRow.count),
    truncated: rows.length > ITEM_LIMIT,
    profiles,
    profilesTotal,
    profilesTruncated,
  };
}

function readTasks(db, { marker, restoreTaskStatus, journalInfo, governance }) {
  const tasks = [];

  if (tableExists(db, "mem_legacy_map")) {
    const rows = db
      .prepare(
        "SELECT disposition, COUNT(*) AS count FROM mem_legacy_map GROUP BY disposition",
      )
      .all();
    const counts = { imported: 0, held: 0, blocked: 0 };
    for (const row of rows) {
      if (Object.hasOwn(counts, row.disposition)) {
        counts[row.disposition] = Number(row.count);
      }
    }
    const total = counts.imported + counts.held + counts.blocked;
    const started = tableExists(db, "mem_migration_state")
      ? Number(
          db
            .prepare("SELECT COUNT(*) AS count FROM mem_migration_state")
            .get().count,
        ) > 0
      : total > 0;
    let unresolvedWrites = 0;
    if (tableExists(db, "mem_write_ops")) {
      unresolvedWrites = Number(
        db
          .prepare(
            "SELECT COUNT(*) AS count FROM mem_write_ops WHERE outcome IN ('held', 'stale')",
          )
          .get().count,
      );
    }
    tasks.push({
      id: "memory-migration",
      kind: "migration",
      status: !started
        ? "idle"
        : counts.blocked > 0
          ? "blocked"
          : counts.held > 0 || unresolvedWrites > 0
            ? "held"
            : "complete",
      counts: { ...counts, total, unresolvedWrites },
    });
  } else if (tableExists(db, "store_memories")) {
    const legacyCount = Number(
      db.prepare("SELECT COUNT(*) AS count FROM store_memories").get().count,
    );
    tasks.push({
      id: "memory-migration",
      kind: "migration",
      status: legacyCount > 0 ? "pending" : "idle",
      counts: { imported: 0, held: 0, blocked: 0, total: legacyCount, unresolvedWrites: 0 },
    });
  }

  tasks.push({
    id: "governance-revocations",
    kind: "governance",
    status:
      governance.stale
        ? "stale"
        : governance.pending > 0
          ? "pending"
          : governance.total > 0
            ? "complete"
            : "clean",
    counts: {
      total: governance.total,
      pending: governance.pending,
      journalCount: journalInfo?.count ?? 0,
      journalLastSeq: journalInfo?.lastSeq ?? 0,
    },
  });

  if (tableExists(db, "learning_jobs")) {
    const rows = db
      .prepare("SELECT status, COUNT(*) AS count FROM learning_jobs GROUP BY status")
      .all();
    const counts = { started: 0, committed: 0, unknown: 0, skipped: 0 };
    for (const row of rows) {
      if (Object.hasOwn(counts, row.status)) {
        counts[row.status] = Number(row.count);
      }
    }
    tasks.push({
      id: "learning-jobs",
      kind: "learning",
      status:
        counts.unknown > 0
          ? "attention"
          : counts.started > 0
            ? "pending"
            : "idle",
      counts,
    });
  }

  tasks.push({
    id: "restore-governance",
    kind: "restore",
    status: restoreTaskStatus,
    counts: {
      markerVersion: marker ? marker.version : null,
      lastSeq:
        marker?.governance && Number.isSafeInteger(marker.governance.lastSeq)
          ? marker.governance.lastSeq
          : 0,
      backupWatermark:
        marker?.governance &&
        Number.isSafeInteger(marker.governance.backupWatermark)
          ? marker.governance.backupWatermark
          : 0,
    },
  });
  return tasks;
}

async function summarizeBackup(backupManager) {
  if (!backupManager || typeof backupManager.status !== "function") {
    return {
      available: false,
      enabled: false,
      reason: "BACKUP_MANAGER_NOT_CONFIGURED",
      activeJobs: 0,
      snapshots: 0,
      lines: null,
      offsite: null,
      lastRestoreValidation: null,
    };
  }
  try {
    const status = await backupManager.status();
    const jobs = Array.isArray(status?.jobs) ? status.jobs : [];
    const activeJobs = jobs.filter((job) => {
      if (!isPlainObject(job)) return false;
      const state = String(job.state ?? "");
      return state !== "" && !TERMINAL_JOB_STATES.has(state);
    }).length;
    const lines = {};
    if (isPlainObject(status?.lines)) {
      for (const kind of ["interval", "daily", "monthly"]) {
        const line = status.lines[kind];
        if (!isPlainObject(line)) continue;
        lines[kind] = {
          keep: Number.isInteger(line.keep) ? line.keep : null,
          lastSuccess: Number.isInteger(line.lastSuccess)
            ? line.lastSuccess
            : null,
          nextAt: Number.isInteger(line.nextAt) ? line.nextAt : null,
          lastError: safeString(line.lastError, 64),
        };
      }
    }
    const validation = status?.lastRestoreValidation;
    return {
      available: true,
      enabled: status?.enabled === true,
      timezone: safeString(status?.timezone, 64),
      activeJobs,
      snapshots: Array.isArray(status?.snapshots) ? status.snapshots.length : 0,
      lines,
      offsite: isPlainObject(status?.offsite)
        ? {
            configured: status.offsite.configured === true,
            status: safeString(status.offsite.status, 64),
          }
        : null,
      lastRestoreValidation: isPlainObject(validation)
        ? {
            ok: validation.ok === true,
            validatedAt: Number.isInteger(validation.validatedAt)
              ? validation.validatedAt
              : null,
            errorCount: Array.isArray(validation.errors)
              ? validation.errors.length
              : 0,
          }
        : null,
    };
  } catch (error) {
    return {
      available: false,
      enabled: false,
      reason: "BACKUP_STATUS_FAILED",
      errorCode: safeString(error?.code, 64),
      activeJobs: 0,
      snapshots: 0,
      lines: null,
      offsite: null,
      lastRestoreValidation: null,
    };
  }
}

function sanitizeProviderFeature(feature) {
  if (!isPlainObject(feature)) return null;
  const id = safeString(feature.id, 64);
  if (!id || !/^[a-z0-9][a-z0-9-]*$/u.test(id)) return null;
  const enabled = feature.enabled === true;
  const status = ["disabled", "ok", "degraded", "unknown"].includes(feature.status)
    ? feature.status
    : enabled
      ? "ok"
      : "disabled";
  return {
    id,
    enabled,
    status: feature.degraded === true ? "degraded" : status,
    reason: safeString(feature.reason, 120),
  };
}

function providerFeatures(providers, baseFeatures) {
  const features = baseFeatures.map((feature) => ({ ...feature }));
  const overrides = [];
  if (Array.isArray(providers?.features)) {
    overrides.push(...providers.features);
  } else if (isPlainObject(providers?.features)) {
    for (const [id, value] of Object.entries(providers.features)) {
      if (isPlainObject(value)) overrides.push({ id, ...value });
      else overrides.push({ id, enabled: value === true });
    }
  }
  for (const raw of overrides) {
    const feature = sanitizeProviderFeature(raw);
    if (!feature) continue;
    const index = features.findIndex((item) => item.id === feature.id);
    if (index >= 0) features[index] = feature;
    else features.push(feature);
  }
  return features;
}

function sanitizeProviderDegraded(providers) {
  if (!Array.isArray(providers?.degraded)) return [];
  const entries = [];
  for (const raw of providers.degraded) {
    if (typeof raw === "string") {
      entries.push({
        component: "provider",
        code: safeString(raw, 64) ?? "UNKNOWN",
        message: null,
      });
    } else if (isPlainObject(raw)) {
      entries.push({
        component: safeString(raw.component, 64) ?? "provider",
        code: safeString(raw.code, 64) ?? "UNKNOWN",
        message: safeString(raw.message, 160),
      });
    }
  }
  return entries;
}

/**
 * 收集只读管理快照。
 */
export async function collectManagementSnapshot({
  root,
  controlDir = null,
  backupManager = null,
  providers = null,
  now = Date.now,
} = {}) {
  if (typeof root !== "string" || root.trim() === "") {
    throw new TypeError("root 必须是非空字符串");
  }
  const initialRoot = path.resolve(root);
  const resolvedControlDir = resolveControlDir(initialRoot, controlDir);
  const generatedAt = now();
  const degraded = [];
  const addDegraded = (component, code, message) => {
    if (!degraded.some((item) => item.component === component && item.code === code)) {
      degraded.push({ component, code, message: message ?? null });
    }
  };

  let pointer = null;
  let activeRoot = initialRoot;
  let revision = 0;
  let controlError = false;
  try {
    const pointerRead = readPointerSync(resolvedControlDir);
    if (!pointerRead.ok) {
      controlError = true;
      addDegraded("control", pointerRead.code ?? "CONTROL_POINTER_INVALID", pointerRead.message);
    } else if (pointerRead.value.exists) {
      pointer = pointerRead.value.pointer;
      activeRoot = path.resolve(pointer.activeRoot);
      revision = pointer.revision;
    }
  } catch (error) {
    controlError = true;
    addDegraded("control", "CONTROL_FILE_INVALID", safeString(error?.message, 160));
  }

  let state = null;
  let stateError = false;
  const stateRead = readCutoverStateSync(activeRoot);
  if (!stateRead.ok) {
    stateError = true;
    addDegraded("cutover", stateRead.code ?? "CUTOVER_STATE_INVALID", stateRead.message);
  } else if (stateRead.value.exists) {
    state = stateRead.value.state;
  }

  let storageVersion = STORAGE_VERSION_LEGACY;
  let memoryStorageVersion = STORAGE_VERSION_LEGACY;
  let singleWriter = true;
  let dualWriteAllowed = false;
  let legacyWritePolicy;
  if (stateError) {
    storageVersion = "unknown";
    memoryStorageVersion = "unknown";
    legacyWritePolicy = {
      allowed: false,
      reason: "CUTOVER_STATE_INVALID",
    };
  } else if (state && state.status === "active") {
    storageVersion = STORAGE_VERSION_MEMORY_V1;
    memoryStorageVersion = STORAGE_VERSION_MEMORY_V1;
    legacyWritePolicy = {
      allowed: false,
      reason: "MEMORY_V1_SINGLE_WRITER",
    };
  } else if (state && state.status === "rolled-back") {
    storageVersion = STORAGE_VERSION_MEMORY_V1;
    memoryStorageVersion = STORAGE_VERSION_MEMORY_V1;
    legacyWritePolicy = {
      allowed: false,
      reason: "ROOT_ROLLED_BACK",
    };
    addDegraded("cutover", "ROOT_ROLLED_BACK", "当前活动根已标记为回滚后状态");
  } else {
    legacyWritePolicy = {
      allowed: true,
      reason: "LEGACY_SINGLE_WRITER_UNTIL_CUTOVER",
    };
  }

  let marker = null;
  let restoreMarkerInvalid = false;
  try {
    marker = await readRestoreMarker(activeRoot);
  } catch (error) {
    restoreMarkerInvalid = true;
    addDegraded("restore", "RESTORE_MARKER_INVALID", safeString(error?.message, 160));
  }
  const facts = restoreGateFacts(marker);
  let restoreTaskStatus = "not-restored";
  if (facts.restored) {
    restoreTaskStatus = facts.governanceComplete ? "complete" : "pending";
    if (!facts.governanceComplete) {
      addDegraded(
        "restore",
        marker?.governance?.error ?? "RESTORE_GOVERNANCE_PENDING",
        "恢复治理尚未完成，普通读与外发保持关闭",
      );
    }
  }
  const restore = {
    markerVersion: marker?.version ?? null,
    restored: facts.restored,
    outboundDisabled: marker ? marker.outboundDisabled === true : null,
    governanceComplete: facts.governanceComplete,
    governance: marker?.governance
      ? {
          status: marker.governance.status,
          error: marker.governance.error,
          lastSeq: marker.governance.lastSeq,
          backupWatermark:
            Number.isSafeInteger(marker.governance.backupWatermark)
              ? marker.governance.backupWatermark
              : null,
        }
      : null,
    gate: {
      readsAllowed: facts.governanceComplete,
      outboundAllowed: false,
      outboundDefaultDisabled: true,
      governanceComplete: facts.governanceComplete,
      invalid: restoreMarkerInvalid,
    },
  };

  const journalRead = inspectRevocationsJournal(activeRoot);
  let journalInfo = null;
  if (!journalRead.ok) {
    addDegraded("governance", journalRead.code ?? "GOVERNANCE_LOG_INVALID", journalRead.message);
  } else {
    journalInfo = {
      exists: journalRead.value.exists,
      count: journalRead.value.count,
      lastSeq: journalRead.value.lastSeq,
    };
  }

  let db = null;
  let dbError = false;
  let items = {
    available: false,
    entries: [],
    total: 0,
    truncated: false,
    profiles: [],
    profilesTotal: 0,
    profilesTruncated: false,
  };
  let tasks = [];
  let governance = { total: 0, pending: 0, stale: false };
  let memoryTablesMissing = false;

  const mainFile = path.join(activeRoot, "data", "main.sqlite");
  if (!existsSync(mainFile)) {
    dbError = true;
    addDegraded("storage", "ACTIVE_DATABASE_MISSING", "活动根缺少主数据库");
  } else {
    try {
      db = new DatabaseSync(mainFile, { readOnly: true });
    } catch (error) {
      dbError = true;
      addDegraded("storage", "DATABASE_READ_FAILED", safeString(error?.message, 160));
    }
  }
  if (db) {
    try {
      const revocationRows = readJournalRows(db);
      if (journalRead.ok) {
        const external = journalRead.value.byOperation;
        for (const row of revocationRows.rows) {
          if (external.get(row.operation_id) !== Number(row.journal_seq)) {
            governance.stale = true;
            break;
          }
        }
        if (!governance.stale && journalRead.value.count < revocationRows.count) {
          governance.stale = true;
        }
      } else {
        governance.stale = revocationRows.count > 0;
      }
      if (governance.stale) {
        addDegraded(
          "governance",
          "GOVERNANCE_LOG_STALE",
          "独立撤权日志未覆盖数据库中的撤权投影",
        );
      }
      governance.total = revocationRows.count;
      governance.pending =
        revocationRows.pending +
        (journalRead.ok
          ? Math.max(0, journalRead.value.count - revocationRows.count)
          : 0);

      items = readMemoryItems(db);
      if (
        !items.available &&
        state &&
        state.status === "active"
      ) {
        memoryTablesMissing = true;
        addDegraded(
          "memory",
          "MEMORY_AUTHORITY_TABLES_MISSING",
          "切换状态要求 memory-v1 表，但主库缺少记忆权威表",
        );
      }
      tasks = readTasks(db, {
        marker,
        restoreTaskStatus,
        journalInfo,
        governance,
      });
    } catch (error) {
      addDegraded("storage", "DATABASE_READ_FAILED", safeString(error?.message, 160));
    } finally {
      try {
        db.close();
      } catch {
        // 只读连接关闭失败不改变只读快照。
      }
    }
  }
  if (tasks.length === 0) {
    tasks.push({
      id: "governance-revocations",
      kind: "governance",
      status: "unknown",
      counts: {
        total: governance.total,
        pending: governance.pending,
        journalCount: journalInfo?.count ?? 0,
        journalLastSeq: journalInfo?.lastSeq ?? 0,
      },
    });
    tasks.push({
      id: "restore-governance",
      kind: "restore",
      status: restoreTaskStatus,
      counts: {
        markerVersion: marker ? marker.version : null,
        lastSeq:
          marker?.governance && Number.isSafeInteger(marker.governance.lastSeq)
            ? marker.governance.lastSeq
            : 0,
        backupWatermark:
          marker?.governance &&
          Number.isSafeInteger(marker.governance.backupWatermark)
            ? marker.governance.backupWatermark
            : 0,
      },
    });
  }

  const backup = await summarizeBackup(backupManager);
  if (backup.available === false && backup.reason === "BACKUP_STATUS_FAILED") {
    addDegraded("backup", "BACKUP_STATUS_FAILED", "备份管理器状态读取失败");
  }
  tasks.push({
    id: "backup",
    kind: "backup",
    status:
      backup.available === false
        ? backup.reason === "BACKUP_STATUS_FAILED"
          ? "unknown"
          : "disabled"
        : backup.activeJobs > 0
          ? "running"
          : backup.enabled
            ? "idle"
            : "disabled",
    counts: {
      activeJobs: backup.activeJobs,
      snapshots: backup.snapshots,
    },
  });

  const journalHealthy =
    journalRead.ok &&
    !governance.stale &&
    (!state || state.status !== "active" || journalRead.value.exists || governance.total === 0);
  const baseFeatures = [
    {
      id: "memory-v1",
      enabled: storageVersion === STORAGE_VERSION_MEMORY_V1 && !stateError,
      status:
        storageVersion === STORAGE_VERSION_MEMORY_V1 && !stateError
          ? "ok"
          : stateError
            ? "degraded"
            : "disabled",
      reason: stateError
        ? "CUTOVER_STATE_INVALID"
        : storageVersion === STORAGE_VERSION_MEMORY_V1
          ? "ACTIVE_MEMORY_V1"
          : "LEGACY_ACTIVE_UNTIL_CUTOVER",
    },
    {
      id: "legacy-write",
      enabled: legacyWritePolicy.allowed,
      status: legacyWritePolicy.allowed ? "degraded" : "disabled",
      reason: legacyWritePolicy.reason,
    },
    {
      id: "single-writer",
      enabled: singleWriter && dualWriteAllowed === false,
      status: "ok",
      reason: "SINGLE_WRITER_DUAL_WRITE_FORBIDDEN",
    },
    {
      id: "cutover-control",
      enabled: true,
      status: controlError || stateError ? "degraded" : "ok",
      reason: controlError
        ? "CONTROL_POINTER_INVALID"
        : stateError
          ? "CUTOVER_STATE_INVALID"
          : "CONTROL_READABLE",
    },
    {
      id: "revocations-journal",
      enabled: journalInfo?.exists === true,
      status: journalHealthy ? "ok" : "degraded",
      reason: journalHealthy
        ? journalInfo?.exists
          ? "JOURNAL_READABLE"
          : "NO_REVOCATIONS_YET"
        : journalRead.ok
          ? "GOVERNANCE_LOG_STALE"
          : "GOVERNANCE_LOG_INVALID",
    },
    {
      id: "restore-governance",
      enabled: !restoreMarkerInvalid,
      status: restoreMarkerInvalid
        ? "degraded"
        : facts.restored && !facts.governanceComplete
          ? "degraded"
          : "ok",
      reason: restoreMarkerInvalid
        ? "RESTORE_MARKER_INVALID"
        : facts.restored && !facts.governanceComplete
          ? marker?.governance?.error ?? "RESTORE_GOVERNANCE_PENDING"
          : "RESTORE_GATE_CLEAR",
    },
    {
      id: "restore-http",
      enabled: providers?.httpRestoreEnabled === true,
      status: providers?.httpRestoreEnabled === true ? "ok" : "disabled",
      reason:
        providers?.httpRestoreEnabled === true
          ? "EXPLICITLY_ENABLED"
          : "DEFAULT_DISABLED",
    },
    {
      id: "backup-scheduler",
      enabled: backup.enabled === true,
      status: backup.available
        ? backup.enabled
          ? "ok"
          : "disabled"
        : backup.reason === "BACKUP_STATUS_FAILED"
          ? "degraded"
          : "unknown",
      reason: backup.available
        ? backup.enabled
          ? "ENABLED"
          : "DISABLED"
        : backup.reason,
    },
  ];
  for (const entry of sanitizeProviderDegraded(providers)) {
    degraded.push(entry);
  }
  const features = providerFeatures(providers, baseFeatures);

  return {
    generatedAt,
    control: {
      revision,
      hasPointer: pointer !== null,
      cutoverId: pointer?.cutoverId ?? null,
      previousRootSet: Boolean(pointer?.previousRoot),
      readable: !controlError,
    },
    storage: {
      storageVersion,
      memoryStorageVersion,
      singleWriter,
      dualWriteAllowed,
      legacyWritePolicy,
      statePresent: state !== null,
      stateError,
      cutoverId: state?.cutoverId ?? null,
      cutoverRevision: state?.cutoverRevision ?? null,
    },
    items,
    profiles: {
      total: items.profilesTotal,
      truncated: items.profilesTruncated,
      entries: items.profiles,
    },
    tasks,
    features,
    degraded,
    restore,
    backup,
    signals: {
      databaseReadable: !dbError,
      memoryTablesComplete: items.available && !memoryTablesMissing,
      journal: journalInfo,
      governance: {
        total: governance.total,
        pending: governance.pending,
        stale: governance.stale,
      },
      outboundAllowed: false,
    },
  };
}
