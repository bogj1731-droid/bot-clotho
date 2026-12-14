// 017-memory-v1：Clotho 01 MemoryStore 主库迁移（记忆对象/修订/证据组/父子派生/边/
// 画像字段/旧 ID 映射/操作幂等/失效投影/迁移续跑状态）。
//
// 边界：
// - 只追加新表、索引与守卫触发器；不改 001–016 既有表结构与旧 Store 读写语义。
// - 年库保持原事件结构，不新增记忆正文表（yearSql 只占位）。
// - 身份/归属只存显式列；稳定 ID 是不透明随机值，不编码 persona/owner/audience。
// - 修订正文列由触发器保证不可原地改写；head_rev 每次只能 +1。
export const mainSql = `
CREATE TABLE IF NOT EXISTS mem_objects (
  id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN ('claim', 'entity', 'anchor', 'edge', 'profile')),
  owner_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  audience_json TEXT NOT NULL,
  head_rev INTEGER NOT NULL DEFAULT 0 CHECK (head_rev >= 0),
  protected INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0, 1)),
  protection_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_objects_owner
  ON mem_objects(persona_id, owner_key, kind);
CREATE INDEX IF NOT EXISTS idx_mem_objects_scope
  ON mem_objects(persona_id, scope_key, kind);

CREATE TABLE IF NOT EXISTS mem_revisions (
  id TEXT NOT NULL REFERENCES mem_objects(id),
  rev INTEGER NOT NULL CHECK (rev >= 1),
  value_json TEXT NOT NULL,
  fact_state TEXT NOT NULL
    CHECK (fact_state IN ('reported', 'planned', 'occurred', 'cancelled')),
  basis_kind TEXT NOT NULL
    CHECK (basis_kind IN (
      'self_statement',
      'reported_by_other',
      'observation',
      'own_delivered',
      'manual',
      'legacy_unknown'
    )),
  importance INTEGER NOT NULL DEFAULT 5 CHECK (importance BETWEEN 1 AND 10),
  occurred_from INTEGER,
  occurred_to INTEGER,
  learned_at INTEGER NOT NULL,
  valid_from INTEGER,
  valid_to INTEGER,
  last_confirmed_at INTEGER,
  disposition TEXT NOT NULL DEFAULT 'active'
    CHECK (disposition IN (
      'active',
      'changed',
      'wrong',
      'withdrawn',
      'capacity_evicted',
      'forgotten'
    )),
  disposition_reason TEXT,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('candidate', 'confirmed', 'retracted_pending', 'blocked')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, rev)
);

CREATE INDEX IF NOT EXISTS idx_mem_revisions_status
  ON mem_revisions(status, disposition);

CREATE TRIGGER IF NOT EXISTS trg_mem_revisions_identity_immutable
BEFORE UPDATE OF id, rev ON mem_revisions
BEGIN
  SELECT RAISE(ABORT, 'MEM_REVISION_IDENTITY_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_mem_revisions_content_immutable
BEFORE UPDATE OF value_json, fact_state, basis_kind, importance,
  occurred_from, occurred_to, learned_at ON mem_revisions
BEGIN
  SELECT RAISE(ABORT, 'MEM_REVISION_IMMUTABLE');
END;

CREATE TRIGGER IF NOT EXISTS trg_mem_objects_head_rev_step
BEFORE UPDATE OF head_rev ON mem_objects
WHEN NEW.head_rev != OLD.head_rev + 1
BEGIN
  SELECT RAISE(ABORT, 'MEM_HEAD_REV_STEP');
END;

CREATE TABLE IF NOT EXISTS mem_support_sets (
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  set_id TEXT NOT NULL,
  artifact_id TEXT NOT NULL UNIQUE,
  audience_json TEXT NOT NULL,
  evidence_kind TEXT NOT NULL,
  locators_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, rev, set_id),
  FOREIGN KEY (id, rev) REFERENCES mem_revisions(id, rev)
);

CREATE TABLE IF NOT EXISTS mem_parents (
  child_id TEXT NOT NULL,
  child_rev INTEGER NOT NULL,
  set_id TEXT NOT NULL,
  parent_id TEXT NOT NULL,
  parent_rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (child_id, child_rev, set_id, parent_id, parent_rev),
  FOREIGN KEY (child_id, child_rev, set_id)
    REFERENCES mem_support_sets(id, rev, set_id)
);

CREATE INDEX IF NOT EXISTS idx_mem_parents_parent
  ON mem_parents(parent_id, parent_rev);

CREATE TABLE IF NOT EXISTS mem_edges (
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  persona_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  predicate TEXT NOT NULL,
  to_id TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1 CHECK (weight >= 0 AND weight <= 1),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, rev),
  FOREIGN KEY (id, rev) REFERENCES mem_revisions(id, rev)
);

CREATE INDEX IF NOT EXISTS idx_mem_edges_from
  ON mem_edges(from_id, predicate);
CREATE INDEX IF NOT EXISTS idx_mem_edges_to
  ON mem_edges(to_id, predicate);

CREATE TABLE IF NOT EXISTS mem_profile_fields (
  persona_id TEXT NOT NULL,
  profile_kind TEXT NOT NULL
    CHECK (profile_kind IN ('personal', 'member', 'group', 'impression')),
  subject_key TEXT NOT NULL,
  context_key TEXT NOT NULL,
  field_key TEXT NOT NULL,
  field_category TEXT NOT NULL DEFAULT 'self_report'
    CHECK (field_category IN ('self_report', 'observation', 'impression')),
  scope_key TEXT NOT NULL,
  object_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (
    persona_id,
    profile_kind,
    subject_key,
    context_key,
    field_key,
    scope_key
  )
);

CREATE INDEX IF NOT EXISTS idx_mem_profile_fields_object
  ON mem_profile_fields(object_id);

CREATE TABLE IF NOT EXISTS mem_legacy_map (
  map_id TEXT PRIMARY KEY,
  old_source TEXT NOT NULL,
  old_scope TEXT NOT NULL,
  old_id TEXT NOT NULL,
  disposition TEXT NOT NULL
    CHECK (disposition IN ('imported', 'held', 'blocked')),
  reason TEXT,
  persona_id TEXT,
  snapshot_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (old_source, old_scope, old_id)
);

CREATE INDEX IF NOT EXISTS idx_mem_legacy_map_disposition
  ON mem_legacy_map(disposition);

CREATE TABLE IF NOT EXISTS mem_legacy_targets (
  map_id TEXT NOT NULL REFERENCES mem_legacy_map(map_id),
  object_id TEXT NOT NULL,
  PRIMARY KEY (map_id, object_id)
);

CREATE INDEX IF NOT EXISTS idx_mem_legacy_targets_object
  ON mem_legacy_targets(object_id);

CREATE TABLE IF NOT EXISTS mem_write_ops (
  op_id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  action TEXT NOT NULL,
  input_digest TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('applied', 'stale', 'held')),
  result_json TEXT NOT NULL,
  object_id TEXT,
  revision INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_write_ops_object
  ON mem_write_ops(object_id);

CREATE TABLE IF NOT EXISTS mem_revision_invalidations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL,
  persona_id TEXT NOT NULL,
  object_id TEXT NOT NULL,
  through_rev INTEGER NOT NULL CHECK (through_rev >= 0),
  mode TEXT NOT NULL
    CHECK (mode IN ('invalidate_current', 'wrong', 'withdrawn', 'forget')),
  reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (operation_id, object_id, through_rev, mode)
);

CREATE INDEX IF NOT EXISTS idx_mem_revision_invalidations_object
  ON mem_revision_invalidations(persona_id, object_id);

CREATE TABLE IF NOT EXISTS mem_migration_state (
  source TEXT PRIMARY KEY,
  snapshot_ref TEXT,
  cursor TEXT,
  updated_at INTEGER NOT NULL
);
`;

export const yearSql = "SELECT 1;";
