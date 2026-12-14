/**
 * T00 人格归属服务：创建/复制/更新定义版本/归档，以及按账号绑定版本取快照。
 *
 * 人格是长期主身份，不是人格包内容本身。换名字、更新包版本或换绑账号
 * 都不改变 personaId；复制人格生成新 ID，不复制账号绑定、关系或记忆。
 * 包正文与发布流程由后续 05 任务接入，本文件只维护归属所需的版本号。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import {
  isPositiveSafeInteger,
  isRecord,
  personaShape,
  requireNow,
  validateStringField,
} from "../identity/ownership-common.js";
import { ensureOwnershipSchema } from "../identity/ownership-schema.js";

const MAX_DISPLAY_NAME = 200;

function validateDisplayName(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return fail("INVALID_PERSONA", "displayName 必须是非空字符串");
  }
  if (value.length > MAX_DISPLAY_NAME) {
    return fail("INVALID_PERSONA", "displayName 过长");
  }
  return null;
}

export class PersonaService {
  #storage;
  #now;

  /**
   * @param {import("../storage/sqlite.js").SqliteStorage} storage
   * @param {{now?: () => number}} [options]
   */
  constructor(storage, { now = Date.now } = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function" ||
      !storage.main
    ) {
      throw new TypeError("storage 必须是已初始化的 SqliteStorage");
    }
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    this.#storage = storage;
    this.#now = now;
    ensureOwnershipSchema(storage);
  }

  #nowMillis() {
    return requireNow(this.#now);
  }

  #findPersona(db, personaId) {
    return (
      db
        .prepare(
          `SELECT id, display_name, active_package_rev, state, created_at, updated_at
             FROM personas WHERE id = ?`,
        )
        .get(personaId) ?? null
    );
  }

  /**
   * 新建人格，固定 personaId 或自动生成；同名不合并。
   * @param {{displayName: string, id?: string}} input
   */
  async createPersona(input = {}) {
    if (!isRecord(input)) {
      return fail("INVALID_PERSONA", "createPersona 参数必须是普通对象");
    }
    const nameError = validateDisplayName(input.displayName);
    if (nameError) return nameError;
    let id = input.id;
    if (id === undefined) {
      id = `persona-${randomUUID()}`;
    } else {
      const idError = validateStringField(id, "id", "INVALID_PERSONA");
      if (idError) return idError;
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        if (this.#findPersona(db, id)) {
          return fail("PERSONA_CONFLICT", "personaId 已存在");
        }
        const now = this.#nowMillis();
        db.prepare(
          `INSERT INTO personas (
             id, display_name, active_package_rev, state, created_at, updated_at
           ) VALUES (?, ?, 1, 'active', ?, ?)`,
        ).run(id, input.displayName.trim(), now, now);
        return ok(personaShape(this.#findPersona(db, id)));
      }),
    );
  }

  /**
   * 复制人格包定义一个新人地：新 personaId、空关系/空记忆、无账号绑定。
   * 包版本的发布与内容复制由 05 接入；这里沿用源人格当前的包版本号。
   * @param {string} sourcePersonaId
   * @param {{displayName: string, id?: string}} input
   */
  async copyPersona(sourcePersonaId, input = {}) {
    const sourceIdError = validateStringField(
      sourcePersonaId,
      "sourcePersonaId",
      "INVALID_PERSONA",
    );
    if (sourceIdError) return sourceIdError;
    if (!isRecord(input)) {
      return fail("INVALID_PERSONA", "copyPersona 参数必须是普通对象");
    }
    const nameError = validateDisplayName(input.displayName);
    if (nameError) return nameError;
    let id = input.id;
    if (id === undefined) {
      id = `persona-${randomUUID()}`;
    } else {
      const idError = validateStringField(id, "id", "INVALID_PERSONA");
      if (idError) return idError;
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const source = this.#findPersona(db, sourcePersonaId);
        if (!source) return fail("PERSONA_NOT_FOUND", "源人格不存在");
        if (this.#findPersona(db, id)) {
          return fail("PERSONA_CONFLICT", "personaId 已存在");
        }
        const now = this.#nowMillis();
        db.prepare(
          `INSERT INTO personas (
             id, display_name, active_package_rev, state, created_at, updated_at
           ) VALUES (?, ?, ?, 'active', ?, ?)`,
        ).run(
          id,
          input.displayName.trim(),
          source.active_package_rev,
          now,
          now,
        );
        return ok(personaShape(this.#findPersona(db, id)));
      }),
    );
  }

  /**
   * 更新当前人格的包定义版本；不创建新人格、不改任何账号绑定。
   * @param {string} personaId
   * @param {{expectedRev: number, nextRev?: number}} input
   */
  async updatePackage(personaId, input = {}) {
    const idError = validateStringField(personaId, "personaId", "INVALID_PERSONA");
    if (idError) return idError;
    if (!isRecord(input)) {
      return fail("INVALID_PERSONA", "updatePackage 参数必须是普通对象");
    }
    if (!isPositiveSafeInteger(input.expectedRev)) {
      return fail("INVALID_PERSONA", "expectedRev 必须是正整数");
    }
    const nextRev = input.nextRev ?? input.expectedRev + 1;
    if (!isPositiveSafeInteger(nextRev) || nextRev <= input.expectedRev) {
      return fail("INVALID_PACKAGE_REV", "nextRev 必须大于 expectedRev");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findPersona(db, personaId);
        if (!row) return fail("PERSONA_NOT_FOUND", "人格不存在");
        if (row.state !== "active") {
          return fail("PERSONA_UNAVAILABLE", "已归档人格不能更新定义版本");
        }
        if (row.active_package_rev !== input.expectedRev) {
          return fail(
            "PERSONA_REV_CONFLICT",
            "人格包版本已变化；请重读后再更新",
            { retryable: true },
          );
        }
        const now = this.#nowMillis();
        db.prepare(
          `UPDATE personas
              SET active_package_rev = ?, updated_at = ?
            WHERE id = ? AND active_package_rev = ?`,
        ).run(nextRev, now, personaId, input.expectedRev);
        return ok(personaShape(this.#findPersona(db, personaId)));
      }),
    );
  }

  /**
   * 归档人格；仍被账号有效绑定引用时拒绝，避免出现指向不可用人格的活跃绑定。
   * 归档不删除历史行和绑定历史。
   * @param {string} personaId
   * @param {{expectedRev?: number}} [input]
   */
  async archivePersona(personaId, input = {}) {
    const idError = validateStringField(personaId, "personaId", "INVALID_PERSONA");
    if (idError) return idError;
    if (!isRecord(input)) {
      return fail("INVALID_PERSONA", "archivePersona 参数必须是普通对象");
    }
    if (
      input.expectedRev !== undefined &&
      !isPositiveSafeInteger(input.expectedRev)
    ) {
      return fail("INVALID_PERSONA", "expectedRev 必须是正整数");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findPersona(db, personaId);
        if (!row) return fail("PERSONA_NOT_FOUND", "人格不存在");
        if (
          input.expectedRev !== undefined &&
          row.active_package_rev !== input.expectedRev
        ) {
          return fail("PERSONA_REV_CONFLICT", "人格包版本已变化", {
            retryable: true,
          });
        }
        const activeBinding = db
          .prepare(
            `SELECT account_id, binding_rev FROM account_bindings
              WHERE persona_id = ? AND valid_to IS NULL
              ORDER BY account_id LIMIT 1`,
          )
          .get(personaId);
        if (activeBinding) {
          return fail(
            "PERSONA_BOUND",
            "人格仍被有效账号绑定引用；请先换绑或归档对应账号绑定",
          );
        }
        if (row.state === "archived") {
          return ok(personaShape(row));
        }
        const now = this.#nowMillis();
        db.prepare(
          `UPDATE personas SET state = 'archived', updated_at = ?
            WHERE id = ?`,
        ).run(now, personaId);
        return ok(personaShape(this.#findPersona(db, personaId)));
      }),
    );
  }

  async getPersona(personaId) {
    const idError = validateStringField(personaId, "personaId", "INVALID_PERSONA");
    if (idError) return idError;
    const row = this.#findPersona(this.#storage.main, personaId);
    if (!row) return fail("PERSONA_NOT_FOUND", "人格不存在");
    return ok(personaShape(row));
  }

  async listPersonas() {
    const rows = this.#storage.main
      .prepare(
        `SELECT id, display_name, active_package_rev, state, created_at, updated_at
           FROM personas ORDER BY created_at, id`,
      )
      .all();
    return ok(rows.map(personaShape));
  }

  /**
   * 按账号与绑定版本取不可变快照；任务/计划保存 bindingRev 后，即使账号
   * 后来换绑，也能按原版本复建当时的归属人格。
   * @param {string} accountId
   * @param {number} bindingRev
   */
  async snapshotFor(accountId, bindingRev) {
    const accountError = validateStringField(
      accountId,
      "accountId",
      "INVALID_BINDING",
    );
    if (accountError) return accountError;
    if (!isPositiveSafeInteger(bindingRev)) {
      return fail("INVALID_BINDING", "bindingRev 必须是正整数");
    }
    const row = this.#storage.main
      .prepare(
        `SELECT b.account_id, b.binding_rev, b.persona_id, b.valid_from, b.valid_to,
                p.display_name, p.active_package_rev, p.state AS persona_state
           FROM account_bindings b
           JOIN personas p ON p.id = b.persona_id
          WHERE b.account_id = ? AND b.binding_rev = ?`,
      )
      .get(accountId, bindingRev);
    if (!row) return fail("BINDING_NOT_FOUND", "账号绑定版本不存在");
    return ok(
      Object.freeze({
        personaId: row.persona_id,
        packageRev: row.active_package_rev,
        accountId: row.account_id,
        bindingRev: row.binding_rev,
        displayName: row.display_name,
        personaState: row.persona_state,
        active: row.valid_to === null,
        validFrom: row.valid_from,
        validTo: row.valid_to ?? null,
      }),
    );
  }
}
