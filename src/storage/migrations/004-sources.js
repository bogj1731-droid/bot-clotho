// 004-sources：阶段2来源治理（source_status/证据/派生依赖/独立撤权日志）。
// 本迁移在 sqlite.js 之外由最终接线统一注册；只新增表、索引与 store_memories
// 治理列，不修改 001/002 的既有列与语义。
//
// 设计要点：
// - source_status 按“完整 routeId + 平台消息 ID（或真实 eventId）”建墓碑；
//   未知来源也可先建墓碑，撤回先到、原文后到时永不复活。
// - revocations 是单调 seq 的治理事实；projection_state=pending 表示跨模块
//   投影未完成，期间调用方必须阻断受影响 route。
// - source_governance 保存日志/投影水位，便于恢复时核对。
// - 年库不需要新增表：治理元数据只落主库，年库正文由 Hub 按来源状态清理。
export const mainSql = `
CREATE TABLE IF NOT EXISTS source_status (
  source_key TEXT PRIMARY KEY,
  route_id TEXT,
  event_id TEXT,
  platform_message_id TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'recalled', 'deleted', 'revoked')),
  audience_json TEXT NOT NULL DEFAULT '{"kind":"none"}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_operation_id TEXT
);

CREATE INDEX IF NOT EXISTS idx_source_status_route
  ON source_status(route_id);
CREATE INDEX IF NOT EXISTS idx_source_status_status
  ON source_status(status);

CREATE TABLE IF NOT EXISTS source_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  source_key TEXT NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN ('observed', 'recalled', 'deleted', 'revoked')),
  version INTEGER NOT NULL,
  operation_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_source_events_key_seq
  ON source_events(source_key, seq);

CREATE TABLE IF NOT EXISTS revocations (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_id TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL
    CHECK (kind IN ('recall', 'delete', 'revoke')),
  journal_seq INTEGER,
  source_keys_json TEXT NOT NULL DEFAULT '[]',
  route_ids_json TEXT NOT NULL DEFAULT '[]',
  affected_route_ids_json TEXT NOT NULL DEFAULT '[]',
  affected_artifact_ids_json TEXT NOT NULL DEFAULT '[]',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  projection_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (projection_state IN ('pending', 'completed')),
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_revocations_projection
  ON revocations(projection_state, seq);

CREATE TABLE IF NOT EXISTS revocation_targets (
  revocation_seq INTEGER NOT NULL REFERENCES revocations(seq),
  target_type TEXT NOT NULL CHECK (target_type IN ('source', 'route')),
  target_id TEXT NOT NULL,
  PRIMARY KEY (revocation_seq, target_type, target_id)
);

CREATE INDEX IF NOT EXISTS idx_revocation_targets_target
  ON revocation_targets(target_type, target_id);

CREATE TABLE IF NOT EXISTS derived_sources (
  artifact_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (artifact_id, source_key)
);

CREATE INDEX IF NOT EXISTS idx_derived_sources_source
  ON derived_sources(source_key);

CREATE TABLE IF NOT EXISTS memory_evidence (
  memory_key TEXT NOT NULL,
  memory_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (memory_key, memory_id, source_key)
);

CREATE INDEX IF NOT EXISTS idx_memory_evidence_source
  ON memory_evidence(source_key);

CREATE TABLE IF NOT EXISTS source_governance (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

ALTER TABLE store_memories
  ADD COLUMN status TEXT NOT NULL DEFAULT 'candidate'
    CHECK (status IN ('confirmed', 'candidate', 'retracted_pending', 'deleted'));
ALTER TABLE store_memories
  ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE store_memories
  ADD COLUMN audience_json TEXT NOT NULL DEFAULT '{"kind":"none"}';

CREATE INDEX IF NOT EXISTS idx_store_memories_status
  ON store_memories(status);
`;

export const yearSql = "SELECT 1;";
