// 020-background-learning：统一后台学习 Job schema。
// 只改造 learning_jobs 派生状态表，不触碰任何权威业务表；018 不注册、019 不改。
export const mainSql = `
DROP TABLE IF EXISTS learning_jobs_v20;

CREATE TABLE learning_jobs_v20 (
  job_key TEXT PRIMARY KEY,
  pipeline TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  epoch_json TEXT NOT NULL DEFAULT '{}',
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'started', 'committed', 'unknown',
    'skipped', 'deferred', 'blocked', 'cancelled'
  )),
  job_type TEXT,
  mode TEXT NOT NULL DEFAULT 'off' CHECK (mode IN ('off', 'shadow', 'active')),
  bucket TEXT CHECK (bucket IS NULL OR bucket IN (
    'passive', 'proactive', 'background', 'media', 'support'
  )),
  next_run_at INTEGER,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  last_error TEXT,
  result_json TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  updated_at INTEGER NOT NULL
);

INSERT INTO learning_jobs_v20 (
  job_key, pipeline, scope_key, epoch_json, input_hash, status,
  job_type, mode, bucket, next_run_at, attempt_count, last_error,
  result_json, started_at, finished_at, updated_at
)
SELECT
  job_key,
  pipeline,
  scope_key,
  epoch_json,
  input_hash,
  status,
  CASE pipeline
    WHEN 'memory' THEN 'memory_extract'
    WHEN 'profile' THEN 'profile_daily'
    WHEN 'profile-weekly' THEN 'profile_weekly'
    WHEN 'passive' THEN 'passive_extract'
    ELSE NULL
  END,
  CASE pipeline
    WHEN 'memory' THEN 'active'
    WHEN 'profile' THEN 'active'
    WHEN 'profile-weekly' THEN 'active'
    ELSE 'off'
  END,
  CASE pipeline
    WHEN 'memory' THEN 'background'
    WHEN 'profile' THEN 'background'
    WHEN 'profile-weekly' THEN 'background'
    WHEN 'passive' THEN 'passive'
    ELSE NULL
  END,
  NULL,
  0,
  NULL,
  result_json,
  started_at,
  finished_at,
  COALESCE(finished_at, started_at, 0)
FROM learning_jobs;

DROP TABLE learning_jobs;
ALTER TABLE learning_jobs_v20 RENAME TO learning_jobs;

CREATE INDEX IF NOT EXISTS learning_jobs_scope_idx
  ON learning_jobs (pipeline, scope_key, status);
CREATE INDEX IF NOT EXISTS learning_jobs_ready_idx
  ON learning_jobs (status, next_run_at, job_type);
CREATE INDEX IF NOT EXISTS learning_jobs_type_idx
  ON learning_jobs (job_type, status);
`;

export const yearSql = "SELECT 1;";
