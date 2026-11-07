/**
 * 稳定键：JSON 数组元组序列化，不做分隔符拼接。
 *
 * 键值只用于持久化与比较，不是平台 ID；字段值原样保留，不做 trim 或
 * Unicode 归一化，因此同一 ID 必须由调用方保证码点一致。
 */
import { assertEvent, assertRoute } from "./contracts.js";

const WEAK = "weak";

function routeTuple(route) {
  return [
    route.platform,
    route.namespace,
    route.botAccountId,
    route.conversationType,
    route.conversationId,
  ];
}

/**
 * 计算稳定路由键。
 * 五元组顺序固定：platform、namespace、botAccountId、conversationType、
 * conversationId；不同 bot/namespace/会话类型不会误合并。
 *
 * @param {import("./contracts.js").Route} route
 * @returns {string}
 */
export function routeKey(route) {
  assertRoute(route);
  return JSON.stringify(routeTuple(route));
}

/**
 * 计算稳定身份键（platform + namespace + externalId）。
 * 身份键与路由键分开，不能把身份 ID 当路由 ID 复用。
 *
 * @param {{platform: string, namespace: string, externalId: string}} ref
 * @returns {string}
 */
export function identityKey(ref) {
  assertIdentityRef(ref);
  return JSON.stringify([ref.platform, ref.namespace, ref.externalId]);
}

/**
 * 计算账本去重键。
 * - 有平台事件 ID：强键 = Route 五元组 + kind + direction + 平台事件 ID，
 *   不包含 occurredAt/receivedAt，跨年重放仍得到同一键。
 * - 无平台事件 ID：弱键 = Route 五元组 + kind + direction + 显式 "weak"
 *   标记 + epoch + sequence（声明式标记占据平台事件 ID 的位置，因此强弱
 *   键的元素个数不同，不会互相碰撞）。调用方必须保证同一 epoch 内的
 *   sequence 唯一，否则弱事件会被误判为重复。
 *
 * @param {import("./contracts.js").Event} event
 * @returns {string}
 */
export function dedupeKey(event) {
  assertEvent(event);
  if (event.platformEventId !== null) {
    return JSON.stringify([
      ...routeTuple(event.route),
      event.kind,
      event.direction,
      event.platformEventId,
    ]);
  }
  return JSON.stringify([
    ...routeTuple(event.route),
    event.kind,
    event.direction,
    WEAK,
    event.epoch,
    event.sequence,
  ]);
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertIdentityRef(ref) {
  if (!isRecord(ref)) throw new TypeError("identity ref 必须是普通对象");
  for (const field of ["platform", "namespace", "externalId"]) {
    const value = ref[field];
    if (typeof value === "number" || typeof value === "bigint") {
      throw new TypeError(
        `identity.${field} 必须是字符串 ID；数值 ID 不做隐式转换，避免不安全的静默舍入`,
      );
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new TypeError(`identity.${field} 必须是非空字符串`);
    }
  }
}
