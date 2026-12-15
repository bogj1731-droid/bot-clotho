/**
 * 本地轻互动：可信 poke 的有限拍回、明确指向本 bot 的消息表情回应。
 *
 * 约束（PRD A4）：
 * - 只有明确指向本 bot 的事实才处理，不做意图分类 AI、不做机械回复；
 * - 能力必须由 adapter 真实声明（NapCat 扩展标注，官方 QQ unavailable）；
 * - 复用名单/暂停/睡眠/接管/恢复/debug/来源/预算门，不降级；
 * - 每次真实平台调用都必须先落 delivery plan/attempt，并按真实回执记账；
 * - 去重与冷却在 route+bot 隔离；不拍自己、不形成 bot 互相拍循环；
 * - 不伪造用户文本、聊天轮次或学习材料。
 */

import { createHash } from "node:crypto";
import {
  deliveryKeyFor,
  eventSourceIds,
  routeIdForEvent,
} from "../core/conversation.js";
import { canInteractEvent } from "../hub/runtime-policy.js";
import { capabilityAllows } from "../adapters/interaction-capabilities.js";
import {
  gatewayInteractionOperation,
  gatewayOperationError,
  resolveOperationIdentity,
} from "./operations.js";
import { buildDeliveryResult, classifySendFailure } from "./result.js";

export const REACTION_COOLDOWN_MS = 10 * 60 * 1_000;
export const POKE_COOLDOWN_MS = 60 * 1_000;
export const REACTION_EMOJI_IDS = Object.freeze(["1", "2", "3", "5", "6", "13"]);

const COOLDOWN_MEMORY_LIMIT = 512;
const MESSAGE_UNIT_KINDS = new Set(["text", "face", "image"]);

function hashId(value) {
  return createHash("sha256").update(String(value)).digest("hex").slice(0, 20);
}

