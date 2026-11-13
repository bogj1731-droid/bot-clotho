/**
 * 表达计划错字的真实撤回与纠正（阶段 5 A3）。
 *
 * 只处理“本轮刚发送、计划里记录了一处可逆错字、平台回执带真实消息 ID”
 * 的自身文本单元。撤回必须等平台真实 settle；成功后才通过既有
 * deliverPreparedPlan 发送正确文本。失败/未知/无能力只记录事实，不假成功、
 * 不自动重放。
 *
 * 本模块不复制发送实现，不直接写历史；发送复用 gateway 的唯一队列，历史
 * 追加由宿主注入的 appendCorrected 完成。
 */
import {
  conversationKeyFor,
  eventSourceIds,
  routeForEvent,
  routeIdForEvent,
} from "../core/conversation.js";
import { sourceKey } from "../sources/keys.js";
import {
  buildExpressionPlan,
} from "./expression-plan.js";
import { classifySendFailure } from "./delivery.js";
import { revertTypo } from "./typo.js";

const DEFAULT_RECALL_TIMEOUT_MS = 15_000;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recallTimeoutError() {
  const error = new Error("recall timed out");
  error.code = "RECALL_TIMEOUT";
  error.category = "network";
  return error;
}

function withTimeout(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(recallTimeoutError()), timeoutMs);
    timer?.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function scopeMatches(plan, scope) {
  if (!isRecord(scope)) return false;
  if (scope.type === "global") return true;
  if (scope.type === "route") {
    return Array.isArray(scope.routeIds) && scope.routeIds.includes(plan.routeId);
  }
  if (scope.type === "account") {
    const route = plan.route ?? {};
    return (
      route.platform === scope.platform &&
      route.namespace === scope.namespace &&
      route.botAccountId === scope.botAccountId
    );
  }
  return false;
}

export class CorrectionCoordinator {
  #journal;
  #logger;
  #readGate;
  #governance;
  #deliver;
  #appendCorrected;
  #now;
  #recallTimeoutMs;
  #pending = new Map();
  #seq = 0;

  constructor({
    journal = null,
    logger = null,
    readGate = null,
    governance = null,
    deliver,
    appendCorrected = null,
    now = Date.now,
    recallTimeoutMs = DEFAULT_RECALL_TIMEOUT_MS,
  } = {}) {
    if (typeof deliver !== "function") {
      throw new TypeError("CorrectionCoordinator 需要 deliver 函数");
    }
    if (typeof now !== "function") {
      throw new TypeError("CorrectionCoordinator 需要 now 函数");
    }
    this.#journal = journal;
    this.#logger = logger;
    this.#readGate = readGate;
    this.#governance = governance;
    this.#deliver = deliver;
    this.#appendCorrected = appendCorrected;
    this.#now = now;
    this.#recallTimeoutMs = recallTimeoutMs;
  }

  /** 新输入/debug 停止时取消尚未开始平台调用的纠正；在途调用不打断。 */
  cancelForScope(scope) {
    let cancelled = 0;
    for (const [id, entry] of this.#pending) {
      if (!scopeMatches(entry.plan, scope)) continue;
      if (entry.started) continue;
      entry.controller.abort();
      this.#pending.delete(id);
      cancelled += 1;
    }
    return cancelled;
  }

  cancelAll() {
    return this.cancelForScope({ type: "global" });
  }

