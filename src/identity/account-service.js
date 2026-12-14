/**
 * T00 平台账号与人格绑定服务。
 *
 * 平台账号由 (platform, namespace, nativeId) 稳定识别，内部 accountId 与
 * 连接实例 ID 分开保存。switchBinding 是账号换人格的唯一入口：单事务内
 * 校验 expectedRev、结束旧区间、开新区间并取消旧排队任务，避免半个切换。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import {
  accountShape,
  bindingShape,
  cancelQueuedTasksSync,
  clearRouteShortStateSync,
  findAccountForRoute,
  getActiveBindingRow,
  getBindingRow,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isRecord,
  requireNow,
  validateRoute,
  validateStringField,
} from "./ownership-common.js";
import { ensureOwnershipSchema } from "./ownership-schema.js";

export class AccountService {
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

  #findAccount(db, accountId) {
    return (
      db
        .prepare(
          `SELECT id, platform, namespace, native_id, display_name,
                  connection_instance_id, created_at, updated_at
             FROM platform_accounts WHERE id = ?`,
        )
        .get(accountId) ?? null
    );
  }

  /**
   * 登记适配器确认的平台账号；同一 (platform, namespace, nativeId) 幂等。
   * 若显式 id 与既有记录冲突，返回 ACCOUNT_CONFLICT，不静默改号。
   * @param {{id?: string, platform: string, namespace: string, nativeId: string,
   *          displayName?: string|null, connectionInstanceId?: string|null}} input
   */
  async registerAccount(input = {}) {
    if (!isRecord(input)) {
      return fail("INVALID_ACCOUNT", "registerAccount 参数必须是普通对象");
    }
    for (const field of ["platform", "namespace", "nativeId"]) {
      const error = validateStringField(input[field], field, "INVALID_ACCOUNT");
      if (error) return error;
    }
    const explicitId = input.id !== undefined;
    let id = input.id;
    if (explicitId) {
      const error = validateStringField(id, "id", "INVALID_ACCOUNT");
      if (error) return error;
    } else {
      id = `account-${randomUUID()}`;
    }
    if (input.displayName !== undefined && input.displayName !== null) {
      if (
        typeof input.displayName !== "string" ||
        input.displayName.length > 200
      ) {
        return fail("INVALID_ACCOUNT", "displayName 必须是不超过 200 字符的字符串");
      }
    }
    if (
      input.connectionInstanceId !== undefined &&
      input.connectionInstanceId !== null
    ) {
      const error = validateStringField(
        input.connectionInstanceId,
        "connectionInstanceId",
        "INVALID_ACCOUNT",
      );
      if (error) return error;
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const sameTriple = db
          .prepare(
            `SELECT id, platform, namespace, native_id, display_name,
                    connection_instance_id, created_at, updated_at
               FROM platform_accounts
              WHERE platform = ? AND namespace = ? AND native_id = ?`,
          )
          .get(input.platform, input.namespace, input.nativeId);
        if (sameTriple) {
          if (explicitId && sameTriple.id !== id) {
            return fail(
              "ACCOUNT_CONFLICT",
              "该平台账号已登记为另一个内部 accountId",
            );
          }
          return ok(accountShape(sameTriple));
        }
        if (this.#findAccount(db, id)) {
          return fail("ACCOUNT_CONFLICT", "accountId 已存在且平台账号不同");
        }
        const now = this.#nowMillis();
        db.prepare(
          `INSERT INTO platform_accounts (
             id, platform, namespace, native_id, display_name,
             connection_instance_id, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.platform,
          input.namespace,
          input.nativeId,
          input.displayName ?? null,
          input.connectionInstanceId ?? null,
          now,
          now,
        );
        return ok(accountShape(this.#findAccount(db, id)));
      }),
    );
  }

  async getAccount(accountId) {
    const error = validateStringField(accountId, "accountId", "INVALID_ACCOUNT");
    if (error) return error;
    const row = this.#findAccount(this.#storage.main, accountId);
    if (!row) return fail("ACCOUNT_NOT_FOUND", "平台账号不存在");
    return ok(accountShape(row));
  }

  async listAccounts() {
    const rows = this.#storage.main
      .prepare(
        `SELECT id, platform, namespace, native_id, display_name,
                connection_instance_id, created_at, updated_at
           FROM platform_accounts ORDER BY created_at, id`,
      )
      .all();
    return ok(rows.map(accountShape));
  }

  /**
   * 更新当前连接实例，不改变内部 accountId 或原生账号 ID。
   * @param {string} accountId
   * @param {string|null} connectionInstanceId
   */
  async setConnectionInstance(accountId, connectionInstanceId) {
    const idError = validateStringField(accountId, "accountId", "INVALID_ACCOUNT");
    if (idError) return idError;
    if (connectionInstanceId !== null) {
      const error = validateStringField(
        connectionInstanceId,
        "connectionInstanceId",
        "INVALID_ACCOUNT",
      );
      if (error) return error;
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#findAccount(db, accountId);
        if (!row) return fail("ACCOUNT_NOT_FOUND", "平台账号不存在");
        const now = this.#nowMillis();
        db.prepare(
          `UPDATE platform_accounts
              SET connection_instance_id = ?, updated_at = ?
            WHERE id = ?`,
        ).run(connectionInstanceId, now, accountId);
        return ok(accountShape(this.#findAccount(db, accountId)));
      }),
    );
  }

  /**
   * 按 Route 的平台、命名空间与 botAccountId 解析已登记账号。
   * 路由键本身不包含人格、连接实例或显示名。
   */
  async resolveAccountForRoute(route) {
    const routeError = validateRoute(route);
    if (routeError) return routeError;
    const row = findAccountForRoute(this.#storage.main, route);
    if (!row) return fail("ACCOUNT_NOT_FOUND", "路由对应的平台账号未登记");
    return ok(accountShape(row));
  }

  /**
   * 原子切换绑定。expectedRev 为 0 表示账号尚无绑定；current persona 与
   * next 相同则返回原记录，不生成新版本、不清任务。
   *
   * 切换事务内同时：结束旧区间、开新区间、取消旧排队任务、清路由短期
   * 状态并更新会话路由的当前归属；正在网络中的 in_flight 任务保留原
   * bindingRev/personaId 以便按真实回执结算。
   *
   * @param {string} accountId
   * @param {number} expectedRev
   * @param {string} nextPersonaId
   */
  async switchBinding(accountId, expectedRev, nextPersonaId) {
    const accountError = validateStringField(
      accountId,
      "accountId",
      "INVALID_BINDING",
    );
    if (accountError) return accountError;
    if (!isNonNegativeSafeInteger(expectedRev)) {
      return fail("INVALID_BINDING", "expectedRev 必须是非负安全整数");
    }
    const personaError = validateStringField(
      nextPersonaId,
      "nextPersonaId",
      "INVALID_BINDING",
    );
    if (personaError) return personaError;

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const account = this.#findAccount(db, accountId);
        if (!account) return fail("ACCOUNT_NOT_FOUND", "平台账号不存在");
        const nextPersona = db
          .prepare("SELECT id, state FROM personas WHERE id = ?")
          .get(nextPersonaId);
        if (!nextPersona) {
          return fail("PERSONA_NOT_FOUND", "目标人格不存在");
        }
        if (nextPersona.state !== "active") {
          return fail("PERSONA_UNAVAILABLE", "目标人格已归档，不能绑定");
        }

        const current = getActiveBindingRow(db, accountId);
        const currentRev = current?.binding_rev ?? 0;
        if (currentRev !== expectedRev) {
          return fail(
            "BINDING_CONFLICT",
            `账号绑定版本已变化（当前 ${currentRev}，期望 ${expectedRev}）；请重读后重试`,
            { retryable: true },
          );
        }
        if (current && current.persona_id === nextPersonaId) {
          return ok({
            changed: false,
            previous: null,
            binding: bindingShape(current),
            cancelledTaskIds: [],
            clearedRouteStateCount: 0,
          });
        }

        const now = this.#nowMillis();
        if (current && now < current.valid_from) {
          return fail(
            "BINDING_CLOCK_REGRESSION",
            "当前时间早于当前绑定生效时间，拒绝产生重叠历史区间",
          );
        }
        if (current) {
          db.prepare(
            `UPDATE account_bindings
                SET valid_to = ?
              WHERE account_id = ? AND binding_rev = ? AND valid_to IS NULL`,
          ).run(now, accountId, current.binding_rev);
        }
        const newRev = currentRev + 1;
        db.prepare(
          `INSERT INTO account_bindings (
             account_id, binding_rev, persona_id, valid_from, valid_to
           ) VALUES (?, ?, ?, ?, NULL)`,
        ).run(accountId, newRev, nextPersonaId, now);
        const cancelledTaskIds = cancelQueuedTasksSync(
          db,
          accountId,
          now,
          "binding_switched",
        );
        const clearedRouteStateCount = clearRouteShortStateSync(db, accountId);
        db.prepare(
          `UPDATE session_routes
              SET binding_rev = ?, persona_id = ?, updated_at = ?
            WHERE account_id = ?`,
        ).run(newRev, nextPersonaId, now, accountId);
        const created = getBindingRow(db, accountId, newRev);
        return ok({
          changed: true,
          previous: current
            ? bindingShape({ ...current, valid_to: now })
            : null,
          binding: bindingShape(created),
          cancelledTaskIds,
          clearedRouteStateCount,
        });
      }),
    );
  }

  /**
   * 读取账号当前有效绑定；未绑定账号不能默认走 Alice。
   * @param {string} accountId
   */
  async getCurrentBinding(accountId) {
    const error = validateStringField(accountId, "accountId", "INVALID_BINDING");
    if (error) return error;
    const account = this.#findAccount(this.#storage.main, accountId);
    if (!account) return fail("ACCOUNT_NOT_FOUND", "平台账号不存在");
    const row = getActiveBindingRow(this.#storage.main, accountId);
    if (!row) {
      return fail(
        "BINDING_REQUIRED",
        "平台账号尚未绑定人格，不能默认使用 Alice 或其他人格回复",
      );
    }
    return ok(bindingShape(row));
  }

  /**
   * 读取指定绑定版本，可用于换绑后的旧任务归属核对。
   * @param {string} accountId
   * @param {number} bindingRev
   */
  async getBinding(accountId, bindingRev) {
    const error = validateStringField(accountId, "accountId", "INVALID_BINDING");
    if (error) return error;
    if (!isPositiveSafeInteger(bindingRev)) {
      return fail("INVALID_BINDING", "bindingRev 必须是正整数");
    }
    const account = this.#findAccount(this.#storage.main, accountId);
    if (!account) return fail("ACCOUNT_NOT_FOUND", "平台账号不存在");
    const row = getBindingRow(this.#storage.main, accountId, bindingRev);
    if (!row) return fail("BINDING_NOT_FOUND", "账号绑定版本不存在");
    return ok(bindingShape(row));
  }

  async listBindings(accountId) {
    const error = validateStringField(accountId, "accountId", "INVALID_BINDING");
    if (error) return error;
    const account = this.#findAccount(this.#storage.main, accountId);
    if (!account) return fail("ACCOUNT_NOT_FOUND", "平台账号不存在");
    const rows = this.#storage.main
      .prepare(
        `SELECT account_id, binding_rev, persona_id, valid_from, valid_to
           FROM account_bindings WHERE account_id = ?
          ORDER BY binding_rev`,
      )
      .all(accountId);
    return ok(rows.map(bindingShape));
  }
}
