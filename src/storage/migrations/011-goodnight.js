/**
 * 011：晚安生命周期与作息周期标识。
 *
 * 只新增“某个内部身份在某个稳定睡眠周期是否已预占/发过晚安”的最小事实，
 * 以及把稳定 sleepCycleId 附着到原 rhythm_days 计划行。不复制作息/关系/
 * 正文权威，也不保存用户文本、平台凭据或新增日历。
 *
 * goodnight_claims 的 UNIQUE(persona, cycle, identity) 是跨进程/重启/双平台
 * 的原子去重：同一内部身份同一睡眠周期至多一行，sent/unknown 保留原 claim，
 * 不为换平台或重启刷新名额。
 */

export const mainSql = `
ALTER TABLE rhythm_days ADD COLUMN sleep_cycle_id TEXT;

CREATE TABLE IF NOT EXISTS goodnight_claims (
  id TEXT PRIMARY KEY,
  persona_id TEXT NOT NULL,
  sleep_cycle_id TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  subject_key TEXT NOT NULL,
  route_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  namespace TEXT NOT NULL,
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
  template_id TEXT,
  unit_id TEXT,
  source_event_id TEXT,
  source_key TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  sent_at INTEGER,
  UNIQUE (persona_id, sleep_cycle_id, identity_id)
);

CREATE INDEX IF NOT EXISTS goodnight_claims_cycle_idx
  ON goodnight_claims (persona_id, sleep_cycle_id, state);

CREATE INDEX IF NOT EXISTS goodnight_claims_route_idx
  ON goodnight_claims (route_id, state);
`;

export const yearSql = "SELECT 1;";
