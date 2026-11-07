// 003-identity：稳定身份/归属历史、双端绑定申请、管理员旧映射、显式私聊共享与辅助资料。
// 与 001/002 独立执行；本文件不注册迁移，注册由后续串行接线任务负责。
// 只新增本模块表与索引，不修改既有 identities/platform_links/routes/events。

export const mainSql = `
CREATE TABLE IF NOT EXISTS identity_link_history (
  link_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  operation_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'system',
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);
CREATE INDEX IF NOT EXISTS idx_identity_link_history_link
  ON identity_link_history(link_id, valid_from);
CREATE INDEX IF NOT EXISTS idx_identity_link_history_identity
  ON identity_link_history(identity_id, valid_from);

CREATE TABLE IF NOT EXISTS identity_operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS binding_requests (
  id TEXT PRIMARY KEY,
  from_link_id TEXT NOT NULL,
  from_identity_id TEXT NOT NULL,
  to_link_id TEXT,
  to_identity_id TEXT,
  token_digest TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  initiator_confirmed INTEGER NOT NULL DEFAULT 0
    CHECK (initiator_confirmed IN (0, 1)),
  claimant_confirmed INTEGER NOT NULL DEFAULT 0
    CHECK (claimant_confirmed IN (0, 1)),
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'merging', 'completed', 'expired', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  completed_identity_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_binding_requests_state_expiry
  ON binding_requests(state, expires_at);
CREATE INDEX IF NOT EXISTS idx_binding_requests_from_link
  ON binding_requests(from_link_id);

CREATE TABLE IF NOT EXISTS identity_aliases (
  alias TEXT NOT NULL,
  link_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  external_id TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'legacy-admin',
  operation_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (alias, link_id)
);
CREATE INDEX IF NOT EXISTS idx_identity_aliases_link
  ON identity_aliases(link_id);
CREATE INDEX IF NOT EXISTS idx_identity_aliases_identity
  ON identity_aliases(identity_id);

CREATE TABLE IF NOT EXISTS identity_private_shares (
  identity_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  operation_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (identity_id, route_id)
);
CREATE INDEX IF NOT EXISTS idx_identity_private_shares_route
  ON identity_private_shares(route_id);

CREATE TABLE IF NOT EXISTS auxiliary_profiles (
  link_id TEXT NOT NULL,
  route_id TEXT NOT NULL DEFAULT '',
  source_type TEXT NOT NULL,
  field TEXT NOT NULL,
  value_json TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (link_id, route_id, source_type, field)
);
CREATE INDEX IF NOT EXISTS idx_auxiliary_profiles_route
  ON auxiliary_profiles(route_id);
`;

// 身份模块只使用主库；年库无新增表。
export const yearSql = "SELECT 1;";
