/**
 * 06-Evolution：人格演化与自我记忆（主库）。
 *
 * - `persona_traits` 是每个角色、每个维度的当前投影；`original` 与
 *   `baseline_rev` 永久可定位最初版本，`stable` 是慢速回拉基准。
 * - `persona_evidence` 是来源明确、可撤销的最小经历；同一角色+维度+事件只
 *   记一次（跨账号观察到同一事件也合并）。
 * - `persona_windows` 保存每个已结算自然周的计算快照，使后续改速、撤销与
 *   重放不必重读聊天，也不会改写历史。
 * - `persona_changes` 保存所有对外可见的数值变化；同窗口同运算仅一条有效记录。
 * - `persona_stabilization_proposals` 保存四周稳定化提案与人工决定。
 * - `persona_manual_overrides` 保存人工覆盖；覆盖不覆盖原始投影。
 * - `persona_self_memory` / `persona_self_memory_revisions` 保存自我记忆及修订历史。
 *
 * 本文件只建表/索引；版本写入由 sqlite.js 统一负责。由于 T06 写权限不包含
 * sqlite.js，服务在缺少表时会幂等执行本 SQL（见 evolution-service.js），
 * 集成方仍需把 018 注册进 MIGRATIONS 以完成正式迁移版本记录。
 */
