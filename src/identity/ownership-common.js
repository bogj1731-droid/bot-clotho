/**
 * T00 归属服务的共享校验、行映射与只读查询。
 *
 * 这里只处理字符串化 ID、UTC 毫秒与现有 Route 五元组；不解释模型参数，
 * 也不把昵称、显示名、连接实例或人格名字放进路由键。
 */
import { fail } from "../core/contracts.js";
import { routeKey } from "../core/keys.js";

export const CONVERSATION_TYPES = new Set([
  "private",
  "group",
  "qzone_thread",
]);
export const MAX_ID_LENGTH = 512;

export function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

export function isValidStringId(value) {
  return (
    isNonEmptyString(value) &&
    value.length <= MAX_ID_LENGTH &&
    !/[\u0000-\u001f]/.test(value)
  );
}

export function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

export function requireNow(now) {
  if (typeof now !== "function") {
    throw new TypeError("now 必须是返回 UTC 毫秒的函数");
  }
  const value = now();
  if (!isNonNegativeSafeInteger(value)) {
    throw new TypeError("now() 必须返回 UTC 毫秒的非负安全整数");
  }
  return value;
}

export function validateStringField(value, field, code = "INVALID_INPUT") {
  if (typeof value === "number" || typeof value === "bigint") {
    return fail(code, `${field} 必须是字符串 ID；数值 ID 不做隐式转换`);
  }
  if (!isValidStringId(value)) {
    return fail(code, `${field} 必须是非空字符串 ID（不超过 ${MAX_ID_LENGTH} 字符）`);
  }
  return null;
}

/**
 * 校验 Route 五元组；成功后返回 null，失败返回 Result。
 */
export function validateRoute(route) {
  if (!isRecord(route)) {
    return fail("INVALID_ROUTE", "route 必须是普通对象");
  }
  for (const field of [
    "platform",
    "namespace",
    "botAccountId",
    "conversationId",
  ]) {
    const value = route[field];
    if (typeof value === "number" || typeof value === "bigint") {
      return fail(
        "INVALID_ROUTE",
        `route.${field} 必须是字符串 ID；数值 ID 不做隐式转换`,
      );
    }
    if (!isValidStringId(value)) {
      return fail("INVALID_ROUTE", `route.${field} 必须是非空字符串 ID`);
    }
  }
  if (!CONVERSATION_TYPES.has(route.conversationType)) {
    return fail(
      "INVALID_ROUTE",
      "route.conversationType 必须是 private、group 或 qzone_thread",
    );
  }
  return null;
}

export function routeIdOf(route) {
  return routeKey(route);
}

/**
 * 优先按内部 accountId 解析；旧适配器只传原生账号 ID 时走
 * (platform, namespace, native_id) 唯一键回退。两条路径都带平台与命名空间，
 * 不会把另一平台/命名空间的同值 ID 当成当前账号。
 */
export function findAccountForRoute(db, route) {
  const byId = db
    .prepare(
      `SELECT id, platform, namespace, native_id, display_name,
              connection_instance_id, created_at, updated_at
         FROM platform_accounts
        WHERE id = ? AND platform = ? AND namespace = ?`,
    )
    .get(route.botAccountId, route.platform, route.namespace);
  if (byId) return byId;
  return (
    db
      .prepare(
        `SELECT id, platform, namespace, native_id, display_name,
                connection_instance_id, created_at, updated_at
           FROM platform_accounts
          WHERE platform = ? AND namespace = ? AND native_id = ?`,
      )
      .get(route.platform, route.namespace, route.botAccountId) ?? null
  );
}

export function getActiveBindingRow(db, accountId) {
  return (
    db
      .prepare(
        `SELECT account_id, binding_rev, persona_id, valid_from, valid_to
           FROM account_bindings
          WHERE account_id = ? AND valid_to IS NULL`,
      )
      .get(accountId) ?? null
  );
}

export function getBindingRow(db, accountId, bindingRev) {
  return (
    db
      .prepare(
        `SELECT account_id, binding_rev, persona_id, valid_from, valid_to
           FROM account_bindings
          WHERE account_id = ? AND binding_rev = ?`,
      )
      .get(accountId, bindingRev) ?? null
  );
}

