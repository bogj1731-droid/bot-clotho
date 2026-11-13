/**
 * 可信通知事实契约：好友建立、bot 自身入群与自涉禁言/离群的最小形状。
 *
 * 这些通知不是用户聊天文本，也不授予普通互动资格。本模块只做纯形状
 * 检查与主体解析，不读写配置、不登记账本、不发送。谁有资格使用这些
 * 事实由 runtime-policy 的窄信任门与调用方的显式名单/暂停门决定。
 */
import { routeKey } from "./keys.js";

const CONVERSATION_TYPES = new Set(["private", "group"]);
const ROUTE_FIELDS = Object.freeze([
  "platform",
  "namespace",
  "botAccountId",
  "conversationType",
  "conversationId",
]);

/** 只有真实好友建立成功、bot 自身入群才可能形成初见候选。 */
export const FIRST_CONTACT_KINDS = Object.freeze([
  "friend_add",
  "group_increase",
]);

/** 自涉禁言/离群只能取消等待中的初见，不能发起初见。 */
export const FIRST_CONTACT_CANCEL_KINDS = Object.freeze([
  "group_ban",
  "group_decrease",
]);

export const TRUSTED_NOTICE_KINDS = Object.freeze([
  ...FIRST_CONTACT_KINDS,
  ...FIRST_CONTACT_CANCEL_KINDS,
]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function validRoute(route) {
  if (!isPlainObject(route)) return false;
  for (const field of ROUTE_FIELDS) {
    const value = route[field];
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.includes("*")
    ) {
      return false;
    }
  }
  return CONVERSATION_TYPES.has(route.conversationType);
}

/**
 * 只认 adapter 已落盘形状：OneBot 通知、入站方向、完整 route。
 *
 * @param {unknown} fact
 * @returns {string|null} 通过白名单时为 kind，否则 null
 */
export function trustedNoticeKind(fact) {
  if (!isPlainObject(fact)) return null;
  if (!TRUSTED_NOTICE_KINDS.includes(fact.kind)) return null;
  if (fact.direction !== "in") return null;
  if (!validRoute(fact.route)) return null;
  if (fact.route.platform !== "onebot") return null;
  return fact.kind;
}

/**
 * 好友建立/自身入群的真实主体。好友建立只认私聊 route 与申请者本人；
 * 入群只认 user_id 已被归一化为 bot 自己（metadata.selfJoined=true）。
 * 缺少任一可核验字段时返回 null，由调用方安全跳过，绝不补造主体。
 *
 * @param {unknown} fact
 * @returns {{kind:string, subjectKey:string, routeId:string}|null}
 */
export function firstContactSubject(fact) {
  const kind = trustedNoticeKind(fact);
  if (kind === null || !FIRST_CONTACT_KINDS.includes(kind)) return null;
  const route = fact.route;

  if (kind === "friend_add") {
    if (route.conversationType !== "private") return null;
    const userId = nonEmptyString(fact.senderId);
    if (userId === null) return null;
    if (userId === route.botAccountId) return null;
    if (route.conversationId !== userId) return null;
    return { kind, subjectKey: userId, routeId: routeKey(route) };
  }

  if (route.conversationType !== "group") return null;
  if (fact.metadata?.selfJoined !== true) return null;
  const groupId = nonEmptyString(fact.metadata?.groupId);
  if (groupId === null || groupId !== route.conversationId) return null;
  if (fact.senderId !== route.botAccountId) return null;
  return { kind, subjectKey: groupId, routeId: routeKey(route) };
}

/**
 * 自涉禁言/离群的主体。只接受 metadata.selfAffected=true 且群字段与
 * route 一致的通知；普通成员被禁言/退群不会返回主体。
 *
 * @param {unknown} fact
 * @returns {{kind:string, routeId:string, groupId:string}|null}
 */
export function selfNoticeSubject(fact) {
  const kind = trustedNoticeKind(fact);
  if (kind === null || !FIRST_CONTACT_CANCEL_KINDS.includes(kind)) return null;
  if (fact.metadata?.selfAffected !== true) return null;
  if (fact.route.conversationType !== "group") return null;
  const groupId = nonEmptyString(fact.metadata?.groupId);
  if (groupId === null || groupId !== fact.route.conversationId) return null;
  return { kind, routeId: routeKey(fact.route), groupId };
}

/**
 * @param {unknown} fact
 * @returns {boolean}
 */
export function isTrustedNoticeFact(fact) {
  return trustedNoticeKind(fact) !== null;
}

export { validRoute as validNoticeRoute };
