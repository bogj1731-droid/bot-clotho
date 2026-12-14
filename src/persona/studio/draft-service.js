/**
 * 05-PersonaStudio 字段草稿服务：可审阅字段、人工锁定、自动补丁、
 * 定向舍弃高不确定性推断、审核记录与乐观锁。
 *
 * 草稿与在线版本完全分离：本服务只写 persona_drafts/
 * persona_draft_materials/persona_draft_approvals，不修改 personas 或
 * persona_packages，也不改任何账号绑定。素材只在本服务与审核中读取，绝不
 * 进入可发布包或运行时快照。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../../core/contracts.js";
import {
  isPositiveSafeInteger,
  requireNow,
  validateStringField,
} from "../../identity/ownership-common.js";
import { ensureOwnershipSchema } from "../../identity/ownership-schema.js";
import {
  MAX_MATERIAL_CHARS,
  canonicalJson,
  compileDraftFields,
  contentDigest,
  draftFieldsFromV2,
  emptyDraftFields,
  fieldMap,
  normalizeFieldRecord,
  orderDraftFields,
  validateV2PersonaPackage,
} from "./package-format.js";
import { conflict, isPlainObject } from "./result.js";
import { ensureStudioSchema } from "./schema.js";

const MATERIAL_KINDS = new Set(["text", "dialogue", "example", "package"]);
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function ensureStorage(storage) {
  if (
    !storage ||
    typeof storage.withWriteBarrier !== "function" ||
    typeof storage.transaction !== "function" ||
    !storage.main
  ) {
    throw new TypeError("storage 必须是已初始化的 SqliteStorage");
  }
}

function normalizeMaterials(rawMaterials) {
  if (rawMaterials === undefined || rawMaterials === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(rawMaterials)) {
    return fail("INVALID_DRAFT", "materials 必须是数组");
  }
  if (rawMaterials.length > 32) {
    return fail("INVALID_DRAFT", "materials 最多 32 份");
  }
  const seen = new Set();
  const result = [];
  for (const [index, item] of rawMaterials.entries()) {
    let material;
    if (typeof item === "string") {
      material = { id: `m${index + 1}`, kind: "text", content: item };
    } else if (isPlainObject(item)) {
      material = {
        id: item.id ?? `m${index + 1}`,
        kind: item.kind ?? "text",
        content: item.content,
      };
    } else {
      return fail("INVALID_DRAFT", `materials[${index}] 必须是字符串或对象`);
    }
    if (
      typeof material.id !== "string" ||
      !SAFE_ID_PATTERN.test(material.id)
    ) {
      return fail(
        "INVALID_DRAFT",
        `materials[${index}].id 必须是 1..80 字符的安全标识`,
      );
    }
    if (seen.has(material.id)) {
      return fail("INVALID_DRAFT", `materials 重复 id：${material.id}`);
    }
    seen.add(material.id);
    if (!MATERIAL_KINDS.has(material.kind)) {
      return fail(
        "INVALID_DRAFT",
        `materials[${index}].kind 必须是 ${[...MATERIAL_KINDS].join("/")} 之一`,
      );
    }
    if (
      typeof material.content !== "string" ||
      material.content.trim() === "" ||
      material.content.length > MAX_MATERIAL_CHARS
    ) {
      return fail(
        "INVALID_DRAFT",
        `materials[${index}].content 必须是 1..${MAX_MATERIAL_CHARS} 字符的非空文本`,
      );
    }
    result.push(material);
  }
  return { ok: true, value: result };
}

function normalizeFieldsInput(rawFields) {
  if (rawFields === undefined || rawFields === null) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(rawFields)) {
    return fail("INVALID_DRAFT", "fields 必须是字段记录数组");
  }
  const result = [];
  for (const [index, raw] of rawFields.entries()) {
    const checked = normalizeFieldRecord(raw);
    if (!checked.ok) {
      return fail("INVALID_DRAFT", `fields[${index}]：${checked.error}`);
    }
    result.push(checked.value);
  }
  return { ok: true, value: result };
}

function mergeFields(baseFields, patchFields) {
  const map = fieldMap(baseFields);
  for (const field of patchFields) map.set(field.path, field);
  return orderDraftFields([...map.values()]);
}

function draftStateFromRow(row) {
  const meta = JSON.parse(row.fields_json);
  if (!isPlainObject(meta) || !Array.isArray(meta.fields)) {
    throw new TypeError("persona_drafts.fields_json 损坏");
  }
  return meta;
}

function draftShape(row, meta = draftStateFromRow(row)) {
  return {
    id: row.id,
    personaId: row.persona_id ?? null,
    baseRev: row.base_rev ?? null,
    draftRev: row.draft_rev,
    state: row.state,
    packageId: meta.packageId,
    fields: clone(meta.fields),
    materialsRef: row.materials_ref ? JSON.parse(row.materials_ref) : [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function summaryShape(row) {
  return {
    id: row.id,
    personaId: row.persona_id ?? null,
    baseRev: row.base_rev ?? null,
    draftRev: row.draft_rev,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateRefsAgainstMaterials(fields, materialsById) {
  for (const field of fields) {
    for (const ref of field.refs ?? []) {
      const material = materialsById.get(ref.materialId);
      if (!material) {
        return fail(
          "DRAFT_REFERENCE_INVALID",
          `字段 ${field.path} 引用了不存在的素材 ${ref.materialId}`,
        );
      }
      if (ref.quote !== undefined && !material.content.includes(ref.quote)) {
        return fail(
          "DRAFT_REFERENCE_INVALID",
          `字段 ${field.path} 的引用片段不在素材 ${ref.materialId} 中`,
        );
      }
      if (ref.start !== undefined) {
        if (ref.end > material.content.length) {
          return fail(
            "DRAFT_REFERENCE_INVALID",
            `字段 ${field.path} 的引用区间超出素材 ${ref.materialId} 长度`,
          );
        }
        const slice = material.content.slice(ref.start, ref.end);
        if (ref.quote !== undefined && slice !== ref.quote) {
          return fail(
            "DRAFT_REFERENCE_INVALID",
            `字段 ${field.path} 的引用区间与原文不一致`,
          );
        }
        if (ref.quote === undefined && slice.trim() === "") {
          return fail(
            "DRAFT_REFERENCE_INVALID",
            `字段 ${field.path} 的引用区间为空`,
          );
        }
      }
    }
  }
  return null;
}

export class PersonaDraftService {
  #storage;
  #now;

  constructor(storage, { now = Date.now } = {}) {
    ensureStorage(storage);
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    this.#storage = storage;
    this.#now = now;
    ensureOwnershipSchema(storage);
    ensureStudioSchema(storage);
  }

  #nowMillis() {
    return requireNow(this.#now);
  }

  #findDraft(db, draftId) {
    return (
      db
        .prepare(
          `SELECT id, persona_id, base_rev, draft_rev, state, fields_json,
                  materials_ref, created_at, updated_at
             FROM persona_drafts WHERE id = ?`,
        )
        .get(draftId) ?? null
    );
  }

  #findPersona(db, personaId) {
    return (
      db
        .prepare(
          `SELECT id, display_name, active_package_rev, state
             FROM personas WHERE id = ?`,
        )
        .get(personaId) ?? null
    );
  }

  #findPackage(db, personaId, rev) {
    return (
      db
        .prepare(
          `SELECT persona_id, rev, package_id, schema_version, body_json,
                  content_hash, created_at
             FROM persona_packages WHERE persona_id = ? AND rev = ?`,
        )
        .get(personaId, rev) ?? null
    );
  }

  /**
   * 新建草稿。现有人格默认从 baseRev（默认 active_package_rev）的已发布包
   * 取字段作为起点；新人格（不传 personaId）从全部未知开始。
   * 不改变在线版本与绑定。
   */
  async createDraft(input = {}) {
    if (!isPlainObject(input)) {
      return fail("INVALID_DRAFT", "createDraft 参数必须是普通对象");
    }
    let draftId = input.id ?? `draft-${randomUUID()}`;
    if (typeof draftId !== "string" || !SAFE_ID_PATTERN.test(draftId)) {
      return fail("INVALID_DRAFT", "draftId 必须是 1..80 字符的安全标识");
    }
    let personaId = input.personaId ?? null;
    if (personaId !== null) {
      const idError = validateStringField(personaId, "personaId", "INVALID_DRAFT");
      if (idError) return idError;
    }
    const materialsChecked = normalizeMaterials(input.materials);
    if (!materialsChecked.ok) return materialsChecked;
    const fieldsChecked = normalizeFieldsInput(input.fields);
    if (!fieldsChecked.ok) return fieldsChecked;

    let baseRev = input.baseRev ?? null;
    if (baseRev !== null && !isPositiveSafeInteger(baseRev)) {
      return fail("INVALID_DRAFT", "baseRev 必须是正整数或留空");
    }
    if (personaId === null && baseRev !== null) {
      return fail("INVALID_DRAFT", "新人格草稿不能指定 baseRev");
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        if (this.#findDraft(db, draftId)) {
          return conflict("DRAFT_CONFLICT", "draftId 已存在");
        }
        let seedFields = emptyDraftFields();
        let packageId = draftId;
        let persona = null;
        if (personaId !== null) {
          persona = this.#findPersona(db, personaId);
          if (!persona) {
            return fail("PERSONA_NOT_FOUND", "人格不存在");
          }
          if (persona.state !== "active") {
            return fail("PERSONA_UNAVAILABLE", "已归档人格不能创建草稿");
          }
          if (baseRev === null) baseRev = persona.active_package_rev;
          if (baseRev > persona.active_package_rev) {
            return fail("INVALID_DRAFT", "baseRev 不能超过当前生效版本");
          }
          const pkg = this.#findPackage(db, personaId, baseRev);
          if (pkg) {
            let body;
            try {
              body = JSON.parse(pkg.body_json);
            } catch {
              return fail("PERSONA_PACKAGE_INVALID", "已发布包正文不是合法 JSON");
            }
            const checkedPkg = validateV2PersonaPackage(body, {
              label: "已发布人格包",
              strictUnknown: true,
            });
            if (!checkedPkg.ok) return checkedPkg;
            const seeded = draftFieldsFromV2(body, checkedPkg.value);
            if (!seeded.ok) return seeded;
            seedFields = seeded.value;
            packageId = checkedPkg.value.packageId;
          } else if (input.baseRev !== undefined && input.baseRev !== null) {
            return fail("PERSONA_PACKAGE_NOT_FOUND", "基准版本没有已发布包");
          }
        }
        if (typeof input.packageId === "string") {
          packageId = input.packageId;
        }
        const fields = mergeFields(seedFields, fieldsChecked.value);
        const now = this.#nowMillis();
        const materials = materialsChecked.value;
        const materialsRef = materials.map((item) => ({
          id: item.id,
          kind: item.kind,
        }));
        db.prepare(
          `INSERT INTO persona_drafts (
             id, persona_id, base_rev, draft_rev, state, fields_json,
             materials_ref, created_at, updated_at
           ) VALUES (?, ?, ?, 1, 'draft', ?, ?, ?, ?)`,
        ).run(
          draftId,
          personaId,
          baseRev,
          JSON.stringify({ version: 1, packageId, fields }),
          JSON.stringify(materialsRef),
          now,
          now,
        );
        const insertMaterial = db.prepare(
          `INSERT INTO persona_draft_materials (
             draft_id, material_id, kind, content, created_at
           ) VALUES (?, ?, ?, ?, ?)`,
        );
        for (const item of materials) {
          insertMaterial.run(draftId, item.id, item.kind, item.content, now);
        }
        return ok(draftShape(this.#findDraft(db, draftId)));
      }),
    );
  }

  async getDraft(draftId) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    const row = this.#findDraft(this.#storage.main, draftId);
    if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
    return ok(draftShape(row));
  }

  /** 列表只返回摘要，不返回草稿正文与素材内容。 */
  async listDrafts({ personaId } = {}) {
    let rows;
    if (personaId === undefined || personaId === null) {
      rows = this.#storage.main
        .prepare(
          `SELECT id, persona_id, base_rev, draft_rev, state, created_at, updated_at
             FROM persona_drafts ORDER BY created_at ASC, id ASC`,
        )
        .all();
    } else {
      const idError = validateStringField(personaId, "personaId", "INVALID_DRAFT");
      if (idError) return idError;
      rows = this.#storage.main
        .prepare(
          `SELECT id, persona_id, base_rev, draft_rev, state, created_at, updated_at
             FROM persona_drafts WHERE persona_id = ?
             ORDER BY created_at ASC, id ASC`,
        )
        .all(personaId);
    }
    return ok(rows.map(summaryShape));
  }

  /** 素材正文按草稿单独读取；不进入包正文或快照。 */
  async getDraftMaterials(draftId) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    const row = this.#findDraft(this.#storage.main, draftId);
    if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
    const materials = this.#storage.main
      .prepare(
        `SELECT material_id, kind, content, created_at
           FROM persona_draft_materials WHERE draft_id = ?
           ORDER BY material_id ASC`,
      )
      .all(draftId)
      .map((item) => ({
        id: item.material_id,
        kind: item.kind,
        content: item.content,
        createdAt: item.created_at,
      }));
    return ok(materials);
  }

  /**
   * 人工逐字段修改。修改带 expectedRev（乐观锁）；任何修改都使旧批准失效
   * （草稿回到 draft 状态并递增 draft_rev）。
   * edits: [{path, action:'accept'|'reject'|'unknown'|'edit', ...}]
   */
  async updateDraft(draftId, input = {}) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    if (!isPlainObject(input)) {
      return fail("INVALID_DRAFT", "updateDraft 参数必须是普通对象");
    }
    if (!isPositiveSafeInteger(input.expectedRev)) {
      return fail("INVALID_DRAFT", "expectedRev 必须是正整数");
    }
    if (!Array.isArray(input.edits) || input.edits.length === 0) {
      return fail("INVALID_DRAFT", "edits 必须是非空数组");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findDraft(db, draftId);
        if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
        if (row.draft_rev !== input.expectedRev) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            `草稿版本已变化：期望 ${input.expectedRev}，当前 ${row.draft_rev}`,
          );
        }
        const meta = draftStateFromRow(row);
        const map = fieldMap(meta.fields);
        let changed = false;
        for (const [index, edit] of input.edits.entries()) {
          if (!isPlainObject(edit) || typeof edit.path !== "string") {
            return fail("INVALID_DRAFT", `edits[${index}] 缺少 path`);
          }
          const field = map.get(edit.path);
          if (!field) return fail("INVALID_DRAFT", `未知字段：${edit.path}`);
          const before = canonicalJson(field);
          if (edit.action === "accept") {
            if (field.value === null) {
              return fail(
                "FIELD_NOT_ACCEPTABLE",
                `字段 ${edit.path} 没有值，不能接受；请先补充内容或保持未知`,
              );
            }
            map.set(edit.path, { ...field, decision: "accepted" });
          } else if (edit.action === "reject") {
            map.set(edit.path, { ...field, decision: "rejected" });
          } else if (edit.action === "unknown") {
            map.set(edit.path, {
              ...field,
              value: null,
              origin: "missing",
              refs: [],
              uncertainty: null,
              missing: true,
              decision: "unknown",
              locked: true,
            });
          } else if (edit.action === "edit") {
            if (edit.value === null || edit.value === undefined) {
              return fail(
                "INVALID_DRAFT",
                `字段 ${edit.path} 的人工修改必须提供值；保持未知请用 action=unknown`,
              );
            }
            const checked = normalizeFieldRecord({
              path: edit.path,
              value: edit.value,
              origin: edit.origin ?? "user",
              refs: edit.refs ?? [],
              uncertainty: edit.uncertainty ?? null,
              decision: edit.decision ?? "pending",
              locked: true,
              affects: edit.affects ?? field.affects,
            });
            if (!checked.ok) return fail("INVALID_DRAFT", checked.error);
            map.set(edit.path, checked.value);
          } else {
            return fail(
              "INVALID_DRAFT",
              `edits[${index}].action 必须是 accept/reject/unknown/edit 之一`,
            );
          }
          if (before !== canonicalJson(map.get(edit.path))) changed = true;
        }
        if (!changed) {
          return ok(draftShape(row, meta));
        }
        const fields = orderDraftFields([...map.values()]);
        const now = this.#nowMillis();
        const nextRev = row.draft_rev + 1;
        const updated = db
          .prepare(
            `UPDATE persona_drafts
                SET draft_rev = ?, state = 'draft', fields_json = ?, updated_at = ?
              WHERE id = ? AND draft_rev = ?`,
          )
          .run(
            nextRev,
            JSON.stringify({ ...meta, fields }),
            now,
            draftId,
            row.draft_rev,
          );
        if (updated.changes !== 1) {
          return conflict("DRAFT_VERSION_CONFLICT", "草稿版本已变化，请重新读取");
        }
        return ok(draftShape(this.#findDraft(db, draftId)));
      }),
    );
  }

  /**
   * 自动补丁（如生成/定向重生成）只能写入相同 draftRev 的未锁定字段。
   * 锁定字段跳过并在 skipped 中说明；不改变其值。
   */
  async submitAutoPatches(draftId, input = {}) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    if (!isPlainObject(input)) {
      return fail("INVALID_DRAFT", "submitAutoPatches 参数必须是普通对象");
    }
    if (!isPositiveSafeInteger(input.expectedRev)) {
      return fail("INVALID_DRAFT", "expectedRev 必须是正整数");
    }
    if (!Array.isArray(input.patches)) {
      return fail("INVALID_DRAFT", "patches 必须是数组");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findDraft(db, draftId);
        if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
        if (row.draft_rev !== input.expectedRev) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            `草稿版本已变化：期望 ${input.expectedRev}，当前 ${row.draft_rev}`,
          );
        }
        const meta = draftStateFromRow(row);
        const map = fieldMap(meta.fields);
        const skipped = [];
        let changed = false;
        for (const [index, patch] of input.patches.entries()) {
          if (!isPlainObject(patch) || typeof patch.path !== "string") {
            return fail("INVALID_DRAFT", `patches[${index}] 缺少 path`);
          }
          const field = map.get(patch.path);
          if (!field) return fail("INVALID_DRAFT", `未知字段：${patch.path}`);
          if (field.locked) {
            skipped.push({ path: patch.path, reason: "locked" });
            continue;
          }
          if (patch.value === null || patch.value === undefined) {
            return fail("INVALID_DRAFT", `字段 ${patch.path} 自动补丁必须提供值`);
          }
          const checked = normalizeFieldRecord({
            path: patch.path,
            value: patch.value,
            origin: patch.origin ?? "inferred",
            refs: patch.refs ?? [],
            uncertainty: patch.uncertainty ?? null,
            decision: patch.decision ?? "pending",
            locked: false,
            affects: patch.affects ?? field.affects,
          });
          if (!checked.ok) return fail("INVALID_DRAFT", checked.error);
          if (canonicalJson(field) !== canonicalJson(checked.value)) changed = true;
          map.set(patch.path, checked.value);
        }
        if (!changed) {
          return ok({ draft: draftShape(row, meta), skipped });
        }
        const fields = orderDraftFields([...map.values()]);
        const now = this.#nowMillis();
        const nextRev = row.draft_rev + 1;
        const updated = db
          .prepare(
            `UPDATE persona_drafts
                SET draft_rev = ?, state = 'draft', fields_json = ?, updated_at = ?
              WHERE id = ? AND draft_rev = ?`,
          )
          .run(
            nextRev,
            JSON.stringify({ ...meta, fields }),
            now,
            draftId,
            row.draft_rev,
          );
        if (updated.changes !== 1) {
          return conflict("DRAFT_VERSION_CONFLICT", "草稿版本已变化，请重新读取");
        }
        return ok({ draft: draftShape(this.#findDraft(db, draftId)), skipped });
      }),
    );
  }

  /**
   * 一次移除高不确定性推断字段（origin=inferred 且 uncertainty.level=high）。
   * 纯推断产物直接回到未知；手工锁定字段若 origin 已变为 user 则不受影响。
   */
  async discardHighUncertainty(draftId, input = {}) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    if (!isPlainObject(input)) {
      return fail("INVALID_DRAFT", "discardHighUncertainty 参数必须是普通对象");
    }
    if (!isPositiveSafeInteger(input.expectedRev)) {
      return fail("INVALID_DRAFT", "expectedRev 必须是正整数");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findDraft(db, draftId);
        if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
        if (row.draft_rev !== input.expectedRev) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            `草稿版本已变化：期望 ${input.expectedRev}，当前 ${row.draft_rev}`,
          );
        }
        const meta = draftStateFromRow(row);
        const removedPaths = [];
        const fields = meta.fields.map((field) => {
          if (
            field.origin === "inferred" &&
            field.uncertainty?.level === "high" &&
            field.decision !== "rejected"
          ) {
            removedPaths.push(field.path);
            return {
              ...field,
              value: null,
              origin: "missing",
              refs: [],
              uncertainty: null,
              missing: true,
              decision: "unknown",
              locked: false,
            };
          }
          return field;
        });
        if (removedPaths.length === 0) {
          return ok({ draft: draftShape(row, meta), removedPaths });
        }
        const now = this.#nowMillis();
        const nextRev = row.draft_rev + 1;
        const updated = db
          .prepare(
            `UPDATE persona_drafts
                SET draft_rev = ?, state = 'draft', fields_json = ?, updated_at = ?
              WHERE id = ? AND draft_rev = ?`,
          )
          .run(
            nextRev,
            JSON.stringify({ ...meta, fields }),
            now,
            draftId,
            row.draft_rev,
          );
        if (updated.changes !== 1) {
          return conflict("DRAFT_VERSION_CONFLICT", "草稿版本已变化，请重新读取");
        }
        return ok({
          draft: draftShape(this.#findDraft(db, draftId)),
          removedPaths,
        });
      }),
    );
  }

  /**
   * 审核当前草稿：检查结构、引用真实性与可发布编译；记录当前 draft_rev 的
   * 内容摘要。任何后续编辑都会递增 draft_rev，旧批准不能套到新内容。
   */
  async approveDraft(draftId, input = {}) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    if (!isPlainObject(input)) {
      return fail("INVALID_DRAFT", "approveDraft 参数必须是普通对象");
    }
    if (!isPositiveSafeInteger(input.expectedRev)) {
      return fail("INVALID_DRAFT", "expectedRev 必须是正整数");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findDraft(db, draftId);
        if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
        if (row.draft_rev !== input.expectedRev) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            `草稿版本已变化：期望 ${input.expectedRev}，当前 ${row.draft_rev}`,
          );
        }
        if (row.state === "published") {
          return conflict(
            "DRAFT_ALREADY_PUBLISHED",
            "该草稿当前版本已发布；继续修改后再审核",
          );
        }
        const meta = draftStateFromRow(row);
        const materialRows = db
          .prepare(
            `SELECT material_id, content FROM persona_draft_materials
              WHERE draft_id = ?`,
          )
          .all(draftId);
        const materialsById = new Map(
          materialRows.map((item) => [item.material_id, { content: item.content }]),
        );
        const refError = validateRefsAgainstMaterials(meta.fields, materialsById);
        if (refError) return refError;
        for (const field of meta.fields) {
          const checked = normalizeFieldRecord(field);
          if (!checked.ok) return fail("INVALID_DRAFT", checked.error);
        }
        const revision =
          row.base_rev === null || row.base_rev === undefined ? 1 : row.base_rev + 1;
        const compiled = compileDraftFields(meta.fields, {
          packageId: meta.packageId,
          revision,
        });
        if (!compiled.ok) {
          return fail(
            "DRAFT_NOT_PUBLISHABLE",
            `当前草稿不能生成可发布版本：${compiled.error}`,
          );
        }
        const contentHash = contentDigest(meta.fields);
        const now = this.#nowMillis();
        db.prepare(
          `INSERT INTO persona_draft_approvals (draft_id, draft_rev, content_hash, approved_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(draft_id, draft_rev)
           DO UPDATE SET content_hash = excluded.content_hash, approved_at = excluded.approved_at`,
        ).run(draftId, row.draft_rev, contentHash, now);
        const updated = db
          .prepare(
            `UPDATE persona_drafts
                SET state = 'approved', updated_at = ?
              WHERE id = ? AND draft_rev = ?`,
          )
          .run(now, draftId, row.draft_rev);
        if (updated.changes !== 1) {
          return conflict("DRAFT_VERSION_CONFLICT", "草稿版本已变化，请重新读取");
        }
        return ok({
          draftId,
          draftRev: row.draft_rev,
          state: "approved",
          contentHash,
          compiledPackage: compiled.value,
        });
      }),
    );
  }

  async getApproval(draftId, draftRev) {
    const idError = validateStringField(draftId, "draftId", "INVALID_DRAFT");
    if (idError) return idError;
    if (!isPositiveSafeInteger(draftRev)) {
      return fail("INVALID_DRAFT", "draftRev 必须是正整数");
    }
    const row = this.#storage.main
      .prepare(
        `SELECT draft_id, draft_rev, content_hash, approved_at
           FROM persona_draft_approvals
          WHERE draft_id = ? AND draft_rev = ?`,
      )
      .get(draftId, draftRev);
    if (!row) return fail("APPROVAL_NOT_FOUND", "没有该草稿版本的审核记录");
    return ok({
      draftId: row.draft_id,
      draftRev: row.draft_rev,
      contentHash: row.content_hash,
      approvedAt: row.approved_at,
    });
  }

  /** 供 publish-service 在事务内复用的草稿与审核读取。 */
  readDraftForPublish(db, draftId) {
    const row = this.#findDraft(db, draftId);
    if (!row) return null;
    const approval = db
      .prepare(
        `SELECT content_hash, approved_at
           FROM persona_draft_approvals
          WHERE draft_id = ? AND draft_rev = ?`,
      )
      .get(draftId, row.draft_rev);
    return {
      row,
      meta: draftStateFromRow(row),
      approval: approval ?? null,
    };
  }
}
