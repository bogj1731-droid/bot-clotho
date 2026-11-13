/**
 * 资源元数据：SQLite 是唯一可查询权威，受控文件只由本表引用。
 *
 * - `file_rel` 是相对状态根的安全路径，绝不接受模型/请求方直接提供路径。
 * - `resource_sources` 保存注册时来源版本；读取/发送前必须与当前来源版本
 *   精确比对，来源撤回、删除、版本前进都会让资源不可读。
 * - 过期时间固化在行内；清理只处理本表记录且状态为 active 的资源文件。
 */
export const mainSql = `
CREATE TABLE IF NOT EXISTS resources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  owner TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'route', 'unknown')),
  route_id TEXT,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT,
  file_rel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'expired', 'revoked', 'deleted')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  updated_at INTEGER NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS resources_status_idx
  ON resources (status, expires_at);
CREATE INDEX IF NOT EXISTS resources_visibility_idx
  ON resources (visibility, route_id);
CREATE INDEX IF NOT EXISTS resources_sha256_idx
  ON resources (sha256);

CREATE TABLE IF NOT EXISTS resource_sources (
  resource_id TEXT NOT NULL,
  source_key TEXT NOT NULL,
  source_version INTEGER NOT NULL,
  PRIMARY KEY (resource_id, source_key),
  FOREIGN KEY (resource_id) REFERENCES resources (id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS resource_sources_source_idx
  ON resource_sources (source_key);
`;

export const yearSql = "SELECT 1;";