  async #recordRecall(unitId, status, code, platformMessageId) {
    if (!this.#journal || typeof this.#journal.recordRecall !== "function") {
      return null;
    }
    try {
      const result = await this.#journal.recordRecall(unitId, {
        status,
        code: code ?? null,
        platformMessageId: platformMessageId ?? null,
      });
      if (!result?.ok) {
        this.#warn(`撤回事实写入失败：${result?.code ?? "UNKNOWN"}`);
      }
      return result;
    } catch (error) {
      this.#warn("撤回事实写入异常", error);
      return null;
    }
  }

  #warn(message, error = null) {
    if (this.#logger && typeof this.#logger.warn === "function") {
      this.#logger.warn(message, error ?? "");
    }
  }

  async #invalidateSource(plan, sentUnit) {
    const sources = this.#governance?.sources;
    const hub = this.#governance?.hub;
    if (!sources || typeof sources.invalidate !== "function") {
      return { ok: false, projection: "unavailable", code: "SOURCE_SERVICE_UNAVAILABLE" };
    }
    let key;
    try {
      key = sourceKey({
        routeId: plan.routeId,
        platformMessageId: sentUnit.platformMessageId,
      });
    } catch {
      return { ok: false, projection: "invalid_source_key", code: "SOURCE_KEY_INVALID" };
    }
    const operationId = `outbound-recall:${sentUnit.unitId}`;
    const invalidated = await sources.invalidate({
      operationId,
      kind: "recall",
      sourceKeys: [key],
      routeIds: [plan.routeId],
      metadata: {
        reason: "typo_correction",
        unitId: sentUnit.unitId,
        planId: plan.planId,
      },
    });
    if (!invalidated?.ok) {
      return {
        ok: false,
        projection: "failed",
        code: invalidated?.code ?? "SOURCE_INVALIDATE_FAILED",
      };
    }
    if (!hub || typeof hub.projectOperation !== "function") {
      return { ok: false, projection: "pending", code: "PROJECTION_UNAVAILABLE" };
    }
    let projected;
    try {
      projected = await hub.projectOperation(operationId);
    } catch (error) {
      return { ok: false, projection: "pending", code: error?.code ?? "PROJECTION_FAILED" };
    }
    if (!projected?.ok) {
      return {
        ok: false,
        projection: "pending",
        code: projected?.code ?? "PROJECTION_FAILED",
      };
    }
    return { ok: true, projection: "completed", operationId };
  }

  /**
   * 处理一次已发送计划中的错字。返回结构化事实，不抛平台错误。
   *
   * @param {object} input
   * @param {object} input.adapter
   * @param {object} input.event
   * @param {object} input.reply
   * @param {object} input.outcome deliverExpressionPlan/PreparedPlan 结果
   * @param {AbortSignal|null} [input.signal]
   */
  async handle({ adapter, event, reply, outcome, signal = null } = {}) {
    const plan = reply?.expressionPlan;
    const typo = plan?.typo;
    if (!isRecord(plan) || !isRecord(typo)) return null;
    if (plan.routeId !== routeIdForEvent(event)) {
      return { status: "skipped", reason: "route_mismatch" };
    }
    const sentUnits = Array.isArray(outcome?.sentUnits) ? outcome.sentUnits : [];
    const sentUnit =
      sentUnits.find((unit) => unit?.expressionUnitId === typo.unitId) ??
      sentUnits.find(
        (unit) => unit?.ordinal === typo.unitOrdinal && unit?.kind === "text",
      );
    if (!sentUnit || sentUnit.kind !== "text") {
      return { status: "skipped", reason: "sent_unit_missing" };
    }
    if (!sentUnit.unitId || !sentUnit.platformMessageId) {
      return { status: "skipped", reason: "platform_message_id_missing" };
    }
    if (Number.isFinite(plan.expiresAt) && this.#now() > plan.expiresAt) {
      return { status: "expired" };
    }
    if (signal?.aborted) {
      return { status: "cancelled", reason: "new_input" };
    }

    const capability =
      typeof adapter?.recallCapability === "function"
        ? adapter.recallCapability(event)
        : null;
    if (
      !capability?.supported ||
      typeof adapter?.recall !== "function"
    ) {
      await this.#recordRecall(
        sentUnit.unitId,
        "recall_unavailable",
        "RECALL_UNSUPPORTED",
        sentUnit.platformMessageId,
      );
      return { status: "unavailable", reason: "recall_capability_missing" };
    }

    const entryId = `correction_${(this.#seq += 1)}`;
    const controller = new AbortController();
    const entry = { controller, started: false, plan };
    this.#pending.set(entryId, entry);
    let recallStatus;
    let recallCode = null;
    try {
      // 让出一个事件循环：新输入/debug 停止可以在真正调用平台前取消这条
      // 尚未开始的纠正；已开始的调用仍按下面的真实 settle 等待。
      await new Promise((resolve) => setImmediate(resolve));
      if (controller.signal.aborted || signal?.aborted) {
        return { status: "cancelled", reason: "new_input" };
      }
      entry.started = true;
      const recallPromise = adapter.recall(event, sentUnit.platformMessageId);
      try {
        await withTimeout(recallPromise, this.#recallTimeoutMs);
        recallStatus = "recall_succeeded";
      } catch (error) {
        if (error?.code === "RECALL_TIMEOUT") {
          recallStatus = "recall_unknown";
          recallCode = "RECALL_TIMEOUT";
        } else {
          recallStatus = classifySendFailure(error) === true
            ? "recall_failed"
            : "recall_unknown";
          recallCode = error?.code ?? "RECALL_FAILED";
        }
      }
    } finally {
      this.#pending.delete(entryId);
    }

    if (recallStatus !== "recall_succeeded") {
      await this.#recordRecall(
        sentUnit.unitId,
        recallStatus,
        recallCode,
        sentUnit.platformMessageId,
      );
      return {
        status: recallStatus === "recall_failed" ? "failed" : "unknown",
        recallStatus,
        code: recallCode,
      };
    }

    await this.#recordRecall(
      sentUnit.unitId,
      "recall_succeeded",
      null,
      sentUnit.platformMessageId,
    );
    const invalidated = await this.#invalidateSource(plan, sentUnit);
    if (!invalidated.ok) {
      return {
        status: "succeeded",
        recallStatus,
        invalidation: invalidated.projection,
        code: invalidated.code,
        resend: "blocked_by_invalidation",
      };
    }
    if (signal?.aborted) {
      return {
        status: "succeeded",
        recallStatus,
        invalidation: "completed",
        resend: "cancelled_after_recall",
      };
    }

    const corrected = revertTypo(sentUnit.text, typo);
    if (corrected === null) {
      return {
        status: "succeeded",
        recallStatus,
        invalidation: "completed",
        resend: "blocked_by_typo_mismatch",
      };
    }

    let access = null;
    try {
      access = await this.#readGate?.access?.({ event, purpose: "chat" });
    } catch {
      access = null;
    }
    if (!access) {
      return {
        status: "succeeded",
        recallStatus,
        invalidation: "completed",
        resend: "suppressed_no_access",
      };
    }
    const sourceEventIds = eventSourceIds(event);
    let inputVersion = 0;
    if (
      this.#readGate &&
      typeof this.#readGate.inputVersionForEventIds === "function"
    ) {
      try {
        inputVersion = await this.#readGate.inputVersionForEventIds(sourceEventIds);
      } catch {
        inputVersion = 0;
      }
    }
    let correctedPlan;
    try {
      correctedPlan = buildExpressionPlan({
        text: corrected,
        conversationKey: conversationKeyFor(event),
        route: routeForEvent(event),
        access,
        sourceSnapshot: reply?.turn?.sourceSnapshot ?? null,
        sourceEventIds,
        maxUnits: 1,
        inputVersion,
        verbatimText: true,
      });
    } catch (error) {
      return {
        status: "succeeded",
        recallStatus,
        invalidation: "completed",
        resend: "blocked_by_plan_invalid",
        code: error?.code ?? "PLAN_INVALID",
      };
    }

    let sendOutcome;
    try {
      sendOutcome = await this.#deliver({
        adapter,
        event,
        reply,
        plan: correctedPlan,
        access,
        sourceEventIds,
        inputVersion,
        accessVersion: access.permissionVersion ?? 0,
        signal,
      });
    } catch (error) {
      return {
        status: "succeeded",
        recallStatus,
        invalidation: "completed",
        resend: "failed",
        code: error?.code ?? "CORRECTION_SEND_FAILED",
      };
    }
    if (sendOutcome?.status === "sent") {
      const correctedUnit =
        (sendOutcome.sentUnits ?? []).find((unit) => unit?.kind === "text") ??
        null;
      if (
        correctedUnit &&
        typeof correctedUnit.text === "string" &&
        typeof this.#appendCorrected === "function"
      ) {
        try {
          await this.#appendCorrected(reply, {
            assistantText: correctedUnit.text,
            assistantUnitId: correctedUnit.unitId,
          });
        } catch (error) {
          this.#warn("纠正正文写历史失败", error);
        }
      }
      return {
        status: "sent",
        recallStatus,
        invalidation: "completed",
        resend: "sent",
        correctedUnitId: correctedUnit?.unitId ?? null,
        correctedText: correctedUnit?.text ?? corrected,
      };
    }
    return {
      status: "succeeded",
      recallStatus,
      invalidation: "completed",
      resend: sendOutcome?.status ?? "unknown",
    };
  }
}

/**
 * 便捷构造。宿主只需提供 deliver/appendCorrected 与既有读链/治理依赖。
 */
export function createCorrectionCoordinator(options) {
  return new CorrectionCoordinator(options);
}