export const mainSql = `
CREATE TABLE IF NOT EXISTS persona_traits (
  persona_id TEXT NOT NULL,
  trait_key TEXT NOT NULL,
  trait_type TEXT NOT NULL
    CHECK (trait_type IN ('interest', 'initiative', 'group_participation')),
  baseline_rev TEXT,
  original REAL NOT NULL CHECK (original >= 0 AND original <= 1),
  package_value REAL NOT NULL CHECK (package_value >= 0 AND package_value <= 1),
  initial_stable REAL NOT NULL CHECK (initial_stable >= 0 AND initial_stable <= 1),
  stable REAL NOT NULL CHECK (stable >= 0 AND stable <= 1),
  initial_current REAL NOT NULL CHECK (initial_current >= 0 AND initial_current <= 1),
  current REAL NOT NULL CHECK (current >= 0 AND current <= 1),
  last_window TEXT,
  paused INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
  rev INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (persona_id, trait_key)
);

CREATE TABLE IF NOT EXISTS persona_evidence (
  evidence_id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  trait_key TEXT NOT NULL,
  episode_id TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  source_version TEXT,
  identity_id TEXT,
  account_id TEXT,
  event_id TEXT,
  sign INTEGER NOT NULL CHECK (sign IN (-1, 1)),
  decision TEXT NOT NULL DEFAULT 'pending'
    CHECK (decision IN ('pending', 'approved', 'rejected', 'invalidated')),
  scope TEXT NOT NULL DEFAULT 'persona'
    CHECK (scope IN ('persona', 'scene')),
  scene_ref TEXT,
  local_date TEXT NOT NULL,
  window_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_by TEXT,
  reason TEXT,
  memory_id TEXT,
  late INTEGER NOT NULL DEFAULT 0 CHECK (late IN (0, 1)),
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  rev INTEGER NOT NULL DEFAULT 0,
  UNIQUE (persona_id, trait_key, episode_id)
);

CREATE INDEX IF NOT EXISTS persona_evidence_window_idx
  ON persona_evidence (persona_id, trait_key, window_id, decision, late);
CREATE INDEX IF NOT EXISTS persona_evidence_source_idx
  ON persona_evidence (persona_id, source_ref, source_version);
CREATE INDEX IF NOT EXISTS persona_evidence_memory_idx
  ON persona_evidence (memory_id);

CREATE TABLE IF NOT EXISTS persona_windows (
  persona_id TEXT NOT NULL,
  trait_key TEXT NOT NULL,
  window_id TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  local_dates_json TEXT NOT NULL DEFAULT '[]',
  p INTEGER NOT NULL,
  n INTEGER NOT NULL,
  distinct_dates INTEGER NOT NULL,
  qualifying INTEGER NOT NULL CHECK (qualifying IN (0, 1)),
  direction INTEGER NOT NULL CHECK (direction IN (-1, 0, 1)),
  applied_speed TEXT NOT NULL
    CHECK (applied_speed IN ('paused', 'slow', 'normal')),
  step REAL NOT NULL,
  delta_d REAL NOT NULL,
  before_value REAL NOT NULL,
  after_evidence REAL NOT NULL,
  pull REAL NOT NULL,
  next_value REAL NOT NULL,
  stable_before REAL NOT NULL,
  stable_after REAL NOT NULL,
  support_ref TEXT,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'applied'
    CHECK (status IN ('applied', 'noop', 'revoked')),
  replay_rev INTEGER NOT NULL DEFAULT 0,
  settled_at INTEGER NOT NULL,
  PRIMARY KEY (persona_id, trait_key, window_id)
);

CREATE INDEX IF NOT EXISTS persona_windows_range_idx
  ON persona_windows (persona_id, trait_key, window_start);

CREATE TABLE IF NOT EXISTS persona_changes (
  change_id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  trait_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'evidence_delta', 'baseline_pull', 'stabilize', 'stabilize_revoke',
    'manual_override', 'override_clear', 'override_revoke', 'replay',
    'package_adopt', 'package_keep', 'pause', 'resume'
  )),
  window_id TEXT,
  delta REAL NOT NULL DEFAULT 0,
  applied_speed TEXT,
  support_ref TEXT,
  before_rev INTEGER NOT NULL,
  after_rev INTEGER NOT NULL,
  before_value REAL,
  after_value REAL,
  status TEXT NOT NULL DEFAULT 'applied'
    CHECK (status IN ('applied', 'reversed', 'invalidated')),
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS persona_changes_window_kind_unique
  ON persona_changes (persona_id, trait_key, window_id, kind)
  WHERE window_id IS NOT NULL AND status = 'applied';
CREATE INDEX IF NOT EXISTS persona_changes_support_idx
  ON persona_changes (persona_id, trait_key, support_ref);
CREATE INDEX IF NOT EXISTS persona_changes_time_idx
  ON persona_changes (persona_id, trait_key, created_at);

CREATE TABLE IF NOT EXISTS persona_stabilization_proposals (
  proposal_id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  trait_key TEXT NOT NULL,
  direction INTEGER NOT NULL CHECK (direction IN (-1, 1)),
  window_ids_json TEXT NOT NULL,
  weekly_json TEXT NOT NULL,
  proposed_stable REAL NOT NULL CHECK (proposed_stable >= 0 AND proposed_stable <= 1),
  base_trait_rev INTEGER NOT NULL,
  base_stable REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'rejected', 'invalidated', 'superseded')),
  decided_by TEXT,
  decided_at INTEGER,
  reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS persona_stabilization_pending_unique
  ON persona_stabilization_proposals (persona_id, trait_key)
  WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS persona_stabilization_trait_idx
  ON persona_stabilization_proposals (persona_id, trait_key, created_at);

CREATE TABLE IF NOT EXISTS persona_manual_overrides (
  persona_id TEXT NOT NULL,
  trait_key TEXT NOT NULL,
  value REAL NOT NULL CHECK (value >= 0 AND value <= 1),
  operator TEXT,
  reason TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  rev INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (persona_id, trait_key)
);

CREATE TABLE IF NOT EXISTS persona_self_memory (
  memory_id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'claim' CHECK (kind = 'claim'),
  owner TEXT NOT NULL CHECK (owner = 'self'),
  predicate TEXT NOT NULL CHECK (predicate = 'self_experience'),
  narrative TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  event_refs_json TEXT NOT NULL DEFAULT '[]',
  evidence_type TEXT NOT NULL
    CHECK (evidence_type IN ('sent_message', 'reviewed_experience')),
  confirmation_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (confirmation_status IN ('pending', 'confirmed', 'rejected', 'corrected', 'forgotten')),
  source_ref TEXT NOT NULL,
  source_version TEXT,
  identity_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'scene'
    CHECK (visibility IN ('persona', 'scene')),
  scope_key TEXT,
  audience_json TEXT NOT NULL DEFAULT '{}',
  subject TEXT,
  purposes_json TEXT NOT NULL DEFAULT '["prompt","recall"]',
  rev INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS persona_self_memory_owner_idx
  ON persona_self_memory (persona_id, confirmation_status, occurred_at);

CREATE TABLE IF NOT EXISTS persona_self_memory_revisions (
  memory_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  narrative TEXT NOT NULL,
  confirmation_status TEXT NOT NULL,
  event_refs_json TEXT NOT NULL DEFAULT '[]',
  audience_json TEXT NOT NULL DEFAULT '{}',
  subject TEXT,
  purposes_json TEXT NOT NULL DEFAULT '[]',
  changed_at INTEGER NOT NULL,
  change_kind TEXT NOT NULL,
  changed_by TEXT,
  PRIMARY KEY (memory_id, rev)
);
`;

export const yearSql = "SELECT 1;";

/**
 * 幂等建表兼容入口（T06 写权限不含 sqlite.js 时使用）。
 * 正式集成应把本迁移注册进 `MIGRATIONS`，并由 SqliteStorage.applyMigrations
 * 记录版本；这里只在表缺失时补建，不冒充正式迁移记录。
 *
 * @param {import("node:sqlite").DatabaseSync} db
 */
export function ensureEvolutionSchema(db) {
  if (!db || typeof db.exec !== "function") {
    throw new TypeError("db must provide exec(sql)");
  }
  db.exec(mainSql);
}
