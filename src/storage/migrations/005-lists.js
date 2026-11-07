// 005-lists：授权名单（黑白独立开关、平台原 ID 证据、权限版本与操作幂等）。
//
// 独立于 003/004，只依赖 001 的基础主库；尚未注册到 sqlite.js，接线由单一所有者
// 在本轮之后统一完成（本任务不提前接入运行链）。
//
// 设计要点：
// - list_entries 只存名单条目本身；平台证据拆到 list_ref_evidence，一个条目可保留
//   多个通道的原平台 ID，绑定/解绑都不删除证据。
// - list_settings 保存 allow/deny 两个独立开关；关闭名单不删除条目。
// - list_meta 保存 permissionVersion 等兼容元数据；list_operations 记录显式
//   operationId，用于重试幂等与冲突检测。
// identity_id 只是辅助关联，不设外键：没有身份模块时旧名单仍可独立导入与判定。

export const mainSql = `
CREATE TABLE IF NOT EXISTS list_entries (
  id TEXT PRIMARY KEY,
  list_kind TEXT NOT NULL CHECK (list_kind IN ('allow', 'deny')),
  identity_id TEXT,
  reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_list_entries_kind
  ON list_entries(list_kind);
CREATE INDEX IF NOT EXISTS idx_list_entries_identity
  ON list_entries(identity_id);

CREATE TABLE IF NOT EXISTS list_ref_evidence (
  entry_id TEXT NOT NULL REFERENCES list_entries(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (entry_id, platform, namespace, external_id)
);

CREATE INDEX IF NOT EXISTS idx_list_ref_evidence_ref
  ON list_ref_evidence(platform, namespace, external_id);

CREATE TABLE IF NOT EXISTS list_settings (
  list_kind TEXT PRIMARY KEY CHECK (list_kind IN ('allow', 'deny')),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS list_operations (
  operation_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS list_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

// 名单只需要主库；年库不新增表。
export const yearSql = "SELECT 1;";
