// 001-initial：build.md §5.5 的主库与年库逻辑schema。
// 只负责建表/索引；迁移版本记录由 sqlite.js 统一写入 schema_migrations。
// 跨年/跨库关联（events.route_id -> routes 等）通过 repository 解析，这里不声明跨库外键。

export const mainSql = `
CREATE TABLE IF NOT EXISTS identities (
  id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'merged', 'deleted')),
  version INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS platform_links (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  external_id TEXT NOT NULL,
  identity_id TEXT NOT NULL REFERENCES identities(id),
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  UNIQUE (platform, namespace, external_id)
);
CREATE INDEX IF NOT EXISTS idx_platform_links_identity
  ON platform_links(identity_id);

CREATE TABLE IF NOT EXISTS routes (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  bot_account_id TEXT NOT NULL,
  kind TEXT NOT NULL
    CHECK (kind IN ('private', 'group', 'qzone_thread')),
  external_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  UNIQUE (platform, namespace, bot_account_id, kind, external_id)
);

CREATE TABLE IF NOT EXISTS event_locator (
  event_id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  year INTEGER NOT NULL,
  local_seq INTEGER NOT NULL,
  route_id TEXT NOT NULL REFERENCES routes(id),
  sender_link_id TEXT REFERENCES platform_links(id),
  occurred_at INTEGER NOT NULL,
  process_state TEXT NOT NULL DEFAULT 'pending'
    CHECK (process_state IN ('pending', 'handled', 'suppressed'))
);
CREATE INDEX IF NOT EXISTS idx_event_locator_year_seq
  ON event_locator(year, local_seq);
CREATE INDEX IF NOT EXISTS idx_event_locator_route_time
  ON event_locator(route_id, occurred_at);

CREATE TABLE IF NOT EXISTS turns (
  id TEXT PRIMARY KEY,
  route_id TEXT NOT NULL REFERENCES routes(id),
  source_ids_json TEXT NOT NULL DEFAULT '[]',
  input_version INTEGER NOT NULL DEFAULT 0,
  access_version INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'collecting'
    CHECK (state IN (
      'collecting', 'generating', 'planned',
      'completed', 'cancelled', 'failed'
    )),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_turns_route_state ON turns(route_id, state);

CREATE TABLE IF NOT EXISTS delivery_plans (
  id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL REFERENCES turns(id),
  candidate_id TEXT,
  route_id TEXT NOT NULL REFERENCES routes(id),
  input_version INTEGER NOT NULL DEFAULT 0,
  access_version INTEGER NOT NULL DEFAULT 0,
  debug_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_plans_route_status
  ON delivery_plans(route_id, status);

CREATE TABLE IF NOT EXISTS delivery_units (
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES delivery_plans(id),
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN (
      'pending', 'sending', 'sent', 'failed', 'unknown', 'cancelled'
    )),
  platform_message_id TEXT,
  updated_at INTEGER NOT NULL,
  UNIQUE (plan_id, ordinal)
);

CREATE TABLE IF NOT EXISTS delivery_attempts (
  id TEXT PRIMARY KEY,
  unit_id TEXT NOT NULL REFERENCES delivery_units(id),
  attempt_no INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  status TEXT NOT NULL,
  error_code TEXT,
  UNIQUE (unit_id, attempt_no)
);

CREATE TABLE IF NOT EXISTS projection_offsets (
  projector TEXT NOT NULL,
  year INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (projector, year)
);

CREATE TABLE IF NOT EXISTS outbox_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  source_key TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER,
  UNIQUE (kind, source_key)
);
CREATE INDEX IF NOT EXISTS idx_outbox_jobs_state_next
  ON outbox_jobs(state, next_at);

CREATE TABLE IF NOT EXISTS import_records (
  batch_id TEXT NOT NULL,
  source_file TEXT NOT NULL,
  record_key TEXT NOT NULL,
  target_id TEXT,
  status TEXT NOT NULL,
  error_code TEXT,
  UNIQUE (source_file, record_key)
);
CREATE INDEX IF NOT EXISTS idx_import_records_batch
  ON import_records(batch_id);
`;

export const yearSql = `
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  dedupe_key TEXT NOT NULL UNIQUE,
  route_id TEXT NOT NULL,
  sender_link_id TEXT,
  kind TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  platform_message_id TEXT,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  segments_json TEXT NOT NULL DEFAULT '[]',
  reply_to_key TEXT,
  audience_json TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_route_time
  ON events(route_id, occurred_at, id);
CREATE INDEX IF NOT EXISTS idx_events_sender_time
  ON events(sender_link_id, occurred_at, id);

CREATE TABLE IF NOT EXISTS event_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  event_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  operation_key TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_audit_event
  ON event_audit(event_id);
`;
