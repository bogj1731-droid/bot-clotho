/**
 * 04-Conversation · ConversationCoordinator
 *
 * 普通消息与 local 用户消息的唯一生成/投递/提交流程：
 *   collect → ContextBuilder.build → Engine.generate → (可选 Review)
 *   → Planner(buildExpressionPlan) → Gateway(deliverExpressionPlan) → commit
 *
 * 约束：
 * - 每个 conversationKey 只有一条活跃 turn / 一条串行 lane；
 * - 非补充的新输入取消尚未进入 transport 的旧 turn；已开始的 transport 不可取消，
 *   必须等真实 settle，之后才能处理排队的新输入；
 * - 同一事件重复提交不重复生成/投递/提交；
 * - failed/expired/cancelled/suppressed 不发送；unknown 不重试、不伪造成功；
 * - assistant 历史只提交 gateway 真实 sent 的单元，失败/静默也终结 user turn；
 * - 超时/计划过期在发送前复检，不重新生成。
 */

import { buildExpressionPlan, maxUnitsFor } from "../gateway/expression-plan.js";
import { conversationKeyFor, eventSourceIds } from "../core/conversation.js";
import {
  normalizeGenerationOutcome,
  isSendableOutcome,
} from "./outcome.js";
import {
  createTurnState,
  createTurnId,
  createAttemptId,
  isTerminalTurnState,
} from "./turn-state.js";

const LANE_HISTORY_LIMIT = 1000;

function cancelledError(reason = "cancelled") {
  const error = new Error("本轮对话已取消");
  error.name = "BatchCancelledError";
  error.code = "CANCELLED";
  error.reason = reason;
  return error;
}

function isCancellation(error) {
  return (
    error?.code === "CANCELLED" ||
    error?.name === "BatchCancelledError" ||
    error?.name === "AbortError"
  );
}

function eventIdentity(event, explicit = null) {
  if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
  const ids = eventSourceIds(event);
  if (ids.length) {
    const route = event?.route ?? {};
    return [
      route.platform ?? event?.channel ?? "",
      route.namespace ?? "",
      route.botAccountId ?? "",
      route.conversationType ?? "",
      route.conversationId ?? "",
      ...ids,
    ].join("|");
  }
  const key = event?.id ?? event?.ledgerEventId ?? "";
  return String(key);
}

/**
 * 把 gateway/chat 形态的投递结果收敛为统一 DeliveryResult。
 * 不改写真实事实：sentUnits 只保留 gateway 返回的真实已发送单元。
 */
export function normalizeDeliveryResult(raw, { plan = null } = {}) {
  const value = raw && typeof raw === "object" ? raw : {};
  const rawStatus = String(value.status ?? "failed");
  const sentUnits = Array.isArray(value.sentUnits)
    ? value.sentUnits.filter((unit) => unit && typeof unit === "object")
    : [];
  const sentSegments = Array.isArray(value.sentSegments)
    ? value.sentSegments.slice()
    : [];
  let status = rawStatus;
  if (rawStatus === "suppressed" && value.reason === "plan_expired") {
    status = "expired";
  } else if (rawStatus === "suppressed" && value.reason === "expired") {
    status = "expired";
  } else if (rawStatus === "cancelled") {
    status = "cancelled";
  } else if (rawStatus === "sent" && sentUnits.length === 0) {
    // gateway 可能只有 sentSegments 的旧形状；没有真实单元绝不伪造成功。
    status = sentSegments.length ? "unknown" : "failed";
  } else if (
    !["sent", "partial", "failed", "unknown", "suppressed", "expired", "cancelled"].includes(
      rawStatus,
    )
  ) {
    status = sentUnits.length > 0 ? "partial" : "failed";
  }
  const sentText = sentUnits
    .map((unit) => (unit.kind === "text" && typeof unit.text === "string" ? unit.text : ""))
    .filter(Boolean)
    .join("");
  const unitIds = sentUnits
    .map((unit) => unit.unitId)
    .filter((id) => typeof id === "string" && id);
  const requiresCommit = sentUnits.length > 0;
  const unknown = status === "unknown";
  return {
    status,
    reason: value.reason ?? null,
    sentUnits,
    sentSegments,
    sentText,
    sentCount: sentUnits.length,
    unitIds,
    planId: value.planId ?? plan?.planId ?? null,
    requiresCommit,
    unknown,
    retryable: false,
    confirmedNotExecuted: value.confirmedNotExecuted === true,
    failureKind: value.failureKind ?? null,
    error: value.error ?? null,
    raw: value,
  };
}

