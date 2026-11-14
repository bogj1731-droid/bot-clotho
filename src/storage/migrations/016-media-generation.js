/**
 * 阶段 7 A4：生成媒体（图片/语音）任务账本。
 *
 * - `media_generation_tasks` 是一次真实生成请求的最小持久状态：候选媒体由
 *   当前轮的 route/来源授权产生，成功后只保存受控资源引用，不保存二进制、
 *   provider 凭据或 URL 签名。
 * - `media_generation_attempts` 记录每次真实发出的 attempt；同一 task 不因
 *   重启/未知状态自动重发，避免重复计费。
 * - `media_generation_usage` 记录本次请求的用量与“配置估价 vs 真实账单”
 *   标记；没有 provider 回执时只写 estimated=1，绝不冒充真实账单。
 */
export const mainSql = `
CREATE TABLE IF NOT EXISTS media_generation_tasks (
  task_id TEXT PRIMARY KEY,
  route_id TEXT NOT NULL,
  bot_account_id TEXT,
  conversation_key TEXT,
  turn_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'audio')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_hash TEXT,
  prompt_chars INTEGER,
  source_keys_json TEXT NOT NULL DEFAULT '[]',
  input_version INTEGER NOT NULL DEFAULT 0,
  access_version INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'succeeded', 'failed', 'unknown', 'cancelled', 'expired')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  resource_id TEXT,
  provider_request_id TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);

CREATE INDEX IF NOT EXISTS media_generation_tasks_route_idx
  ON media_generation_tasks (route_id, status, created_at);
CREATE INDEX IF NOT EXISTS media_generation_tasks_status_idx
  ON media_generation_tasks (status, updated_at);

CREATE TABLE IF NOT EXISTS media_generation_attempts (
  attempt_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'succeeded', 'failed', 'unknown', 'cancelled')),
  http_status INTEGER,
  provider_request_id TEXT,
  error_code TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE (task_id, ordinal),
  UNIQUE (request_id)
);

CREATE INDEX IF NOT EXISTS media_generation_attempts_task_idx
  ON media_generation_attempts (task_id, ordinal);
CREATE INDEX IF NOT EXISTS media_generation_attempts_status_idx
  ON media_generation_attempts (status, started_at);

CREATE TABLE IF NOT EXISTS media_generation_usage (
  usage_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'audio')),
  currency TEXT,
  input_chars INTEGER,
  output_bytes INTEGER,
  estimated INTEGER NOT NULL DEFAULT 1,
  price_micros INTEGER,
  actual_micros INTEGER,
  provider_usage_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS media_generation_usage_task_idx
  ON media_generation_usage (task_id, created_at);
`;

export const yearSql = "SELECT 1;";
