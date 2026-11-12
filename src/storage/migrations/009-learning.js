/**
 * 009：增量记忆/画像处理管线。
 *
 * 只保存处理事实（epoch、水位、作业、输入、文档与一次性导入记录），
 * 不复制历史/记忆主表，也不保存任何凭据或运行配置。
 */

export const mainSql = `
CREATE TABLE IF NOT EXISTS learning_epochs (
  scope_key TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  reason TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS learning_watermarks (
  pipeline TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  watermark_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (pipeline, scope_key)
);

CREATE TABLE IF NOT EXISTS learning_jobs (
  job_key TEXT PRIMARY KEY,
  pipeline TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  epoch_json TEXT NOT NULL DEFAULT '{}',
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('started', 'committed', 'unknown', 'skipped')),
  result_json TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS learning_jobs_scope_idx
  ON learning_jobs (pipeline, scope_key, status);

CREATE TABLE IF NOT EXISTS learning_inputs (
  id TEXT PRIMARY KEY,
  pipeline TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  source_key TEXT NOT NULL,
  source_version INTEGER NOT NULL DEFAULT 1 CHECK (source_version >= 1),
  source_event_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'processed', 'skipped', 'superseded')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (pipeline, scope_key, source_key, source_version)
);

CREATE INDEX IF NOT EXISTS learning_inputs_pending_idx
  ON learning_inputs (pipeline, scope_key, status, day, created_at);
CREATE INDEX IF NOT EXISTS learning_inputs_source_idx
  ON learning_inputs (pipeline, source_key, status);

CREATE TABLE IF NOT EXISTS learning_documents (
  kind TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (kind, doc_key)
);

CREATE TABLE IF NOT EXISTS learning_imports (
  source_file TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  imported_at INTEGER NOT NULL
);
`;

export const yearSql = "SELECT 1;";
