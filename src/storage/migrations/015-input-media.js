/**
 * 输入媒体派生与提取任务账本。
 *
 * - `input_media_derivations` 只存从当前授权媒体产生的派生结果（ASR/视觉/
 *   本地占位），不是平台原文；确认/纠正会新增 revision，旧 revision 保留但
 *   标记 invalidated，便于审计。
 * - `input_media_jobs` 记录 provider 请求的一次性状态，用于重启/晚到结果与
 *   同 source+revision 不重复计费；来源或文字纠正后 pending/accepted 任务
 *   及时失效。
 * - 文本与来源键都不含二进制、URL 凭据或本地路径。
 */
export const mainSql = `
CREATE TABLE IF NOT EXISTS input_media_derivations (
  id TEXT PRIMARY KEY,
  base_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  media_kind TEXT NOT NULL CHECK (media_kind IN ('voice', 'image', 'unknown')),
  derivative_kind TEXT NOT NULL
    CHECK (derivative_kind IN ('asr', 'vision', 'placeholder')),
  route_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_platform_id TEXT,
  platform_message_id TEXT,
  resource_id TEXT,
  status TEXT NOT NULL DEFAULT 'unconfirmed'
    CHECK (status IN ('unconfirmed', 'confirmed', 'invalidated', 'stale', 'failed')),
  text TEXT,
  provenance TEXT NOT NULL,
  provider TEXT,
  model TEXT,
  source_keys_json TEXT NOT NULL DEFAULT '[]',
  confirmation_event_id TEXT,
  confirmed_by TEXT,
  confirmed_at INTEGER,
  invalidated_by TEXT,
  invalidated_at INTEGER,
  stale_reason TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (base_id, revision)
);

CREATE INDEX IF NOT EXISTS input_media_derivations_route_idx
  ON input_media_derivations (route_id, platform_message_id, revision);
CREATE INDEX IF NOT EXISTS input_media_derivations_actor_idx
  ON input_media_derivations (route_id, actor_id, created_at);
CREATE INDEX IF NOT EXISTS input_media_derivations_status_idx
  ON input_media_derivations (status, created_at);

CREATE TABLE IF NOT EXISTS input_media_jobs (
  id TEXT PRIMARY KEY,
  derivation_id TEXT NOT NULL,
  base_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'accepted', 'cancelled', 'late', 'failed')),
  request_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_platform_id TEXT,
  platform_message_id TEXT,
  provider TEXT,
  model TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS input_media_jobs_media_idx
  ON input_media_jobs (route_id, platform_message_id, state);
CREATE INDEX IF NOT EXISTS input_media_jobs_derivation_idx
  ON input_media_jobs (derivation_id);
`;

export const yearSql = "SELECT 1;";
