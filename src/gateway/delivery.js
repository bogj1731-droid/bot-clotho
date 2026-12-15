import { replyDelayDefaults } from "../config.js";
import {
  conversationKeyFor,
  deliveryKeyFor,
  eventSourceIds,
  routeForEvent,
  routeIdForEvent,
} from "../core/conversation.js";
import {
  EXPRESSION_PLAN_VERSION,
  UNIT_KINDS,
  buildExpressionPlan,
} from "./expression-plan.js";
import { resolveOperationIdentity } from "./operations.js";
import {
  buildDeliveryResult,
  classifySendFailure,
  receiptMessageId,
} from "./result.js";

export { classifySendFailure, receiptMessageId };

function deliveryCancelledError(message = "消息已被更新的输入取消") {
  const error = new Error(message);
  error.name = "AbortError";
  error.code = "CANCELLED";
  return error;
}

function defaultSleep(ms, signal) {
  if (!signal) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref?.();
    });
  }
  if (signal.aborted) return Promise.reject(deliveryCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(deliveryCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * 平台实际支持的送达能力。只声明真实实现：OneBot 支持文字/基本表情/图片/
 * 语音（record 段）；官方 QQ 适配器目前只发文字，typing 只有 OneBot 私聊。
 */
export function deliveryCapabilities(channel) {
  const onebot = channel === "onebot";
  return {
    text: true,
    face: onebot,
    image: onebot,
    audio: onebot,
    typing: channel === "onebot",
  };
}

function deliveryCancellationSignal(signal) {
  if (!signal) return { promise: null, dispose() {} };
  let onAbort;
  const promise = new Promise((_, reject) => {
    onAbort = () => reject(deliveryCancelledError());
    signal.addEventListener?.("abort", onAbort, { once: true });
  });
  return {
    promise,
    dispose() {
      signal.removeEventListener?.("abort", onAbort);
    },
  };
}

export function visibleCharacterCount(text) {
  return Array.from(String(text ?? "").replace(/\s+/gu, "")).length;
}

function hasSlowPacingHint(reply) {
  if (reply?.needsSlowPacing === true) return true;
  const hints = reply?.pacingHints;
  return Boolean(
    hints &&
      (hints.tool === true ||
        hints.web === true ||
        hints.recall === true ||
        hints.serious === true),
  );
}

function isSimpleReply(text) {
  const value = String(text ?? "").trim();
  const characters = visibleCharacterCount(value);
  return (
    characters > 0 &&
    characters <= 10 &&
    !/[\r\n]/u.test(value) &&
    (value.match(/[。！？!?]/gu) ?? []).length <= 1
  );
}

export function calculateReplyDelay(reply, settings = {}, { random = Math.random } = {}) {
  const config = { ...replyDelayDefaults, ...(settings ?? {}) };
  if (config.enabled === false) return 0;
  if (reply?.stickerOnly === true) return 0;
  const characters = visibleCharacterCount(reply?.text);
  if (!characters) return 0;

  const baseMs = Math.max(0, Number(config.baseMs) || 0);
  const msPerChar = Math.max(0, Number(config.msPerChar) || 0);
  const maxMs = Math.max(0, Number(config.maxMs) || 0);
  let delay = baseMs + characters * msPerChar;
  if (hasSlowPacingHint(reply)) delay *= 1.25;
  else if (isSimpleReply(reply?.text)) delay *= 0.85;
  const jitter = Math.min(0.5, Math.max(0, Number(config.jitter) || 0));
  if (jitter > 0) {
    delay *= 1 + (random() * 2 - 1) * jitter;
  }
  const bounded = maxMs > 0 ? Math.min(maxMs, delay) : delay;
  return Math.max(0, Math.round(bounded));
}

const UNSAFE_SEGMENT_PATTERN =
  /```|`[^`\n]+`|https?:\/\/|www\.|(?:^|\n)\s*(?:#{1,6}\s|[-*+]\s|\d+[.)]\s|\|.*\|)|\b(?:JSON|XML|YAML|HTML)\b/iu;
const ACTION_RESULT_PATTERN =
  /已(?:加入本次回复|发送|发布|点赞|收藏)|发送失败|发布结果不确定|结果不确定|操作已执行|QQ\s*空间|表情包已|图片已/iu;

function naturalSentenceParts(text) {
  const value = String(text ?? "").trim();
  if (!value) return [];
  return (
    value.match(
      /[^。！？!?…]+[。！？!?…]+(?:[”’」』）)]*)|[^。！？!?…]+$/gu,
    ) ?? []
  )
    .map((part) => part.trim())
    .filter(Boolean);
}

export function canSegmentReply(reply, {
  event = null,
  settings = {},
  maxSegments = 2,
} = {}) {
  if (settings?.enabled === false || settings?.segments === false) return false;
  if (!["onebot", "qq"].includes(event?.channel)) return false;
  if (reply?.stickerOnly === true) return false;
  if ((reply?.faces ?? []).length > 0 || (reply?.images ?? []).length > 0) return false;
  const text = String(reply?.text ?? "").trim();
  const totalCharacters = visibleCharacterCount(text);
  if (totalCharacters < 12 || totalCharacters > 180) return false;
  if (
    UNSAFE_SEGMENT_PATTERN.test(text) ||
    ACTION_RESULT_PATTERN.test(text) ||
    reply?.actionExecuted === true ||
    reply?.operationResult === true
  ) {
    return false;
  }
  const parts = naturalSentenceParts(text);
  return (
    maxSegments >= 2 &&
    parts.length >= 2 &&
    parts.every((part) => {
      const characters = visibleCharacterCount(part);
      return characters >= 2 && characters <= 120;
    })
  );
}

function bestSentenceSplit(parts) {
  let total = parts.reduce((sum, part) => sum + visibleCharacterCount(part), 0);
  let left = "";
  let leftCount = 0;
  for (let index = 0; index < parts.length - 1; index += 1) {
    left += parts[index];
    leftCount += visibleCharacterCount(parts[index]);
    const rightCount = total - leftCount;
    if (leftCount >= 3 && rightCount >= 3 && leftCount / total >= 0.2) {
      return [left.trim(), parts.slice(index + 1).join("").trim()];
    }
  }
  return null;
}

export function planReplySegments(reply, {
  event = null,
  settings = {},
  random = Math.random,
  maxSegments = 2,
} = {}) {
  if (!canSegmentReply(reply, { event, settings, maxSegments })) {
    return [{ index: 0, total: 1, text: String(reply?.text ?? "") }];
  }
  const configuredProbability = Number(settings?.probability);
  const probability =
    Number.isFinite(configuredProbability) && configuredProbability >= 0
      ? Math.min(1, configuredProbability)
      : hasSlowPacingHint(reply)
        ? 0.5
        : 0.35;
  if (random() >= probability) {
    return [{ index: 0, total: 1, text: String(reply?.text ?? "") }];
  }
  const split = bestSentenceSplit(naturalSentenceParts(reply.text));
  if (!split) {
    return [{ index: 0, total: 1, text: String(reply?.text ?? "") }];
  }
  return split.map((text, index) => ({ index, total: 2, text }));
}

export function segmentReply(reply, segment) {
  if (segment.total <= 1) return reply;
  return {
    ...reply,
    text: segment.text,
    faces: [],
    images: [],
    stickerOnly: false,
    deliverySegment: {
      index: segment.index,
      total: segment.total,
    },
  };
}

export function calculateSegmentGap(
  reply,
  { random = Math.random, minMs = 180, maxMs = 900 } = {},
) {
  const low = Math.max(0, Math.min(minMs, maxMs));
  const high = Math.max(low, maxMs);
  const jitter = low + Math.max(0, random()) * (high - low);
  return Math.min(1_200, Math.round(jitter * (hasSlowPacingHint(reply) ? 1.25 : 1)));
}

export function conversationDeliveryKey(event) {
  return deliveryKeyFor(event);
}

export class ConversationDeliveryQueue {
  constructor({ sleep = defaultSleep } = {}) {
    if (typeof sleep !== "function") throw new TypeError("sleep 必须是函数");
    this.sleep = sleep;
    this._queues = new Map();
    this._cancellations = new Map();
  }

  enqueue(key, { delayMs = 0, run, signal = null }) {
    if (typeof key !== "string" || !key) {
      return Promise.reject(new TypeError("会话 key 必须是非空字符串"));
    }
    if (typeof run !== "function") {
      return Promise.reject(new TypeError("run 必须是函数"));
    }
    const wait = Number.isFinite(delayMs) && delayMs > 0 ? Math.round(delayMs) : 0;
    if (signal?.aborted) {
      return Promise.reject(deliveryCancelledError());
    }
    const controller = new AbortController();
    const controllers = this._cancellations.get(key) ?? new Set();
    controllers.add(controller);
    this._cancellations.set(key, controllers);
    const combined =
      signal === null ? controller.signal : AbortSignal.any([signal, controller.signal]);
    const previous = this._queues.get(key) ?? Promise.resolve();
    let started = false;
    const execution = (async () => {
      await previous;
      if (combined.aborted) throw deliveryCancelledError();
      if (wait > 0) {
        const cancellation = deliveryCancellationSignal(combined);
        await Promise.race([
          this.sleep(wait, combined),
          ...(cancellation.promise ? [cancellation.promise] : []),
        ]).finally(cancellation.dispose);
      }
      if (combined.aborted) throw deliveryCancelledError();
      // 真实发送开始后不再和 abort 竞速：run 内部必须 await 平台调用的真实
      // settle，并把 sent/failed/unknown 如实写入账本；取消只影响尚未开始的单元。
      started = true;
      return run(combined);
    })();
    // 早退的取消竞速可能先结束；后台 run 的后续失败仍需被观察，避免
    // 触发 unhandledRejection。
    execution.catch(() => {});
    const cancellation = deliveryCancellationSignal(combined);
    let outcome = execution;
    if (cancellation.promise) {
      const startedGate = new Promise((_, reject) => {
        cancellation.promise.then(
          () => {},
          () => {
            // 发送尚未真正开始：调用方取消必须立即返回。已经开始的部分由
            // run 自己 await 真实结果，不能被这里伪造成 AbortError。
            if (!started) reject(deliveryCancelledError());
          },
        );
      });
      startedGate.catch(() => {});
      outcome = Promise.race([execution, startedGate]);
    }
    outcome.then(
      () => cancellation.dispose(),
      () => cancellation.dispose(),
    );
    const settled = execution.then(
      () => undefined,
      () => undefined,
    );
    this._queues.set(key, settled);
    settled.finally(() => {
      if (this._queues.get(key) === settled) this._queues.delete(key);
      controllers.delete(controller);
      if (controllers.size === 0 && this._cancellations.get(key) === controllers) {
        this._cancellations.delete(key);
      }
    });
    return outcome;
  }

  /**
   * 取消某个会话/route 尚未发出的排队项。已进入 run() 的发送不会因此回滚；
   * 真实回执仍由 delivery journal 记录。
   *
   * @param {string} key
   * @returns {number} 被取消的排队项数量
   */
  cancel(key) {
    const controllers = this._cancellations.get(key);
    if (!controllers || controllers.size === 0) return 0;
    const count = controllers.size;
    this._cancellations.delete(key);
    for (const controller of controllers) controller.abort();
    return count;
  }

  size() {
    return this._queues.size;
  }
}

/**
 * 校验表达式计划是否仍可发送（trusted 结构 + 当前 route/bot 匹配）。
 * 具体资源/版本/暂停/接管门仍由每单元 verifyAllowed 与 preflight 复核。
 */
export function validateExpressionPlan(plan, { event = null, capabilities = null } = {}) {
  if (!plan || typeof plan !== "object") {
    return { ok: false, reason: "invalid_plan" };
  }
  if (plan.version !== EXPRESSION_PLAN_VERSION) {
    return { ok: false, reason: "invalid_plan_version" };
  }
  if (typeof plan.planId !== "string" || !plan.planId) {
    return { ok: false, reason: "invalid_plan_id" };
  }
  if (!Number.isFinite(plan.expiresAt)) {
    return { ok: false, reason: "invalid_plan_ttl" };
  }
  if (!Array.isArray(plan.units) || plan.units.length === 0) {
    return { ok: false, reason: "empty_plan" };
  }
  const route = event ? routeForEvent(event) : null;
  const routeId = event ? routeIdForEvent(event) : null;
  if (routeId && plan.routeId && routeId !== plan.routeId) {
    return { ok: false, reason: "route_mismatch" };
  }
  if (
    route?.botAccountId &&
    plan.botAccountId &&
    String(route.botAccountId) !== String(plan.botAccountId)
  ) {
    return { ok: false, reason: "bot_mismatch" };
  }
  if (
    plan.conversationKey &&
    event &&
    conversationKeyFor(event) !== plan.conversationKey
  ) {
    return { ok: false, reason: "conversation_mismatch" };
  }
  const units = [];
  const skipped = [];
  for (const unit of plan.units) {
    if (!unit || typeof unit !== "object") {
      return { ok: false, reason: "invalid_unit" };
    }
    if (!UNIT_KINDS.includes(unit.kind)) {
      return { ok: false, reason: "unsupported_unit_kind" };
    }
    if (unit.kind === "text" && typeof unit.payload?.text !== "string") {
      return { ok: false, reason: "invalid_text_unit" };
    }
    if (unit.kind === "face" && !Number.isInteger(unit.payload?.faceId)) {
      return { ok: false, reason: "invalid_face_unit" };
    }
    if (
      unit.kind === "image" &&
      !(
        (typeof unit.payload?.dataUrl === "string" &&
          unit.payload.dataUrl.startsWith("data:image/")) ||
        (typeof unit.payload?.resourceId === "string" &&
          unit.payload.resourceId.trim() !== "")
      )
    ) {
      return { ok: false, reason: "invalid_image_unit" };
    }
    if (
      unit.kind === "audio" &&
      !(
        typeof unit.payload?.resourceId === "string" &&
        /^[A-Za-z0-9_-]{1,80}$/u.test(unit.payload.resourceId.trim())
      )
    ) {
      return { ok: false, reason: "invalid_audio_unit" };
    }
    if (capabilities && capabilities[unit.kind] === false) {
      skipped.push({ kind: unit.kind, ordinal: unit.ordinal, reason: "unsupported_by_adapter" });
      continue;
    }
    units.push(unit);
  }
  if (units.length === 0) {
    return { ok: false, reason: "no_supported_units", skipped };
  }
  return { ok: true, units, skipped, expiresAt: plan.expiresAt };
}

/** 把计划单元渲染成真正交给 adapter.send 的回复；绝不夹带其他单元的媒体。 */
export function replyForUnit(reply, unit, hydrated = null) {
  const base = {
    ...(reply ?? {}),
    faces: [],
    images: [],
    audios: [],
    media: [],
    stickerOnly: false,
    expressionUnit: {
      planId: unit.refs?.planId ?? null,
      unitId: unit.unitId ?? null,
      ordinal: unit.ordinal,
      kind: unit.kind,
    },
  };
  if (unit.kind === "text") {
    return { ...base, text: String(unit.payload.text ?? "") };
  }
  if (unit.kind === "face") {
    return { ...base, text: "", faces: [unit.payload.faceId] };
  }
  if (unit.kind === "audio") {
    const audioUrl =
      typeof hydrated?.dataUrl === "string" && hydrated.dataUrl.startsWith("data:audio/")
        ? hydrated.dataUrl
        : null;
    // 语音只认发送前宿主 hydrate；计划/账本里不存任何二进制正文。
    return {
      ...base,
      text: "",
      audios: audioUrl ? [audioUrl] : [],
      stickerOnly: true,
    };
  }
  // 资源单元只持久化 resourceId；这次发送的短期 hydrate 结果来自发送前
  // 宿主复核，绝不回写计划/账本。旧内联单元仍只在本次调用内使用 dataUrl。
  const dataUrl =
    typeof hydrated?.dataUrl === "string" && hydrated.dataUrl.startsWith("data:image/")
      ? hydrated.dataUrl
      : unit.payload.dataUrl;
  return {
    ...base,
    text: "",
    images: dataUrl ? [dataUrl] : [],
    stickerOnly: true,
  };
}

function normalizeSegmentUnits(segments) {
  return segments.map((segment) => ({
    index: segment.index,
    total: segment.total,
    kind: "text",
    payload: { text: String(segment.text ?? "") },
    segment,
  }));
}

function normalizePlanUnits(units) {
  return units.map((unit) => ({
    index: unit.ordinal,
    total: units.length,
    kind: unit.kind,
    payload: unit.payload,
    resource: unit.resource ?? null,
    expressionUnitId: unit.unitId,
    planUnit: unit,
  }));
}

const DEFAULT_UNIT_DESCRIPTOR = (unit) => ({
  kind: unit.kind,
  payload: unit.payload,
});

/**
 * 唯一逐单元发送核心：排队/延迟、发送前门禁、SQL plan/unit/attempt、
 * 真实回执、部分历史回调与取消语义都在这里。expression plan 与旧分段
 * 兼容计划只是两种 unit 来源，不再各自维护发送状态。
 */
async function deliverUnitPlan({
  queue,
  key,
  event,
  reply,
  units,
  delayMs = 0,
  signal = null,
  sendUnit,
  isAllowed = () => true,
  verifyAllowed = null,
  pauseBetween = null,
  beforeFirstSend = null,
  afterUnitSent = null,
  onStatus = null,
  journal = null,
  routeId = null,
  sourceEventIds = null,
  inputVersion = 0,
  accessVersion = 0,
  planId = null,
  unitDescriptor = DEFAULT_UNIT_DESCRIPTOR,
  preflight = null,
  verifyResource = null,
  hydrateResource = null,
  extraResult = () => ({}),
  requirePlatformMessageId = true,
}) {
  if (!queue || typeof queue.enqueue !== "function") {
    throw new TypeError("queue 必须提供 enqueue");
  }
  if (typeof sendUnit !== "function") throw new TypeError("send 必须是函数");
  if (!Array.isArray(units) || units.length === 0) {
    throw new TypeError("units 必须是非空数组");
  }
  const notify = (status, extra = {}) => {
    try {
      onStatus?.(status, extra);
    } catch {
      // Status callbacks must not affect delivery.
    }
  };
  const planRouteId = routeId ?? routeIdForEvent(event);
  const planSourceIds = Array.isArray(sourceEventIds)
    ? sourceEventIds
    : eventSourceIds(event);
  return queue.enqueue(key, {
    delayMs,
    signal,
    run: async (runSignal) => {
      let firstSendStarted = false;
      let plan = null;
      let lastStartedIndex = -1;
      let completed = false;
      const sentSegments = [];
      const sentUnits = [];
      const recordedUnits = [];
      const unitResults = units.map((unit) => ({
        unitId: null,
        ordinal: unit.index,
        kind: unit.kind,
        status: "pending",
        platformMessageId: null,
        text: unit.kind === "text" ? String(unit.payload?.text ?? "") : null,
        error: null,
        operation: null,
      }));
      const settleRemaining = () => {
        for (const item of unitResults) {
          if (item.status === "pending" || item.status === "sending") {
            item.status = "cancelled";
          }
        }
      };
      const deliveryResultFor = (error = null) => {
        settleRemaining();
        return buildDeliveryResult({
          planId: plan?.planId ?? planId ?? null,
          routeId: planRouteId ?? null,
          units: unitResults,
          error,
        });
      };
      const aborted = () => signal?.aborted === true || runSignal?.aborted === true;
      const cancelPendingUnits = async () => {
        if (!journal || !plan || lastStartedIndex >= units.length - 1) return;
        try {
          await journal.cancelPending(plan.planId);
        } catch {
          // 未开始单元取消失败不改变本次投递结果，重启恢复也不会自动重发。
        }
      };
      const ensurePlan = async () => {
        if (!journal || plan) return;
        if (!planRouteId) {
          throw new TypeError("持久投递需要事件 route");
        }
        const created = await journal.createPlan({
          routeId: planRouteId,
          sourceEventIds: planSourceIds,
          inputVersion,
          accessVersion,
          ...(planId ? { planId } : {}),
          units: units.map((unit) => unitDescriptor(unit)),
        });
        if (!created || created.ok !== true) {
          const error = new Error("投递计划创建失败");
          if (created?.code) error.code = created.code;
          throw error;
        }
        plan = created.value;
      };
      const partialOutcome = (reason, index) => ({
        status: sentSegments.length ? "partial" : "suppressed",
        sentSegments,
        sentUnits,
        suppressedAtSegment: index,
        reason,
        deliveryResult: deliveryResultFor(null),
        ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
        ...extraResult(),
      });
      const stopForCancellation = async (index) => {
        notify("suppressed", { sentSegments, reason: "cancelled" });
        await cancelPendingUnits();
        return partialOutcome("cancelled", index);
      };
      try {
        for (let index = 0; index < units.length; index += 1) {
          const unit = units[index];
          if (aborted()) {
            // 尚未开始的单元可以取消；已真实发送的单元不回滚、不伪造。
            if (sentSegments.length === 0) throw deliveryCancelledError();
            return await stopForCancellation(index);
          }
          if (index > 0 && pauseBetween) {
            try {
              await pauseBetween(index, unit);
            } catch (error) {
              // 等待下一单元时收到新输入：返回已发送部分，不能伪造成整轮失败。
              if (aborted()) return await stopForCancellation(index);
              throw error;
            }
            if (aborted()) {
              return await stopForCancellation(index);
            }
          }
          if (!isAllowed()) {
            notify("suppressed", { sentSegments });
            return partialOutcome("suppressed", index);
          }
          if (preflight) {
            const blocked = preflight(unit, index);
            if (blocked) {
              const blockedKind =
                blocked.confirmedNotExecuted === false ? "unknown" : "failed";
              const blockedError = {
                code: blocked.reason,
                confirmedNotExecuted: blockedKind === "failed",
              };
              unitResults[index].status = blockedKind;
              unitResults[index].error = blockedError;
              notify("failed", { failedAtSegment: index, sentSegments, reason: blocked.reason });
              await cancelPendingUnits();
              return {
                status: sentSegments.length ? "partial" : "failed",
                failedAtSegment: index,
                sentSegments,
                sentUnits,
                reason: blocked.reason,
                failureKind: blockedKind,
                deliveryResult: deliveryResultFor(blockedError),
                ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
                ...extraResult(),
              };
            }
          }
          if (verifyResource) {
            // 资源授权必须按“当前”事实复核，而不是计划构建时的快照：
            // 每次真正调用 adapter 前重新问宿主（撤源/跨 route/删除立即生效）。
            let resourceAllowed = false;
            try {
              resourceAllowed = (await verifyResource(unit, index)) === true;
            } catch {
              resourceAllowed = false;
            }
            if (!resourceAllowed) {
              const mediaError = {
                code: "untrusted_media",
                confirmedNotExecuted: true,
              };
              unitResults[index].status = "failed";
              unitResults[index].error = mediaError;
              notify("failed", {
                failedAtSegment: index,
                sentSegments,
                reason: "untrusted_media",
              });
              await cancelPendingUnits();
              return {
                status: sentSegments.length ? "partial" : "failed",
                failedAtSegment: index,
                sentSegments,
                sentUnits,
                reason: "untrusted_media",
                failureKind: "failed",
                deliveryResult: deliveryResultFor(mediaError),
                ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
                ...extraResult(),
              };
            }
          }
          if (verifyAllowed) {
            let verified = false;
            try {
              verified = (await verifyAllowed(index, unit)) === true;
            } catch {
              verified = false;
            }
            if (!verified) {
              notify("suppressed", { sentSegments, reason: "stale_access" });
              await cancelPendingUnits();
              return partialOutcome("stale_access", index);
            }
          }
          let hydrated = null;
          if ((unit.kind === "image" || unit.kind === "audio") && hydrateResource) {
            const expectedPrefix =
              unit.kind === "image" ? "data:image/" : "data:audio/";
            try {
              hydrated = await hydrateResource(unit, index);
            } catch {
              hydrated = null;
            }
            if (
              !hydrated ||
              typeof hydrated.dataUrl !== "string" ||
              !hydrated.dataUrl.startsWith(expectedPrefix)
            ) {
              const hydrateError = {
                code: "untrusted_media",
                confirmedNotExecuted: true,
              };
              unitResults[index].status = "failed";
              unitResults[index].error = hydrateError;
              notify("failed", {
                failedAtSegment: index,
                sentSegments,
                reason: "untrusted_media",
              });
              await cancelPendingUnits();
              return {
                status: sentSegments.length ? "partial" : "failed",
                failedAtSegment: index,
                sentSegments,
                sentUnits,
                reason: "untrusted_media",
                failureKind: "failed",
                deliveryResult: deliveryResultFor(hydrateError),
                ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
                ...extraResult(),
              };
            }
          }
          if (!firstSendStarted) {
            await beforeFirstSend?.();
            firstSendStarted = true;
            notify("sending");
          }
          let unitId = null;
          let attemptId = null;
          if (journal) {
            try {
              await ensurePlan();
              unitId = plan.unitIds[index];
              const begun = await journal.begin(unitId);
              if (!begun || begun.ok !== true) {
                throw new Error("投递单元无法进入发送状态");
              }
              attemptId =
                typeof begun.value?.attemptId === "string" && begun.value.attemptId
                  ? begun.value.attemptId
                  : null;
              lastStartedIndex = index;
            } catch (error) {
              unitResults[index].unitId = unitId;
              unitResults[index].status = "failed";
              unitResults[index].error = error;
              notify("failed", { failedAtSegment: index, sentSegments, error });
              return {
                status: sentSegments.length ? "partial" : "failed",
                failedAtSegment: index,
                sentSegments,
                sentUnits,
                error,
                deliveryResult: deliveryResultFor(error),
                ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
                ...extraResult(),
              };
            }
          }
          const operationIdentity = resolveOperationIdentity({ unitId, attemptId });
          unitResults[index].unitId = unitId;
          unitResults[index].status = "sending";
          unitResults[index].operation = {
            requestId: operationIdentity.requestId,
            attemptId: operationIdentity.attemptId,
          };
          let receipt = null;
          try {
            // 这里必须 await 平台真实 settle；期间 abort 不改变在途事实。
            // hydrated 只借用本次 adapter 调用，不进入 journal/plan。
            receipt = await sendUnit(unit, index, {
              hydrated,
              operation: operationIdentity,
            });
          } catch (error) {
            const confirmedNotExecuted = classifySendFailure(error);
            unitResults[index].status = confirmedNotExecuted ? "failed" : "unknown";
            unitResults[index].error = {
              code:
                typeof error?.code === "string" && error.code
                  ? error.code
                  : "SEND_FAILED",
              category:
                typeof error?.category === "string" ? error.category : null,
              confirmedNotExecuted,
              message:
                typeof error?.message === "string" ? error.message.slice(0, 300) : null,
            };
            if (journal && unitId) {
              try {
                await journal.recordFailure(unitId, {
                  code: String(error?.code ?? "SEND_FAILED"),
                  confirmedNotExecuted,
                  message: String(error?.message ?? error).slice(0, 300),
                });
              } catch (recordError) {
                notify("failed", {
                  failedAtSegment: index,
                  sentSegments,
                  error: recordError,
                });
              }
            }
            notify("failed", {
              failedAtSegment: index,
              sentSegments,
              error,
            });
            return {
              status: confirmedNotExecuted
                ? sentSegments.length
                  ? "partial"
                  : "failed"
                : "unknown",
              failedAtSegment: index,
              sentSegments,
              sentUnits,
              error,
              failureKind: confirmedNotExecuted ? "failed" : "unknown",
              deliveryResult: deliveryResultFor(error),
              ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
              ...extraResult(),
            };
          }
          const receiptId = receiptMessageId(receipt);
          const platformMessageId =
            receiptId === null ||
            receiptId === undefined ||
            String(receiptId).trim() === ""
              ? null
              : String(receiptId);
          const interactionLike =
            unit.kind === "poke" ||
            unit.kind === "reaction" ||
            unit.kind === "typing" ||
            unit.kind === "recall";
          if (
            requirePlatformMessageId &&
            !interactionLike &&
            platformMessageId === null
          ) {
            const missingError = Object.assign(
              new Error("平台回执缺少消息 ID，无法确认投递结果"),
              {
                code: "PLATFORM_MESSAGE_ID_MISSING",
                confirmedNotExecuted: false,
              },
            );
            unitResults[index].status = "unknown";
            unitResults[index].platformMessageId = null;
            unitResults[index].error = {
              code: "PLATFORM_MESSAGE_ID_MISSING",
              category: null,
              confirmedNotExecuted: false,
              message: missingError.message,
            };
            if (journal && unitId) {
              try {
                await journal.recordFailure(unitId, {
                  code: "PLATFORM_MESSAGE_ID_MISSING",
                  confirmedNotExecuted: false,
                  message: missingError.message,
                });
              } catch (recordError) {
                notify("failed", {
                  failedAtSegment: index,
                  sentSegments,
                  error: recordError,
                });
              }
            }
            notify("failed", {
              failedAtSegment: index,
              sentSegments,
              error: missingError,
            });
            return {
              status: "unknown",
              failedAtSegment: index,
              sentSegments,
              sentUnits,
              error: missingError,
              failureKind: "unknown",
              deliveryResult: deliveryResultFor(missingError),
              ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
              ...extraResult(),
            };
          }
          if (journal && unitId) {
            try {
              const recorded = await journal.recordSent(unitId, {
                platformMessageId,
              });
              if (!recorded || recorded.ok !== true) {
                throw new Error("投递回执保存失败");
              }
            } catch (error) {
              unitResults[index].status = "unknown";
              unitResults[index].platformMessageId = platformMessageId;
              unitResults[index].error = error;
              notify("failed", {
                failedAtSegment: index,
                sentSegments,
                error,
              });
              return {
                status: "unknown",
                failedAtSegment: index,
                sentSegments,
                sentUnits,
                error,
                failureKind: "unknown",
                deliveryResult: deliveryResultFor(error),
                ...(plan ? { planId: plan.planId, unitIds: plan.unitIds } : {}),
                ...extraResult(),
              };
            }
            recordedUnits.push({
              unitId,
              expressionUnitId: unit.expressionUnitId ?? null,
              ordinal: unit.index,
              kind: unit.kind,
              platformMessageId,
            });
          }
          const sentUnit = {
            unitId,
            planId: plan?.planId ?? null,
            expressionUnitId: unit.expressionUnitId ?? null,
            ordinal: unit.index,
            kind: unit.kind,
            platformMessageId,
            text: unit.kind === "text" ? String(unit.payload.text ?? "") : null,
          };
          unitResults[index].status = "sent";
          unitResults[index].platformMessageId = platformMessageId;
          unitResults[index].text = sentUnit.text;
          unitResults[index].error = null;
          sentUnits.push(sentUnit);
          sentSegments.push(unit.segment ?? unit);
          await afterUnitSent?.(unit, {
            first: index === 0,
            last: index === units.length - 1,
            unitId,
            planId: plan?.planId ?? null,
            assistantText: sentUnit.text,
            kind: unit.kind,
          });
        }
        completed = true;
        notify("sent", { sentSegments, sentUnits });
        return {
          status: "sent",
          sentSegments,
          sentUnits,
          deliveryResult: deliveryResultFor(null),
          ...(plan
            ? {
                planId: plan.planId,
                unitIds: plan.unitIds,
                units: recordedUnits,
                unitId: recordedUnits[0]?.unitId ?? null,
              }
            : {}),
          ...extraResult(),
        };
      } finally {
        if (!completed) {
          settleRemaining();
          await cancelPendingUnits();
        }
      }
    },
  });
}

/**
 * 旧分段兼容入口：segments 仍是纯文本分段，行为/返回值保持既有契约。
 * 实现已经和 expression plan 共用唯一 deliverUnitPlan。
 */
export async function deliverPlannedReply({
  queue,
  key,
  event,
  reply,
  segments,
  delayMs = 0,
  signal = null,
  send,
  isAllowed = () => true,
  verifyAllowed = null,
  pauseBetween = null,
  beforeFirstSend = null,
  afterSegmentSent = null,
  onStatus = null,
  journal = null,
  routeId = null,
  sourceEventIds = null,
  inputVersion = 0,
  accessVersion = 0,
  planId = null,
  preflight = null,
}) {
  return deliverUnitPlan({
    queue,
    key,
    event,
    reply,
    units: normalizeSegmentUnits(segments),
    delayMs,
    signal,
    sendUnit: (unit) => send(event, segmentReply(reply, unit.segment)),
    isAllowed,
    verifyAllowed,
    pauseBetween: pauseBetween
      ? (index, unit) => pauseBetween(unit.segment.index, reply)
      : null,
    beforeFirstSend,
    afterUnitSent: afterSegmentSent
      ? (unit, info) => afterSegmentSent(unit.segment, info)
      : null,
    onStatus,
    journal,
    routeId,
    sourceEventIds,
    inputVersion,
    accessVersion,
    planId,
    unitDescriptor: DEFAULT_UNIT_DESCRIPTOR,
    preflight,
    requirePlatformMessageId: false,
  });
}

/**
 * 严格按 ExpressionPlan 的 units 顺序逐单元发送。
 * - plan/unit 校验失败的单元不会调用平台；
 * - 每单元发送前复核 TTL/资源与调用方注入的 access/pause/takeover 门；
 * - 图片/语音单元必须有可信 resource（inline_compat 不构成授权）；
 * - 平台不支持的 kind 在计划解析阶段跳过并披露，绝不伪装成已发送。
 */
export async function deliverExpressionPlan({
  queue,
  key,
  event,
  reply,
  plan,
  capabilities = null,
  delayMs = 0,
  signal = null,
  send,
  isAllowed = () => true,
  verifyAllowed = null,
  pauseBetween = null,
  beforeFirstSend = null,
  afterUnitSent = null,
  onStatus = null,
  journal = null,
  routeId = null,
  sourceEventIds = null,
  inputVersion = 0,
  accessVersion = 0,
  now = () => Date.now(),
  unitDescriptor = null,
  verifyResource = null,
  hydrateResource = null,
  requirePlatformMessageId = true,
}) {
  const validated = validateExpressionPlan(plan, { event, capabilities });
  if (!validated.ok) {
    return {
      status: "suppressed",
      sentSegments: [],
      sentUnits: [],
      reason: validated.reason,
      skippedUnits: validated.skipped ?? [],
      deliveryResult: buildDeliveryResult({
        planId: plan?.planId ?? null,
        routeId: routeId ?? plan?.routeId ?? null,
        units: [],
      }),
    };
  }
  const units = normalizePlanUnits(validated.units);
  if (units.length === 0) {
    return {
      status: "suppressed",
      sentSegments: [],
      sentUnits: [],
      reason: "no_supported_units",
      skippedUnits: validated.skipped ?? [],
      deliveryResult: buildDeliveryResult({
        planId: plan?.planId ?? null,
        routeId: routeId ?? plan?.routeId ?? null,
        units: [],
      }),
    };
  }
  const outcome = await deliverUnitPlan({
    queue,
    key,
    event,
    reply,
    units,
    delayMs,
    signal,
    sendUnit: (unit, _index, extra) =>
      send(
        event,
        replyForUnit(reply, unit.planUnit, extra?.hydrated),
        extra?.operation ?? null,
      ),
    isAllowed,
    verifyAllowed,
    pauseBetween,
    beforeFirstSend,
    afterUnitSent,
    onStatus,
    journal,
    routeId: routeId ?? plan.routeId,
    sourceEventIds,
    inputVersion,
    accessVersion,
    planId: plan.planId,
    unitDescriptor:
      typeof unitDescriptor === "function"
        ? unitDescriptor
        : (unit) => ({
            kind: unit.kind,
            payload:
              (unit.kind === "image" || unit.kind === "audio") &&
              unit.resource?.id &&
              hydrateResource
                ? { resourceId: String(unit.resource.id) }
                : unit.payload,
          }),
    preflight: (unit) => {
      if (now() > plan.expiresAt) {
        return { reason: "plan_expired", confirmedNotExecuted: true };
      }
      if (unit.kind === "image" || unit.kind === "audio") {
        const resourceId =
          typeof unit.resource?.id === "string" ? unit.resource.id.trim() : "";
        if (!resourceId) {
          // inline_compat/无 ID 资源不构成授权；缓存 verified 标记也不作数，
          // 必须由宿主按可信 resource ID 复查当前可见性。
          return { reason: "untrusted_media", confirmedNotExecuted: true };
        }
        if (unit.kind === "audio" && !unit.payload?.resourceId) {
          return { reason: "untrusted_media", confirmedNotExecuted: true };
        }
        if (unit.payload?.resourceId && !hydrateResource) {
          // 持久化计划只存 resourceId 时，没有发送前 hydrate 就绝不能把
          // 不存在的内联正文当成可发送媒体。
          return { reason: "untrusted_media", confirmedNotExecuted: true };
        }
      }
      return null;
    },
    verifyResource,
    hydrateResource,
    requirePlatformMessageId,
    extraResult: () => ({
      expressionPlanId: plan.planId,
      skippedUnits: validated.skipped ?? [],
    }),
  });
  return outcome;
}

/**
 * 无 expressionPlan 的旧回复（ChatExit 表情、本地支持、AI 异常、FollowUp 等）
 * 用可信 host 上下文构建兼容计划；媒体资源保持 S5A 的来源/可见性规则。
 */
export function buildCompatExpressionPlan({
  reply,
  event,
  access = null,
  sourceSnapshot = null,
  inputVersion = null,
  maxUnits = 4,
  now = Date.now(),
} = {}) {
  return buildExpressionPlan({
    text: String(reply?.text ?? ""),
    faces: Array.isArray(reply?.faces) ? reply.faces : [],
    images: Array.isArray(reply?.images) ? reply.images : [],
    media: Array.isArray(reply?.media) ? reply.media : [],
    conversationKey: conversationKeyFor(event),
    route: routeForEvent(event),
    access,
    sourceSnapshot,
    sourceEventIds: eventSourceIds(event),
    maxUnits,
    inputVersion,
    now,
  });
}