export function createConversationCoordinator(deps = {}) {
  const {
    getConfig = () => ({}),
    prepare,
    contextBuilder = null,
    engine = null,
    generate = null,
    review = null,
    planner = buildExpressionPlan,
    resolveMaxUnits = maxUnitsFor,
    deliver,
    commit,
    applyCandidates = null,
    executeActions = null,
    isExplicitAck = defaultIsExplicitAck,
    isAllowed = null,
    now = Date.now,
    requestKeyFor = eventIdentity,
    conversationKeyResolver = conversationKeyFor,
    logger = null,
  } = deps;
  if (typeof prepare !== "function") {
    throw new TypeError("ConversationCoordinator 需要 prepare(request, context)");
  }
  if (typeof deliver !== "function") {
    throw new TypeError("ConversationCoordinator 需要 deliver(payload)");
  }
  if (typeof commit !== "function") {
    throw new TypeError("ConversationCoordinator 需要 commit(payload)");
  }
  if (typeof generate !== "function" && typeof engine?.generate !== "function") {
    throw new TypeError("ConversationCoordinator 需要 generate 或 engine.generate");
  }

  const runGenerate = generate ?? ((request) => engine.generate(request));
  const lanes = new Map();
  const activeTurns = new Map();
  const seenEvents = new Map();
  const turns = new Map();
  let sequence = 0;

  function log(level, message, error) {
    try {
      logger?.[level]?.(message, error);
    } catch {
      // 日志失败不影响对话事实。
    }
  }

  function rememberEvent(key, record) {
    if (!key) return;
    seenEvents.set(key, record);
    while (seenEvents.size > LANE_HISTORY_LIMIT) {
      const oldest = seenEvents.keys().next().value;
      seenEvents.delete(oldest);
    }
  }

  function publicTurn(turn) {
    return {
      turnId: turn.turnId,
      attemptId: turn.attemptId,
      conversationKey: turn.conversationKey,
      state: turn.state.state,
      terminal: turn.state.terminal,
      transportStarted: turn.transportStarted,
      eventKeys: [...turn.eventKeys],
      outcome: turn.outcome,
      delivery: turn.delivery,
      committed: turn.committed,
      result: turn.result,
      reason: turn.reason,
      supplements: turn.supplements.slice(),
    };
  }

  function finishTurn(turn, result) {
    turn.result = result;
    if (activeTurns.get(turn.conversationKey) === turn) {
      activeTurns.delete(turn.conversationKey);
    }
    rememberEvent(turn.primaryEventKey, { status: "done", turnId: turn.turnId, result });
    for (const key of turn.eventKeys) {
      rememberEvent(key, { status: "done", turnId: turn.turnId, result });
    }
    return result;
  }

  async function advanceTurn(turn, to, reason = null) {
    if (turn.state.state === to) return true;
    if (isTerminalTurnState(turn.state.state)) return false;
    if (!turn.state.canAdvance(to)) return false;
    turn.state.advance(to, { reason: reason ?? undefined, at: now() });
    return true;
  }

  function isExpired(turn, prepared = null) {
    const expiresAt =
      prepared?.context?.expiresAt ?? turn.expiresAt ?? prepared?.expiresAt ?? null;
    if (!Number.isFinite(expiresAt)) return false;
    return now() > expiresAt;
  }

  function aborted(turn) {
    return turn.controller.signal.aborted === true;
  }

  function terminalFor(turn, target, reason) {
    if (isTerminalTurnState(turn.state.state)) return turn.state.state;
    if (turn.state.canAdvance(target)) {
      turn.state.advance(target, { reason, at: now() });
      turn.reason = reason;
      return target;
    }
    return turn.state.state;
  }

  /**
   * 处理一轮的实际执行。只由 lane 调用，保证同 key 串行。
   */
  async function executeTurn(turn, request) {
    const signal = turn.controller.signal;
    const config = await getConfig();
    const event = request.event ?? null;
    let prepared = null;
    let writeCandidates = false;

    try {
      if (signal.aborted) {
        terminalFor(turn, "cancelled", signal.reason?.reason ?? "cancelled");
        return finishTurn(turn, { status: "cancelled", turnId: turn.turnId, sentUnits: [] });
      }
      // collect → ContextBuilder.build 之前先进入 context_building，保证
      // collecting 阶段的取消/门禁/超时都有合法迁移可落。
      if (!advanceTurn(turn, "context_building", "collect")) {
        if (signal.aborted) {
          terminalFor(turn, "cancelled", signal.reason?.reason ?? "cancelled");
          return finishTurn(turn, { status: "cancelled", turnId: turn.turnId, sentUnits: [] });
        }
        terminalFor(turn, "failed", "invalid_state");
        return finalizeFailure(turn, request, prepared, "invalid_state");
      }
      if (typeof isAllowed === "function") {
        let allowed = true;
        try {
          allowed = (await isAllowed(request, { turn: publicTurn(turn), config })) !== false;
        } catch {
          allowed = false;
        }
        if (!allowed) {
          terminalFor(turn, "suppressed", "gate_denied");
          return finishTurn(turn, { status: "suppressed", reason: "gate_denied", turnId: turn.turnId });
        }
      }

      const preparedResult = await prepare(request, {
        turn: publicTurn(turn),
        config,
        signal,
        turnId: turn.turnId,
        attemptId: turn.attemptId,
      });
      prepared = preparedResult && typeof preparedResult === "object" ? preparedResult : {};

      if (signal.aborted) {
        terminalFor(turn, "cancelled", signal.reason?.reason ?? "cancelled");
        return finishTurn(turn, { status: "cancelled", turnId: turn.turnId, sentUnits: [] });
      }
      if (prepared.suppressed === true || prepared.blocked === true) {
        terminalFor(turn, "suppressed", prepared.reason ?? "suppressed");
        const result = {
          status: "suppressed",
          reason: prepared.reason ?? "suppressed",
          turnId: turn.turnId,
          sentUnits: [],
        };
        if (prepared.commit === true) {
          await safeCommit({
            request,
            turn,
            outcome: null,
            delivery: normalizeDeliveryResult(result),
            plan: null,
            prepared,
            final: true,
            assistantText: null,
            assistantUnitId: null,
          });
          turn.committed = true;
        }
        return finishTurn(turn, result);
      }

      // collect → ContextBuilder.build：若 prepare 返回 collect 结果，由本层显式 build，
      // 保证链条可审计，而不是在 prepare 内偷偷完成。
      let context = prepared.context ?? null;
      if (!context && contextBuilder && typeof contextBuilder.build === "function") {
        const collected = prepared.collect ?? prepared.snapshot ?? null;
        if (collected) {
          context = await contextBuilder.build(
            collected.snapshot ?? collected,
            collected.buildOptions ?? prepared.buildOptions ?? {},
          );
        }
      }
      if (!context) {
        terminalFor(turn, "failed", "context_missing");
        return finalizeFailure(turn, request, prepared, "context_missing");
      }
      if (context.tooLong === true) {
        terminalFor(turn, "suppressed", "context_too_long");
        return finalizeNonReply(turn, request, prepared, "suppressed", "context_too_long");
      }
      if (signal.aborted) {
        terminalFor(turn, "cancelled", signal.reason?.reason ?? "cancelled");
        return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled");
      }
      if (
        Number.isFinite(context.expiresAt) &&
        now() > context.expiresAt
      ) {
        terminalFor(turn, "expired", "context_expired");
        return finalizeNonReply(turn, request, prepared, "expired", "context_expired");
      }

      advanceTurn(turn, "generating", "generate");
      const generateRequest = {
        ...(prepared.generateRequest ?? {}),
        context,
        event,
        signal,
        config,
        tools: prepared.tools ?? prepared.generateRequest?.tools ?? [],
        runtime: prepared.runtime ?? prepared.generateRequest?.runtime ?? null,
      };
      const rawOutcome =
        prepared.outcome && typeof prepared.outcome === "object"
          ? prepared.outcome
          : await runGenerate(generateRequest);
      let outcome = normalizeGenerationOutcome(rawOutcome);

      if (signal.aborted) {
        terminalFor(turn, "cancelled", signal.reason?.reason ?? "cancelled");
        return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled");
      }

      if (outcome.kind === "failed") {
        const code = outcome.failure?.code ?? outcome.code ?? "generation_failed";
        if (code === "cancelled") {
          terminalFor(turn, "cancelled", "cancelled");
          return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled");
        }
        if (code === "generation_timeout" || code === "context_expired" || code === "plan_expired") {
          terminalFor(turn, "expired", code);
          return finalizeNonReply(turn, request, prepared, "expired", code, outcome);
        }
        terminalFor(turn, "failed", code);
        return finalizeNonReply(turn, request, prepared, "failed", code, outcome);
      }

      if (outcome.kind === "silent") {
        advanceTurn(turn, "silent", "silent");
        return finalizeNonReply(turn, request, prepared, "silent", outcome.silenceReason ?? "silent", outcome);
      }

      // 可选审校：审校只能改写草稿/静默，不得触发第二次生成、工具或发送。
      if (typeof review === "function") {
        const hasMedia =
          (outcome.reply?.media?.length ?? 0) +
            (outcome.reply?.images?.length ?? 0) >
          0;
        const hasTools =
          (outcome.actions?.length ?? 0) + (outcome.toolTrace?.length ?? 0) > 0;
        const draftText = outcome.reply?.text ?? outcome.draftText ?? "";
        if (draftText && !hasMedia && !hasTools) {
          advanceTurn(turn, "reviewing", "review");
          const reviewed = await review(outcome, {
            request,
            turn: publicTurn(turn),
            config,
            signal,
            prepared,
          });
          if (signal.aborted) {
            terminalFor(turn, "cancelled", "cancelled");
            return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled");
          }
          if (reviewed?.silent === true) {
            advanceTurn(turn, "silent", "review_silent");
            return finalizeNonReply(turn, request, prepared, "silent", "review_silent", outcome);
          }
          if (typeof reviewed?.text === "string" && reviewed.text.trim()) {
            outcome = normalizeGenerationOutcome({
              kind: "reply",
              reply: { ...(outcome.reply ?? {}), text: reviewed.text },
              actions: outcome.actions ?? [],
              candidates: outcome.candidates ?? { memory: [], profile: [] },
              toolTrace: outcome.toolTrace ?? [],
              diagnostics: outcome.diagnostics ?? {},
            });
          }
        }
      }

      if (!isSendableOutcome(outcome)) {
        terminalFor(turn, "suppressed", "no_sendable_units");
        return finalizeNonReply(turn, request, prepared, "suppressed", "no_sendable_units", outcome);
      }
      if (signal.aborted) {
        terminalFor(turn, "cancelled", "cancelled");
        return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled");
      }

      advanceTurn(turn, "planning", "plan");
      const planInput = prepared.planInput ?? prepared.plan ?? {};
      const maxUnits =
        planInput.maxUnits ?? resolveMaxUnits(config);
      const route = planInput.route ?? prepared.route ?? prepared.snapshotRoute ?? null;
      let plan = null;
      try {
        const reply = outcome.reply ?? {};
        plan = planner({
          ...planInput,
          event,
          text: reply.text ?? planInput.text ?? "",
          faces: reply.faces ?? planInput.faces ?? [],
          images: reply.images ?? planInput.images ?? [],
          media: reply.media ?? planInput.media ?? [],
          conversationKey: planInput.conversationKey ?? turn.conversationKey,
          route: route ?? planInput.route ?? null,
          maxUnits,
        });
      } catch (error) {
        log("warn", "expression plan build failed", error);
        terminalFor(turn, "failed", "planning_failed");
        return finalizeNonReply(turn, request, prepared, "failed", "planning_failed", outcome, error);
      }
      if (!plan || typeof plan !== "object") {
        terminalFor(turn, "failed", "planning_failed");
        return finalizeNonReply(turn, request, prepared, "failed", "planning_failed", outcome);
      }
      turn.plan = plan;
      if (Number.isFinite(plan.expiresAt) && now() > plan.expiresAt) {
        terminalFor(turn, "expired", "plan_expired");
        return finalizeNonReply(turn, request, prepared, "expired", "plan_expired", outcome);
      }
      if (signal.aborted) {
        terminalFor(turn, "cancelled", "cancelled");
        return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled", outcome);
      }

      advanceTurn(turn, "delivering", "deliver");
      let deliveryOutcome;
      try {
        deliveryOutcome = await deliver({
          plan,
          outcome,
          request,
          turn: publicTurn(turn),
          config,
          signal,
          prepared,
          assistantText: outcome.reply?.text ?? outcome.draftText ?? "",
          onBeforeSend: () => {
            if (!turn.transportStarted) {
              turn.transportStarted = true;
              // 进入 transport 后不可取消，必须等待真实 settle。
              turn.state.advance("delivering", { reason: "transport_started", at: now() });
            }
          },
          onDeliveryResult: (result) => {
            const normalized = normalizeDeliveryResult(result, { plan });
            turn.delivery = normalized;
            return normalized;
          },
        });
      } catch (error) {
        if (isCancellation(error) || signal.aborted) {
          terminalFor(turn, "cancelled", "cancelled");
          return finalizeNonReply(turn, request, prepared, "cancelled", "cancelled", outcome);
        }
        const failed = normalizeDeliveryResult(
          {
            status: "failed",
            reason: "delivery_failed",
            error,
            sentUnits: [],
          },
          { plan },
        );
        turn.delivery = failed;
        terminalFor(turn, "failed", "delivery_failed");
        return finalizeNonReply(turn, request, prepared, "failed", "delivery_failed", outcome, error);
      }

      const delivery = normalizeDeliveryResult(deliveryOutcome, { plan });
      turn.delivery = delivery;
      if (delivery.status === "sent") {
        advanceTurn(turn, "committing", "commit");
      }

      // 只提交真实发送的文本单元；失败/静默也终结 user turn。
      if (delivery.requiresCommit) {
        await safeCommit({
          request,
          turn,
          outcome,
          delivery,
          plan,
          prepared,
          final: false,
          assistantText: delivery.sentText || null,
          assistantUnitId: delivery.unitIds[0] ?? plan.units?.[0]?.unitId ?? null,
          commitEachUnit: true,
        });
        if (delivery.status === "sent") {
          terminalFor(turn, "committed", "committed");
        } else if (delivery.status === "unknown" || delivery.status === "partial") {
          terminalFor(turn, "unknown", delivery.status === "unknown" ? "delivery_unknown" : "delivery_partial");
        } else if (delivery.status === "cancelled") {
          terminalFor(turn, "cancelled", "delivery_cancelled");
        } else if (delivery.status === "expired") {
          terminalFor(turn, "expired", "plan_expired");
        } else if (delivery.status === "suppressed") {
          terminalFor(turn, "suppressed", delivery.reason ?? "suppressed");
        } else {
          terminalFor(turn, "failed", delivery.reason ?? "delivery_failed");
        }
        writeCandidates = delivery.status === "sent" || delivery.status === "partial";
      } else {
        // 没有任何真实 sent 单元：不写 assistant，只终结当前 turn 的 user 事实。
        if (delivery.status === "unknown") {
          terminalFor(turn, "unknown", "delivery_unknown");
        } else if (delivery.status === "expired") {
          terminalFor(turn, "expired", delivery.reason ?? "plan_expired");
        } else if (delivery.status === "cancelled") {
          terminalFor(turn, "cancelled", delivery.reason ?? "cancelled");
        } else if (delivery.status === "suppressed") {
          terminalFor(turn, "suppressed", delivery.reason ?? "suppressed");
        } else if (delivery.status === "failed") {
          terminalFor(turn, "failed", delivery.reason ?? "delivery_failed");
        } else {
          terminalFor(turn, "suppressed", "no_sent_units");
        }
      }

      let applyResult = null;
      if (writeCandidates) {
        if (typeof applyCandidates === "function") {
          try {
            applyResult = await applyCandidates({
              request,
              turn: publicTurn(turn),
              outcome,
              delivery,
              plan,
              prepared,
              config,
            });
          } catch (error) {
            log("warn", "apply candidates failed", error);
          }
        }
        if (typeof executeActions === "function") {
          try {
            await executeActions({
              request,
              turn: publicTurn(turn),
              outcome,
              delivery,
              plan,
              prepared,
              config,
            });
          } catch (error) {
            log("warn", "execute actions failed", error);
          }
        }
      }

      const skipFinalCommit =
        delivery.status === "cancelled" && turn.transportStarted !== true;
      if (!skipFinalCommit) {
        await safeCommit({
          request,
          turn,
          outcome,
          delivery,
          plan,
          prepared,
          final: true,
          assistantText: null,
          assistantUnitId: null,
          applyResult,
        });
        turn.committed = true;
      }

      const result = {
        status: delivery.status,
        turnId: turn.turnId,
        turnState: turn.state.state,
        transportStarted: turn.transportStarted === true,
        delivery,
        outcome,
        sentUnits: delivery.sentUnits,
        planId: plan.planId ?? delivery.planId ?? null,
        reason: delivery.reason ?? null,
        retryable: false,
      };
      return finishTurn(turn, result);
    } catch (error) {
      if (isCancellation(error) || signal.aborted) {
        terminalFor(turn, "cancelled", "cancelled");
        const result = { status: "cancelled", reason: "cancelled", turnId: turn.turnId, sentUnits: [] };
        if (turn.transportStarted && turn.delivery?.requiresCommit) {
          return finishTurn(turn, {
            ...result,
            status: "unknown",
            delivery: turn.delivery,
            sentUnits: turn.delivery.sentUnits,
            retryable: false,
          });
        }
        return finishTurn(turn, result);
      }
      log("error", "conversation turn failed", error);
      const state = terminalFor(turn, "failed", "turn_failed");
      const result = {
        status: "failed",
        reason: "turn_failed",
        turnId: turn.turnId,
        turnState: state,
        error,
        sentUnits: turn.delivery?.sentUnits ?? [],
        delivery: turn.delivery ?? null,
        retryable: false,
      };
      if (!turn.committed) {
        try {
          await commit({
            request,
            turn: publicTurn(turn),
            outcome: turn.outcome ?? null,
            delivery: turn.delivery ?? normalizeDeliveryResult({ status: "failed", sentUnits: [] }),
            plan: turn.plan ?? null,
            prepared,
            final: true,
            assistantText: null,
            assistantUnitId: null,
            failed: true,
          });
          turn.committed = true;
        } catch (commitError) {
          log("warn", "failed turn commit failed", commitError);
        }
      }
      return finishTurn(turn, result);
    }
  }

  async function finalizeFailure(turn, request, prepared, code) {
    const result = {
      status: "failed",
      reason: code,
      turnId: turn.turnId,
      sentUnits: [],
      turnState: turn.state.state,
      retryable: false,
    };
    await safeCommit({
      request,
      turn,
      outcome: null,
      delivery: normalizeDeliveryResult(result),
      plan: null,
      prepared,
      final: true,
      assistantText: null,
      assistantUnitId: null,
      failed: true,
    });
    turn.committed = true;
    return finishTurn(turn, result);
  }

  async function finalizeNonReply(turn, request, prepared, status, reason, outcome = null, error = null) {
    const delivery = normalizeDeliveryResult({ status, reason, sentUnits: [] });
    // 取消检查点（think §4.2）：首 transport 前取消不提交任何事实；事件
    // 由收集器/调用方保留并在新 turn 中合并，避免同一用户文本重复入史。
    const skipCommit = status === "cancelled" && turn.transportStarted !== true;
    if (!skipCommit) {
      try {
        await commit({
          request,
          turn: publicTurn(turn),
          outcome,
          delivery,
          plan: null,
          prepared,
          final: true,
          assistantText: null,
          assistantUnitId: null,
          error,
        });
        turn.committed = true;
      } catch (commitError) {
        log("warn", "non-reply turn commit failed", commitError);
      }
    }
    const result = {
      status,
      reason,
      turnId: turn.turnId,
      turnState: turn.state.state,
      transportStarted: turn.transportStarted === true,
      outcome,
      delivery,
      sentUnits: [],
      retryable: false,
    };
    return finishTurn(turn, result);
  }

  async function safeCommit(payload) {
    if (turnCommitted(payload.turn)) return;
    if (typeof commit !== "function") return;
    await commit(payload);
  }

  function turnCommitted(turnView) {
    return turnView?.committed === true;
  }

  function defaultIsExplicitAck(request) {
    return (
      request?.explicitAck === true ||
      request?.kind === "supplement" ||
      request?.supplement === true ||
      (Array.isArray(request?.supplements) && request.supplements.length > 0)
    );
  }

  /**
   * 提交一个新事件/一次补充。返回本轮最终结果（或 duplicate/supplemented）。
   */
  async function submit(request = {}) {
    const event = request.event ?? null;
    if (!event) throw new TypeError("ConversationCoordinator.submit 需要 event");
    const conversationKey =
      request.conversationKey ?? conversationKeyResolver(event) ?? "conversation";
    const eventKey = requestKeyFor(event, request.eventKey ?? null);
    const existing = seenEvents.get(eventKey);
    if (existing) {
      if (existing.status === "active") {
        const active = turns.get(existing.turnId);
        return {
          status: "duplicate",
          duplicate: true,
          turnId: existing.turnId,
          turnState: active?.state?.state ?? "unknown",
          turn: active ? publicTurn(active) : null,
          result: active?.result ?? null,
        };
      }
      return {
        status: "duplicate",
        duplicate: true,
        turnId: existing.turnId,
        result: existing.result ?? null,
      };
    }

    // 同一会话里已有未终结 turn：补充型事件并入当前轮；新输入只在未进入 transport
    // 时取消旧轮，然后串行等待旧轮真实终态再开始新轮。
    const active = activeTurns.get(conversationKey) ?? null;
    if (active && !isTerminalTurnState(active.state.state)) {
      if (isExplicitAck(request)) {
        active.supplements.push({
          text: typeof request.text === "string" ? request.text : event.text ?? "",
          sourceEventIds: request.supplements ?? eventSourceIds(event),
        });
        for (const supplement of Array.isArray(request.supplements) ? request.supplements : []) {
          if (typeof supplement === "string") {
            active.supplements.push({ text: supplement, sourceEventIds: eventSourceIds(event) });
          }
        }
        rememberEvent(eventKey, { status: "done", turnId: active.turnId, result: { status: "supplemented" } });
        // 已进入 transport 的补充不能打断在途事实，只能等真实 settle 后由调用方补交。
        return {
          status: "supplemented",
          turnId: active.turnId,
          turnState: active.state.state,
          transportStarted: active.transportStarted === true,
          turn: publicTurn(active),
        };
      }
      if (!active.transportStarted && active.state.state !== "delivering" && active.state.state !== "committing") {
        active.controller.abort({ reason: "superseded", code: "CANCELLED" });
      }
    }

    const turnId = request.turnId ?? createTurnId(conversationKey, { now });
    if (turns.has(turnId)) {
      throw new TypeError(`重复的 turnId：${turnId}`);
    }
    const state = createTurnState({
      turnId,
      conversationKey,
      initial: "collecting",
      now,
    });
    const controller = new AbortController();
    const turn = {
      turnId,
      attemptId: createAttemptId(turnId, 1),
      conversationKey,
      primaryEventKey: eventKey,
      eventKeys: new Set([eventKey]),
      state,
      controller,
      transportStarted: false,
      supplements: [],
      outcome: null,
      plan: null,
      delivery: null,
      committed: false,
      finalized: false,
      result: null,
      reason: null,
      expiresAt: request.expiresAt ?? null,
      createdAt: now(),
    };
    turns.set(turnId, turn);
    activeTurns.set(conversationKey, turn);
    rememberEvent(eventKey, { status: "active", turnId });

    // 同 key 单车道：排队等待上一次 lane（若旧轮已 transport locked，必须等它真实 settle）。
    const previous = lanes.get(conversationKey) ?? Promise.resolve();
    const run = previous
      .catch(() => {})
      .then(() => executeTurn(turn, request));
    const laneTail = run.catch(() => {});
    lanes.set(conversationKey, laneTail);
    laneTail.then(() => {
      if (lanes.get(conversationKey) === laneTail) lanes.delete(conversationKey);
    });
    // 防止未处理的 rejection（executeTurn 内部已兜底，仅防御）。
    laneTail.catch(() => {});
    return run;
  }

  /**
   * 取消指定会话（或指定 turnId）尚未进入 transport 的轮次。
   * 已进入 transport 返回 locked，不伪造取消；调用方必须等待真实 settle。
   */
  function cancel(conversationKeyOrTurnId = null, { reason = "cancelled", turnId = null } = {}) {
    let target = null;
    if (turnId) target = turns.get(turnId) ?? null;
    if (!target && conversationKeyOrTurnId && activeTurns.has(conversationKeyOrTurnId)) {
      target = activeTurns.get(conversationKeyOrTurnId);
    }
    if (!target && conversationKeyOrTurnId) {
      for (const candidate of turns.values()) {
        if (candidate.turnId === conversationKeyOrTurnId) {
          target = candidate;
          break;
        }
      }
    }
    if (!target) return { status: "not_found", changed: false };
    if (isTerminalTurnState(target.state.state)) {
      return { status: "terminal", changed: false, turnId: target.turnId, state: target.state.state };
    }
    if (target.transportStarted || target.state.state === "delivering" || target.state.state === "committing") {
      return { status: "locked", changed: false, turnId: target.turnId, state: target.state.state };
    }
    const cancelled = target.state.cancel({ reason, transportStarted: false, at: now() });
    if (!cancelled.changed) {
      return { status: cancelled.reason ?? "unchanged", changed: false, turnId: target.turnId, state: target.state.state };
    }
    target.reason = reason;
    target.controller.abort({ reason, code: "CANCELLED" });
    return { status: "cancelled", changed: true, turnId: target.turnId, state: target.state.state };
  }

  /**
   * 宿主把投递结果回传给 Coordinator。用于只读观察/审计，不重新发送或重试；
   * unknown 保持 unknown，不升级为成功。
   */
  function handleDeliveryResult(result, { turnId = null, conversationKey = null } = {}) {
    let target = null;
    if (turnId) target = turns.get(turnId) ?? null;
    if (!target && conversationKey) target = activeTurns.get(conversationKey) ?? null;
    const normalized = normalizeDeliveryResult(result, { plan: target?.plan ?? null });
    if (target) {
      target.delivery = normalized;
      if (normalized.unknown) {
        if (!isTerminalTurnState(target.state.state) && target.state.canAdvance("unknown")) {
          target.state.advance("unknown", { reason: "delivery_unknown", at: now() });
        }
      }
    }
    return {
      status: normalized.status,
      delivery: normalized,
      turnId: target?.turnId ?? turnId ?? null,
      retryable: false,
      duplicate: false,
    };
  }

  function getTurn(turnId) {
    const turn = turns.get(turnId);
    return turn ? publicTurn(turn) : null;
  }

  function getActiveTurn(conversationKey) {
    const turn = activeTurns.get(conversationKey);
    return turn ? publicTurn(turn) : null;
  }

  function pendingCount() {
    let count = 0;
    for (const turn of turns.values()) {
      if (!isTerminalTurnState(turn.state.state)) count += 1;
    }
    return count;
  }

  async function drain() {
    const tails = [...lanes.values()];
    await Promise.allSettled(tails);
  }

  function stop() {
    for (const turn of activeTurns.values()) {
      if (!isTerminalTurnState(turn.state.state)) {
        try {
          turn.controller.abort({ reason: "stopped", code: "CANCELLED" });
        } catch {
          // ignore
        }
      }
    }
  }

  return {
    submit,
    cancel,
    handleDeliveryResult,
    getTurn,
    getActiveTurn,
    pendingCount,
    drain,
    stop,
    turns: () => [...turns.values()].map(publicTurn),
    _normalizeDeliveryResult: normalizeDeliveryResult,
  };
}

export { isTerminalTurnState };
