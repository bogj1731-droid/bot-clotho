/**
 * 最小事件契约与统一结果。
 *
 * 约定（PRD A2）：
 * - 平台/内部 ID 一律为非空字符串；未知 ID 用 null，不用空串。
 * - 时间一律为 UTC 毫秒整数。
 * - 本模块只做基本类型与时间校验，不依赖 storage、adapters 或业务模块。
 *
 * @typedef {"private" | "group" | "qzone_thread"} ConversationType
 *
 * @typedef {object} Route
 * @property {string} platform 平台标识，例如 onebot。
 * @property {string} namespace 采集/部署命名空间。
 * @property {string} botAccountId 平台机器人账号 ID（字符串）。
 * @property {ConversationType} conversationType 会话种类。
 * @property {string} conversationId 平台会话 ID（字符串）。
 *
 * @typedef {object} Event 归一化事件；eventId 由未来 ledger 生成，不属于本契约。
 * @property {Route} route 已归一化的路由。
 * @property {string | null} platformEventId 平台事件 ID；未知为 null。
 * @property {string} kind 事件种类，例如 message/recall。
 * @property {"in" | "out"} direction 入站或出站。
 * @property {string | null} senderId 平台发送者 ID；未知为 null。
 * @property {string} text 安全正文；撤回等事件为空串。
 * @property {Array<object>} segments 最小安全片段，不保存协议原始对象。
 * @property {number} occurredAt 事件发生时间（UTC 毫秒）。
 * @property {number} receivedAt 本端接收时间（UTC 毫秒）。
 * @property {string | number | null} originalTimestamp 平台原始时间值。
 * @property {string | null} replyToKey 回复目标的内部键；未知为 null。
 * @property {string} epoch 弱去重纪元；平台事件 ID 缺失时用于区分来源。
 * @property {number} sequence 弱去重序号；同一 epoch 内应唯一。
 * @property {object} metadata 已脱敏的最小附加信息。
 *
 * @typedef {{ok: true, value: unknown}} OkResult
 * @typedef {{ok: false, code: string, retryable: boolean, message: string}} FailResult
 */

const CONVERSATION_TYPES = new Set(["private", "group", "qzone_thread"]);
const DIRECTIONS = new Set(["in", "out"]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value, path) {
  if (!isRecord(value)) throw new TypeError(`${path} 必须是普通对象`);
}

function requireNonEmptyString(value, path) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${path} 必须是非空字符串`);
  }
}

function requireId(value, path) {
  if (typeof value === "number" || typeof value === "bigint") {
    throw new TypeError(
      `${path} 必须是字符串 ID；数值 ID 不做隐式转换，避免不安全的静默舍入`,
    );
  }
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${path} 必须是非空字符串 ID`);
  }
}

function requireUtcMillis(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path} 必须是 UTC 毫秒的非负安全整数`);
  }
}

function requireOriginalTimestamp(value, path) {
  if (value === null) return;
  if (typeof value === "string") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  throw new TypeError(`${path} 必须是字符串、有限数值或 null`);
}

function requireSequence(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path} 必须是非负安全整数`);
  }
}

/**
 * 校验路由五元组；只保留基本必要类型。
 *
 * @param {Route} route
 * @returns {void}
 */
export function assertRoute(route) {
  requireRecord(route, "route");
  requireNonEmptyString(route.platform, "route.platform");
  requireNonEmptyString(route.namespace, "route.namespace");
  requireId(route.botAccountId, "route.botAccountId");
  if (!CONVERSATION_TYPES.has(route.conversationType)) {
    throw new TypeError(
      "route.conversationType 必须是 private、group 或 qzone_thread",
    );
  }
  requireId(route.conversationId, "route.conversationId");
}

/**
 * 校验归一化事件；platformEventId/senderId/replyToKey 未知时必须显式为 null。
 * epoch/sequence 始终必填，平台 ID 缺失时由弱去重键使用。
 *
 * @param {Event} event
 * @returns {void}
 */
export function assertEvent(event) {
  requireRecord(event, "event");
  assertRoute(event.route);
  if (event.platformEventId !== null) {
    requireId(event.platformEventId, "event.platformEventId");
  }
  requireNonEmptyString(event.kind, "event.kind");
  if (!DIRECTIONS.has(event.direction)) {
    throw new TypeError("event.direction 必须是 in 或 out");
  }
  if (event.senderId !== null) {
    requireId(event.senderId, "event.senderId");
  }
  if (typeof event.text !== "string") {
    throw new TypeError("event.text 必须是字符串");
  }
  if (!Array.isArray(event.segments)) {
    throw new TypeError("event.segments 必须是数组");
  }
  requireUtcMillis(event.occurredAt, "event.occurredAt");
  requireUtcMillis(event.receivedAt, "event.receivedAt");
  requireOriginalTimestamp(event.originalTimestamp, "event.originalTimestamp");
  if (event.replyToKey !== null) {
    requireId(event.replyToKey, "event.replyToKey");
  }
  requireNonEmptyString(event.epoch, "event.epoch");
  requireSequence(event.sequence, "event.sequence");
  requireRecord(event.metadata, "event.metadata");
}

/**
 * 构造成功结果。
 *
 * @template T
 * @param {T} value
 * @returns {{ok: true, value: T}}
 */
export function ok(value) {
  return { ok: true, value };
}

/**
 * 构造失败结果；默认不可重试。
 *
 * @param {string} code 稳定错误码，例如 INVALID_EVENT。
 * @param {string} message 供日志/调用方阅读的说明。
 * @param {{retryable?: boolean}} [options]
 * @returns {{ok: false, code: string, retryable: boolean, message: string}}
 */
export function fail(code, message, { retryable = false } = {}) {
  if (typeof code !== "string" || code.trim() === "") {
    throw new TypeError("code 必须是非空字符串");
  }
  if (typeof message !== "string") {
    throw new TypeError("message 必须是字符串");
  }
  if (typeof retryable !== "boolean") {
    throw new TypeError("retryable 必须是布尔值");
  }
  return { ok: false, code, retryable, message };
}
