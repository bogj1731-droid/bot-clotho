// 阶段7 A2：空间场景的持久意图/尝试/交接与调度元数据。
//
// 只存 locator、状态与回执，不复制帖子正文、草稿正文或 Cookie。旧 JSON
// （autonomy/qzone-comments/qzone-outbox）仍是各自正文与协议的权威；本表
// 通过 legacy 行和 qzone_handoffs 幂等交接，不双写旧文件。
export const mainSql = `
CREATE TABLE IF NOT EXISTS qzone_intents (
  dedupe_key TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  action TEXT NOT NULL,
  owner TEXT,
  post_id TEXT,
  node_id TEXT,
  parent_id TEXT,
  material_version TEXT,
  legacy INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,
  reason TEXT,
  provider_id TEXT,
  record_id TEXT,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_qzone_intents_node
  ON qzone_intents (account, action, owner, post_id, node_id);
CREATE INDEX IF NOT EXISTS idx_qzone_intents_state
  ON qzone_intents (state);
CREATE INDEX IF NOT EXISTS idx_qzone_intents_sent
  ON qzone_intents (account, action, sent_at);

CREATE TABLE IF NOT EXISTS qzone_attempts (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT NOT NULL,
  transport TEXT,
  dispatched INTEGER,
  status TEXT,
  provider_id TEXT,
  error_code TEXT,
  detail TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_qzone_attempts_dedupe
  ON qzone_attempts (dedupe_key);

CREATE TABLE IF NOT EXISTS qzone_handoffs (
  source TEXT PRIMARY KEY,
  digest TEXT NOT NULL,
  imported_at INTEGER NOT NULL,
  detail_json TEXT
);

CREATE TABLE IF NOT EXISTS qzone_schedule (
  id TEXT PRIMARY KEY,
  next_at INTEGER,
  last_at INTEGER,
  status TEXT,
  updated_at INTEGER NOT NULL
);
`;

export const yearSql = "SELECT 1;";
