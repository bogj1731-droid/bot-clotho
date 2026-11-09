/**
 * 007：关系亲近度、角色作息计划、会话活动与夜间联系批次。
 *
 * 只新增本批需要的持久表，不注册到 SqliteStorage.MIGRATIONS。
 * 身份合并/拆分的来源归属由 RelationshipService 维护；这里不复制其他模块的表。
 */

export const mainSql = `
CREATE TABLE IF NOT EXISTS relationships (
  subject_key TEXT PRIMARY KEY,
  subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'group')),
  subject_id TEXT NOT NULL,
  base_closeness INTEGER NOT NULL CHECK (base_closeness BETWEEN 0 AND 100),
  closeness INTEGER NOT NULL CHECK (closeness BETWEEN 0 AND 100),
  heat INTEGER NOT NULL DEFAULT 0 CHECK (heat BETWEEN 0 AND 100),
  contact_preference TEXT,
  known INTEGER NOT NULL DEFAULT 0 CHECK (known IN (0, 1)),
  merged_into TEXT REFERENCES relationships(subject_key),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (subject_type, subject_id)
);

CREATE TABLE IF NOT EXISTS relationship_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_key TEXT NOT NULL REFERENCES relationships(subject_key),
  source_key TEXT NOT NULL,
  reason TEXT NOT NULL,
  delta INTEGER NOT NULL DEFAULT 0,
  heat_delta INTEGER NOT NULL DEFAULT 0,
  impression_delta INTEGER NOT NULL DEFAULT 0,
  valid_turn INTEGER NOT NULL DEFAULT 0 CHECK (valid_turn IN (0, 1)),
  contact_preference TEXT,
  applied INTEGER NOT NULL DEFAULT 1 CHECK (applied IN (0, 1)),
  applied_closeness_delta INTEGER NOT NULL DEFAULT 0,
  applied_heat_delta INTEGER NOT NULL DEFAULT 0,
  applied_impression_delta INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  applied_at INTEGER,
  invalidated_at INTEGER,
  invalidate_reason TEXT,
  UNIQUE (subject_key, source_key, reason)
);

CREATE INDEX IF NOT EXISTS relationship_changes_subject_idx
  ON relationship_changes (subject_key, applied, id);
CREATE INDEX IF NOT EXISTS relationship_changes_source_idx
  ON relationship_changes (source_key, applied);

CREATE TABLE IF NOT EXISTS impression_windows (
  subject_key TEXT PRIMARY KEY REFERENCES relationships(subject_key),
  started_at INTEGER,
  ends_at INTEGER,
  valid_turns INTEGER NOT NULL DEFAULT 0,
  adjustment INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'collecting', 'closed')),
  close_reason TEXT,
  closed_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rhythm_days (
  persona_id TEXT NOT NULL,
  local_date TEXT NOT NULL,
  timezone TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (persona_id, local_date)
);

CREATE TABLE IF NOT EXISTS conversation_state (
  route_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  mode TEXT NOT NULL DEFAULT 'normal' CHECK (mode IN ('normal', 'takeover', 'support')),
  last_user_at INTEGER,
  last_bot_at INTEGER,
  takeover_until INTEGER,
  support_state TEXT,
  support_expires_at INTEGER,
  care_state TEXT NOT NULL DEFAULT 'none'
    CHECK (care_state IN ('none', 'unresolved', 'claimed', 'resolved', 'invalidated')),
  care_sources_json TEXT NOT NULL DEFAULT '[]',
  care_set_at INTEGER,
  care_claimed_at INTEGER,
  care_resolved_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS night_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  route_id TEXT NOT NULL REFERENCES conversation_state(route_id),
  window_start INTEGER NOT NULL,
  window_ms INTEGER NOT NULL DEFAULT 600000 CHECK (window_ms > 0),
  last_event_at INTEGER NOT NULL,
  effective_count INTEGER NOT NULL DEFAULT 0 CHECK (effective_count >= 0),
  draw_result TEXT CHECK (draw_result IS NULL OR draw_result IN ('pass', 'fail')),
  draw_at INTEGER,
  retry_after INTEGER,
  care_state TEXT NOT NULL DEFAULT 'none'
    CHECK (care_state IN ('none', 'unresolved', 'claimed', 'resolved', 'invalidated')),
  closed_at INTEGER,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS night_batches_one_open_idx
  ON night_batches (route_id) WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS night_batches_route_idx
  ON night_batches (route_id, id DESC);

CREATE TABLE IF NOT EXISTS activity_events (
  route_id TEXT NOT NULL REFERENCES conversation_state(route_id),
  event_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  text_digest TEXT NOT NULL,
  effective INTEGER NOT NULL DEFAULT 1 CHECK (effective IN (0, 1)),
  counted_batch_id INTEGER REFERENCES night_batches(id),
  PRIMARY KEY (route_id, event_id)
);

CREATE INDEX IF NOT EXISTS activity_events_batch_idx
  ON activity_events (counted_batch_id);
CREATE INDEX IF NOT EXISTS activity_events_source_idx
  ON activity_events (route_id, source_key);

CREATE TABLE IF NOT EXISTS activity_bot_units (
  route_id TEXT NOT NULL REFERENCES conversation_state(route_id),
  unit_id TEXT NOT NULL,
  noted_at INTEGER NOT NULL,
  PRIMARY KEY (route_id, unit_id)
);

CREATE TABLE IF NOT EXISTS relationship_operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS activity_operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

export const yearSql = "SELECT 1;";
