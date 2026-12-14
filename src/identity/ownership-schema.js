/**
 * T00 身份归属 schema（人格、平台账号、账号绑定、群映射、会话路由与任务）。
 *
 * 本阶段受写范围限制，不改 sqlite.js 的迁移注册表；服务首次构造时执行
 * 幂等 CREATE TABLE IF NOT EXISTS。正式接线时应把这些表移入下一号迁移，
 * 并保留这里的表名/约束作为数据版本说明。
 */

export const ownershipSchemaVersion = 1;

export const ownershipMainSql = `
CREATE TABLE IF NOT EXISTS personas (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  active_package_rev INTEGER NOT NULL CHECK (active_package_rev >= 1),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_accounts (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  native_id TEXT NOT NULL,
  display_name TEXT,
  connection_instance_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (platform, namespace, native_id)
);

CREATE TABLE IF NOT EXISTS account_bindings (
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  binding_rev INTEGER NOT NULL CHECK (binding_rev >= 1),
  persona_id TEXT NOT NULL REFERENCES personas(id),
  valid_from INTEGER NOT NULL,
  valid_to INTEGER,
  PRIMARY KEY (account_id, binding_rev),
  CHECK (valid_to IS NULL OR valid_to >= valid_from)
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_persona_per_account
  ON account_bindings(account_id)
  WHERE valid_to IS NULL;

CREATE TABLE IF NOT EXISTS group_mappings (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  native_id TEXT NOT NULL,
  evidence TEXT NOT NULL,
  confirmed_by TEXT NOT NULL,
  route_id TEXT,
  rev INTEGER NOT NULL DEFAULT 1 CHECK (rev >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (platform, namespace, native_id)
);

CREATE TABLE IF NOT EXISTS session_routes (
  route_id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  bot_account_id TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  conversation_type TEXT NOT NULL CHECK (
    conversation_type IN ('private', 'group', 'qzone_thread')
  ),
  conversation_id TEXT NOT NULL,
  binding_rev INTEGER NOT NULL CHECK (binding_rev >= 1),
  persona_id TEXT NOT NULL REFERENCES personas(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS session_routes_account
  ON session_routes(account_id);

CREATE TABLE IF NOT EXISTS route_short_state (
  route_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  binding_rev INTEGER NOT NULL CHECK (binding_rev >= 1),
  typing_json TEXT NOT NULL DEFAULT '{}',
  short_history_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS route_short_state_account
  ON route_short_state(account_id);

CREATE TABLE IF NOT EXISTS session_tasks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES platform_accounts(id),
  route_id TEXT NOT NULL,
  binding_rev INTEGER NOT NULL CHECK (binding_rev >= 1),
  persona_id TEXT NOT NULL REFERENCES personas(id),
  package_rev INTEGER NOT NULL CHECK (package_rev >= 1),
  purpose TEXT NOT NULL,
  identity_id TEXT,
  group_id TEXT,
  state TEXT NOT NULL CHECK (
    state IN ('queued', 'in_flight', 'settled', 'cancelled')
  ),
  attempt_id TEXT UNIQUE,
  outcome TEXT,
  outcome_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS session_tasks_account_state
  ON session_tasks(account_id, state);
`;

/**
 * 在新连接/服务构造时惰性确保归属表存在。
 * @param {{main?: import("node:sqlite").DatabaseSync, exec?: Function} | import("node:sqlite").DatabaseSync} target
 */
export function ensureOwnershipSchema(target) {
  const db = target?.main ?? target;
  if (!db || typeof db.exec !== "function") {
    throw new TypeError("ensureOwnershipSchema 需要已打开的 SQLite 连接");
  }
  db.exec(ownershipMainSql);
}
