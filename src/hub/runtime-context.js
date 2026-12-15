import { AsyncLocalStorage } from "node:async_hooks";

import { routeForEvent, routeIdForEvent } from "../core/conversation.js";
import { bucketForJobType, isKnownJobType } from "../background/job-envelope.js";

// 一次模型/网络调用的可信上下文。只保存 route、action、调试 token 和计费
// 分类等元数据，绝不保存提示词、消息正文或模型输出。没有上下文的付费调用
// 会被标为 unattributed，但仍然真实记账，不会变成“免费”。
const runtimeStorage = new AsyncLocalStorage();

const BUCKETS = new Set(["passive", "proactive", "background", "media", "support"]);
const SOURCES = new Set([
  "event",
  "action",
  "local",
  "background",
  "unattributed",
]);
const PHASES = new Set(["start", "budget", "send", "side_effect", "commit"]);

function nullableString(value) {
  return typeof value === "string" && value.trim() ? value : null;
}

function nullableId(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !value.trim() || value.length > 2048) {
    throw new TypeError("runtime context id 必须是 1..2048 字符的字符串");
  }
  return value;
}

/**
 * 创建不可变的可信上下文。调用方只能传元数据，不能传 messages。
 *
 * @param {{
 *   route?: object|null,
 *   routeId?: string|null,
 *   bucket?: string,
 *   source?: string,
 *   actionId?: string|null,
 *   turnId?: string|null,
 *   debugToken?: object|null,
 *   ignoreCost?: boolean,
 *   inputVersion?: number,
 *   accessVersion?: number,
 *   now?: number,
 * }} [input]
 */
export function createRuntimeContext(input = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("runtime context 输入必须是普通对象");
  }
  const route = input.route ?? null;
  const routeId = nullableId(input.routeId ?? null);
  if (route !== null && (typeof route !== "object" || Array.isArray(route))) {
    throw new TypeError("runtime context route 必须是对象或 null");
  }
  const bucket = input.bucket ?? "passive";
  if (!BUCKETS.has(bucket)) throw new TypeError(`未知预算 bucket：${bucket}`);
  const source = input.source ?? "event";
  if (!SOURCES.has(source)) throw new TypeError(`未知 runtime 来源：${source}`);
  const debugToken =
    input.debugToken === null || input.debugToken === undefined
      ? null
      : input.debugToken;
  if (
    debugToken !== null &&
    (typeof debugToken !== "object" ||
      typeof debugToken.sessionId !== "string" ||
      !Number.isInteger(debugToken.version))
  ) {
    throw new TypeError("debugToken 必须是 {sessionId, version, routeId}");
  }
  const now = input.now ?? Date.now();
  if (!Number.isFinite(now)) throw new TypeError("runtime context now 必须是有限数");
  return Object.freeze({
    route,
    routeId,
    bucket,
    source,
    actionId: nullableId(input.actionId ?? null),
    turnId: nullableId(input.turnId ?? null),
    debugToken,
    ignoreCost: input.ignoreCost === true,
    inputVersion: Number.isInteger(input.inputVersion) ? input.inputVersion : 0,
    accessVersion: Number.isInteger(input.accessVersion) ? input.accessVersion : 0,
    createdAt: Math.trunc(now),
  });
}

/** 入站事件生成被动上下文；没有完整 route 时 routeId 为 null（本机/网页）。 */
export function createEventRuntimeContext(event, options = {}) {
  const route = routeForEvent(event);
  return createRuntimeContext({
    route,
    routeId: route ? routeIdForEvent(event) : null,
    bucket: options.bucket ?? "passive",
    source: options.source ?? "event",
    actionId: options.actionId ?? null,
    turnId: options.turnId ?? null,
    debugToken: options.debugToken ?? null,
    ignoreCost: options.ignoreCost === true,
    inputVersion: options.inputVersion ?? 0,
    accessVersion: options.accessVersion ?? 0,
    now: options.now,
  });
}

/**
 * 后台 Job 的上下文：桶只由 Job 类型目录决定，绝不继承聊天的 passive 默认。
 * 传错/未知类型直接抛错，避免费用被记进错误预算。
 */
export function createBackgroundJobRuntimeContext(jobType, { now } = {}) {
  if (!isKnownJobType(jobType)) {
    throw new TypeError(`未知后台 Job 类型：${String(jobType)}`);
  }
  const bucket = bucketForJobType(jobType);
  if (!bucket) throw new TypeError(`Job 类型 ${jobType} 缺少预算桶`);
  return createRuntimeContext({
    bucket,
    source: "background",
    now: now ?? Date.now(),
  });
}

/** 在给定上下文中执行异步函数；嵌套时以最内层为准。 */
export function runWithRuntimeContext(context, callback) {
  if (!context || typeof context !== "object") {
    throw new TypeError("runWithRuntimeContext 需要上下文对象");
  }
  if (typeof callback !== "function") {
    throw new TypeError("runWithRuntimeContext 需要函数");
  }
  return runtimeStorage.run(context, callback);
}

export function currentRuntimeContext() {
  return runtimeStorage.getStore() ?? null;
}

/** 仅用于验收/日志，不返回正文。 */
export function describeRuntimeContext(context = null) {
  if (!context) return null;
  return {
    routeId: context.routeId,
    bucket: context.bucket,
    source: context.source,
    actionId: context.actionId,
    turnId: context.turnId,
    debugSessionId: context.debugToken?.sessionId ?? null,
    debugVersion: context.debugToken?.version ?? null,
    ignoreCost: context.ignoreCost === true,
  };
}

export const RUNTIME_PHASES = Object.freeze([...PHASES]);
