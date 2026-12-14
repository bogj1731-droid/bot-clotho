/**
 * T00 会话路由、群映射与归属任务服务。
 *
 * 路由键沿用 core/keys.routeKey 的五元组 [platform, namespace, botAccountId,
 * conversationType, conversationId]；人格和连接实例不进入路由键。任务在
 * 入队时固化 bindingRev/personaId，换绑只取消尚未出网的 queued 任务，
 * 已在网络的 in_flight attempt 仍按原归属结算。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import {
  findAccountForRoute,
  getActiveBindingRow,
  getSessionRouteRow,
  groupMappingShape,
  isRecord,
  requireNow,
  routeIdOf,
  routeShortStateShape,
  sessionRouteShape,
  taskShape,
  upsertSessionRouteSync,
  validateRoute,
  validateStringField,
} from "./ownership-common.js";
import { ensureOwnershipSchema } from "./ownership-schema.js";

const TASK_STATES = new Set([
  "queued",
  "in_flight",
  "settled",
  "cancelled",
]);
const OUTCOMES = new Set(["sent", "unknown", "failed"]);

function validateTaskFilterOption(value, field) {
  if (value === undefined || value === null) return null;
  return validateStringField(value, field, "INVALID_TASK_FILTER");
}

function validateJsonValue(value, field, label) {
  if (value === undefined) return fail("INVALID_ROUTE_STATE", `${field} 缺失`);
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) {
      return fail("INVALID_ROUTE_STATE", `${label} 不是可序列化的 JSON 值`);
    }
  } catch {
    return fail("INVALID_ROUTE_STATE", `${label} 不是可序列化的 JSON 值`);
  }
  return null;
}

export class SessionOwnershipService {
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

  #findTask(db, taskId) {
    return (
      db
        .prepare(
          `SELECT id, account_id, route_id, binding_rev, persona_id,
                  package_rev, purpose, identity_id, group_id, state,
                  attempt_id, outcome, outcome_json, created_at, updated_at
             FROM session_tasks WHERE id = ?`,
        )
        .get(taskId) ?? null
    );
  }

  /**
   * 把 Route 解析为已登记账号与当前有效绑定，并更新会话路由归属。
   * 未登记账号或未绑定人格都拒绝，不默认套用旧 Alice。
   */
  async bindRoute(route) {
    const routeError = validateRoute(route);
    if (routeError) return routeError;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const account = findAccountForRoute(db, route);
        if (!account) return fail("ACCOUNT_NOT_FOUND", "路由对应的平台账号未登记");
        const binding = getActiveBindingRow(db, account.id);
        if (!binding) {
          return fail(
            "BINDING_REQUIRED",
            "平台账号尚未绑定人格，不能建立会话归属",
          );
        }
        const now = this.#nowMillis();
        const conflict = upsertSessionRouteSync(db, route, account, binding, now);
        if (conflict) return conflict;
        return ok(sessionRouteShape(getSessionRouteRow(db, route)));
      }),
    );
  }

  async getRouteOwnership(route) {
    const routeError = validateRoute(route);
    if (routeError) return routeError;
    const row = getSessionRouteRow(this.#storage.main, route);
    if (!row) return fail("ROUTE_NOT_FOUND", "会话路由尚未登记归属");
    return ok(sessionRouteShape(row));
  }

  /**
   * 记录路由局部的短期历史和打字缓存；换绑时账号下这些缓存被清除。
   */
  async recordRouteState(route, input = {}) {
    const routeError = validateRoute(route);
    if (routeError) return routeError;
    if (!isRecord(input)) {
      return fail("INVALID_ROUTE_STATE", "recordRouteState 参数必须是普通对象");
    }
    const typing = input.typing ?? {};
    const shortHistory = input.shortHistory ?? [];
    if (!isRecord(typing)) {
      return fail("INVALID_ROUTE_STATE", "typing 必须是 JSON 对象");
    }
    if (!Array.isArray(shortHistory)) {
      return fail("INVALID_ROUTE_STATE", "shortHistory 必须是数组");
    }
    const typingError = validateJsonValue(typing, "typing", "typing");
    if (typingError) return typingError;
    const historyError = validateJsonValue(
      shortHistory,
      "shortHistory",
      "shortHistory",
    );
    if (historyError) return historyError;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const account = findAccountForRoute(db, route);
        if (!account) return fail("ACCOUNT_NOT_FOUND", "路由对应的平台账号未登记");
        const binding = getActiveBindingRow(db, account.id);
        if (!binding) {
          return fail(
            "BINDING_REQUIRED",
            "平台账号尚未绑定人格，不能记录路由状态",
          );
        }
        const now = this.#nowMillis();
        const conflict = upsertSessionRouteSync(db, route, account, binding, now);
        if (conflict) return conflict;
        const id = routeIdOf(route);
        const existing = db
          .prepare("SELECT route_id FROM route_short_state WHERE route_id = ?")
          .get(id);
        if (existing) {
          db.prepare(
            `UPDATE route_short_state
                SET account_id = ?, binding_rev = ?, typing_json = ?,
                    short_history_json = ?, updated_at = ?
              WHERE route_id = ?`,
          ).run(
            account.id,
            binding.binding_rev,
            JSON.stringify(typing),
            JSON.stringify(shortHistory),
            now,
            id,
          );
        } else {
          db.prepare(
            `INSERT INTO route_short_state (
               route_id, account_id, binding_rev, typing_json,
               short_history_json, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?)`,
          ).run(
            id,
            account.id,
            binding.binding_rev,
            JSON.stringify(typing),
            JSON.stringify(shortHistory),
            now,
          );
        }
        const row = db
          .prepare("SELECT * FROM route_short_state WHERE route_id = ?")
          .get(id);
        return ok(routeShortStateShape(row));
      }),
    );
  }

  async getRouteState(route) {
    const routeError = validateRoute(route);
    if (routeError) return routeError;
    const row = this.#storage.main
      .prepare("SELECT * FROM route_short_state WHERE route_id = ?")
      .get(routeIdOf(route));
    return ok(row ? routeShortStateShape(row) : null);
  }

  /**
   * 管理端确认平台群身份映射；唯一键包含 platform+namespace+nativeId。
   * 同一原生 ID 在不同命名空间是两个映射，不因显示名称相同互相覆盖。
   */
  async confirmGroupMapping(input = {}) {
    if (!isRecord(input)) {
      return fail("INVALID_GROUP", "confirmGroupMapping 参数必须是普通对象");
    }
    for (const field of ["platform", "namespace", "nativeId", "confirmedBy"]) {
      const error = validateStringField(input[field], field, "INVALID_GROUP");
      if (error) return error;
    }
    let evidence = input.evidence;
    if (typeof evidence === "string") {
      if (evidence.trim() === "") {
        return fail("INVALID_GROUP", "evidence 必须是非空平台依据");
      }
    } else if (isRecord(evidence)) {
      evidence = JSON.stringify(evidence);
    } else {
      return fail("INVALID_GROUP", "evidence 必须是字符串或普通对象");
    }
    const explicitId = input.groupId !== undefined;
    let groupId = input.groupId;
    if (explicitId) {
      const error = validateStringField(groupId, "groupId", "INVALID_GROUP");
      if (error) return error;
    } else {
      groupId = `group-${randomUUID()}`;
    }
    let routeId = null;
    if (input.route !== undefined && input.route !== null) {
      const routeError = validateRoute(input.route);
      if (routeError) return routeError;
      if (
        input.route.platform !== input.platform ||
        input.route.namespace !== input.namespace
      ) {
        return fail(
          "GROUP_REF_MISMATCH",
          "群映射 route 的平台/命名空间与映射声明不一致",
        );
      }
      if (input.route.conversationType !== "group") {
        return fail("NOT_GROUP_ROUTE", "群映射 route 必须是群会话");
      }
      if (input.route.conversationId !== input.nativeId) {
        return fail(
          "GROUP_REF_MISMATCH",
          "群映射 route.conversationId 必须等于平台群 nativeId，不能借其他群的映射",
        );
      }
      routeId = routeIdOf(input.route);
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const existingById = db
          .prepare(
            `SELECT id, platform, namespace, native_id, evidence,
                    confirmed_by, route_id, rev, status, created_at, updated_at
               FROM group_mappings WHERE id = ?`,
          )
          .get(groupId);
        const existingByTriple = db
          .prepare(
            `SELECT id, platform, namespace, native_id, evidence,
                    confirmed_by, route_id, rev, status, created_at, updated_at
               FROM group_mappings
              WHERE platform = ? AND namespace = ? AND native_id = ?`,
          )
          .get(input.platform, input.namespace, input.nativeId);
        if (existingById) {
          if (
            existingById.platform !== input.platform ||
            existingById.namespace !== input.namespace ||
            existingById.native_id !== input.nativeId
          ) {
            return fail("GROUP_CONFLICT", "groupId 已对应另一个平台群身份");
          }
          if (existingByTriple && existingByTriple.id !== groupId) {
            return fail("GROUP_CONFLICT", "该平台群身份已映射到另一个 groupId");
          }
          return ok(groupMappingShape(existingById));
        }
        if (existingByTriple) {
          return fail("GROUP_CONFLICT", "该平台群身份已映射到另一个 groupId");
        }
        const now = this.#nowMillis();
        db.prepare(
          `INSERT INTO group_mappings (
             id, platform, namespace, native_id, evidence, confirmed_by,
             route_id, rev, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
        ).run(
          groupId,
          input.platform,
          input.namespace,
          input.nativeId,
          evidence,
          input.confirmedBy,
          routeId,
          now,
          now,
        );
        const row = db
          .prepare("SELECT * FROM group_mappings WHERE id = ?")
          .get(groupId);
        return ok(groupMappingShape(row));
      }),
    );
  }

  /**
   * 解析群身份：有已确认映射返回稳定 groupId；否则返回该路由局部键。
   * 未映射只按本路由局部作用域使用，不凭同名或其他账号的映射合并。
   */
  async resolveGroup(route, options = {}) {
    const routeError = validateRoute(route);
    if (routeError) return routeError;
    if (route.conversationType !== "group") {
      return fail("NOT_GROUP_ROUTE", "只有群会话可以解析群身份");
    }
    if (!isRecord(options)) {
      return fail("INVALID_GROUP", "resolveGroup 参数必须是普通对象");
    }
    const ref = options.groupRef;
    let platform = route.platform;
    let namespace = route.namespace;
    let nativeId = route.conversationId;
    if (ref !== undefined && ref !== null) {
      if (!isRecord(ref)) {
        return fail("INVALID_GROUP", "groupRef 必须是普通对象");
      }
      for (const field of ["platform", "namespace", "nativeId"]) {
        const error = validateStringField(ref[field], field, "INVALID_GROUP");
        if (error) return error;
      }
      if (ref.platform !== route.platform || ref.namespace !== route.namespace) {
        return fail(
          "GROUP_REF_MISMATCH",
          "groupRef 的平台/命名空间与 route 不一致，不能跨命名空间认群",
        );
      }
      if (ref.nativeId !== route.conversationId) {
        return fail(
          "GROUP_REF_MISMATCH",
          "groupRef.nativeId 必须等于 route.conversationId，不能把其他群的映射套到当前群",
        );
      }
      platform = ref.platform;
      namespace = ref.namespace;
      nativeId = ref.nativeId;
    }
    const routeId = routeIdOf(route);
    const row = this.#storage.main
      .prepare(
        `SELECT id, rev, status FROM group_mappings
          WHERE platform = ? AND namespace = ? AND native_id = ?`,
      )
      .get(platform, namespace, nativeId);
    if (row && row.status === "active") {
      return ok({
        groupId: row.id,
        mapped: true,
        local: false,
        groupKey: row.id,
        mappingRev: row.rev,
        routeId,
        platform,
        namespace,
        nativeId,
      });
    }
    const groupKey = JSON.stringify([
      "route-local-group",
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationId,
    ]);
    return ok({
      groupId: null,
      mapped: false,
      local: true,
      groupKey,
      mappingRev: null,
      routeId,
      platform,
      namespace,
      nativeId,
    });
  }

  /**
   * 以当前有效绑定创建任务，固化 personaId/bindingRev/packageRev。
   * @param {{route: object, purpose?: string, identityId?: string|null,
   *          groupId?: string|null}} input
   */
  async enqueueTask(input = {}) {
    if (!isRecord(input)) {
      return fail("INVALID_TASK", "enqueueTask 参数必须是普通对象");
    }
    const routeError = validateRoute(input.route);
    if (routeError) return routeError;
    const purpose = input.purpose ?? "chat";
    if (typeof purpose !== "string" || purpose.trim() === "" || purpose.length > 64) {
      return fail("INVALID_TASK", "purpose 必须是非空字符串（不超过 64 字符）");
    }
    for (const [field, value] of [
      ["identityId", input.identityId ?? null],
      ["groupId", input.groupId ?? null],
    ]) {
      if (value === null) continue;
      const error = validateStringField(value, field, "INVALID_TASK");
      if (error) return error;
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const route = input.route;
        const account = findAccountForRoute(db, route);
        if (!account) return fail("ACCOUNT_NOT_FOUND", "路由对应的平台账号未登记");
        const binding = getActiveBindingRow(db, account.id);
        if (!binding) {
          return fail(
            "BINDING_REQUIRED",
            "平台账号尚未绑定人格，不能创建任务",
          );
        }
        const persona = db
          .prepare(
            "SELECT active_package_rev, state FROM personas WHERE id = ?",
          )
          .get(binding.persona_id);
        if (!persona || persona.state !== "active") {
          return fail("PERSONA_UNAVAILABLE", "绑定指向的人格不可用");
        }
        const now = this.#nowMillis();
        const conflict = upsertSessionRouteSync(db, route, account, binding, now);
        if (conflict) return conflict;
        const id = `task-${randomUUID()}`;
        db.prepare(
          `INSERT INTO session_tasks (
             id, account_id, route_id, binding_rev, persona_id, package_rev,
             purpose, identity_id, group_id, state, attempt_id, outcome,
             outcome_json, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, ?, ?)`,
        ).run(
          id,
          account.id,
          routeIdOf(route),
          binding.binding_rev,
          binding.persona_id,
          persona.active_package_rev,
          purpose,
          input.identityId ?? null,
          input.groupId ?? null,
          now,
          now,
        );
        return ok(taskShape(this.#findTask(db, id)));
      }),
    );
  }

  async getTask(taskId) {
    const error = validateStringField(taskId, "taskId", "INVALID_TASK");
    if (error) return error;
    const row = this.#findTask(this.#storage.main, taskId);
    if (!row) return fail("TASK_NOT_FOUND", "任务不存在");
    return ok(taskShape(row));
  }

  async listTasks(filter = {}) {
    if (!isRecord(filter)) {
      return fail("INVALID_TASK_FILTER", "listTasks 参数必须是普通对象");
    }
    const accountId = filter.accountId ?? null;
    const state = filter.state ?? null;
    if (accountId !== null) {
      const error = validateTaskFilterOption(accountId, "accountId");
      if (error) return error;
    }
    if (state !== null && !TASK_STATES.has(state)) {
      return fail("INVALID_TASK_FILTER", "未知任务状态");
    }
    const rows = this.#storage.main
      .prepare(
        `SELECT id, account_id, route_id, binding_rev, persona_id,
                package_rev, purpose, identity_id, group_id, state,
                attempt_id, outcome, outcome_json, created_at, updated_at
           FROM session_tasks
          WHERE (? IS NULL OR account_id = ?)
            AND (? IS NULL OR state = ?)
          ORDER BY created_at, id`,
      )
      .all(accountId, accountId, state, state);
    return ok(rows.map(taskShape));
  }

  /**
   * 将 queued 任务推进为唯一在途 attempt；已取消的旧排队任务不得出网。
   * 同一在途任务用同一 attemptId 重入返回当前记录；不同 attemptId 冲突。
   */
  async beginAttempt(taskId, input = {}) {
    const idError = validateStringField(taskId, "taskId", "INVALID_TASK");
    if (idError) return idError;
    if (!isRecord(input)) {
      return fail("INVALID_TASK", "beginAttempt 参数必须是普通对象");
    }
    let attemptId = input.attemptId;
    if (attemptId === undefined) {
      attemptId = `attempt-${randomUUID()}`;
    } else {
      const error = validateStringField(attemptId, "attemptId", "INVALID_TASK");
      if (error) return error;
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const task = this.#findTask(db, taskId);
        if (!task) return fail("TASK_NOT_FOUND", "任务不存在");
        if (task.state === "cancelled") {
          return fail(
            "TASK_CANCELLED",
            "该任务属于已取消的旧绑定队列，不得再出网",
          );
        }
        if (task.state === "settled") {
          return fail("TASK_SETTLED", "任务已结算，不能重新进入在途");
        }
        if (task.state === "in_flight") {
          if (task.attempt_id === attemptId) return ok(taskShape(task));
          return fail("ATTEMPT_CONFLICT", "任务已有另一个在途 attempt");
        }
        if (task.state !== "queued") {
          return fail("INVALID_TASK_STATE", "任务状态不允许进入在途");
        }
        const other = db
          .prepare("SELECT id FROM session_tasks WHERE attempt_id = ?")
          .get(attemptId);
        if (other && other.id !== taskId) {
          return fail("ATTEMPT_CONFLICT", "attemptId 已被其他任务使用");
        }
        const now = this.#nowMillis();
        db.prepare(
          `UPDATE session_tasks
              SET state = 'in_flight', attempt_id = ?, updated_at = ?
            WHERE id = ? AND state = 'queued'`,
        ).run(attemptId, now, taskId);
        return ok(taskShape(this.#findTask(db, taskId)));
      }),
    );
  }

  /**
   * 按原 attemptId 结算回执。即便账号已换绑，结算结果仍归任务创建时的
   * personaId/bindingRev；同时返回当前绑定仅供调用方观察，不用于改写归属。
   */
  async settleAttempt(taskId, input = {}) {
    const idError = validateStringField(taskId, "taskId", "INVALID_TASK");
    if (idError) return idError;
    if (!isRecord(input)) {
      return fail("INVALID_TASK", "settleAttempt 参数必须是普通对象");
    }
    const attemptError = validateStringField(
      input.attemptId,
      "attemptId",
      "INVALID_TASK",
    );
    if (attemptError) return attemptError;
    const attemptId = input.attemptId;
    const outcome = input.outcome ?? "sent";
    if (!OUTCOMES.has(outcome)) {
      return fail("INVALID_TASK", "outcome 必须是 sent、unknown 或 failed");
    }
    const receipt = input.receipt ?? null;
    if (receipt !== null && !isRecord(receipt)) {
      return fail("INVALID_TASK", "receipt 必须是普通对象或 null");
    }
    try {
      JSON.stringify(receipt);
    } catch {
      return fail("INVALID_TASK", "receipt 必须是可序列化的 JSON 值");
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const task = this.#findTask(db, taskId);
        if (!task) return fail("TASK_NOT_FOUND", "任务不存在");
        const currentBinding = getActiveBindingRow(db, task.account_id);
        const settlement = (row, idempotent) => ({
          taskId: row.id,
          accountId: row.account_id,
          routeId: row.route_id,
          bindingRev: row.binding_rev,
          personaId: row.persona_id,
          packageRev: row.package_rev,
          attemptId: row.attempt_id,
          outcome: row.outcome,
          receipt: taskShape(row).receipt,
          currentBindingRev: currentBinding?.binding_rev ?? null,
          currentPersonaId: currentBinding?.persona_id ?? null,
          idempotent,
          task: taskShape(row),
        });

        if (task.state === "settled") {
          if (task.attempt_id !== attemptId || task.outcome !== outcome) {
            return fail("TASK_SETTLED", "任务已按另一个 attempt/outcome 结算");
          }
          return ok(settlement(task, true));
        }
        if (task.state === "cancelled") {
          return fail("TASK_CANCELLED", "已取消任务不能结算回执");
        }
        if (task.state !== "in_flight") {
          return fail("TASK_NOT_IN_FLIGHT", "任务尚未进入在途 attempt");
        }
        if (task.attempt_id !== attemptId) {
          return fail("ATTEMPT_MISMATCH", "attemptId 与任务当前在途请求不符");
        }
        const now = this.#nowMillis();
        db.prepare(
          `UPDATE session_tasks
              SET state = 'settled', outcome = ?, outcome_json = ?, updated_at = ?
            WHERE id = ? AND state = 'in_flight' AND attempt_id = ?`,
        ).run(outcome, JSON.stringify(receipt), now, taskId, attemptId);
        return ok(settlement(this.#findTask(db, taskId), false));
      }),
    );
  }
}
