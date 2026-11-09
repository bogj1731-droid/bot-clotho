// 候选动作的持久化队列。候选只记录“想做什么”和治理版本，不保存提示词、
// 模型输出或收件人正文；执行器与调试 overlay 都只在内存，重启不自动重放。
export const mainSql = `
CREATE TABLE IF NOT EXISTS action_candidates (
  candidate_id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  turn_id TEXT,
  route_id TEXT NOT NULL DEFAULT '',
  bucket TEXT NOT NULL,
  priority INTEGER NOT NULL,
  status TEXT NOT NULL,
  source_keys_json TEXT NOT NULL DEFAULT '[]',
  input_json TEXT NOT NULL DEFAULT '{}',
  input_version INTEGER NOT NULL DEFAULT 0,
  access_version INTEGER NOT NULL DEFAULT 0,
  permission_version INTEGER NOT NULL DEFAULT 0,
  debug_session_id TEXT,
  debug_version INTEGER,
  ignore_cost INTEGER NOT NULL DEFAULT 0,
  not_before INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  attempt INTEGER NOT NULL DEFAULT 0,
  result_json TEXT,
  error_code TEXT,
  error_message TEXT,
  cancelled_at INTEGER,
  cancel_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_action_candidates_route_status
  ON action_candidates (route_id, status);
CREATE INDEX IF NOT EXISTS idx_action_candidates_status_due
  ON action_candidates (status, not_before, priority);
`;

// 候选队列只在主库；年库不保存调试/动作状态。
export const yearSql = "SELECT 1;";
