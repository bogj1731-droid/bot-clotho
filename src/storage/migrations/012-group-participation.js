// 012-group-participation：群参与可信生命周期的派生状态。
//
// 只保存由群通知事实推导出的最小位图，不保存群成员、正文或候选：
// - self_banned：自身被禁言；只由对应自身解禁清除；
// - whole_banned：整群禁言；只由整群解除清除；
// - left_group：自身离群/被移出；只由真实自身重新入群清除。
//
// 三类状态独立保存，重启/重建后仍按真实派生状态拦截新候选；解除只清
// 对应位，不重放旧稿。

export const mainSql = `
CREATE TABLE IF NOT EXISTS group_participation_state (
  route_id TEXT PRIMARY KEY,
  self_banned INTEGER NOT NULL DEFAULT 0 CHECK (self_banned IN (0, 1)),
  whole_banned INTEGER NOT NULL DEFAULT 0 CHECK (whole_banned IN (0, 1)),
  left_group INTEGER NOT NULL DEFAULT 0 CHECK (left_group IN (0, 1)),
  updated_at INTEGER NOT NULL
);
`;

export const yearSql = "SELECT 1;";
