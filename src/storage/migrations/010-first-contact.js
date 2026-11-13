/**
 * 010：初见生命周期。
 *
 * 只保存“某个真实好友建立/自身入群通知是否已形成至多一次初见”的最小
 * 事实：主体、route、状态、模板、已发送单元与时间。不保存通知原文、
 * 好友申请 flag/token、聊天正文或任何凭据，也不复制关系/历史权威。
 *
 * 唯一键 (kind, route_id, subject_key) 是跨进程/重启的生命周期去重：
 * 一旦某主体已有生命周期，重放、重加、重启都不会再次形成候选。
 */

export const mainSql = `
CREATE TABLE IF NOT EXISTS first_contact_lifecycle (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('friend_add', 'group_increase')),
  route_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (
    state IN (
      'pending',
      'sending',
      'sent',
      'suppressed',
      'cancelled',
      'expired',
      'failed',
      'unknown'
    )
  ),
  reason TEXT,
  event_id TEXT NOT NULL,
  source_key TEXT,
  template_id TEXT,
  unit_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  not_before INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (kind, route_id, subject_key)
);

CREATE INDEX IF NOT EXISTS first_contact_lifecycle_state_idx
  ON first_contact_lifecycle (state, not_before);

CREATE INDEX IF NOT EXISTS first_contact_lifecycle_route_idx
  ON first_contact_lifecycle (route_id, state);
`;

export const yearSql = "SELECT 1;";
