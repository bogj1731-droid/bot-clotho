/**
 * Clotho 12-Cutover 常量：备份授权格式、控制面文件、恢复治理水位与数据类别。
 *
 * 只描述控制面格式与只读清单；不保存正文、秘密或真实账号信息。
 */
export const AUTHORITY_FORMAT_VERSION = 1;
export const BACKUP_FORMAT_VERSION = 2;
export const BACKUP_MIN_FORMAT_VERSION = 1;
export const GOVERNANCE_LOG_VERSION = 2;

// T12 读取 MemoryStore v1 与当前迁移上限；未来迁移必须同时更新此上限、
// 数据类别与授权校验，否则新 schema 备份会被拒绝而不是静默降级。
export const AUTHORITY_MIN_SCHEMA_VERSION = 17;
export const AUTHORITY_MAX_READABLE_SCHEMA_VERSION = 19;

export const STORAGE_VERSION_LEGACY = "legacy";
export const STORAGE_VERSION_MEMORY_V1 = "memory-v1";

export const CUTOVER_STATE_REL = "data/cutover-state.json";
export const CUTOVER_CONTROL_DIR_REL = ".cutover-control";
export const ACTIVE_ROOT_FILE = "active-root.json";
export const CUTOVER_OPERATIONS_FILE = "cutover-operations.json";
export const RESTORE_OPERATIONS_FILE = "restore-operations.json";
export const RESTORE_OPERATION_PREFIX = "restore:";
export const REVOCATIONS_REL = "data/revocations.jsonl";
export const MANIFEST_FILE = "manifest.json";
export const COMPLETE_FILE = "complete.json";
export const MAX_CONTROL_OPERATIONS = 500;

export const CUTOVER_STATE_VERSION = 1;
export const CONTROL_POINTER_VERSION = 1;

export const MEMORY_AUTHORITY_TABLES = Object.freeze([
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
]);

// 备份清单中必须列出并计数的新权威数据类别；表名来自已注册迁移，
// 查询前逐个核对 sqlite_master，不存在时记为 present=false。
export const AUTHORITY_DATA_CLASSES = Object.freeze([
  Object.freeze({
    id: "memory",
    version: 1,
    tables: MEMORY_AUTHORITY_TABLES,
  }),
  Object.freeze({
    id: "learning",
    version: 1,
    tables: Object.freeze([
      "learning_epochs",
      "learning_watermarks",
      "learning_jobs",
      "learning_inputs",
      "learning_documents",
      "learning_imports",
    ]),
  }),
  Object.freeze({
    id: "governance",
    version: 1,
    tables: Object.freeze(["revocations", "revocation_targets"]),
  }),
  Object.freeze({
    id: "sources",
    version: 1,
    tables: Object.freeze([
      "source_status",
      "source_events",
      "derived_sources",
      "memory_evidence",
      "source_governance",
    ]),
  }),
  Object.freeze({
    id: "identity",
    version: 1,
    tables: Object.freeze([
      "identity_link_history",
      "identity_operations",
      "binding_requests",
      "identity_aliases",
      "identity_private_shares",
      "auxiliary_profiles",
    ]),
  }),
]);

export const DATA_CLASS_IDS = Object.freeze(
  AUTHORITY_DATA_CLASSES.map((entry) => entry.id),
);

export const RESTORE_MARKER_REL_LOCAL = "data/restore-state.json";
