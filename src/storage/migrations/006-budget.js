// 006 预算请求账本（阶段3 A1-budget）。
//
// 设计：主库持久每次预算请求的预占、提交、结算状态；金额为微货币整数，
// 计数为 token 整数，未知一律 NULL，绝不把未知当作 0。period_key 在请求
// 启动时按 BudgetService 的配置时区生成，结算不跨日改归属。
//
// 本文件只导出 mainSql/yearSql，不注册到 sqlite.js 的 MIGRATIONS；
// 接线由后续串行任务负责。年库无新增结构，yearSql 保持无操作。
export const mainSql = `
CREATE TABLE IF NOT EXISTS budget_requests (
  request_id TEXT PRIMARY KEY,
  turn_id TEXT,
  action_id TEXT,
  route_id TEXT,
  bucket TEXT NOT NULL CHECK (bucket IN ('passive', 'proactive', 'background', 'media', 'support')),
  period_key TEXT NOT NULL,
  currency TEXT,
  reserved_micros INTEGER CHECK (reserved_micros IS NULL OR reserved_micros >= 0),
  actual_micros INTEGER CHECK (actual_micros IS NULL OR actual_micros >= 0),
  reserved_tokens INTEGER CHECK (reserved_tokens IS NULL OR reserved_tokens >= 0),
  actual_tokens INTEGER CHECK (actual_tokens IS NULL OR actual_tokens >= 0),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'submitted', 'settled', 'uncertain', 'released')),
  debug_session_id TEXT,
  ignore_cost INTEGER NOT NULL DEFAULT 0 CHECK (ignore_cost IN (0, 1)),
  usage_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  submitted_at INTEGER,
  settled_at INTEGER,
  released_at INTEGER,
  CHECK (request_id <> ''),
  CHECK (period_key <> '')
);

CREATE INDEX IF NOT EXISTS idx_budget_requests_period_status
  ON budget_requests (period_key, status);

CREATE INDEX IF NOT EXISTS idx_budget_requests_status
  ON budget_requests (status);
`;

export const yearSql = "SELECT 1;";
