/**
 * 会话/路由键助手。
 *
 * 新适配器事件带有安全 fact（event.fact.route），必须用完整 Route 五元组
 * 隔离不同 bot/namespace 的同一平台事件与会话；旧测试或旧数据没有 fact 时
 * 保持原有 channel/scope/conversationId 键，避免旧历史失效。
 */
import { routeKey } from "./keys.js";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function routeForEvent(event) {
  const route = event?.fact?.route;
  return isRecord(route) ? route : null;
}

export function routeIdForEvent(event) {
  const route = routeForEvent(event);
  if (!route) return null;
  try {
    return routeKey(route);
  } catch {
    return null;
  }
}

/** 旧版 Engine 会话键；仅在事件没有安全 route 时使用。 */
export function legacyConversationKey(event) {
  return JSON.stringify([
    event.channel,
    event.scope,
    event.conversationId,
    event.scope === "group" ? event.groupId : event.userId,
  ]);
}

/** Engine 历史/生成队列键：有 route 时使用完整五元组。 */
export function conversationKeyFor(event) {
  const routeId = routeIdForEvent(event);
  return routeId ?? legacyConversationKey(event);
}

/** 投递队列键：有 route 时使用完整五元组，旧事件保持三元素键。 */
export function deliveryKeyFor(event) {
  const routeId = routeIdForEvent(event);
  if (routeId) return routeId;
  return JSON.stringify([event.channel, event.scope, event.conversationId]);
}

/**
 * 辅助状态（打字提示、聊天活动、终止状态）键。
 * 有 route 时在旧三元素键后追加 botAccountId，保持旧解析器可读。
 */
export function presenceKeyFor(event) {
  const route = routeForEvent(event);
  if (route) {
    return JSON.stringify([
      route.platform,
      route.conversationType,
      route.conversationId,
      route.botAccountId,
    ]);
  }
  return JSON.stringify([event.channel, event.scope, event.conversationId]);
}

/** 从完整理由键恢复 Route，供主动回访重建事实；非五元组返回 null。 */
export function routeFromConversationKey(key) {
  if (typeof key !== "string" || !key) return null;
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 5) return null;
  if (parsed.some((part) => typeof part !== "string" || part.trim() === "")) {
    return null;
  }
  return {
    platform: parsed[0],
    namespace: parsed[1],
    botAccountId: parsed[2],
    conversationType: parsed[3],
    conversationId: parsed[4],
  };
}

/** 入站事件的账本引用（去重、聚合后仍需逐条落账）。 */
export function eventSourceIds(event) {
  const raw = event?.sourceEventIds;
  const ids = [];
  if (Array.isArray(raw)) {
    for (const id of raw) {
      if (typeof id === "string" && id && !ids.includes(id)) ids.push(id);
    }
  }
  if (
    ids.length === 0 &&
    typeof event?.ledgerEventId === "string" &&
    event.ledgerEventId
  ) {
    ids.push(event.ledgerEventId);
  }
  return ids;
}