export function accountShape(row) {
  return {
    accountId: row.id,
    platform: row.platform,
    namespace: row.namespace,
    nativeId: row.native_id,
    displayName: row.display_name ?? null,
    connectionInstanceId: row.connection_instance_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function personaShape(row) {
  return {
    personaId: row.id,
    displayName: row.display_name,
    activePackageRev: row.active_package_rev,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function bindingShape(row) {
  return {
    accountId: row.account_id,
    bindingRev: row.binding_rev,
    personaId: row.persona_id,
    validFrom: row.valid_from,
    validTo: row.valid_to ?? null,
    active: row.valid_to === null || row.valid_to === undefined,
  };
}

function parseJson(value, fallback) {
  if (typeof value !== "string" || value === "") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function taskShape(row) {
  return {
    taskId: row.id,
    accountId: row.account_id,
    routeId: row.route_id,
    bindingRev: row.binding_rev,
    personaId: row.persona_id,
    packageRev: row.package_rev,
    purpose: row.purpose,
    identityId: row.identity_id ?? null,
    groupId: row.group_id ?? null,
    state: row.state,
    attemptId: row.attempt_id ?? null,
    outcome: row.outcome ?? null,
    receipt: parseJson(row.outcome_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function groupMappingShape(row) {
  return {
    groupId: row.id,
    platform: row.platform,
    namespace: row.namespace,
    nativeId: row.native_id,
    evidence: row.evidence,
    confirmedBy: row.confirmed_by,
    routeId: row.route_id ?? null,
    rev: row.rev,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function sessionRouteShape(row) {
  return {
    routeId: row.route_id,
    platform: row.platform,
    namespace: row.namespace,
    botAccountId: row.bot_account_id,
    accountId: row.account_id,
    conversationType: row.conversation_type,
    conversationId: row.conversation_id,
    bindingRev: row.binding_rev,
    personaId: row.persona_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function routeShortStateShape(row) {
  return {
    routeId: row.route_id,
    accountId: row.account_id,
    bindingRev: row.binding_rev,
    typing: parseJson(row.typing_json, {}),
    shortHistory: parseJson(row.short_history_json, []),
    updatedAt: row.updated_at,
  };
}

/**
 * 主库事务内调用：登记/更新路由当前的归属快照。
 * 持久 key 仍由 routeKey(route) 生成，人格、显示名与实例不在 key 内。
 */
export function upsertSessionRouteSync(db, route, account, binding, now) {
  const id = routeIdOf(route);
  const existing = db
    .prepare("SELECT account_id FROM session_routes WHERE route_id = ?")
    .get(id);
  if (existing && existing.account_id !== account.id) {
    return fail(
      "ROUTE_ACCOUNT_CONFLICT",
      "同一路由键已登记在另一个平台账号下",
    );
  }
  if (existing) {
    db.prepare(
      `UPDATE session_routes
          SET binding_rev = ?, persona_id = ?, updated_at = ?
        WHERE route_id = ?`,
    ).run(binding.binding_rev, binding.persona_id, now, id);
  } else {
    db.prepare(
      `INSERT INTO session_routes (
         route_id, platform, namespace, bot_account_id, account_id,
         conversation_type, conversation_id, binding_rev, persona_id,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      route.platform,
      route.namespace,
      route.botAccountId,
      account.id,
      route.conversationType,
      route.conversationId,
      binding.binding_rev,
      binding.persona_id,
      now,
      now,
    );
  }
  return null;
}

export function getSessionRouteRow(db, route) {
  return (
    db
      .prepare("SELECT * FROM session_routes WHERE route_id = ?")
      .get(routeIdOf(route)) ?? null
  );
}

/**
 * 主库事务内调用：删除该账号全部路由短期历史和打字缓存，返回删除数量。
 */
export function clearRouteShortStateSync(db, accountId) {
  const result = db
    .prepare("DELETE FROM route_short_state WHERE account_id = ?")
    .run(accountId);
  return Number(result.changes ?? 0);
}

/**
 * 主库事务内调用：取消该账号尚未出网的排队任务，返回被取消的 taskId 列表。
 */
export function cancelQueuedTasksSync(db, accountId, now, reason) {
  const rows = db
    .prepare(
      `SELECT id FROM session_tasks
        WHERE account_id = ? AND state = 'queued'
        ORDER BY created_at, id`,
    )
    .all(accountId);
  if (rows.length === 0) return [];
  db.prepare(
    `UPDATE session_tasks
        SET state = 'cancelled', outcome = ?, updated_at = ?
      WHERE account_id = ? AND state = 'queued'`,
  ).run(reason, now, accountId);
  return rows.map((row) => row.id);
}