export function reactionEmojiFor(messageId) {
  const digest = createHash("sha256").update(String(messageId)).digest();
  return REACTION_EMOJI_IDS[digest[0] % REACTION_EMOJI_IDS.length];
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig
 * @param {object|null} deps.journal DeliveryRepository
 * @param {object|null} deps.queue ConversationDeliveryQueue
 * @param {(event: object) => Promise<boolean>} [deps.isTakeover]
 * @param {(event: object) => boolean} [deps.isDebugActive]
 * @param {(routeId: string) => boolean} [deps.isRouteBlocked]
 * @param {(event: object) => Promise<boolean>} [deps.isSourceCurrent]
 * @param {(options: object, work: Function) => Promise<any>} [deps.runWork]
 * @param {() => number} [deps.now]
 * @param {object} [deps.logger]
 */
export function createLocalInteractionService({
  getConfig,
  journal = null,
  queue = null,
  isTakeover = async () => false,
  isDebugActive = () => false,
  isRouteBlocked = () => false,
  isSourceCurrent = async () => false,
  runWork = null,
  now = Date.now,
  logger = console,
} = {}) {
  if (typeof getConfig !== "function") {
    throw new TypeError("local interactions need getConfig");
  }
  if (runWork !== null && typeof runWork !== "function") {
    throw new TypeError("runWork 必须是函数或 null");
  }

  const lastRun = new Map();

  function pruneCooldowns(current) {
    while (lastRun.size > COOLDOWN_MEMORY_LIMIT) {
      lastRun.delete(lastRun.keys().next().value);
    }
    for (const [key, at] of lastRun) {
      if (current - at > REACTION_COOLDOWN_MS) lastRun.delete(key);
    }
  }

  function cooling(key, durationMs) {
    const at = lastRun.get(key);
    return Number.isFinite(at) && now() - at < durationMs;
  }

  function markRun(key) {
    const current = now();
    pruneCooldowns(current);
    lastRun.set(key, current);
  }

  function blockedByGates(event, routeId) {
    const config = getConfig() ?? {};
    if (config.policy?.paused === true) return "paused";
    if (isRouteBlocked(routeId) === true) return "route_blocked";
    if (isDebugActive(event) === true) return "debug_active";
    return null;
  }

  function stage3Outcome(error) {
    switch (error?.code) {
      case "STAGE3_SLEEP":
        return { status: "skipped", reason: "sleep" };
      case "STAGE3_CANCELLED":
        return { status: "cancelled" };
      case "STAGE3_STALE":
        return { status: "duplicate", reason: "duplicate" };
      case "STAGE3_NO_ROUTE":
        return { status: "skipped", reason: "invalid_route" };
      case "STAGE3_BLOCKED":
        return { status: "skipped", reason: "interaction_not_allowed" };
      default:
        return null;
    }
  }

  async function runPlan({
    adapter,
    event,
    routeId,
    planId,
    unit,
    invoke,
    dedupeKey,
  }) {
    if (!journal || !queue) {
      return { status: "unavailable", reason: "delivery_accounting_unavailable" };
    }
    if (typeof adapter?.interactionCapabilities !== "function") {
      return { status: "unavailable", reason: "capability_missing" };
    }

    // 真实发送与记账必须走既有 delivery 队列；Hub 槽在队列外层获取，
    // 避免“Hub 槽等队列、队列等 Hub 槽”的互相等待。
    const execute = async (signal) => {
      if (signal?.aborted) return { status: "cancelled" };
      const early = blockedByGates(event, routeId);
      if (early) return { status: "skipped", reason: early };
      if (await isTakeover(event)) return { status: "skipped", reason: "takeover" };
      if (unit.kind === "reaction" && !(await isSourceCurrent(event))) {
        return { status: "skipped", reason: "source_not_current" };
      }

      const created = await journal.createPlan({
        routeId,
        sourceEventIds: eventSourceIds(event),
        units: [unit],
        planId,
        inputVersion: 0,
        accessVersion: 0,
      });
      if (!created.ok) {
        if (created.code === "PLAN_CONFLICT" || created.code === "PLAN_VERSION_STALE") {
          return { status: "duplicate", planId };
        }
        if (created.code === "ROUTE_NOT_FOUND") {
          return { status: "skipped", reason: "route_not_registered" };
        }
        return { status: "failed", code: created.code };
      }
      const unitId = created.value.unitIds[0];
      const begun = await journal.begin(unitId);
      if (!begun.ok) {
        // 同一确定性 planId 的并发/重复回调：不重复外发。
        return { status: "duplicate", planId: created.value.planId, code: begun.code };
      }

      const late = blockedByGates(event, routeId);
      if (late || (await isTakeover(event))) {
        await journal.recordFailure(unitId, {
          code: "GATED_BEFORE_SEND",
          confirmedNotExecuted: true,
        });
        return { status: "skipped", reason: late ?? "takeover" };
      }
      if (unit.kind === "reaction" && !(await isSourceCurrent(event))) {
        await journal.recordFailure(unitId, {
          code: "SOURCE_STALE",
          confirmedNotExecuted: true,
        });
        return { status: "skipped", reason: "source_not_current" };
      }

      const deliveryResultFor = (unitStatus, error = null, platformMessageId = null) =>
        buildDeliveryResult({
          planId: created.value.planId,
          routeId,
          units: [
            {
              unitId,
              ordinal: unit.index ?? 0,
              kind: unit.kind,
              status: unitStatus,
              platformMessageId,
              error,
            },
          ],
          error,
        });
      const operation = resolveOperationIdentity({
        unitId,
        attemptId:
          typeof begun.value?.attemptId === "string" ? begun.value.attemptId : null,
      });
      try {
        const execution = await invoke({ signal, operation });
        if (execution?.result && execution.result.status !== "sent") {
          throw gatewayOperationError(execution.result);
        }
        const recorded = await journal.recordSent(unitId, { platformMessageId: null });
        if (!recorded.ok) {
          return {
            status: "unknown",
            unitId,
            planId: created.value.planId,
            code: recorded.code,
            deliveryResult: deliveryResultFor("unknown", {
              code: recorded.code ?? "RECEIPT_SAVE_FAILED",
              confirmedNotExecuted: false,
            }),
          };
        }
        const platformMessageId = execution?.result?.platformId ?? null;
        return {
          status: "sent",
          unitId,
          planId: created.value.planId,
          deliveryResult: deliveryResultFor("sent", null, platformMessageId),
        };
      } catch (error) {
        const confirmedNotExecuted = classifySendFailure(error);
        const recorded = await journal.recordFailure(unitId, {
          code: error?.code ?? "INTERACTION_FAILED",
          confirmedNotExecuted,
        });
        const unitStatus = confirmedNotExecuted ? "failed" : "unknown";
        return {
          status: unitStatus,
          unitId,
          planId: created.value.planId,
          code: error?.code ?? null,
          recorded: recorded.ok === true,
          deliveryResult: deliveryResultFor(unitStatus, error),
        };
      }
    };

    const queued = () => queue.enqueue(deliveryKeyFor(event), { run: execute });

    const guarded = async () => {
      if (typeof runWork !== "function") return queued();
      try {
        return await runWork(
          {
            type: "interaction",
            event,
            route: event?.fact?.route ?? null,
            sourceEventIds: eventSourceIds(event),
            collectionAllowed: true,
            dedupeKey,
          },
          async () => queued(),
        );
      } catch (error) {
        const mapped = stage3Outcome(error);
        if (mapped) return mapped;
        logger?.warn?.("local interaction hub failed", error?.code ?? "");
        return { status: "failed", code: error?.code ?? "INTERACTION_FAILED" };
      }
    };

    try {
      return await guarded();
    } catch (error) {
      if (error?.code === "CANCELLED") return { status: "cancelled" };
      logger?.warn?.("local interaction failed", error?.code ?? "");
      return { status: "failed", code: error?.code ?? "INTERACTION_FAILED" };
    }
  }

  async function handlePoke({ adapter, event } = {}) {
    const fact = event?.fact;
    if (!fact || fact.kind !== "poke") {
      return { status: "skipped", reason: "not_poke" };
    }
    const routeId = routeIdForEvent(event);
    if (!routeId) return { status: "skipped", reason: "invalid_route" };

    const targetId = String(fact.metadata?.targetId ?? "");
    if (targetId !== String(fact.route.botAccountId)) {
      return { status: "skipped", reason: "not_targeted_at_bot" };
    }
    const senderId = String(fact.senderId ?? "");
    if (!senderId || senderId === String(fact.route.botAccountId)) {
      return { status: "skipped", reason: "self_poke" };
    }
    if (senderId === targetId) {
      return { status: "skipped", reason: "self_poke" };
    }
    const config = getConfig() ?? {};
    const botUserIds = Array.isArray(config.onebot?.botUserIds)
      ? config.onebot.botUserIds.map(String)
      : [];
    if (botUserIds.includes(senderId)) {
      return { status: "skipped", reason: "bot_sender" };
    }

    const capability = adapter?.interactionCapabilities?.(event)?.poke ?? null;
    if (!capabilityAllows(capability, fact.route.conversationType)) {
      return {
        status: "unavailable",
        reason: capability?.reason ?? "poke_capability_missing",
      };
    }
    if (journal?.hasRoute?.(routeId) !== true) {
      return { status: "skipped", reason: "route_not_registered" };
    }

    const sourceIds = eventSourceIds(event);
    if (!sourceIds.length) {
      return { status: "skipped", reason: "source_not_registered" };
    }
    const eventId = String(
      event?.ledgerEventId ?? fact.platformEventId ?? sourceIds[0] ?? "",
    );
    if (!eventId) {
      return { status: "skipped", reason: "missing_event_id" };
    }

    // canInteractEvent 现已识别“真实拍向本 bot 的 poke”，不再伪造成 message。
    if (!canInteractEvent(config, event)) {
      return { status: "skipped", reason: "interaction_not_allowed" };
    }
    const cooldownKey = `poke:${routeId}:${senderId}`;
    if (cooling(cooldownKey, POKE_COOLDOWN_MS)) {
      return { status: "skipped", reason: "cooldown" };
    }
    markRun(cooldownKey);

    const unit = {
      kind: "poke",
      payload: {
        targetId: senderId,
        scope: fact.route.conversationType,
        ...(fact.route.conversationType === "group"
          ? { groupId: fact.route.conversationId }
          : {}),
      },
    };
    return runPlan({
      adapter,
      event,
      routeId,
      planId: `local_poke_${hashId(`${routeId}:${eventId}`)}`,
      unit,
      dedupeKey: `interaction:poke:${eventId}`,
      invoke: ({ operation }) =>
        gatewayInteractionOperation({
          adapter,
          event,
          op: "poke.send",
          payload: { userId: senderId },
          identity: operation,
        }),
    });
  }

  async function handleMessage({ adapter, event } = {}) {
    const fact = event?.fact;
    if (!fact || fact.kind !== "message" || fact.direction !== "in") {
      return { status: "skipped", reason: "not_inbound_message" };
    }
    if (event.interactionEligible === false) {
      return { status: "skipped", reason: "not_interaction_eligible" };
    }
    // 只在群聊明确 @ 本 bot 时考虑；私聊已有正常聊天回复，不叠加机械回应。
    if (fact.route.conversationType !== "group") {
      return { status: "skipped", reason: "not_group_mention" };
    }
    if (fact.metadata?.mentionedSelf !== true) {
      return { status: "skipped", reason: "not_mentioned" };
    }
    const routeId = routeIdForEvent(event);
    if (!routeId) return { status: "skipped", reason: "invalid_route" };
    const messageId = String(fact.platformEventId ?? "");
    if (!messageId) return { status: "skipped", reason: "missing_platform_message_id" };
    if (!eventSourceIds(event).length) {
      return { status: "skipped", reason: "source_not_registered" };
    }

    const capability = adapter?.interactionCapabilities?.(event)?.reaction ?? null;
    if (!capabilityAllows(capability, fact.route.conversationType)) {
      return {
        status: "unavailable",
        reason: capability?.reason ?? "reaction_capability_missing",
      };
    }
    const config = getConfig() ?? {};
    if (!canInteractEvent(config, event)) {
      return { status: "skipped", reason: "interaction_not_allowed" };
    }
    if (journal?.hasRoute?.(routeId) !== true) {
      return { status: "skipped", reason: "route_not_registered" };
    }
    const cooldownKey = `reaction:${routeId}`;
    if (cooling(cooldownKey, REACTION_COOLDOWN_MS)) {
      return { status: "skipped", reason: "cooldown" };
    }
    markRun(cooldownKey);

    const emojiId = reactionEmojiFor(messageId);
    const eventId = String(event?.ledgerEventId ?? messageId);
    const unit = {
      kind: "reaction",
      payload: { messageId, emojiId },
    };
    return runPlan({
      adapter,
      event,
      routeId,
      planId: `local_reaction_${hashId(`${routeId}:${messageId}:${emojiId}`)}`,
      unit,
      dedupeKey: `interaction:reaction:${eventId}`,
      invoke: ({ operation }) =>
        gatewayInteractionOperation({
          adapter,
          event,
          op: "reaction.send",
          payload: { messageId, emojiId },
          identity: operation,
        }),
    });
  }

  return {
    handlePoke,
    handleMessage,
    constants: Object.freeze({
      REACTION_COOLDOWN_MS,
      POKE_COOLDOWN_MS,
      REACTION_EMOJI_IDS,
      MESSAGE_UNIT_KINDS,
    }),
  };
}
