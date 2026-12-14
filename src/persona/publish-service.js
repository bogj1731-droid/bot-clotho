/**
 * 05-PersonaStudio 发布服务：批准摘要核对、版本乐观锁（冲突状态 409）、
 * 事务内写入不可变 persona_packages 并推进 personas.active_package_rev、
 * 从历史版本回到旧包、复制个体与导出人格包。
 *
 * 发布只依据已批准的草稿字段；失败不影响当前有效版本。复制只带走当前
 * 已发布定义并生成新 personaId/新 packageId，不携带账号绑定、记忆、
 * 草稿来源、历史、演化状态或调试设置。草稿与在线版本由不同服务维护。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import {
  isPositiveSafeInteger,
  requireNow,
  validateStringField,
} from "../identity/ownership-common.js";
import { ensureOwnershipSchema } from "../identity/ownership-schema.js";
import {
  compileDraftFields,
  contentDigest,
  validateV2PersonaPackage,
} from "./studio/package-format.js";
import { conflict, isPlainObject } from "./studio/result.js";
import { ensureStudioSchema } from "./studio/schema.js";

const MAX_DISPLAY_NAME = 80;
const SAFE_PACKAGE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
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

function parseBody(row) {
  let body;
  try {
    body = JSON.parse(row.body_json);
  } catch {
    return null;
  }
  return body;
}

function verifyApproval(meta, approval) {
  if (!approval) {
    return conflict(
      "APPROVAL_STALE",
      "当前草稿版本没有有效批准；请重新审核后再发布",
    );
  }
  const hash = contentDigest(meta.fields);
  if (approval.content_hash !== hash) {
    return conflict(
      "APPROVAL_STALE",
      "草稿内容与批准的摘要不一致；请重新审核后再发布",
    );
  }
  return null;
}

export class PersonaPublishService {
  #storage;
  #now;
  #personaService;
  #snapshotService;

  constructor(storage, { now = Date.now, personaService = null, snapshotService = null } = {}) {
    ensureStorage(storage);
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    if (
      personaService !== null &&
      typeof personaService.createPersona !== "function"
    ) {
      throw new TypeError("personaService 必须提供 createPersona 接口");
    }
    this.#storage = storage;
    this.#now = now;
    this.#personaService = personaService;
    this.#snapshotService = snapshotService;
    ensureOwnershipSchema(storage);
    ensureStudioSchema(storage);
  }

  #nowMillis() {
    return requireNow(this.#now);
  }

  #invalidate(personaId) {
    if (
      this.#snapshotService &&
      typeof this.#snapshotService.invalidate === "function"
    ) {
      this.#snapshotService.invalidate(personaId);
    }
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

  #findApproval(db, draftId, draftRev) {
    return (
      db
        .prepare(
          `SELECT content_hash, approved_at FROM persona_draft_approvals
            WHERE draft_id = ? AND draft_rev = ?`,
        )
        .get(draftId, draftRev) ?? null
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

  #affectedAccounts(db, personaId) {
    return db
      .prepare(
        `SELECT account_id FROM account_bindings
          WHERE persona_id = ? AND valid_to IS NULL
          ORDER BY account_id ASC`,
      )
      .all(personaId)
      .map((row) => row.account_id);
  }

  #insertPackage(db, personaId, rev, pkg, now) {
    const bodyJson = JSON.stringify(pkg);
    const hash = contentDigest(pkg);
    db.prepare(
      `INSERT INTO persona_packages (
         persona_id, rev, package_id, schema_version, body_json,
         content_hash, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(personaId, rev, pkg.packageId, pkg.schemaVersion, bodyJson, hash, now);
    return hash;
  }

  /**
   * 发布已批准草稿。expectedVersion 是当前人格 active_package_rev
   * （新人格为 0）；不一致或草稿/批准过期返回 409。
   */
  async publish(input = {}) {
    if (!isPlainObject(input)) {
      return fail("INVALID_PUBLISH", "publish 参数必须是普通对象");
    }
    const draftIdError = validateStringField(
      input.draftId,
      "draftId",
      "INVALID_PUBLISH",
    );
    if (draftIdError) return draftIdError;
    if (
      !Number.isSafeInteger(input.expectedVersion) ||
      input.expectedVersion < 0
    ) {
      return fail("INVALID_PUBLISH", "expectedVersion 必须是非负整数");
    }
    if (
      input.expectedDraftRev !== undefined &&
      !isPositiveSafeInteger(input.expectedDraftRev)
    ) {
      return fail("INVALID_PUBLISH", "expectedDraftRev 必须是正整数");
    }
    const draftId = input.draftId;

    const initial = this.#findDraft(this.#storage.main, draftId);
    if (!initial) return fail("DRAFT_NOT_FOUND", "草稿不存在");

    if (initial.persona_id === null) {
      return this.#publishNewPersona(initial, input);
    }
    return this.#publishExistingPersona(initial, input);
  }

  async #publishNewPersona(initial, input) {
    if (input.expectedVersion !== 0) {
      return conflict(
        "PERSONA_VERSION_CONFLICT",
        "新人格发布要求 expectedVersion=0",
      );
    }
    if (
      input.expectedDraftRev !== undefined &&
      initial.draft_rev !== input.expectedDraftRev
    ) {
      return conflict(
        "DRAFT_VERSION_CONFLICT",
        `草稿版本已变化：期望 ${input.expectedDraftRev}，当前 ${initial.draft_rev}`,
      );
    }
    if (initial.state !== "approved") {
      return conflict("APPROVAL_STALE", "草稿尚未审核通过，不能发布");
    }
    const meta = JSON.parse(initial.fields_json);
    if (!isPlainObject(meta) || !Array.isArray(meta.fields)) {
      return fail("DRAFT_CORRUPT", "草稿字段数据损坏");
    }
    const approval = this.#findApproval(
      this.#storage.main,
      input.draftId,
      initial.draft_rev,
    );
    const approvalError = verifyApproval(meta, approval);
    if (approvalError) return approvalError;
    const compiled = compileDraftFields(meta.fields, {
      packageId: meta.packageId,
      revision: 1,
    });
    if (!compiled.ok) {
      return fail(
        "DRAFT_NOT_PUBLISHABLE",
        `当前草稿不能生成可发布版本：${compiled.error}`,
      );
    }
    if (!this.#personaService) {
      return fail(
        "PERSONA_SERVICE_REQUIRED",
        "发布新人格需要注入 PersonaService（T00 接口）",
      );
    }
    const created = await this.#personaService.createPersona({
      displayName: compiled.value.displayName,
    });
    if (!created.ok) return created;
    const personaId = created.value.personaId;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findDraft(db, input.draftId);
        if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
        if (row.persona_id !== null) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            "草稿已被其他发布转换为现有人格草稿",
          );
        }
        if (row.draft_rev !== initial.draft_rev) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            `草稿版本已变化：期望 ${initial.draft_rev}，当前 ${row.draft_rev}`,
          );
        }
        if (row.state !== "approved") {
          return conflict("APPROVAL_STALE", "草稿尚未审核通过，不能发布");
        }
        const currentMeta = JSON.parse(row.fields_json);
        const currentApproval = this.#findApproval(
          db,
          input.draftId,
          row.draft_rev,
        );
        const stale = verifyApproval(currentMeta, currentApproval);
        if (stale) return stale;
        const now = this.#nowMillis();
        const hash = this.#insertPackage(db, personaId, 1, compiled.value, now);
        const updated = db
          .prepare(
            `UPDATE persona_drafts
                SET persona_id = ?, base_rev = 1, state = 'published', updated_at = ?
              WHERE id = ? AND draft_rev = ?`,
          )
          .run(personaId, now, input.draftId, row.draft_rev);
        if (updated.changes !== 1) {
          throw new Error("草稿发布状态更新失败");
        }
        return ok({
          createdPersona: true,
          personaId,
          displayName: compiled.value.displayName,
          packageId: compiled.value.packageId,
          packageRev: 1,
          previousVersion: 0,
          contentHash: hash,
          approvalHash: currentApproval.content_hash,
          draftId: input.draftId,
          draftRev: row.draft_rev,
          affectedAccounts: [],
        });
      }),
    ).then((result) => {
      if (result.ok) this.#invalidate(result.value.personaId);
      return result;
    });
  }

  async #publishExistingPersona(initial, input) {
    const result = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findDraft(db, input.draftId);
        if (!row) return fail("DRAFT_NOT_FOUND", "草稿不存在");
        if (row.persona_id === null) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            "草稿归属已变化，请重新读取",
          );
        }
        if (
          input.expectedDraftRev !== undefined &&
          row.draft_rev !== input.expectedDraftRev
        ) {
          return conflict(
            "DRAFT_VERSION_CONFLICT",
            `草稿版本已变化：期望 ${input.expectedDraftRev}，当前 ${row.draft_rev}`,
          );
        }
        if (row.state !== "approved") {
          return conflict(
            "APPROVAL_STALE",
            "草稿当前版本未批准或已被修改；请重新审核后再发布",
          );
        }
        const meta = JSON.parse(row.fields_json);
        if (!isPlainObject(meta) || !Array.isArray(meta.fields)) {
          return fail("DRAFT_CORRUPT", "草稿字段数据损坏");
        }
        const approval = this.#findApproval(db, input.draftId, row.draft_rev);
        const stale = verifyApproval(meta, approval);
        if (stale) return stale;
        const persona = this.#findPersona(db, row.persona_id);
        if (!persona) return fail("PERSONA_NOT_FOUND", "人格不存在");
        if (persona.state !== "active") {
          return fail("PERSONA_UNAVAILABLE", "已归档人格不能发布新版本");
        }
        if (persona.active_package_rev !== input.expectedVersion) {
          return conflict(
            "PERSONA_VERSION_CONFLICT",
            `人格当前版本为 ${persona.active_package_rev}，期望 ${input.expectedVersion}`,
          );
        }
        const nextRev = persona.active_package_rev + 1;
        const compiled = compileDraftFields(meta.fields, {
          packageId: meta.packageId,
          revision: nextRev,
        });
        if (!compiled.ok) {
          return fail(
            "DRAFT_NOT_PUBLISHABLE",
            `当前草稿不能生成可发布版本：${compiled.error}`,
          );
        }
        const now = this.#nowMillis();
        const updated = db
          .prepare(
            `UPDATE personas
                SET active_package_rev = ?, display_name = ?, updated_at = ?
              WHERE id = ? AND active_package_rev = ?`,
          )
          .run(
            nextRev,
            compiled.value.displayName,
            now,
            persona.id,
            input.expectedVersion,
          );
        if (updated.changes !== 1) {
          return conflict("PERSONA_VERSION_CONFLICT", "人格版本已变化，请重新读取");
        }
        const hash = this.#insertPackage(
          db,
          persona.id,
          nextRev,
          compiled.value,
          now,
        );
        const marked = db
          .prepare(
            `UPDATE persona_drafts
                SET state = 'published', base_rev = ?, updated_at = ?
              WHERE id = ? AND draft_rev = ?`,
          )
          .run(nextRev, now, input.draftId, row.draft_rev);
        if (marked.changes !== 1) {
          throw new Error("草稿发布状态更新失败");
        }
        return ok({
          createdPersona: false,
          personaId: persona.id,
          displayName: compiled.value.displayName,
          packageId: compiled.value.packageId,
          packageRev: nextRev,
          previousVersion: input.expectedVersion,
          contentHash: hash,
          approvalHash: approval.content_hash,
          draftId: input.draftId,
          draftRev: row.draft_rev,
          affectedAccounts: this.#affectedAccounts(db, persona.id),
        });
      }),
    );
    if (result.ok) this.#invalidate(result.value.personaId);
    return result;
  }

  /**
   * 回到历史旧包：从目标历史版本复制出新修订，保留全部变更历史。
   */
  async restoreVersion(personaId, input = {}) {
    const idError = validateStringField(personaId, "personaId", "INVALID_PUBLISH");
    if (idError) return idError;
    if (!isPlainObject(input)) {
      return fail("INVALID_PUBLISH", "restoreVersion 参数必须是普通对象");
    }
    if (!isPositiveSafeInteger(input.sourceRev)) {
      return fail("INVALID_PUBLISH", "sourceRev 必须是正整数");
    }
    if (!isPositiveSafeInteger(input.expectedVersion)) {
      return fail("INVALID_PUBLISH", "expectedVersion 必须是正整数");
    }
    const result = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const persona = this.#findPersona(db, personaId);
        if (!persona) return fail("PERSONA_NOT_FOUND", "人格不存在");
        if (persona.state !== "active") {
          return fail("PERSONA_UNAVAILABLE", "已归档人格不能切换版本");
        }
        if (persona.active_package_rev !== input.expectedVersion) {
          return conflict(
            "PERSONA_VERSION_CONFLICT",
            `人格当前版本为 ${persona.active_package_rev}，期望 ${input.expectedVersion}`,
          );
        }
        const sourceRow = this.#findPackage(db, personaId, input.sourceRev);
        if (!sourceRow) {
          return fail("PERSONA_PACKAGE_NOT_FOUND", "目标历史版本不存在");
        }
        const sourceBody = parseBody(sourceRow);
        if (!sourceBody) {
          return fail("PERSONA_PACKAGE_INVALID", "历史版本正文不是合法 JSON");
        }
        const checked = validateV2PersonaPackage(sourceBody, {
          label: "历史人格包",
          strictUnknown: true,
        });
        if (!checked.ok) return checked;
        const nextRev = persona.active_package_rev + 1;
        const restored = { ...checked.value, revision: nextRev };
        const now = this.#nowMillis();
        const updated = db
          .prepare(
            `UPDATE personas
                SET active_package_rev = ?, display_name = ?, updated_at = ?
              WHERE id = ? AND active_package_rev = ?`,
          )
          .run(
            nextRev,
            restored.displayName,
            now,
            personaId,
            input.expectedVersion,
          );
        if (updated.changes !== 1) {
          return conflict("PERSONA_VERSION_CONFLICT", "人格版本已变化，请重新读取");
        }
        const hash = this.#insertPackage(db, personaId, nextRev, restored, now);
        return ok({
          personaId,
          packageId: restored.packageId,
          packageRev: nextRev,
          previousVersion: input.expectedVersion,
          sourceRev: input.sourceRev,
          contentHash: hash,
          affectedAccounts: this.#affectedAccounts(db, personaId),
        });
      }),
    );
    if (result.ok) this.#invalidate(personaId);
    return result;
  }

  /**
   * 复制为新个体：只取源人格当前已发布定义，生成新 personaId 与新 packageId，
   * 修订从 1 开始。不写绑定、草稿、素材、记忆、历史、演化或调试设置。
   */
  async copyPersona(sourcePersonaId, input = {}) {
    const idError = validateStringField(
      sourcePersonaId,
      "sourcePersonaId",
      "INVALID_PUBLISH",
    );
    if (idError) return idError;
    if (!isPlainObject(input)) {
      return fail("INVALID_PUBLISH", "copyPersona 参数必须是普通对象");
    }
    if (
      typeof input.displayName !== "string" ||
      !input.displayName.trim() ||
      input.displayName.trim().length > MAX_DISPLAY_NAME
    ) {
      return fail(
        "INVALID_PUBLISH",
        `displayName 必须是 1..${MAX_DISPLAY_NAME} 字符的非空字符串`,
      );
    }
    const displayName = input.displayName.trim();
    if (!this.#personaService) {
      return fail(
        "PERSONA_SERVICE_REQUIRED",
        "复制人格需要注入 PersonaService（T00 接口）",
      );
    }
    const source = this.#findPersona(this.#storage.main, sourcePersonaId);
    if (!source) return fail("PERSONA_NOT_FOUND", "源人格不存在");
    if (source.state !== "active") {
      return fail("PERSONA_UNAVAILABLE", "已归档人格不能复制");
    }
    const sourceRow = this.#findPackage(
      this.#storage.main,
      sourcePersonaId,
      source.active_package_rev,
    );
    if (!sourceRow) {
      return fail("PERSONA_PACKAGE_NOT_FOUND", "源人格没有已发布包，不能复制");
    }
    const sourceBody = parseBody(sourceRow);
    if (!sourceBody) {
      return fail("PERSONA_PACKAGE_INVALID", "源人格包正文不是合法 JSON");
    }
    const checked = validateV2PersonaPackage(sourceBody, {
      label: "源人格包",
      strictUnknown: true,
    });
    if (!checked.ok) return checked;
    const suffix = `-copy-${randomUUID().slice(0, 8)}`;
    const baseId = checked.value.packageId.slice(
      0,
      Math.max(1, 80 - suffix.length),
    );
    const newPackageId = `${baseId}${suffix}`;
    if (!SAFE_PACKAGE_ID.test(newPackageId) || newPackageId.length > 80) {
      return fail("INVALID_PUBLISH", "无法生成安全的新 packageId");
    }
    const copiedPackage = {
      ...checked.value,
      packageId: newPackageId,
      revision: 1,
      displayName,
    };
    const copyChecked = validateV2PersonaPackage(copiedPackage, {
      label: "复制人格包",
      strictUnknown: true,
    });
    if (!copyChecked.ok) return copyChecked;
    const createInput = { displayName };
    if (input.id !== undefined) createInput.id = input.id;
    const created = await this.#personaService.createPersona(createInput);
    if (!created.ok) return created;
    const personaId = created.value.personaId;
    const result = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const existing = this.#findPersona(db, personaId);
        if (!existing) return fail("PERSONA_NOT_FOUND", "新人格创建失败");
        const existingPkg = this.#findPackage(db, personaId, 1);
        if (existingPkg) {
          return conflict("PERSONA_VERSION_CONFLICT", "新人格版本已存在");
        }
        const now = this.#nowMillis();
        const hash = this.#insertPackage(db, personaId, 1, copyChecked.value, now);
        return ok({
          personaId,
          displayName,
          packageId: newPackageId,
          packageRev: 1,
          sourcePersonaId,
          sourcePackageRev: source.active_package_rev,
          sourcePackageId: checked.value.packageId,
          contentHash: hash,
        });
      }),
    );
    if (result.ok) this.#invalidate(personaId);
    return result;
  }

  /**
   * 导出已批准定义生成的人格包（v2 JSON）；不包含绑定、记忆、草稿来源、
   * 素材、历史、演化或调试设置。
   */
  async exportPackage(personaId, { rev } = {}) {
    const idError = validateStringField(personaId, "personaId", "INVALID_PUBLISH");
    if (idError) return idError;
    if (rev !== undefined && !isPositiveSafeInteger(rev)) {
      return fail("INVALID_PUBLISH", "rev 必须是正整数");
    }
    const persona = this.#findPersona(this.#storage.main, personaId);
    if (!persona) return fail("PERSONA_NOT_FOUND", "人格不存在");
    const targetRev = rev ?? persona.active_package_rev;
    const row = this.#findPackage(this.#storage.main, personaId, targetRev);
    if (!row) return fail("PERSONA_PACKAGE_NOT_FOUND", "人格包版本不存在");
    const body = parseBody(row);
    if (!body) return fail("PERSONA_PACKAGE_INVALID", "人格包正文不是合法 JSON");
    const checked = validateV2PersonaPackage(body, {
      label: "人格包",
      strictUnknown: true,
    });
    if (!checked.ok) return checked;
    return ok({
      personaId,
      packageRev: row.rev,
      packageId: row.package_id,
      schemaVersion: row.schema_version,
      contentHash: row.content_hash,
      package: clone(checked.value),
    });
  }

  /** 列出某人格已发布版本摘要（不含正文）。 */
  async listPackages(personaId) {
    const idError = validateStringField(personaId, "personaId", "INVALID_PUBLISH");
    if (idError) return idError;
    const persona = this.#findPersona(this.#storage.main, personaId);
    if (!persona) return fail("PERSONA_NOT_FOUND", "人格不存在");
    const rows = this.#storage.main
      .prepare(
        `SELECT rev, package_id, schema_version, content_hash, created_at
           FROM persona_packages WHERE persona_id = ? ORDER BY rev ASC`,
      )
      .all(personaId);
    return ok({
      personaId,
      activePackageRev: persona.active_package_rev,
      versions: rows.map((row) => ({
        rev: row.rev,
        packageId: row.package_id,
        schemaVersion: row.schema_version,
        contentHash: row.content_hash,
        createdAt: row.created_at,
      })),
    });
  }
}
