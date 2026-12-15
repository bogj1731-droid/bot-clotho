// 019-profile-schema：04-Profiles 正式主库迁移。
// 画像表与索引由本迁移唯一建表；ProfileService 不再服务内隐式建表。
// 年库不存画像正文，只占位。
export const mainSql = `
CREATE TABLE IF NOT EXISTS profile_fields (
  field_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL
    CHECK (kind IN ('personal', 'member', 'group', 'impression')),
  subject_key TEXT NOT NULL,
  context_key TEXT NOT NULL DEFAULT '',
  persona_id TEXT NOT NULL DEFAULT 'default',
  field_key TEXT NOT NULL,
  label TEXT,
  owner_identity_id TEXT,
  owner_route_id TEXT,
  audience_json TEXT NOT NULL DEFAULT '{"kind":"none"}',
  identity_version INTEGER NOT NULL DEFAULT 0,
  permission_version INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_confirmation'
    CHECK (status IN ('active', 'pending_confirmation', 'blocked', 'retracted', 'forgotten')),
  value TEXT,
  category TEXT NOT NULL DEFAULT 'observation'
    CHECK (category IN ('self_report', 'observation', 'impression')),
  validity TEXT NOT NULL DEFAULT 'current'
    CHECK (validity IN ('current', 'past')),
  evidence_count INTEGER NOT NULL DEFAULT 0,
  independent_count INTEGER NOT NULL DEFAULT 0,
  actor_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (kind, subject_key, context_key, persona_id, field_key)
);

CREATE INDEX IF NOT EXISTS profile_fields_subject_idx
  ON profile_fields (kind, subject_key, status);
CREATE INDEX IF NOT EXISTS profile_fields_owner_idx
  ON profile_fields (owner_identity_id, owner_route_id, status);

CREATE TABLE IF NOT EXISTS profile_field_versions (
  field_id TEXT NOT NULL REFERENCES profile_fields(field_id) ON DELETE CASCADE,
  rev INTEGER NOT NULL,
  value TEXT,
  label TEXT,
  category TEXT NOT NULL
    CHECK (category IN ('self_report', 'observation', 'impression')),
  status TEXT NOT NULL
    CHECK (status IN ('active', 'superseded', 'wrong', 'retracted', 'pending_confirmation', 'forgotten', 'blocked')),
  validity TEXT NOT NULL DEFAULT 'current'
    CHECK (validity IN ('current', 'past')),
  origin TEXT NOT NULL DEFAULT 'observation'
    CHECK (origin IN ('observation', 'self_report', 'correction', 'rebuild')),
  reason TEXT,
  evidence_ref TEXT,
  evidence_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  retired_at INTEGER,
  retired_reason TEXT,
  identity_version INTEGER NOT NULL DEFAULT 0,
  permission_version INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (field_id, rev)
);

CREATE INDEX IF NOT EXISTS profile_versions_status_idx
  ON profile_field_versions (field_id, status, rev);

CREATE TABLE IF NOT EXISTS profile_evidence (
  evidence_id TEXT PRIMARY KEY,
  field_id TEXT NOT NULL REFERENCES profile_fields(field_id) ON DELETE CASCADE,
  field_rev INTEGER NOT NULL,
  source_key TEXT,
  source_version INTEGER NOT NULL DEFAULT 1,
  fragment_key TEXT NOT NULL,
  independent_key TEXT NOT NULL,
  actor_key TEXT NOT NULL DEFAULT '',
  excerpt TEXT,
  occurred_at INTEGER,
  revoked_at INTEGER,
  revoked_reason TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (field_id, fragment_key)
);

CREATE INDEX IF NOT EXISTS profile_evidence_field_idx
  ON profile_evidence (field_id, revoked_at);
CREATE INDEX IF NOT EXISTS profile_evidence_source_idx
  ON profile_evidence (source_key, revoked_at);

CREATE TABLE IF NOT EXISTS profile_forgets (
  forget_id TEXT PRIMARY KEY,
  field_id TEXT,
  subject_key TEXT NOT NULL,
  persona_id TEXT NOT NULL DEFAULT 'default',
  field_key TEXT,
  object_id TEXT,
  through_rev INTEGER NOT NULL DEFAULT 0,
  mode TEXT NOT NULL DEFAULT 'field'
    CHECK (mode IN ('field', 'subject', 'actor', 'all')),
  created_by TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS profile_forgets_field_idx
  ON profile_forgets (field_id, through_rev);
CREATE INDEX IF NOT EXISTS profile_forgets_subject_idx
  ON profile_forgets (subject_key, field_key, through_rev);

CREATE TABLE IF NOT EXISTS profile_epochs (
  scope_key TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profile_dirty (
  scope_key TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  field_key TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  consumed_at INTEGER,
  PRIMARY KEY (scope_key, subject_key, field_key)
);

CREATE INDEX IF NOT EXISTS profile_dirty_pending_idx
  ON profile_dirty (scope_key, consumed_at);

CREATE TABLE IF NOT EXISTS profile_rebuild_jobs (
  job_id TEXT PRIMARY KEY,
  subject_key TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  dirty_keys_json TEXT NOT NULL DEFAULT '[]',
  base_epoch INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'committed', 'stale', 'empty', 'failed')),
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profile_retraction_tombstones (
  source_key TEXT PRIMARY KEY,
  route_id TEXT,
  kind TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS profile_audit_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  field_id TEXT,
  subject_key TEXT,
  action TEXT NOT NULL,
  from_rev INTEGER,
  to_rev INTEGER,
  actor_identity_id TEXT,
  intent TEXT,
  reason TEXT,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS profile_audit_field_idx
  ON profile_audit_events (field_id, created_at);
`;

export const yearSql = "SELECT 1;";
