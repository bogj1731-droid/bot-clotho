/**
 * 05-PersonaStudio schema：草稿、素材、审核记录与已发布版本。
 * 本阶段不修改 sqlite.js 的迁移注册表；服务构造时幂等确保表存在，
 * 正式接线时应并入下一号迁移并保留相同表名/约束。
 */

export const studioSchemaVersion = 1;

export const studioMainSql = `
CREATE TABLE IF NOT EXISTS persona_drafts (
  id TEXT PRIMARY KEY,
  persona_id TEXT,
  base_rev INTEGER,
  draft_rev INTEGER NOT NULL CHECK (draft_rev >= 1),
  state TEXT NOT NULL CHECK (state IN ('draft', 'approved', 'published')),
  fields_json TEXT NOT NULL,
  materials_ref TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS persona_drafts_persona
  ON persona_drafts(persona_id);

CREATE TABLE IF NOT EXISTS persona_draft_materials (
  draft_id TEXT NOT NULL REFERENCES persona_drafts(id),
  material_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (draft_id, material_id)
);

CREATE INDEX IF NOT EXISTS persona_draft_materials_draft
  ON persona_draft_materials(draft_id);

CREATE TABLE IF NOT EXISTS persona_draft_approvals (
  draft_id TEXT NOT NULL REFERENCES persona_drafts(id),
  draft_rev INTEGER NOT NULL CHECK (draft_rev >= 1),
  content_hash TEXT NOT NULL,
  approved_at INTEGER NOT NULL,
  PRIMARY KEY (draft_id, draft_rev)
);

CREATE TABLE IF NOT EXISTS persona_packages (
  persona_id TEXT NOT NULL REFERENCES personas(id),
  rev INTEGER NOT NULL CHECK (rev >= 1),
  package_id TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (persona_id, rev)
);

CREATE INDEX IF NOT EXISTS persona_packages_package_id
  ON persona_packages(package_id);
`;

/**
 * 在新连接/服务构造时惰性确保 studio 表存在。
 * @param {{main?: import("node:sqlite").DatabaseSync, exec?: Function} | import("node:sqlite").DatabaseSync} target
 */
export function ensureStudioSchema(target) {
  const db = target?.main ?? target;
  if (!db || typeof db.exec !== "function") {
    throw new TypeError("ensureStudioSchema 需要已打开的 SQLite 连接");
  }
  db.exec(studioMainSql);
}
