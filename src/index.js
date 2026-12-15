import path from "node:path";
import { fileURLToPath } from "node:url";

import { createBridgeManager } from "./bridges/manager.js";
import { createBridgeModuleManager } from "./bridges/module-manager/manager.js";
import { createBridgeAccountBridge } from "./bridges/account-bridge.js";
import { OneBotClientModule } from "./bridges/modules/onebot-client.js";
import { QqOfficialModule } from "./bridges/modules/qq-official.js";
import {
  createLegacyEventSink,
  feedLegacyBatcher,
} from "./compat/bridge-ingress.js";
import { chat as aiChat } from "./ai.js";
import { Autonomy } from "./autonomy.js";
import { ChatActivityTracker, IdleExitScheduler } from "./chat-activity.js";
import { ChatExitManager } from "./chat-exit.js";
import { defaultConfig, loadConfig, saveConfig } from "./config.js";
import {
  ConversationState,
  personStateKey,
  relationshipSubject,
} from "./conversation-state.js";
import {
  ConversationDeliveryQueue,
  buildCompatExpressionPlan as legacyBuildCompatExpressionPlan,
  calculateReplyDelay,
  conversationDeliveryKey,
  deliverExpressionPlan,
  deliverPlannedReply,
  deliveryCapabilities,
  planReplySegments as legacyPlanReplySegments,
  segmentReply,
} from "./gateway/delivery.js";
import { createConversationCoordinator } from "./conversation/coordinator.js";
import { prepareCoordinatorTurn } from "./compat/conversation.js";
import { maxUnitsFor } from "./gateway/expression-plan.js";
import { createCorrectionCoordinator } from "./gateway/correction.js";
import { appendDeliveredCorrection } from "./gateway/commit.js";
import { createLocalInteractionService } from "./gateway/interactions.js";
import { sendGatewayReply } from "./gateway/operations.js";
import {
  createMessageSentHandler,
  createSentMessageRegistry,
} from "./gateway/self-message.js";
import { createRouteTakeoverService } from "./gateway/takeover.js";
import { Engine } from "./engine.js";
import { createCapabilityHost } from "./extensions/host.js";
import { FollowUpScheduler } from "./follow-up.js";
import { ScenarioScheduler } from "./hub/scenarios/scenario-scheduler.js";
import { createQzoneScenarioCoordinator } from "./hub/scenarios/qzone.js";
import { LearningRepository } from "./learning/repository.js";
import { AttentionService } from "./learning/attention-service.js";
import { BackgroundObserver } from "./background/observer.js";
import { BackgroundJobRunner } from "./background/job-runner.js";
import { ApplyService } from "./background/apply-service.js";
import { resolveJobMode } from "./background/job-envelope.js";
import { candidateFromConfirmedProposal } from "./hub/learning-commit.js";
import { MemoryManager } from "./memory.js";
import { createMemoryService } from "./memory/service.js";
import { ProfileService } from "./memory/profile-service.js";
import {
  RecallService,
  createMemoryRecallFacts,
  createRecallVectorRuntime,
} from "./recall/service.js";
import { createExtensionCapabilities } from "./extensions/capabilities.js";
import { QzoneSpaceService } from "./qzone/space-service.js";
import { ContextBuilder } from "./context-builder/index.js";
import { createMemoryCompat } from "./compat/memory.js";
import { createProfileCompat } from "./compat/profile.js";
import {
  BatchCancelledError,
  MessageBatcher,
  eventHistoryText,
  isBatchCancelled,
  sleepWithSignal,
} from "./message-batcher.js";
import { QzoneCommentsManager } from "./qzone-comments.js";
import { QzonePublisher } from "./qzone.js";
import { createQzoneEdge } from "./edges/qzone.js";
import { createWebServer, listenLocal } from "./server.js";
import { CutoverService } from "./cutover/service.js";
import { PersonaService } from "./persona/identity-service.js";
import { PersonaRuntime } from "./persona/runtime.js";
import { PersonaSnapshotService } from "./persona/studio/snapshot-service.js";
import { PersonaDraftService } from "./persona/studio/draft-service.js";
import { PersonaPublishService } from "./persona/publish-service.js";
import { AccountService } from "./identity/account-service.js";
import { StickerLibrary } from "./stickers.js";
import { ResourceRepository } from "./resources/repository.js";
import { createResourceAuthority } from "./resources/authority.js";
import { InputMediaStore } from "./input-media/store.js";
import { createInputMediaService, createInputMediaInboundHook } from "./input-media/service.js";
import { MediaGenerationStore } from "./media-generation/store.js";
import { createMediaGenerationService } from "./media-generation/service.js";
import { Store } from "./store.js";
import {
  eventSourceIds,
  routeForEvent,
  routeFromConversationKey,
  routeIdForEvent,
} from "./core/conversation.js";
import {
  FIRST_CONTACT_KINDS,
  isTrustedNoticeFact,
} from "./core/notices.js";
import { ActionService } from "./hub/actions.js";
import { ActivityService } from "./hub/activity.js";
import { BudgetService } from "./hub/budget.js";
import {
  createBudgetedChat,
  createBudgetedWebSearch,
} from "./hub/budgeted-calls.js";
import { DebugController } from "./hub/debug-controller.js";
import { RhythmService } from "./hub/rhythm.js";
import { Stage3Hub } from "./hub/stage3.js";
import { RelationshipService } from "./memory/relationships.js";
import {
  createEventRuntimeContext,
  currentRuntimeContext,
  runWithRuntimeContext,
} from "./hub/runtime-context.js";
import { IngressService } from "./hub/ingress.js";
import { IngressRouteDispatcher } from "./hub/ingress-router.js";
import { FirstContactCoordinator } from "./hub/scenarios/first-contact.js";
import { GroupParticipationCoordinator } from "./hub/scenarios/group-participation.js";
import {
  canCollectEvent,
  canCollectTrustedNotice,
  canInteractEvent,
  isBotSender,
  isSelfFact,
  listRestrictedSupportSource,
  loadRuntimeGate,
} from "./hub/runtime-policy.js";
import { classifySupport } from "./hub/support.js";
import { applyRelationshipSplit } from "./hub/identity-relationships.js";
import { BindingCommandRouter } from "./hub/binding-commands.js";
import { GoodnightPreferenceCommand } from "./hub/goodnight-preference.js";
import { GoodnightCoordinator } from "./hub/scenarios/goodnight.js";
import { createCandidateService } from "./hub/candidates/index.js";
import { FriendRequestService } from "./hub/friend-requests.js";
import { GovernanceHub } from "./hub/governance.js";
import { BindingService } from "./identity/binding.js";
import { IdentityService } from "./identity/service.js";
import { ListService } from "./security/lists.js";
import { Perception } from "./security/perception.js";
import { ReadGate } from "./security/read-gate.js";
import { cleanupDeletedSources } from "./security/derived-cleanup.js";
import { SourceService } from "./sources/service.js";
import { DeliveryRepository } from "./storage/delivery.js";
import { SqliteStorage } from "./storage/sqlite.js";
import { TypingIndicator } from "./gateway/typing.js";
import { UserUnderstanding } from "./user-understanding.js";
import { WebSearchClient } from "./web-search.js";
import { fetchNanjingWeather } from "./weather.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function createConfigController(initialConfig) {
  let currentConfig = initialConfig;
  return {
    getConfig: () => currentConfig,
    setConfig(nextConfig) {
      currentConfig = nextConfig;
      return currentConfig;
    },
  };
}

export function createQzoneToolPublisher(qzone) {
  if (!qzone || typeof qzone.publish !== "function") {
    throw new TypeError("qzone.publish is required");
  }
  return async function publishQzoneForTool(text, options) {
    const result = await qzone.publish(text, options);
    if (result?.status === "sent") return result;
    const error = new Error(
      result?.message ?? `QQ 空间未确认发布（${result?.status ?? "unknown"}）`,
    );
    error.code = result?.reason ?? result?.status ?? "QZONE_NOT_SENT";
    error.dispatched =
      result?.status === "unknown" || result?.status === "sending";
    error.result = result;
    throw error;
  };
}

function safeLog(logger, level, message, error) {
  const detail = error
    ? String(error?.message ?? error)
        .replace(/(Authorization\s*:\s*Bearer\s+)[^\s,;]+/gi, "$1[redacted]")
        .replace(/((?:token|secret|apiKey)"\s*:\s*")[^"]+/gi, "$1[redacted]")
    : "";
  try {
    logger?.[level]?.(message, ...(detail ? [detail] : []));
  } catch {
    // Logging must not prevent startup or shutdown.
  }
}

// 受限危险来源的唯一受控例外：已被采集门合法登记、但互动名单拒绝的危险
// 消息只允许走本地支持文本；普通名单拒绝、未采集、self/bot/@ 不满足、
// pause/restore/platform 拒绝均不在此例外内。
const RESTRICTED_SUPPORT_LIST_REASONS = new Set([
  "denylist_match",
  "allowlist_empty",
  "allowlist_miss",
]);

function restrictedLocalSupportDanger(event, config) {
  if (!listRestrictedSupportSource(config, event)) return false;
  try {
    return (
      classifySupport({ text: String(event?.text ?? "") })
        .bypassOrdinaryGates === true
    );
  } catch {
    return false;
  }
}

export function createLegacyReplyFlow({
  getConfig,
  engine,
  delivery,
  typing,
  activity,
  logger = console,
  sleep = sleepWithSignal,
  random = Math.random,
  journal = null,
  governance = null,
  readGate = null,
  runPassive = null,
  isTakeover = null,
  verifyResource = null,
  hydrateResource = null,
}) {
  if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
  if (!engine || typeof engine.handle !== "function") {
    throw new TypeError("engine 必须提供 handle");
  }
  if (!delivery || typeof delivery.enqueue !== "function") {
    throw new TypeError("delivery 必须提供 enqueue");
  }
  if (!typing || typeof typing.start !== "function") {
    throw new TypeError("typing 必须提供 start");
  }
  if (typeof sleep !== "function") throw new TypeError("sleep 必须是函数");
  if (typeof random !== "function") throw new TypeError("random 必须是函数");
  if (verifyResource !== null && typeof verifyResource !== "function") {
    throw new TypeError("verifyResource 必须是函数或 null");
  }
  if (hydrateResource !== null && typeof hydrateResource !== "function") {
    throw new TypeError("hydrateResource 必须是函数或 null");
  }

  function conversationAllowed(event, policy) {
    const allowedUsers = Array.isArray(policy?.allowedUsers) ? policy.allowedUsers : [];
    const allowedGroups = Array.isArray(policy?.allowedGroups) ? policy.allowedGroups : [];
    // 主动群冒泡/模板的 synthetic fact 以 bot 自身发出，没有“用户”可查；
    // 对应用户名单由场景在候选生成时按真实 actor 检查。这里仍保留群名单。
    const selfOutbound =
      event?.fact?.direction === "out" &&
      event?.fact?.metadata?.selfMessage === true;
    if (
      !selfOutbound &&
      allowedUsers.length &&
      !allowedUsers.includes(event.userId)
    ) {
      return false;
    }
    if (
      event.scope === "group" &&
      allowedGroups.length &&
      !allowedGroups.includes(event.groupId)
    ) {
      return false;
    }
    return true;
  }

  async function deliverReply(
    adapter,
    event,
    reply,
    {
      onStatus,
      beforeSend,
      afterSegmentSent,
      delayMs: delayOverride,
      segmentation = true,
      signal = null,
    } = {},
  ) {
    const notify = (status, extra = {}) => {
      try {
        onStatus?.(status, extra);
      } catch {
        // Status callbacks must not break sending.
      }
    };
    const latest = getConfig();
    const isRestrictedSupport = (config) =>
      reply?.stage3Support === "local" &&
      restrictedLocalSupportDanger(event, config);
    const restrictedSupport = () => isRestrictedSupport(latest);
    if (
      latest.policy?.paused ||
      (!conversationAllowed(event, latest.policy) && !restrictedSupport())
    ) {
      notify("suppressed");
      return { status: "suppressed", sentSegments: [] };
    }
    if (governance?.hub) {
      const decision = await governance.hub.canDeliver(event, {
        config: latest,
        gate: governance.gate ?? null,
      });
      if (
        !decision.allowed &&
        !(
          restrictedSupport() &&
          RESTRICTED_SUPPORT_LIST_REASONS.has(decision.reason)
        )
      ) {
        notify("suppressed", { reason: decision.reason ?? "governance" });
        return { status: "suppressed", sentSegments: [] };
      }
    }
    if (reply?.turn?.stale) {
      notify("suppressed", { reason: "stale_input" });
      return { status: "suppressed", sentSegments: [] };
    }
    let planAccess = reply?.turn?.access ?? null;
    let inputVersion = 0;
    let accessVersion = 0;
    if (readGate) {
      if (!planAccess) {
        planAccess = await readGate.access({ event, purpose: "chat" });
      }
      if (!planAccess) {
        notify("suppressed", { reason: "read_denied" });
        return { status: "suppressed", sentSegments: [] };
      }
      inputVersion = reply?.turn?.sourceSnapshot
        ? readGate.inputVersionForSnapshot(reply.turn.sourceSnapshot)
        : await readGate.inputVersionForEventIds(eventSourceIds(event));
      accessVersion = planAccess.permissionVersion ?? 0;
    }
    const capabilities = deliveryCapabilities(event?.channel);
    const hasExpressionPlan = Boolean(
      reply?.expressionPlan && typeof reply.expressionPlan === "object",
    );
    const hasMediaReply =
      (reply?.faces?.length ?? 0) > 0 ||
      (reply?.images?.length ?? 0) > 0 ||
      (reply?.media?.length ?? 0) > 0 ||
      reply?.stickerOnly === true;
    const segmentSettings = latest.replyPacing ?? {};
    // 纯文本旧回复保留既有分段语义；带表情/图片的旧回复改走兼容计划，
    // 让每个媒体单元在账本中有独立 kind 与发送前核验。
    let planned = null;
    if (!hasExpressionPlan && !hasMediaReply) {
      planned =
        segmentation && latest.replyDelay?.enabled !== false
          ? legacyPlanReplySegments(reply, { event, settings: segmentSettings })
          : [{ index: 0, total: 1, text: String(reply?.text ?? "") }];
    }
    const delaySource = planned ? segmentReply(reply, planned[0]) : reply;
    const delayMs =
      Number.isFinite(delayOverride) && delayOverride >= 0
        ? delayOverride
        : calculateReplyDelay(delaySource, latest.replyDelay, { random });
    let expressionPlan = reply?.expressionPlan ?? null;
    if (!expressionPlan && hasMediaReply) {
      try {
        expressionPlan = legacyBuildCompatExpressionPlan({
          reply,
          event,
          access: planAccess,
          sourceSnapshot: reply?.turn?.sourceSnapshot ?? null,
          inputVersion,
          maxUnits: maxUnitsFor(latest),
        });
      } catch (error) {
        safeLog(logger, "warn", "compat expression plan failed", error);
        notify("suppressed", { reason: "expression_plan_invalid" });
        return { status: "suppressed", sentSegments: [] };
      }
    }
    notify("delayed", { delayMs });
    const checkAllowed = () => {
      const current = getConfig();
      if (current.policy?.paused) return false;
      if (
        !conversationAllowed(event, current.policy) &&
        !isRestrictedSupport(current)
      ) {
        return false;
      }
      if (governance?.hub) {
        const routeId = routeIdForEvent(event);
        if (routeId && governance.hub.isRouteBlocked(routeId)) return false;
      }
      return true;
    };
    const verifyAllowedForUnit = async (index, unit = null) => {
      if (!readGate) return true;
      if (!checkAllowed()) return false;
      if (unit && capabilities[unit.kind] === false) return false;
      // 人工接管可能发生在任意两个单元之间：每次真实平台调用前重查一次。
      if (typeof isTakeover === "function") {
        try {
          if ((await isTakeover(event)) === true) return false;
        } catch {
          return false;
        }
      }
      const latestAccess = await readGate.access({
        event,
        purpose: "chat",
      });
      if (!latestAccess) return false;
      if (
        planAccess &&
        (latestAccess.identityVersion !== planAccess.identityVersion ||
          latestAccess.permissionVersion !== planAccess.permissionVersion)
      ) {
        return false;
      }
      if (reply?.turn?.sourceSnapshot) {
        return await readGate.snapshotIsCurrent(reply.turn.sourceSnapshot);
      }
      return await readGate.isCurrentForEventIds(eventSourceIds(event));
    };
    let outcome;
    if (planned) {
      outcome = await deliverPlannedReply({
        queue: delivery,
        key: conversationDeliveryKey(event),
        event,
        reply,
        segments: planned,
        delayMs,
        signal,
        journal,
        routeId: journal ? routeIdForEvent(event) : null,
        sourceEventIds: journal ? eventSourceIds(event) : null,
        inputVersion,
        accessVersion,
        send: (target, segmentReplyPayload, operation = {}) =>
          sendGatewayReply({
            adapter,
            event,
            reply: segmentReplyPayload,
            identity: operation,
          }),
        isAllowed: checkAllowed,
        verifyAllowed: (index) => verifyAllowedForUnit(index, null),
        pauseBetween: (segmentIndex) =>
          sleep(
            calculateReplyDelay(
              segmentReply(reply, planned[segmentIndex]),
              latest.replyDelay,
              { random },
            ),
            signal,
          ),
        beforeFirstSend: async () => {
          if (beforeSend) await beforeSend();
          // 生成时捕获的 stage3 scope 在真正发送前再复检一次 debug/来源/权限；
          // 抛错让 delivery 放弃发送，绝不把已过期草稿发出去。
          if (typeof engine?.beforeDelivery === "function") {
            await engine.beforeDelivery(reply);
          }
        },
        afterSegmentSent,
        onStatus: notify,
      });
    } else {
      const delayForUnit = (unit) =>
        unit.kind === "text"
          ? calculateReplyDelay(
              { ...reply, text: String(unit.payload?.text ?? "") },
              latest.replyDelay,
              { random },
            )
          : 0;
      outcome = await deliverExpressionPlan({
        queue: delivery,
        key: conversationDeliveryKey(event),
        event,
        reply,
        plan: expressionPlan,
        capabilities,
        delayMs,
        signal,
        journal,
        routeId: journal ? routeIdForEvent(event) : null,
        sourceEventIds: journal ? eventSourceIds(event) : null,
        inputVersion,
        accessVersion,
        send: (target, unitReply, operation = {}) =>
          sendGatewayReply({
            adapter,
            event,
            reply: unitReply,
            identity: operation,
          }),
        isAllowed: checkAllowed,
        verifyAllowed: (index, unit) => verifyAllowedForUnit(index, unit),
        pauseBetween: (index, unit) => sleep(delayForUnit(unit), signal),
        beforeFirstSend: async () => {
          if (beforeSend) await beforeSend();
          if (typeof engine?.beforeDelivery === "function") {
            await engine.beforeDelivery(reply);
          }
        },
        afterUnitSent: afterSegmentSent
          ? async (unit, info) => {
              await afterSegmentSent(
                {
                  index: unit.index,
                  total: unit.total,
                  text: info.assistantText ?? "",
                },
                info,
              );
            }
          : null,
        onStatus: notify,
        verifyResource: verifyResource
          ? (unit) => verifyResource(unit, planAccess)
          : null,
        hydrateResource: hydrateResource
          ? (unit) => hydrateResource(unit, planAccess)
          : null,
      });
    }
    if ((outcome?.sentSegments?.length ?? 0) > 0) {
      try {
        if (reply?.chatEnded) {
          await activity.clear(event);
        } else {
          const current = getConfig();
          await activity.noteBot(event, {
            idleMinutes: current.chatExit?.idleMinutes ?? 10,
          });
        }
      } catch (error) {
        safeLog(logger, "warn", "chat activity update failed", error);
      }
    }
    return outcome;
  }

  /**
   * 发送由 trusted host 预先构建的表达式计划（FollowUp 等非主回复消费者）。
   * 依赖来源/权限/接管门与主回复一致，但不重新生成正文、不伪造 user 轮次。
   */
  async function deliverPreparedPlan(adapter, event, reply, options = {}) {
    const {
      plan,
      onStatus,
      beforeSend,
      signal = null,
      access = null,
      sourceEventIds: sourceIds = null,
      inputVersion = 0,
      accessVersion = 0,
      delayMs: delayOverride,
    } = options;
    if (!plan || typeof plan !== "object") {
      throw new TypeError("deliverPreparedPlan 需要可信表达式计划");
    }
    const notify = (status, extra = {}) => {
      try {
        onStatus?.(status, extra);
      } catch {
        // Status callbacks must not break sending.
      }
    };
    const suppressed = (reason) => {
      notify("suppressed", { reason });
      return { status: "suppressed", sentSegments: [], sentUnits: [] };
    };
    const latest = getConfig();
    if (
      latest?.policy?.paused === true ||
      !conversationAllowed(event, latest?.policy ?? {})
    ) {
      return suppressed("suppressed");
    }
    if (governance?.hub) {
      let allowed = null;
      try {
        allowed = await governance.hub.canDeliver(event, {
          config: latest,
          gate: governance.gate ?? null,
        });
      } catch {
        allowed = null;
      }
      if (!allowed?.allowed) {
        return suppressed(allowed?.reason ?? "policy");
      }
    }
    if (reply?.turn?.stale === true) {
      return suppressed("stale_input");
    }
    const routeId = routeIdForEvent(event);
    const resolvedSources = Array.isArray(sourceIds)
      ? sourceIds
      : eventSourceIds(event);
    const capabilities = deliveryCapabilities(event.channel);
    const checkAllowed = () => {
      const config = getConfig();
      if (config?.policy?.paused === true) return false;
      if (!conversationAllowed(event, config?.policy ?? {})) return false;
      if (routeId && governance?.hub?.isRouteBlocked?.(routeId) === true) {
        return false;
      }
      return true;
    };
    const verifyAllowed = async (index, unit) => {
      if (!checkAllowed()) return false;
      if (unit && capabilities?.[unit.kind] === false) return false;
      if (typeof isTakeover === "function") {
        try {
          if ((await isTakeover(event)) === true) return false;
        } catch {
          return false;
        }
      }
      if (readGate) {
        let current = null;
        try {
          current = await readGate.access({ event, purpose: "chat" });
        } catch {
          return false;
        }
        if (!current) return false;
        if (access) {
          if (
            Number(current.identityVersion ?? 0) !==
              Number(access.identityVersion ?? 0) ||
            Number(current.permissionVersion ?? 0) !==
              Number(access.permissionVersion ?? 0)
          ) {
            return false;
          }
        }
        if (typeof readGate.isCurrentForEventIds === "function") {
          try {
            if (!(await readGate.isCurrentForEventIds(resolvedSources))) {
              return false;
            }
          } catch {
            return false;
          }
        }
      }
      return true;
    };
    const delayForUnit = (unit) => {
      if (unit?.kind !== "text") return 0;
      return calculateReplyDelay(
        { ...reply, text: String(unit.payload?.text ?? "") },
        latest.replyDelay,
        { random },
      );
    };
    const delayMs =
      Number.isFinite(delayOverride) && delayOverride >= 0
        ? delayOverride
        : delayForUnit(plan.units?.[0]);
    notify("delayed", { delayMs });
    return deliverExpressionPlan({
      queue: delivery,
      key: conversationDeliveryKey(event),
      event,
      reply: reply ?? {},
      plan,
      capabilities,
      delayMs,
      signal,
      send: (target, unitReply, operation = {}) =>
        sendGatewayReply({
          adapter,
          event,
          reply: unitReply,
          identity: operation,
        }),
      isAllowed: checkAllowed,
      verifyAllowed,
      pauseBetween: async (index, unit) => {
        const wait = delayForUnit(unit);
        if (wait > 0) await sleep(wait, signal);
      },
      beforeFirstSend: async () => {
        if (beforeSend) await beforeSend();
        if (typeof engine.beforeDelivery === "function") {
          await engine.beforeDelivery(reply);
        }
      },
      onStatus: notify,
      verifyResource: verifyResource
        ? (unit) => verifyResource(unit, access ?? null)
        : null,
      hydrateResource: hydrateResource
        ? (unit) => hydrateResource(unit, access ?? null)
        : null,
      journal,
      routeId,
      sourceEventIds: resolvedSources,
      inputVersion,
      accessVersion,
    });
  }

  const corrections = createCorrectionCoordinator({
    journal,
    logger,
    readGate,
    governance,
    deliver: ({ adapter, event, reply, plan, access, sourceEventIds, inputVersion, accessVersion, signal }) =>
      deliverPreparedPlan(adapter, event, reply, {
        plan,
        access,
        sourceEventIds,
        inputVersion,
        accessVersion,
        signal,
        delayMs: 0,
      }),
    appendCorrected: (reply, delivered) =>
      appendDeliveredCorrection(engine, reply, delivered),
  });

  async function processEventInner(
    adapter,
    event,
    {
      signal = null,
      deferCommit = false,
      onBeforeSend = null,
      onStatus = null,
      getSupplements = null,
      markSupplementsCommitted = null,
    } = {},
  ) {
    if (signal?.aborted) throw new BatchCancelledError();
    const latest = getConfig();
    const fact = event?.fact ?? null;
    // 统一发送边界信任上游 fact：自身回声/bot 发送者即使带采集例外，也绝不
    // 进入 Engine 或本地支持发送。真实入口的 interaction 门之外再兜一层。
    if (fact?.route && (isSelfFact(fact) || isBotSender(latest, fact, fact.senderId))) {
      return { status: "suppressed" };
    }
    const stopTyping = typing.start(event);
    try {
      const restrictedSupport = restrictedLocalSupportDanger(event, latest);
      if (latest.policy?.paused) {
        return { status: "suppressed" };
      }
      if (
        !conversationAllowed(event, latest.policy) &&
        !restrictedSupport
      ) {
        return { status: "suppressed" };
      }
      if (governance?.hub) {
        const decision = await governance.hub.canDeliver(event, {
          config: latest,
          gate: governance.gate ?? null,
        });
        if (
          !decision.allowed &&
          !(
            restrictedSupport &&
            RESTRICTED_SUPPORT_LIST_REASONS.has(decision.reason)
          )
        ) {
          return { status: "suppressed" };
        }
      }
      if (signal?.aborted) throw new BatchCancelledError();

      const reply = await engine.handle(event, { signal, deferCommit });
      if (signal?.aborted) throw new BatchCancelledError();
      let supplementsCommitted = false;
      const supplementTexts = () =>
        supplementsCommitted
          ? []
          : (getSupplements?.() ?? []).map((supplement) => {
              const text = eventHistoryText(supplement);
              const sourceEventIds = (supplement?.sourceEventIds ?? []).filter(
                (id) => typeof id === "string" && id,
              );
              // 生产路径保留每个补充事件的账本引用；旧测试夹具没有引用时
              // 仍以字符串形式传递，避免伪造来源。
              return sourceEventIds.length
                ? { text, sourceEventIds }
                : text;
            });
      const commitDelivered = async ({
        assistantText = null,
        assistantUnitId = null,
        userTexts = [],
        final = false,
      } = {}) => {
        if (typeof engine.commitDeliveredTurn === "function") {
          await engine.commitDeliveredTurn(reply, {
            assistantText,
            ...(assistantUnitId ? { assistantUnitId } : {}),
            userTexts,
            final,
          });
          return true;
        }
        if (
          final &&
          userTexts.length === 0 &&
          assistantText === (reply?.turn?.assistantText ?? null)
        ) {
          return engine.commitTurn(reply, { assistantUnitId });
        }
        throw new Error("Engine 未提供分段历史提交接口");
      };
      const commitFirst = async (assistantText, final, assistantUnitId = null) => {
        const userTexts = supplementTexts();
        supplementsCommitted = true;
        await commitDelivered({ assistantText, assistantUnitId, userTexts, final });
        if (userTexts.length) markSupplementsCommitted?.();
      };
      if (reply?.duplicate || reply?.suppressed) {
        if (deferCommit) {
          if (signal?.aborted) throw new BatchCancelledError();
          onBeforeSend?.();
          if (signal?.aborted) throw new BatchCancelledError();
          try {
            await commitFirst(null, true);
          } catch (error) {
            safeLog(logger, "warn", "chat history commit failed", error);
          }
        }
        if (reply?.chatEnded) {
          try {
            await activity.clear(event);
          } catch (error) {
            safeLog(logger, "warn", "chat activity clear failed", error);
          }
        }
        return { status: "suppressed", duplicate: Boolean(reply.duplicate) };
      }

      let firstSegmentCommitted = false;
      const outcome = await deliverReply(adapter, event, reply, {
        signal,
        onStatus,
        beforeSend: onBeforeSend
          ? async () => {
              if (signal?.aborted) throw new BatchCancelledError();
              onBeforeSend();
            }
          : undefined,
        afterSegmentSent: deferCommit
          ? async (segment, { first, last, unitId }) => {
              if (first && !firstSegmentCommitted) {
                firstSegmentCommitted = true;
                await commitFirst(segment.text, last, unitId ?? null);
              } else {
                await commitDelivered({
                  assistantText: segment.text,
                  assistantUnitId: unitId ?? null,
                  userTexts: [],
                  final: last,
                });
              }
            }
          : undefined,
      });
      if (outcome?.status === "sent" && reply?.expressionPlan?.typo) {
        try {
          const correction = await corrections.handle({
            adapter,
            event,
            reply,
            outcome,
            signal,
          });
          if (correction) outcome.correction = correction;
        } catch (error) {
          safeLog(logger, "warn", "typo correction failed", error);
        }
      }
      if (
        deferCommit &&
        !firstSegmentCommitted &&
        ["failed", "partial", "suppressed", "unknown"].includes(outcome?.status)
      ) {
        if (signal?.aborted) throw new BatchCancelledError();
        if (outcome?.status === "suppressed") onBeforeSend?.();
        try {
          await commitFirst(null, true);
        } catch (error) {
          safeLog(logger, "warn", "chat history commit failed", error);
        }
      } else if (
        deferCommit &&
        firstSegmentCommitted &&
        ["failed", "partial", "suppressed", "unknown"].includes(outcome?.status)
      ) {
        try {
          await commitDelivered({
            assistantText: null,
            userTexts: [],
            final: true,
          });
        } catch (error) {
          safeLog(logger, "warn", "chat history finalize failed", error);
        }
      }
      if (reply?.chatEnded && outcome?.status === "sent") {
        try {
          await activity.clear(event);
        } catch (error) {
          safeLog(logger, "warn", "chat activity clear failed", error);
        }
      }
      return outcome;
    } catch (error) {
      if (isBatchCancelled(error) || signal?.aborted) {
        throw new BatchCancelledError();
      }
      safeLog(logger, "error", `${event.channel} message handling failed`, error);
      return { status: "failed" };
    } finally {
      stopTyping();
    }
  }

  // 主回复的真实生命周期必须包在同一个 passive 候选里：typing、生成、真实
  // 发送与事实提交都发生在 runWork 的 scope/调试上下文之内，ActionService 的
  // 全局+同 route 槽在真正结算后才释放；引擎内部 joinExisting 复用该候选。
  // 仅父会话生产装配传入 runPassive，测试夹具可省略而保持原行为。
  async function processEvent(adapter, event, options = {}) {
    if (typeof runPassive !== "function") {
      return processEventInner(adapter, event, options);
    }
    if (options?.signal?.aborted) throw new BatchCancelledError();
    try {
      return await runPassive(event, () =>
        processEventInner(adapter, event, options),
      );
    } catch (error) {
      if (isBatchCancelled(error) || options?.signal?.aborted) {
        throw new BatchCancelledError();
      }
      if (error?.skip === true) {
        return { status: "suppressed" };
      }
      safeLog(logger, "error", "stage3 passive work failed", error);
      return { status: "failed" };
    }
  }

  return {
    conversationAllowed,
    deliverReply,
    deliverPreparedPlan,
    processEvent,
    cancelCorrections: (scope) => corrections.cancelForScope(scope),
  };
}

// 兼容导出：历史测试/主动场景仍按旧名导入；普通消息不得再调用此路径。
export { createLegacyReplyFlow as createReplyFlow };

// 部分消费者在 ActionService/OneBot 就绪前就要构造。给它们一个晚绑定的
// stage3 视图：方法总是委托给最终实例，避免为了顺序把恢复门拆散。
function createLateStage3(state, logger = console) {
  const requireInstance = () => {
    if (state.instance) return state.instance;
    const error = new Error("阶段3统一工作尚未装配");
    error.code = "STAGE3_BLOCKED";
    throw error;
  };
  return {
    captureWork: (options) => requireInstance().captureWork(options),
    currentWork: () => state.instance?.currentWork() ?? null,
    runWork: (options, work) => requireInstance().runWork(options, work),
    canLearn: (origin) => requireInstance().canLearn(origin),
    cancelForDebug: (options) =>
      state.instance?.cancelForDebug(options) ??
      Promise.resolve({ cancelled: 0, aborting: 0, sessionId: null, routeIds: [] }),
    close: () =>
      state.instance?.close() ??
      Promise.resolve({ closed: true, cancelled: 0, aborted: 0 }),
    get relationships() {
      return state.instance?.relationships ?? null;
    },
    get rhythm() {
      return state.instance?.rhythm ?? null;
    },
    get activity() {
      return state.instance?.activity ?? null;
    },
    get ready() {
      return Boolean(state.instance);
    },
  };
}

// 12-Cutover：迁移预览复用 MemoryStore 的只读旧记忆迁移统计；接口缺失时
// 返回 null，让 CutoverService 保持 MIGRATION_PREVIEW_UNAVAILABLE，不伪造结果。
export function createMigrationPreviewProvider(memoryService) {
  const store = memoryService?.store;
  if (typeof store?.previewLegacyMigration !== "function") return null;
  return (input = {}) => store.previewLegacyMigration(input);
}

async function main() {
  const logger = console;
  const clothoStateRoot = process.env.CLOTHO_STATE_ROOT;
  if (clothoStateRoot !== undefined && clothoStateRoot.trim() === "") {
    throw new Error(
      "CLOTHO_STATE_ROOT 已定义但为空，拒绝启动；请提供有效路径或删除该变量",
    );
  }
  const legacyStateRoot = process.env.ALICE_STATE_ROOT;
  const stateRootValue = clothoStateRoot !== undefined ? clothoStateRoot : legacyStateRoot;
  const stateRoot = stateRootValue ? path.resolve(stateRootValue) : ROOT;
  const gate = await loadRuntimeGate(stateRoot);
  const controller = createConfigController(await loadConfig(stateRoot));
  const baseGetConfig = controller.getConfig;
  const getConfig = () => gate.effectiveConfig(baseGetConfig());
  const delivery = new ConversationDeliveryQueue();
  const storage = new SqliteStorage(stateRoot);
  const store = new Store(stateRoot, { storage });
  await store.init();
  // 阶段8三线备份：manager 必须在存储可用后创建，并先于 Store/SQLite 关闭。
  // 并行开发期 T01 模块可能尚未落地；只有模块不存在时降级（显式 503），
  // 其余初始化错误照常抛出，不能把备份故障伪装成可用。
  let backupManager = null;
  try {
    const { createBackupManager } = await import("./storage/backup-manager.js");
    backupManager = createBackupManager({
      storage,
      root: ROOT,
      stateRoot,
      getConfig,
      logger,
    });
    await backupManager.start();
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND") throw error;
    safeLog(logger, "error", "备份 manager 模块尚未落地，/api/backups 暂不可用", error);
  }
  // 增量学习仓库复用主 SQLite；legacy JSON 仅在恢复治理完成后一次性导入。
  const learning = new LearningRepository(storage);
  const canImportLegacy = gate.restoreState().governanceComplete === true;
  const journal = new DeliveryRepository(storage);
  const recovery = await journal.recover();
  await journal.flushAudit();

  // debug 会话在本进程内只存在内存；budgeted 包装通过 facade 读取当前
  // controller，避免初始化顺序把早期调用变成“免费”。
  const debugState = { current: null };
  const budget = new BudgetService(storage, {
    getPolicy: () => {
      const context = currentRuntimeContext();
      const config =
        debugState.current && context?.route
          ? debugState.current.effectiveConfig(getConfig(), context.route)
          : getConfig();
      const policy = config?.budget ?? {};
      return {
        currency: policy.currency ?? null,
        dailyLimitMicros: policy.dailyLimitMicros ?? null,
        supportReserveMicros: policy.supportReserveMicros ?? 0,
        maxRequestsPerDay: policy.maxRequestsPerDay ?? null,
        maxTokensPerDay: policy.maxTokensPerDay ?? null,
      };
    },
  });
  await budget.recover();
  const budgetDebugFacade = {
    isCurrent: (token) => debugState.current?.isCurrent(token) === true,
    ignoreCostFor: (sessionId) =>
      debugState.current?.ignoreCostFor(sessionId) === true,
    effectiveConfig: (config, route) =>
      debugState.current?.effectiveConfig(config, route) ?? config,
  };
  // 四类现有 provider 的能力门面：只统一取消/超时/usage/错误语义，
  // 预算仍由下面的 budgeted 包装在原调用边界记一次。
  const webSearchClient = new WebSearchClient({ getConfig, logger });
  const capabilityHost = createCapabilityHost({
    chat: aiChat,
    search: (options) => webSearchClient.search(options),
    fetch: (options) => webSearchClient.fetch(options),
    weather: fetchNanjingWeather,
  });
  const budgetedChat = createBudgetedChat({
    chat: capabilityHost.chat,
    budget,
    getConfig,
    debug: budgetDebugFacade,
  });

  const identity = new IdentityService(storage);
  // 07-Persona 运行时：账号绑定 → 冻结包快照，供 Engine 与主动场景只读解析。
  // 兼容开关来自显式配置 persona.runtimeMode（默认 legacy-global 保留旧行为）。
  const personaAccountService = new AccountService(storage);
  const personaService = new PersonaService(storage);
  const personaSnapshotService = new PersonaSnapshotService(storage);
  const personaPublishService = new PersonaPublishService(storage, {
    personaService,
    snapshotService: personaSnapshotService,
  });
  const personaDraftService = new PersonaDraftService(storage);
  const personaRuntime = new PersonaRuntime({
    accountService: personaAccountService,
    personaService,
    snapshotService: personaSnapshotService,
    getConfig,
    warn: (message) => safeLog(logger, "warn", message),
    storage,
  });
  const resolveScenarioPersona = async (context = null) => {
    const result = await personaRuntime.resolve({
      accountId: null,
      routeId:
        typeof context?.routeId === "string" && context.routeId
          ? context.routeId
          : null,
      purpose:
        typeof context?.purpose === "string" && context.purpose
          ? context.purpose
          : "chat",
      pinned: context?.pinned ?? null,
    });
    if (!result?.ok) {
      safeLog(
        logger,
        "warn",
        `场景人格解析失败：${result?.message ?? result?.code ?? "unknown"}`,
      );
      return null;
    }
    const resolved = result.value;
    const snapshot = resolved.snapshot;
    // 场景候选/门需要在执行前钉住并复核人格版本；保留原 snapshot 字段，
    // 同时暴露解析结果的版本与来源，避免再解析第二套人格事实。
    return {
      ...snapshot,
      personaId: resolved.personaId ?? snapshot?.personaId ?? null,
      bindingRev: resolved.bindingRev ?? null,
      packageRev: resolved.packageRev ?? snapshot?.packageRev ?? null,
      bindingActive: resolved.bindingActive === true,
      personaSource: resolved.personaSource ?? null,
    };
  };
  const sources = new SourceService(storage);
  const sourcesInit = await sources.init();
  if (!sourcesInit.ok) {
    throw new Error(`治理日志不可用：${sourcesInit.message ?? sourcesInit.code}`);
  }
  // 资源唯一权威：SQLite 元数据 + 受控文件；来源复核复用 SourceService
  // 的真实当前版本，不另建第二套 access/source 事实。
  const resources = new ResourceRepository({
    storage,
    root: stateRoot,
    sourceRecords: (keys) => sources.sourceRecords(keys),
    logger,
  });
  await resources.init();
  try {
    const cleaned = await resources.cleanup();
    if (cleaned?.temporary?.removed || cleaned?.expired?.cleaned) {
      safeLog(
        logger,
        "info",
        `资源清理：临时 ${cleaned.temporary.removed}，过期 ${cleaned.expired.cleaned}`,
      );
    }
  } catch (error) {
    safeLog(logger, "warn", `资源启动清理失败：${error?.message ?? error}`);
  }
  // 输入媒体只保存有界派生文本与任务状态；二进制仍只在资源仓库。
  const inputMediaStore = new InputMediaStore(storage);
  const inputMedia = createInputMediaService({
    resources,
    sources,
    store: inputMediaStore,
    budget,
    logger,
  });
  // 生成媒体：默认关闭；任务/尝试/usage 持久化，资源仍只进 ResourceRepository。
  const mediaGenerationStore = new MediaGenerationStore(storage);
  const generation = createMediaGenerationService({
    resources,
    sources,
    store: mediaGenerationStore,
    budget,
    logger,
  });
  try {
    const recovered = await generation.recover();
    if (recovered?.tasks > 0 || recovered?.attempts > 0) {
      safeLog(
        logger,
        "info",
        `生成媒体恢复：任务 ${recovered.tasks}，尝试 ${recovered.attempts}`,
      );
    }
  } catch (error) {
    safeLog(logger, "warn", `生成媒体恢复失败：${error?.message ?? error}`);
  }
  const lists = new ListService(storage);
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    delivery: journal,
    logger,
  });
  const readGate = new ReadGate({ hub, storage, logger });
  // 03 统一读写门面：旧 Manager/Store/Understanding 只作兼容适配，不再另持权威。
  const memoryService = createMemoryService({
    storage,
    store,
    sources,
    readGate,
    logger,
  });
  // Clotho v2 恢复/切换入口：只有备份 manager 可用时装配，HTTP 恢复默认关闭；
  // flag 从当前生效配置读取，缺省/非 true 均按关闭处理，避免旧配置被意外开启。
  // 迁移预览直接复用 MemoryStore 的只读统计；接口缺失时保持
  // MIGRATION_PREVIEW_UNAVAILABLE，不伪造预览结果。
  const migrationPreview = createMigrationPreviewProvider(memoryService);
  let cutoverService = null;
  if (backupManager) {
    try {
      cutoverService = new CutoverService({
        root: stateRoot,
        backupManager,
        providers: {
          get httpRestoreEnabled() {
            return getConfig()?.backup?.httpRestoreEnabled === true;
          },
          ...(migrationPreview ? { previewMigration: migrationPreview } : {}),
        },
      });
    } catch (error) {
      cutoverService = null;
      safeLog(logger, "error", "CutoverService 构造失败，/api/cutover 暂不可用", error);
    }
  } else {
    safeLog(logger, "error", "备份 manager 不可用，/api/cutover 暂不可用");
  }
  const profileService = new ProfileService(storage, {
    sources,
    learning,
    logger,
  });
  await profileService.init();
  // typed 更正的真实接收入口：采集/来源登记后、进入 batcher 与旧 provider 槽之前，
  // 只做本地受限修订；缺 access 时不落修订。
  const noteInputMediaInbound = createInputMediaInboundHook({
    inputMedia,
    readGate,
    getConfig,
  });
  const perception = new Perception({ logger });
  // stage3 的三份持久服务必须先于派生状态与投影 hook 构造：hook 在 hub.init()
  // 重放删除/撤权投影时就要能失效关系与活动派生。
  const stage3State = { instance: null };
  const stage3 = createLateStage3(stage3State, logger);
  const stage3Activity = new ActivityService(storage);
  const stage3ActivityRecovery = await stage3Activity.recover();
  if (!stage3ActivityRecovery.ok) {
    throw new Error(
      `活动状态恢复失败：${stage3ActivityRecovery.message ?? stage3ActivityRecovery.code}`,
    );
  }
  const relationships = new RelationshipService(storage, { getPolicy: () => ({}) });
  const rhythm = new RhythmService(storage);
  const activityRef = { current: stage3Activity };
  let engine = null;
  let memory = null;
  let stickerLibrary = null;
  let qzonePublisher = null;
  const pendingStickerCleanup = new Set();
  const pendingQzoneCleanup = new Set();
  // 派生状态必须先于 hook/恢复构造：恢复投影也要走同一条真实清理链。
  const conversationState = new ConversationState({
    root: stateRoot,
    logger,
    sources,
    stage3,
    learning,
    canImport: canImportLegacy,
  });
  await conversationState.init();
  // 10-Extensions：向量默认关闭；只有显式启用且配置/派生库就绪时才装配运行时。
  // 不自动启动索引或重建，任何失败只降级为关键词召回。
  const vectorRuntime = await createRecallVectorRuntime({
    config: getConfig(),
    memory: memoryService,
    stateRoot,
    budget,
    logger,
  });
  const recallService = new RecallService({
    memoryService,
    gate: readGate,
    config: getConfig,
    platformHistory: null,
    now: () => Date.now(),
    ...(vectorRuntime.available
      ? {
          vectorService: vectorRuntime.service,
          factsProvider: createMemoryRecallFacts({ memory: memoryService }),
        }
      : {}),
  });
  const contextBuilder = new ContextBuilder({
    memoryService,
    profileService,
    recallService,
    store,
    gate: readGate,
    conversationState,
    getConfig,
    logger,
    now: () => Date.now(),
  });
  const userUnderstanding = new UserUnderstanding({
    root: stateRoot,
    getConfig,
    chat: budgetedChat,
    logger,
    sources,
    stage3,
    learning,
    canImport: canImportLegacy,
    profileService,
  });
  await userUnderstanding.init();
  const memoryCompat = createMemoryCompat({ memoryService, profileService });
  const profileCompat = createProfileCompat({ profileService, userUnderstanding });
  const backgroundObserver = new BackgroundObserver({ logger });
  const backgroundRunner = new BackgroundJobRunner({
    repository: learning,
    getConfig,
    logger,
  });
  const backgroundApply = new ApplyService({ repository: learning, logger });
  // 旁听/主动学习目前没有已定义的生产权威适配器：ApplyService 在 active 下会
  // 以 adapter_missing 安全跳过，绝不绕过权威直接写表。
  const backgroundAdapterFor = () => null;
  const passiveLegacyAllowed = (config) => {
    const memoryConfig = config?.memory ?? {};
    return (
      memoryConfig.enabled !== false &&
      memoryConfig.autoExtract === true &&
      memoryConfig.listen?.enabled === true
    );
  };
  const passiveApplyMode = (config = getConfig()) => {
    const mode = resolveJobMode("passive_extract", config, {
      legacyAllowed: passiveLegacyAllowed(config),
    });
    return mode === "shadow" || mode === "active" ? mode : "off";
  };
  const backgroundAttention = new AttentionService({
    repository: learning,
    budget,
    getConfig,
    logger,
    readGate,
    sources,
    generate: async ({ system, prompt }) => {
      const config = getConfig();
      try {
        const reply = await capabilityHost.chat({
          config: { ...config.ai, temperature: 0.2 },
          messages: [
            { role: "system", content: system },
            { role: "user", content: prompt },
          ],
          thinking: "disabled",
        });
        return {
          text: typeof reply?.content === "string" ? reply.content : "",
          meta: { usage: reply?.usage ?? null },
        };
      } catch (error) {
        const code = typeof error?.code === "string" ? error.code : null;
        if (
          error?.definitelyNotSent === true ||
          code === "NO_API_KEY" ||
          code === "NO_FETCH" ||
          code === "INVALID_INPUT"
        ) {
          return {
            ok: false,
            code,
            message: String(error?.message ?? error).slice(0, 300),
            definitelyNotSent: true,
          };
        }
        throw error;
      }
    },
    authorize: async (stage) => {
      const config = getConfig();
      if (!passiveLegacyAllowed(config)) return false;
      if (stage !== "before_request" && stage !== "apply") return false;
      return passiveApplyMode(config) !== "off";
    },
    deferProcessing: true,
    onQueued: () => backgroundRunner.kick("passive_extract"),
    applyService: backgroundApply,
    candidateBuilder: (proposal, context) =>
      candidateFromConfirmedProposal({
        proposal,
        jobKey: context.job?.jobKey,
        jobType: "passive_extract",
        scopeKey: context.slice?.scopeKey,
        authority: "memory",
        opId: context.opId,
        epoch: context.epoch ?? 0,
        expectedVersion:
          context.expectedVersion ?? proposal.expectedRev ?? null,
        sourceSnapshot:
          context.inputs?.find((input) => input?.payload?.sourceSnapshot)?.payload
            ?.sourceSnapshot ?? null,
        visibility: "private",
        mode: context.mode,
      }),
    adapterFor: backgroundAdapterFor,
    resolveApplyMode: () => passiveApplyMode(),
  });
  backgroundObserver.subscribe("profile_material", async ({ event, messages, options }) => {
    await profileCompat.recordTurn({
      event,
      messages,
      access: options?.access ?? null,
      sourceSnapshot: options?.sourceSnapshot ?? null,
      verifySnapshot: options?.verifySnapshot ?? null,
    });
  });
  // 投影 hook 必须先于待恢复操作/ready 安装：删除清原文与派生，撤权/撤回
  // 只使旧派生失效；感知已见痕迹不在这里清（TTL/重启清理）。
  hub.registerProjectionHook(
    "runtime-reads",
    async ({
      operation = null,
      affectedRouteIds = [],
      affectedSourceKeys = [],
      affectedArtifactIds = [],
    }) => {
      try {
        engine?.invalidateRouteCaches?.(affectedRouteIds);
        await conversationState.invalidateDerived({
          artifactIds: affectedArtifactIds,
          sourceKeys: affectedSourceKeys,
          routeIds: affectedRouteIds,
        });
        await userUnderstanding.invalidateDerived({
          artifactIds: affectedArtifactIds,
          sourceKeys: affectedSourceKeys,
          routeIds: affectedRouteIds,
        });
        inputMediaStore.markStale({
          artifactIds: affectedArtifactIds,
          sourceKeys: affectedSourceKeys,
          routeIds: affectedRouteIds,
        });
        await memory?.invalidateDerived?.({
          sourceKeys: affectedSourceKeys,
        });
        await memoryService.invalidateDerived({
          sourceKeys: affectedSourceKeys,
          routeIds: affectedRouteIds,
          artifactIds: affectedArtifactIds,
        });
        const relationshipInvalidated = await relationships.invalidateSourceKeys(
          affectedSourceKeys,
        );
        if (!relationshipInvalidated?.ok) {
          throw new Error(
            `关系来源失效投影失败：${relationshipInvalidated?.code ?? "unknown"}`,
          );
        }
        const activityInvalidated = await stage3Activity.invalidateSourceKeys(
          affectedSourceKeys,
        );
        if (!activityInvalidated?.ok) {
          throw new Error(
            `活动来源失效投影失败：${activityInvalidated?.code ?? "unknown"}`,
          );
        }
        if (operation?.kind === "delete") {
          await cleanupDeletedSources({
            storage,
            affectedSourceKeys,
            logger,
          });
          const deleteKeys = (Array.isArray(affectedSourceKeys) ? affectedSourceKeys : [])
            .map((key) => String(key ?? "").trim())
            .filter(Boolean);
          // 两个对象域各清各的：新资源库只删自己受控目录里的媒体，
          // 旧 StickerLibrary 仍按原 index.json/旧文件路径清理表情原文件。
          await resources.deleteBySourceKeys(deleteKeys);
          if (stickerLibrary) {
            await stickerLibrary.removeBySourceKeys(deleteKeys);
          } else {
            for (const key of deleteKeys) pendingStickerCleanup.add(key);
          }
          if (qzonePublisher) {
            const redacted = await qzonePublisher.redactDraftsBySourceKeys(deleteKeys);
            if (!redacted?.ok) {
              throw new Error(`空间草稿删除投影失败：${redacted?.error ?? "unknown"}`);
            }
          } else {
            for (const key of deleteKeys) pendingQzoneCleanup.add(key);
          }
        }
        return { ok: true };
      } catch (error) {
        return {
          ok: false,
          code: "READ_PROJECTION_FAILED",
          message: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );
  const hubInit = await hub.init();
  if (!hubInit.ok) {
    throw new Error(`治理投影恢复失败：${hubInit.message ?? hubInit.code}`);
  }
  if ((hubInit.value.pending?.length ?? 0) > 0) {
    safeLog(
      logger,
      "warn",
      `治理投影仍有 ${hubInit.value.pending.length} 条待重试；受影响 route 已阻断`,
    );
  }
  const initialConfig = baseGetConfig();
  const legacyImport = await hub.importLegacy({
    identityLinks: initialConfig.identityLinks ?? {},
    policy: initialConfig.policy ?? {},
    access: initialConfig.access ?? {},
  });
  if (!legacyImport.ok) {
    throw new Error(`旧身份/名单导入失败：${legacyImport.message ?? legacyImport.code}`);
  }
  if (
    (legacyImport.value.identity.restricted?.length ?? 0) > 0 ||
    (legacyImport.value.lists.restricted?.length ?? 0) > 0
  ) {
    safeLog(logger, "warn", "旧身份/名单导入存在受限条目，未扩大权限");
  }
  await hub.refreshBlockedRoutes();
  // 旧 JSON 画像的 ownerKey 是哈希，只对 identityLinks 能明确映射的主体做 known
  // 接续；其余跳过，绝不从哈希猜 userId。迁移幂等且不改分数、不重开印象。
  try {
    const subjects = {};
    for (const key of Object.keys(initialConfig.identityLinks ?? {})) {
      const splitAt = key.indexOf(":");
      if (splitAt <= 0 || splitAt >= key.length - 1) continue;
      const channel = key.slice(0, splitAt);
      const userId = key.slice(splitAt + 1);
      const subject = relationshipSubject({ channel, userId }, initialConfig);
      if (!subject?.id) continue;
      subjects[personStateKey({ channel, userId }, initialConfig)] = subject;
    }
    const migrated = await conversationState.migrateKnownContacts({
      relationships,
      subjects,
    });
    safeLog(
      logger,
      "info",
      `known relationships migrated: checked=${migrated.checked} known=${migrated.known} skipped=${migrated.skipped} errors=${migrated.errors}`,
    );
  } catch (error) {
    safeLog(logger, "warn", "known relationship migration failed", error);
  }
  hub.registerRouteCancel(({ routeIds }) => {
    for (const routeId of routeIds) delivery.cancel(routeId);
  });

  // 恢复门之前的最后一步：动作候选与预算遗留必须已经收敛，debug 只存在
  // 内存中。顺序不能放到 setReady 之后，否则启动窗口内可能重放旧执行。
  // ActionService 的 takeover 校验必须看到同一份 hub 活动状态；旧
  // ChatActivityTracker 只负责空闲终止/回访，不暴露 get()。
  let actions = null;
  // 晚安在 debug 回调里也要能撤销 pending；先声明，构造在场景装配处。
  let goodnight = null;
  const debugSessions = new DebugController({
    onInvalidate: async ({ sessionId, scope, reason }) => {
      const routeIds = new Set();
      // 先结束统一工作的等待方（业务 promise），再撤动作候选/投递草稿。
      try {
        const stage3Result = await stage3.cancelForDebug({ sessionId, scope, reason });
        for (const routeId of stage3Result?.routeIds ?? []) routeIds.add(routeId);
      } catch (error) {
        safeLog(logger, "warn", "stage3 debug cancel failed", error);
      }
      if (actions) {
        const result = await actions.cancelForDebug({ sessionId, scope, reason });
        if (result.ok) {
          for (const routeId of result.value.routeIds ?? []) routeIds.add(routeId);
        }
      }
      const pending = await journal.cancelPendingForScope(scope);
      if (pending.ok) {
        for (const routeId of pending.value.routeIds ?? []) routeIds.add(routeId);
      }
      for (const routeId of routeIds) delivery.cancel(routeId);
      if (scope?.type === "global") {
        for (const key of delivery._cancellations?.keys?.() ?? []) delivery.cancel(key);
      }
      replyFlow?.cancelCorrections?.(scope);
      try {
        if (scope?.type === "global") {
          await followUp.cancelAll(`debug_${reason ?? "invalidated"}`);
          if (goodnight) {
            await goodnight.cancelAll(`debug_${reason ?? "invalidated"}`);
          }
        } else {
          for (const routeId of routeIds) {
            await followUp.cancelForRoute(
              routeId,
              `debug_${reason ?? "invalidated"}`,
            );
            if (goodnight) {
              await goodnight.cancelForRoute(
                routeId,
                `debug_${reason ?? "invalidated"}`,
              );
            }
          }
        }
      } catch (error) {
        safeLog(logger, "warn", "follow-up debug cancel failed", error);
      }
    },
  });
  debugState.current = debugSessions;
  actions = new ActionService({
    storage,
    getConfig,
    debug: debugSessions,
    logger,
    verifySources: async ({ sourceKeys }) => {
      const result = await sources.sourceRecords(sourceKeys);
      if (!result?.ok) {
        return { ok: false, code: "SOURCE_INVALID", message: "来源查询失败" };
      }
      const active = new Set(
        (Array.isArray(result.value?.sources) ? result.value.sources : [])
          .filter((row) => row?.status === "active")
          .map((row) => row.key),
      );
      const missing = sourceKeys.filter((key) => !active.has(key));
      if (missing.length > 0) {
        return {
          ok: false,
          code: "SOURCE_INVALID",
          message: `来源已删除或撤权：${missing[0]}`,
        };
      }
      return { ok: true };
    },
    verifyAccess: async ({ routeId }) => {
      const config = getConfig();
      if (config?.policy?.paused === true) {
        return { allowed: false, code: "ACCESS_DENIED", message: "全局已暂停" };
      }
      if (hub.isRouteBlocked(routeId)) {
        return { allowed: false, code: "ACCESS_DENIED", message: "route 已阻断" };
      }
      return { allowed: true };
    },
    verifyTakeover: async ({ routeId }) => {
      const tracker = activityRef.current;
      if (!tracker) return { allowed: false, code: "TAKEOVER_UNKNOWN" };
      const state = await tracker.get(routeId);
      if (!state?.ok) return { allowed: false, code: "TAKEOVER_UNKNOWN" };
      if (state.value?.mode === "takeover") {
        return {
          allowed: false,
          code: "TAKEOVER_ACTIVE",
          message: "该 route 已被人工接管",
        };
      }
      return { allowed: true };
    },
  });
  const actionsRecovery = await actions.recover();
  if (!actionsRecovery.ok) {
    throw new Error(`动作候选恢复失败：${actionsRecovery.message ?? actionsRecovery.code}`);
  }
  gate.setReady(true);
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: (event) => {
      const route = event?.route ?? event?.fact?.route;
      if (route?.platform === "local") return true;
      // 可核验 external_self 只登记平台事件信封（正文为空、无用户文本），
      // 用于来源追溯；程序自身回声不登记，避免重复 assistant 事实。
      if (
        (event?.kind === "message_sent" || event?.kind === "message") &&
        event?.metadata?.selfMessage === true &&
        event?.direction === "out"
      ) {
        return true;
      }
      if (canCollectTrustedNotice(getConfig(), event)) return true;
      return canCollectEvent(getConfig(), event);
    },
  });
  const router = new IngressRouteDispatcher({
    onError: (error, context) => {
      safeLog(
        logger,
        "warn",
        `ingress route handler failed: ${context?.kind ?? "unknown"}`,
        error,
      );
    },
  });
  const webSearch = createBudgetedWebSearch({
    client: capabilityHost.webSearch,
    budget,
    getConfig,
    debug: debugSessions,
  });
  const chatExit = new ChatExitManager({ root: stateRoot, logger, stage3 });
  await chatExit.init();
  const activity = new ChatActivityTracker({ root: stateRoot, logger });
  await activity.init();
  const stickers = new StickerLibrary({
    root: stateRoot,
    getConfig,
    logger,
    stage3,
    verifySources: async (keys) => {
      try {
        const result = await sources.sourceRecords(keys);
        if (!result?.ok) return { ok: false };
        const activeKeys = new Set(
          (Array.isArray(result.value?.sources) ? result.value.sources : [])
            .filter((row) => row?.status === "active")
            .map((row) => row.key),
        );
        return { ok: true, activeKeys };
      } catch {
        return { ok: false };
      }
    },
  });
  await stickers.init();
  stickerLibrary = stickers;
  if (pendingStickerCleanup.size) {
    const keys = [...pendingStickerCleanup];
    pendingStickerCleanup.clear();
    try {
      const cleaned = await stickers.removeBySourceKeys(keys);
      if (!cleaned?.ok) {
        safeLog(logger, "warn", "启动期表情资源删除投影未完成，待下次治理重试");
      }
    } catch (error) {
      safeLog(logger, "warn", `启动期表情资源删除投影失败：${error?.message ?? error}`);
    }
  }

  const sendGuard = async (event, reply, meta = {}) => {
    const current = getConfig();
    const decision = await hub.canDeliver(event, { config: current, gate });
    if (decision.allowed) return decision;
    // 发送层与入口/交付层保持同一受控例外：只有已生成的 stage3 本地支持
    // 文本、且来源仍是“已合法采集但被互动名单拒绝”的危险消息才可放行；
    // pause/restore/route/platform/身份失败等拒绝原因不放行。
    if (
      (meta?.action ?? "send") === "send" &&
      reply?.stage3Support === "local" &&
      RESTRICTED_SUPPORT_LIST_REASONS.has(decision.reason) &&
      restrictedLocalSupportDanger(event, current)
    ) {
      return { allowed: true, reason: "restricted_local_support" };
    }
    return decision;
  };
  const actionGuard = async (action, params) => {
    const current = getConfig();
    if (current.policy?.paused || !gate.isOutboundEnabled(current)) {
      return { allowed: false, reason: "outbound_disabled" };
    }
    if (action === "get_status" || action === "get_login_info") {
      return { allowed: true, reason: "connectivity" };
    }
    if (!gate.isBusinessReadEnabled()) {
      return { allowed: false, reason: "business_read_disabled" };
    }
    if (action === "send_like") {
      const userId = params?.user_id;
      if (userId === undefined || userId === null) {
        return { allowed: false, reason: "missing_identity" };
      }
      const contact = await hub.checkContact({
        ref: {
          platform: "onebot",
          namespace: "default",
          externalId: String(userId),
        },
      });
      if (!contact.ok || !contact.value.allowed) {
        return {
          allowed: false,
          reason: contact.ok ? contact.value.reason : "lists_unavailable",
        };
      }
    }
    return { allowed: true, reason: "governed" };
  };
  // 事件入口统一为 Bridge 模块 → Manager/Fleet → Ingress → Router；
  // 模块包装现有 adapter，持有同一连接，不建立第二条连接/第二权威。
  // bridges.controlPlane=legacy（默认）保持旧 BridgeManager/OneBotClientModule
  // 装配完全不变；只有显式 controlPlane=modules 时才由 BridgeModuleManager
  // 单独承担模块生命周期，绝不构造旧管理器/旧连接（互斥单一 owner）。
  const bridgeControlPlane =
    getConfig()?.bridges?.controlPlane === "modules" ? "modules" : "legacy";
  const moduleAdapterByInstance = new Map();
  const moduleSinkByInstance = new Map();
  const moduleLegacyAdapters = new WeakMap();
  let moduleEventChain = Promise.resolve();
  let moduleOneBotPrimaryInstanceId = null;
  let moduleFenceHandler = null;
  let moduleOwnerChangeHandler = null;
  let lastModuleOwnerKey = null;
  let bridgeModuleManager = null;

  let qqModule;
  let bridges;
  let onebotModule;
  let onebot;
  let botRoute;

  function listModuleAdapters() {
    const seen = new Set();
    const entries = [];
    for (const entry of moduleAdapterByInstance.values()) {
      if (!entry || !entry.adapter || seen.has(entry.adapter)) continue;
      seen.add(entry.adapter);
      entries.push(entry);
    }
    return entries;
  }

  function moduleAdapterReady(adapter) {
    try {
      return adapter?.status?.()?.ready === true;
    } catch {
      return false;
    }
  }

  function pickPrimaryModuleAdapter() {
    const entries = listModuleAdapters();
    if (entries.length === 0) return null;
    if (moduleOneBotPrimaryInstanceId) {
      const primaryEntry = entries.find(
        (entry) => entry.instanceId === moduleOneBotPrimaryInstanceId,
      );
      if (primaryEntry && moduleAdapterReady(primaryEntry.adapter)) {
        return primaryEntry.adapter;
      }
    }
    const readyEntry = entries.find((entry) =>
      moduleAdapterReady(entry.adapter),
    );
    if (readyEntry) return readyEntry.adapter;
    if (moduleOneBotPrimaryInstanceId) {
      const primaryEntry = entries.find(
        (entry) => entry.instanceId === moduleOneBotPrimaryInstanceId,
      );
      if (primaryEntry) return primaryEntry.adapter;
    }
    return entries[0].adapter;
  }

  function selectMatchingModuleAdapter(event) {
    if (!event || typeof event !== "object") return null;
    const entries = listModuleAdapters();
    if (entries.length === 0) return null;
    const route = event.route ?? event.fact?.route ?? null;
    const target = event.target ?? event.fact?.target ?? null;
    const instanceId = target?.instanceId ?? event.instanceId ?? null;
    if (
      instanceId !== null &&
      instanceId !== undefined &&
      String(instanceId).trim() !== ""
    ) {
      const match = entries.find(
        (entry) => String(entry.instanceId) === String(instanceId),
      );
      if (match) return match.adapter;
    }
    const botAccountId = route?.botAccountId ?? target?.accountId ?? null;
    const namespace = route?.namespace ?? target?.namespace ?? null;
    const hasNamespace =
      namespace !== null &&
      namespace !== undefined &&
      String(namespace).trim() !== "";
    const hasBotAccount =
      botAccountId !== null &&
      botAccountId !== undefined &&
      String(botAccountId).trim() !== "";
    if (hasBotAccount) {
      const matches = entries.filter((entry) => {
        const adapter = entry.adapter;
        const observed = adapter.observedAccountId;
        if (
          observed === null ||
          observed === undefined ||
          String(observed).trim() === ""
        ) {
          return false;
        }
        if (String(observed) !== String(botAccountId)) return false;
        if (!hasNamespace) return true;
        const adapterNamespace =
          adapter.target?.().namespace ?? entry.namespace ?? "default";
        return String(adapterNamespace) === String(namespace);
      });
      return matches.length === 1 ? matches[0].adapter : null;
    }
    if (hasNamespace) {
      const matches = entries.filter((entry) => {
        const adapterNamespace =
          entry.adapter.target?.().namespace ?? entry.namespace ?? "default";
        return String(adapterNamespace) === String(namespace);
      });
      return matches.length === 1 ? matches[0].adapter : null;
    }
    return null;
  }

  function requireModuleAdapter(event, operation = "operation") {
    const entries = listModuleAdapters();
    if (entries.length === 0) {
      const error = new Error(
        `controlPlane=modules：没有可用 OneBot 模块实例执行 ${operation}`,
      );
      error.code = "ONEBOT_MODULE_UNAVAILABLE";
      throw error;
    }
    const route = event?.route ?? event?.fact?.route ?? null;
    const target = event?.target ?? event?.fact?.target ?? null;
    const explicit =
      event &&
      typeof event === "object" &&
      ((route?.botAccountId !== undefined &&
        route?.botAccountId !== null &&
        String(route.botAccountId).trim() !== "") ||
        (target?.instanceId !== undefined &&
          target?.instanceId !== null &&
          String(target.instanceId).trim() !== "") ||
        (target?.accountId !== undefined &&
          target?.accountId !== null &&
          String(target.accountId).trim() !== "") ||
        (route?.namespace !== undefined &&
          route?.namespace !== null &&
          String(route.namespace).trim() !== ""));
    const matched = selectMatchingModuleAdapter(event);
    if (matched) return matched;
    if (explicit) {
      const error = new Error(
        `controlPlane=modules：无法按 route/target 唯一匹配 OneBot 模块实例执行 ${operation}`,
      );
      error.code = "ONEBOT_MODULE_AMBIGUOUS";
      throw error;
    }
    if (entries.length === 1) return entries[0].adapter;
    const ready = entries.filter((entry) =>
      moduleAdapterReady(entry.adapter),
    );
    if (ready.length === 1) return ready[0].adapter;
    const error = new Error(
      `controlPlane=modules：存在多个 OneBot 模块实例，无法无歧义执行 ${operation}`,
    );
    error.code = "ONEBOT_MODULE_AMBIGUOUS";
    throw error;
  }

  function createOneBotModuleFacade() {
    const target = {
      channel: "onebot",
      get adapter() {
        return pickPrimaryModuleAdapter();
      },
      get observedAccountId() {
        return pickPrimaryModuleAdapter()?.observedAccountId ?? null;
      },
      get selfId() {
        return pickPrimaryModuleAdapter()?.selfId ?? null;
      },
      status() {
        const adapter = pickPrimaryModuleAdapter();
        if (!adapter) {
          return {
            channel: "onebot",
            enabled: false,
            running: false,
            state: "stopped",
            ready: false,
            selfId: null,
            observedAccountId: null,
            accountKey: null,
            reason: "no-active-module-instance",
          };
        }
        const status = adapter.status?.();
        return status && typeof status === "object"
          ? status
          : { channel: "onebot", ready: false, state: "unknown" };
      },
      target() {
        const adapter = pickPrimaryModuleAdapter();
        return adapter?.target?.() ?? null;
      },
      canServe(route) {
        if (route?.platform !== "onebot") return false;
        const readyEntries = listModuleAdapters().filter((entry) =>
          moduleAdapterReady(entry.adapter),
        );
        if (readyEntries.length === 0) return false;
        const botAccountId =
          route.botAccountId !== undefined && route.botAccountId !== null
            ? String(route.botAccountId).trim()
            : "";
        const namespace =
          route.namespace !== undefined && route.namespace !== null
            ? String(route.namespace).trim()
            : "";
        if (!botAccountId) return readyEntries.length === 1;
        return readyEntries.some(
          (entry) =>
            String(entry.adapter.observedAccountId ?? "") === botAccountId &&
            (!namespace ||
              String(
                entry.adapter.target?.().namespace ??
                  entry.namespace ??
                  "default",
              ) === namespace),
        );
      },
      interactionCapabilities(event) {
        const adapter =
          selectMatchingModuleAdapter(event) ?? pickPrimaryModuleAdapter();
        if (!adapter || typeof adapter.interactionCapabilities !== "function") {
          return {};
        }
        return adapter.interactionCapabilities(event) ?? {};
      },
    };
    return new Proxy(target, {
      get(obj, prop, receiver) {
        if (typeof prop !== "string") return Reflect.get(obj, prop, receiver);
        if (prop in obj) return Reflect.get(obj, prop, receiver);
        const primary = pickPrimaryModuleAdapter();
        if (primary) {
          const value = primary[prop];
          if (typeof value !== "function") return value;
        }
        return (...args) => {
          const adapter = requireModuleAdapter(args[0], prop);
          const value = adapter[prop];
          if (typeof value !== "function") return value;
          return value.apply(adapter, args);
        };
      },
    });
  }

  function createBridgesModuleFacade() {
    return {
      get primary() {
        return onebot;
      },
      async status() {
        const entries = listModuleAdapters();
        const instances = entries.map((entry) => {
          let status = null;
          try {
            status = entry.adapter.status?.() ?? null;
          } catch {
            status = null;
          }
          return {
            instanceId: entry.instanceId,
            moduleId: entry.moduleId,
            epoch: entry.epoch,
            ...(status && typeof status === "object" ? status : {}),
          };
        });
        const ready = instances.some((item) => item.ready === true);
        return {
          channel: "onebot",
          mode: "managed",
          controlPlane: "modules",
          registryCount: entries.length,
          ready,
          state: ready
            ? "ready"
            : (instances[0]?.state ?? "stopped"),
          instances,
        };
      },
      canServe(route) {
        return onebot.canServe(route);
      },
      qzoneAdapter() {
        return onebot;
      },
      qzoneRoute() {
        return botRoute;
      },
      async reconcile() {
        return bridgeModuleManager
          ? bridgeModuleManager.reconcile()
          : { ok: false, modules: [] };
      },
      setFenceHandler(handler) {
        moduleFenceHandler = handler;
      },
      setOwnerChangeHandler(handler) {
        moduleOwnerChangeHandler = handler;
      },
      configEffective() {
        return getConfig()?.bridges ?? {};
      },
      capabilities() {
        return [];
      },
    };
  }

  function createDisabledQqModuleFacade() {
    return {
      get adapter() {
        return null;
      },
      async start() {},
      async stop() {},
      async status() {
        return {
          channel: "qq",
          enabled: false,
          running: false,
          ready: false,
          state: "disabled",
          reason:
            "controlPlane=modules：qq-official 未由 BridgeModuleManager 接管",
        };
      },
      setFriendRequestHandler() {},
    };
  }

  if (bridgeControlPlane === "modules") {
    const bridgeAccountBridge = createBridgeAccountBridge({
      accountService: personaAccountService,
    });
    bridgeModuleManager = createBridgeModuleManager({
      modulesDir: path.join(ROOT, "src", "bridges", "modules"),
      statePath: path.join(stateRoot, "bridge-modules.json"),
      rootDir: stateRoot,
      getConfig,
      logger,
      onAccountClaim: (claim) => bridgeAccountBridge.onAccountClaim(claim),
      onEvent: (envelope) => queueModuleBridgeEvent(envelope),
    });
    // 模块模式没有旧 qzoneRoute 投影；先给合法空 route，首个核验通过的
    // OneBot 实例上线后再由 refreshBotRoute 绑定真实 bot 账号。
    botRoute = {
      platform: "onebot",
      namespace: "default",
      botAccountId: "",
      conversationType: "qzone_thread",
      conversationId: "",
    };
    qqModule = createDisabledQqModuleFacade();
    onebot = createOneBotModuleFacade();
    bridges = createBridgesModuleFacade();
    onebotModule = {
      get adapter() {
        return pickPrimaryModuleAdapter();
      },
      async start() {},
      async stop() {},
      async status() {
        return onebot.status();
      },
      setFriendRequestHandler() {},
    };
    console.log("Bridge 控制面：modules（OneBot 模块由 BridgeModuleManager 独占管理）");
  } else {
    qqModule = new QqOfficialModule({
      getConfig,
      logger,
      guardSend: sendGuard,
      bridgeId: "qq-official",
      instanceId: "legacy-qq",
      platform: "qq",
      ingress,
      router,
      onLegacyEvent: (legacyEvent) =>
        handleLegacyFallbackEvent(qqModule.adapter, legacyEvent),
    });
    // 唯一 OneBot 传输由 BridgeManager 持有；旧 config.onebot 在这里投影为
    // legacy-napcat 实例，其余消费者继续拿同一个 adapter，避免第二客户端/第二权威。
    bridges = createBridgeManager({
      getConfig,
      logger,
      guardSend: sendGuard,
      guardAction: actionGuard,
    });
    onebotModule = new OneBotClientModule({
      manager: bridges,
      bridgeId: "onebot-bridge",
      instanceId: "legacy-napcat",
      platform: "onebot",
      ingress,
      router,
      onLegacyEvent: (legacyEvent) =>
        handleLegacyFallbackEvent(bridges.primary, legacyEvent),
    });
    onebot = bridges.primary;
    // 空间/定时工作没有入站事件，只能使用真实 bot 账号构造的合法 qzone route；
    // managed 模式必须使用绑定的 NapCat provider route，不能从当前默认实例猜。
    botRoute = bridges.qzoneRoute();
  }

  function refreshBotRoute() {
    if (bridgeControlPlane === "modules") {
      const adapter = pickPrimaryModuleAdapter();
      const accountId =
        adapter && adapter.observedAccountId !== null && adapter.observedAccountId !== undefined
          ? String(adapter.observedAccountId).trim()
          : "";
      const target = adapter?.target?.();
      if (target?.namespace && typeof target.namespace === "string") {
        botRoute.namespace = target.namespace;
      }
      botRoute.botAccountId = accountId;
      botRoute.conversationId = accountId;
      return Boolean(accountId);
    }
    const route = bridges.qzoneRoute();
    botRoute.botAccountId = route.botAccountId;
    botRoute.conversationId = route.conversationId;
    return Boolean(route.botAccountId);
  }
  refreshBotRoute();
  stage3State.instance = new Stage3Hub({
    actions,
    budgetedChat,
    budgetedWebSearch: webSearch,
    budget,
    getConfig,
    debug: debugSessions,
    readGate,
    relationships,
    rhythm,
    activity: stage3Activity,
    isRouteBlocked: (routeId) => hub.isRouteBlocked(routeId) === true,
    isPlatformReady: (route) => {
      if (route?.platform === "onebot") return bridges.canServe(route);
      return true;
    },
    isRestoreReady: () => gate.isBusinessReadEnabled() === true,
    logger,
  });
  // 09-Autonomy：主动生产统一候选信封/门/执行器；各场景生产者可选注入，
  // 未注入时保留原 Stage3 路径。候选层不新增发送通道或数据库迁移。
  const candidateService = createCandidateService({
    stage3: stage3State.instance,
  });

  // 身份合并/拆分是关系主体的治理边界：合并后把旧主体的关系来源移到 survivor；
  // 拆分只用“原始来源可证明归属于被拆 link”的来源键迁移关系，绝不按身份 id
  // 猜测归属，也不搬移其他 link 的来源。无法证明时保留受限 legacy 关系。
  const mergeIdentitiesBase = hub.mergeIdentities.bind(hub);
  hub.mergeIdentities = async (linkIds, options = {}) => {
    const previousIdentityIds = new Set();
    for (const linkId of Array.isArray(linkIds) ? linkIds : []) {
      try {
        const row = storage.main
          ?.prepare("SELECT identity_id FROM platform_links WHERE id = ?")
          .get(String(linkId));
        if (row?.identity_id) previousIdentityIds.add(row.identity_id);
      } catch {
        // 查询失败不阻断治理操作本身。
      }
    }
    const result = await mergeIdentitiesBase(linkIds, options);
    if (result?.ok) {
      const toId = result.value?.identityId;
      const fromIds = [...previousIdentityIds].filter((id) => id !== toId);
      if (toId && fromIds.length > 0) {
        const operationId =
          options.operationId ??
          `identity-merge:${(Array.isArray(linkIds) ? [...linkIds] : []).sort().join(",")}`;
        try {
          const merged = await relationships.mergeUsers({ operationId, fromIds, toId });
          if (!merged?.ok) {
            safeLog(
              logger,
              "warn",
              `relationship merge after identity merge failed: ${merged?.code ?? "unknown"}`,
            );
          }
        } catch (error) {
          safeLog(logger, "warn", "relationship merge after identity merge failed", error);
        }
      }
    }
    return result;
  };
  const splitIdentityBase = hub.splitIdentity.bind(hub);
  hub.splitIdentity = async (linkId, options = {}) => {
    let previousIdentityId = null;
    try {
      previousIdentityId =
        storage.main
          ?.prepare("SELECT identity_id FROM platform_links WHERE id = ?")
          .get(String(linkId))?.identity_id ?? null;
    } catch {
      // 查询失败不阻断治理操作本身。
    }
    const result = await splitIdentityBase(linkId, options);
    if (result?.ok && previousIdentityId && result.value?.identityId) {
      const newIdentityId = result.value.identityId;
      if (newIdentityId === previousIdentityId) {
        // 同一 operationId 重放：身份与关系都已拆分，保持幂等。
        return result;
      }
      try {
        await applyRelationshipSplit({
          db: storage.main,
          relationships,
          logger: {
            info: (message) => safeLog(logger, "info", message),
            warn: (message) => safeLog(logger, "warn", message),
          },
          linkId,
          previousIdentityId,
          newIdentityId,
          operationId: options.operationId
            ? `${options.operationId}:relationships`
            : `identity-split:${linkId}:${previousIdentityId}->${newIdentityId}`,
        });
      } catch (error) {
        safeLog(
          logger,
          "warn",
          "relationship split after identity split failed",
          error,
        );
      }
    }
    return result;
  };

  const friendRequests = new FriendRequestService({
    storage,
    identity,
    lists,
    getConfig,
    gate,
    adapter: onebot,
    logger,
  });
  const friendInit = await friendRequests.init();
  if (!friendInit.ok) {
    throw new Error("好友申请恢复失败");
  }
  onebotModule.setFriendRequestHandler(async (fact) => {
    const result = await friendRequests.ingest(fact);
    if (!result.ok) {
      safeLog(logger, "warn", `friend request pending: ${result.code}`);
    }
    return result;
  });
  const typing = new TypingIndicator({ getConfig, adapter: onebot, logger });
  const qzoneAdapter = bridges.qzoneAdapter();
  const qzoneEdge = createQzoneEdge({ onebot: qzoneAdapter, logger });
  // 10-Extensions：空间服务层默认关闭；显式启用时才创建，且只包装既有 qzoneEdge，
  // 不新增 HTTP/协议路径、不启动定时器。初始化失败保持 unavailable。
  const extensionRuntime = {
    vector: vectorRuntime,
    qzoneSpace: { available: false, reason: "disabled" },
  };
  if (getConfig()?.qzoneSpace?.enabled === true) {
    try {
      const qzoneSpace = new QzoneSpaceService({
        storage,
        edge: qzoneEdge,
        now: () => Date.now(),
        isAwake: () => gate.isBusinessReadEnabled(),
      });
      await qzoneSpace.init();
      extensionRuntime.qzoneSpace = {
        available: true,
        reason: null,
        service: qzoneSpace,
      };
    } catch (error) {
      extensionRuntime.qzoneSpace = {
        available: false,
        reason: "qzone_space_init_failed",
      };
      safeLog(
        logger,
        "warn",
        `空间服务层初始化失败，保持不可用：${error?.message ?? error}`,
      );
    }
  }
  const extensionCapabilities = createExtensionCapabilities({
    getConfig,
    edge: qzoneEdge,
    vectorRuntime,
    qzoneRuntime: () => extensionRuntime.qzoneSpace,
    budget,
  });
  const qzoneComments = new QzoneCommentsManager({
    root: stateRoot,
    getConfig,
    onebot: qzoneAdapter,
    edge: qzoneEdge,
    chat: budgetedChat,
    stage3,
    route: botRoute,
    logger,
    canInteractUser: async (uin) => {
      const decision = await hub.checkContact({
        ref: {
          platform: "onebot",
          namespace: "default",
          externalId: String(uin),
        },
      });
      return decision.ok === true && decision.value.allowed === true;
    },
  });
  await qzoneComments.init();
  const qzone = new QzonePublisher({
    root: stateRoot,
    getConfig,
    logger,
    onebot: qzoneAdapter,
    edge: qzoneEdge,
    stage3,
    route: botRoute,
    onSent: () => qzoneComments.noteActivity(),
  });
  qzonePublisher = qzone;
  // 空间生产（评论轮询、可选浏览/点赞、旧定时发布）统一收口到本协调器，
  // 由 ScenarioScheduler 唯一 tick；Comments/Autonomy 的旧 timer 不再启动。
  const qzoneScenario = createQzoneScenarioCoordinator({
    root: stateRoot,
    storage,
    sources,
    readGate,
    getConfig,
    stage3,
    edge: qzoneEdge,
    qzone,
    comments: qzoneComments,
    route: botRoute,
    timeZone: "Asia/Shanghai",
    logger,
    isReady: () => gate.isBusinessReadEnabled(),
    canInteractUser: async (uin) => {
      const decision = await hub.checkContact({
        ref: {
          platform: "onebot",
          namespace: "default",
          externalId: String(uin),
        },
      });
      return decision.ok === true && decision.value.allowed === true;
    },
    weather: capabilityHost.weather,
    getPersona: resolveScenarioPersona,
    governance: hub,
    candidateService,
  });
  qzoneComments.owner = qzoneScenario;
  if (pendingQzoneCleanup.size) {
    const keys = [...pendingQzoneCleanup];
    pendingQzoneCleanup.clear();
    try {
      const redacted = await qzone.redactDraftsBySourceKeys(keys);
      if (!redacted?.ok) {
        safeLog(logger, "warn", "启动期空间草稿删除投影未完成，待下次治理重试");
      }
    } catch (error) {
      safeLog(logger, "warn", `启动期空间草稿删除投影失败：${error?.message ?? error}`);
    }
  }
  memory = new MemoryManager({
    getConfig,
    store,
    logger,
    chat: budgetedChat,
    stage3,
    learning,
    sources,
    readGate,
    memoryService,
  });
  memory.setBackgroundScheduler(backgroundRunner);
  userUnderstanding.setBackgroundScheduler(backgroundRunner);
  backgroundRunner.registerLegacyHandler("memory_extract", {
    run: ({ config }) => memory.processBackgroundLearning({ config, readGate }),
    legacyAllowed: (config) => {
      const memoryConfig = config?.memory ?? {};
      return memoryConfig.enabled !== false && memoryConfig.autoExtract !== false;
    },
  });
  for (const jobType of ["profile_daily", "profile_weekly"]) {
    backgroundRunner.registerLegacyHandler(jobType, {
      run: ({ config }) =>
        userUnderstanding.processBackground(
          jobType === "profile_daily" ? "profile_daily" : "profile_weekly",
          { config },
        ),
      legacyAllowed: (config) => config?.userUnderstanding?.enabled !== false,
    });
  }
  backgroundRunner.registerLegacyHandler("passive_extract", {
    run: async () => {
      await backgroundAttention.tick();
      await backgroundAttention.retryPending();
    },
    legacyAllowed: passiveLegacyAllowed,
    allowShadow: true,
  });
  let autonomy = null;
  let idleExit = null;
  let replyFlow = null;
  let groupParticipation = null;
  const followUp = new FollowUpScheduler({
    getConfig,
    state: chatExit.state,
    store,
    conversationState,
    stage3,
    deliver: (event, reply, options) =>
      options?.plan
        ? replyFlow.deliverPreparedPlan(onebot, event, reply, options)
        : replyFlow.deliverReply(onebot, event, reply, { segmentation: false }),
    isReady: () => onebot.status().ready === true,
    requireRoute: true,
    readGate,
    activity: stage3Activity,
    logger,
    getPersona: resolveScenarioPersona,
    governance: hub,
    candidateService,
  });
  await followUp.init();
  chatExit.onNeedsTime = (context) => {
    followUp.notifyNeedsTime(context).catch((error) => {
      safeLog(logger, "warn", "follow-up time resolution failed", error);
    });
  };
  idleExit = new IdleExitScheduler({
    getConfig,
    store,
    chatExit,
    activity,
    onNeedsTime: (context) => followUp.notifyNeedsTime(context),
    logger,
  });

  const publishQzone = createQzoneToolPublisher(qzone);
  engine = new Engine({
    getConfig,
    store,
    services: {
      chat: budgetedChat,
      reviewChat: budgetedChat,
      like: async (userId, times) => {
        const decision = await actionGuard("send_like", { user_id: userId });
        if (!decision.allowed) {
          const error = new Error("点赞被运行治理拒绝");
          error.code = "ACTION_GOVERNANCE_BLOCKED";
          throw error;
        }
        return onebot.like(userId, times);
      },
      publishQzone: async (text, options) => {
        const current = getConfig();
        if (
          current.policy?.paused ||
          !gate.isOutboundEnabled(current) ||
          !gate.isBusinessReadEnabled()
        ) {
          const error = new Error("空间发布被恢复门或暂停关闭");
          error.code = "OUTBOUND_DISABLED";
          throw error;
        }
        return publishQzone(text, options);
      },
      stage3,
      stickers,
      memory,
      memoryCompat,
      memoryService,
      profileCompat,
      profileService,
      recallService,
      contextBuilder,
      userUnderstanding,
      backgroundObserver,
      chatExit,
      conversationState,
      webSearch,
      qzoneComments,
      readGate,
      personaRuntime,
      perception,
      sources,
      inputMedia,
      generation,
      fetchHistory: async (event, options) => {
        if (!gate.isBusinessReadEnabled()) {
          const error = new Error("恢复治理未完成，禁止读取远端历史");
          error.code = "BUSINESS_READ_DISABLED";
          throw error;
        }
        const routeId = routeIdForEvent(event);
        if (routeId && hub.isRouteBlocked(routeId)) {
          const error = new Error("该会话已被治理阻断");
          error.code = "ROUTE_BLOCKED";
          throw error;
        }
        return onebot.fetchHistory(event, options);
      },
      logger,
    },
  });

  // Engine 自己看不到“这个请求属于哪条 route”。只有在本机进程入口包一层
  // AsyncLocalStorage，预算与 debug 才能在不改 Engine 的前提下拿到可信
  // 上下文；其余方法按原对象绑定，避免行为漂移。
  const runtimeEngine = new Proxy(engine, {
    get(target, property) {
      if (property === "handle") {
        return (event, options) => {
          const route = routeForEvent(event);
          const debugToken = route ? debugSessions.capture(route) : null;
          const context = createEventRuntimeContext(event, {
            bucket: "passive",
            source: event?.channel === "local" ? "local" : "event",
            debugToken,
            ignoreCost: debugToken?.ignoreCost === true,
          });
          return runWithRuntimeContext(context, () =>
            target.handle(event, options),
          );
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  // 发送前/发送中统一重查接管状态：只看当前完整 route 的 activity mode。
  async function routeInTakeover(event) {
    if (event?.channel === "local") return false;
    const routeId = routeIdForEvent(event);
    const tracker = activityRef.current;
    if (!routeId || !tracker) return true;
    const state = await tracker.get(routeId);
    return !state?.ok || state.value?.mode === "takeover";
  }

  // 发送前按计划里固化的可信 resource.kind 选择既有权威：旧表情查
  // StickerLibrary，新资源查 ResourceRepository；两者都只读复核当前
  // access/source，hydrate 结果只交给本次 adapter，不回写账本。
  const resourceAuthority = createResourceAuthority({ stickers, resources });

  // 主回复的真实生命周期必须包在同一个 passive 候选里：typing、生成、
  // 发送与事实提交都发生在 runWork 的 scope/调试上下文之内。本机网页聊天
  // 不经过平台被动入口，也不虚构 passive 候选或占用真实 route 槽。
  const runStage3Passive = (event, work) =>
    event?.channel === "local"
      ? work(event)
      : stage3State.instance.runWork(
          {
            type: "passive",
            event,
            route: routeForEvent(event),
            sourceEventIds: eventSourceIds(event),
            // 接收层已通过 ingress.accept 完成采集；之后的互动名单拒绝不能
            // 反推为“未采集”，否则受限危险支持会被错当成 suppressed。
            collectionAllowed: true,
          },
          work,
        );

  replyFlow = createLegacyReplyFlow({
    getConfig,
    engine: runtimeEngine,
    delivery,
    typing,
    activity,
    journal,
    governance: { hub, gate, sources },
    readGate,
    logger,
    isTakeover: routeInTakeover,
    verifyResource: resourceAuthority.verifyResource,
    hydrateResource: resourceAuthority.hydrateResource,
    runPassive: runStage3Passive,
  });
  // 04-Conversation：普通消息与本机用户消息的唯一生成/投递/提交入口。
  // 旧 replyFlow 仅保留给主动场景（FirstContact/Goodnight/FollowUp 等）
  // 的 trusted-plan 投递；普通消息不再调用旧 processEvent。
  const coordinatorReplies = new Map();
  const coordinatorSupplementState = new WeakMap();
  function coordinatorSupplementsFor(request) {
    if (coordinatorSupplementState.get(request) === true) return [];
    let raw = [];
    if (typeof request?.getSupplements === "function") {
      raw = request.getSupplements() ?? [];
    } else if (Array.isArray(request?.supplements)) {
      raw = request.supplements;
    }
    const texts = [];
    for (const supplement of raw) {
      if (typeof supplement === "string") {
        if (supplement.trim()) texts.push(supplement);
        continue;
      }
      if (!supplement || typeof supplement !== "object") continue;
      const text = eventHistoryText(supplement);
      if (!text || !text.trim()) continue;
      const sourceEventIds = (supplement.sourceEventIds ?? []).filter(
        (id) => typeof id === "string" && id,
      );
      // 保留每个补充事件的真实账本引用；没有引用时不伪造来源。
      texts.push(sourceEventIds.length ? { text, sourceEventIds } : text);
    }
    return texts;
  }
  function coordinatorReplyFor({ prepared, turnView, request, outcome, config }) {
    const existing = coordinatorReplies.get(turnView.turnId);
    if (existing) return existing;
    const event = request.event;
    const access = prepared?.planInput?.access ?? null;
    const sourceSnapshot = prepared?.planInput?.sourceSnapshot ?? null;
    const replyText = outcome?.reply?.text ?? "";
    const reply = {
      text: replyText,
      faces: Array.isArray(outcome?.reply?.faces) ? outcome.reply.faces.slice() : [],
      images: Array.isArray(outcome?.reply?.images) ? outcome.reply.images.slice() : [],
      media: Array.isArray(outcome?.reply?.media) ? outcome.reply.media.slice() : [],
      turn: {
        conversationKey: prepared?.conversationKey ?? conversationKeyFor(event),
        stateKey: prepared?.stateKey ?? null,
        userText: prepared?.userText ?? event?.text ?? "",
        assistantText: replyText || null,
        memoryKey: prepared?.memoryKey ?? null,
        history: [],
        config,
        event,
        explicitRemembered: false,
        stateReview: outcome?.review ?? null,
        styleFlags: null,
        access,
        sourceSnapshot,
        evidenceSnapshot: prepared?.contextRefs?.evidenceSnapshot ?? sourceSnapshot,
        evidenceKeys: prepared?.contextRefs?.evidenceSnapshot?.keys ?? [],
        sourceEventIds: prepared?.planInput?.sourceEventIds ?? eventSourceIds(event),
        contextRefs: prepared?.contextRefs ?? null,
        weakMedia: prepared?.weakMedia === true,
        localCommand: prepared?.contextRefs?.localCommand === true,
      },
    };
    coordinatorReplies.set(turnView.turnId, reply);
    return reply;
  }

  const coordinator = createConversationCoordinator({
    getConfig,
    prepare: (request, ctx) =>
      prepareCoordinatorTurn(runtimeEngine, {
        event: request.event,
        config: ctx.config,
        signal: ctx.signal,
        turnId: ctx.turnId,
        attemptId: ctx.attemptId,
        scope: request.scope ?? null,
        options: request.options ?? {},
      }),
    engine: runtimeEngine,
    deliver: async ({
      plan,
      outcome,
      request,
      turn: turnView,
      prepared,
      signal,
      onBeforeSend,
      onStatus,
    }) => {
      const config = getConfig();
      const reply = coordinatorReplyFor({
        prepared,
        turnView,
        request,
        outcome,
        config,
      });
      const adapter = request.adapter;
      const planInput = prepared?.planInput ?? {};
      return replyFlow.deliverPreparedPlan(adapter, request.event, reply, {
        plan,
        signal,
        access: planInput.access ?? null,
        sourceEventIds: planInput.sourceEventIds ?? eventSourceIds(request.event),
        inputVersion: planInput.inputVersion ?? 0,
        accessVersion: planInput.accessVersion ?? 0,
        beforeSend: async () => {
          onBeforeSend?.();
          if (typeof request.onBeforeSend === "function") {
            await request.onBeforeSend();
          }
        },
        onStatus: (status, extra) => {
          if (typeof request.onStatus === "function") {
            request.onStatus(status, extra);
          }
          onStatus?.(status, extra);
        },
        onDeliveryResult: (result) => result,
      });
    },
    commit: async ({
      request,
      turn: turnView,
      outcome,
      delivery,
      plan,
      prepared,
      final,
      assistantText,
      assistantUnitId,
      commitEachUnit = false,
    }) => {
      const config = getConfig();
      const reply = coordinatorReplyFor({
        prepared,
        turnView,
        request,
        outcome,
        config,
      });
      if (!reply) return false;
      if (commitEachUnit && delivery?.requiresCommit) {
        for (const unit of delivery.sentUnits) {
          if (unit.kind !== "text") continue;
          const text = typeof unit.text === "string" ? unit.text : "";
          if (!text.trim()) continue;
          const unitId =
            unit.unitId ??
            plan?.units?.[unit.ordinal]?.unitId ??
            `${plan?.planId ?? "plan"}:${unit.ordinal}`;
          await engine.commitDeliveredTurn(reply, {
            assistantText: text,
            assistantUnitId: unitId,
            userTexts: [],
            final: false,
          });
        }
      }
      const supplements = coordinatorSupplementsFor(request);
      const committed = await engine.commitDeliveredTurn(reply, {
        assistantText: assistantText ?? null,
        assistantUnitId: assistantUnitId ?? null,
        userTexts: supplements,
        final: final === true,
      });
      if (supplements.length > 0) {
        coordinatorSupplementState.set(request, true);
        if (typeof request.markSupplementsCommitted === "function") {
          request.markSupplementsCommitted();
        }
      }
      if (final === true) coordinatorReplies.delete(turnView.turnId);
      return committed;
    },
    applyCandidates: async ({ request, prepared, outcome }) => {
      const candidates = Array.isArray(outcome?.candidates?.memory)
        ? outcome.candidates.memory
        : [];
      const access = prepared?.planInput?.access ?? null;
      for (const candidate of candidates) {
        const text =
          typeof candidate?.text === "string" ? candidate.text.trim() : "";
        if (!text) continue;
        await engine
          ._rememberFromTool({
            event: request.event,
            config: getConfig(),
            memoryKey: prepared?.memoryKey,
            args: { text },
            access,
            readAllowed: true,
            scope: request.scope ?? null,
          })
          .catch((error) =>
            safeLog(logger, "warn", "coordinator memory candidate failed", error),
          );
      }
    },
    executeActions: async ({ request, prepared, outcome }) => {
      const actions = Array.isArray(outcome?.actions) ? outcome.actions : [];
      for (const action of actions) {
        if (!action || action.status !== "requested") continue;
        const execution = { attempted: true, succeeded: false };
        try {
          await engine._runExternalAction({
            event: request.event,
            action: action.action,
            params: action.params,
            execution,
            scope: request.scope ?? null,
            access: prepared?.planInput?.access ?? null,
            sourceSnapshot: prepared?.planInput?.sourceSnapshot ?? null,
          });
        } catch (error) {
          safeLog(logger, "warn", "coordinator action request failed", error);
        }
      }
    },
    isExplicitAck: (request) =>
      request?.explicitAck === true || request?.kind === "supplement",
    logger,
  });

  // 初见：只由真实好友建立成功 / bot 自身入群通知触发；默认关闭，等待
  // 真实首轮（0..60s）后至多一次本地模板欢迎。通知不是用户消息，模板
  // 不调用模型、不伪造 user 回合；真实发送仍走原 gateway/unit/attempt，
  // 发送成功后才写 assistant-only 引用并显式更新 bot 活动。
  const firstContact = new FirstContactCoordinator({
    storage,
    logger,
    getConfig,
    getPersona: resolveScenarioPersona,
    stage3: stage3State.instance,
    governance: hub,
    relationships,
    activity: stage3Activity,
    store,
    readGate,
    candidateService,
    deliver: (args) =>
      replyFlow.deliverPreparedPlan(onebot, args.event, args.reply, {
        plan: args.plan,
        access: args.access,
        sourceEventIds: args.sourceEventIds,
        inputVersion: args.inputVersion,
        accessVersion: args.accessVersion,
        signal: args.signal,
        beforeSend: args.beforeSend,
        onStatus: args.onStatus,
      }),
  });
  const firstContactInit = await firstContact.init();
  if (!firstContactInit?.ok) {
    throw new Error(
      `初见生命周期恢复失败：${firstContactInit?.message ?? firstContactInit?.code}`,
    );
  }
  // 群参与：只观察已合法 collection 的群消息；默认全关，候选低优先，
  // 发送复用同一 Stage3/ActionService/gateway，不新增正文库或第二时钟。
  groupParticipation = new GroupParticipationCoordinator({
    getConfig,
    getPersona: resolveScenarioPersona,
    stage3: stage3State.instance,
    readGate,
    governance: hub,
    activity: stage3Activity,
    store,
    candidateService,
    deliver: (args) =>
      replyFlow.deliverPreparedPlan(onebot, args.event, args.reply, {
        plan: args.plan,
        access: args.access,
        sourceEventIds: args.sourceEventIds,
        inputVersion: args.inputVersion,
        accessVersion: args.accessVersion,
        signal: args.signal,
        beforeSend: args.beforeSend,
        onStatus: args.onStatus,
      }),
    logger,
  });
  // 晚安：只由原 Rhythm 的 preparing_sleep 最后窗口触发，复用唯一 60 秒
  // 调度、Stage3Hub/actions/预算与唯一 gateway；原子预占 identity+周期，
  // 本地模板零模型；真实 sent 后才写 assistant-only 引用与 bot 活动。
  goodnight = new GoodnightCoordinator({
    storage,
    getConfig,
    getPersona: resolveScenarioPersona,
    stage3: stage3State.instance,
    readGate,
    identity,
    relationships,
    activity: stage3Activity,
    store,
    chatExit,
    candidateService,
    deliver: (args) =>
      replyFlow.deliverPreparedPlan(onebot, args.event, args.reply, {
        plan: args.plan,
        access: args.access,
        sourceEventIds: args.sourceEventIds,
        inputVersion: args.inputVersion,
        accessVersion: args.accessVersion,
        signal: args.signal,
        beforeSend: args.beforeSend,
        onStatus: args.onStatus,
      }),
    logger,
  });
  const goodnightInit = await goodnight.init();
  if (!goodnightInit?.ok) {
    throw new Error(
      `晚安生命周期恢复失败：${goodnightInit?.message ?? goodnightInit?.code}`,
    );
  }
  // 唯一生产 tick owner：回访/空闲收尾/群参与/晚安/空间场景都挂到同一个
  // 60 秒场景调度；Autonomy 与 QzoneComments 不再保留各自的 60 秒生产 timer。
  const scenarioScheduler = new ScenarioScheduler({ logger });
  scenarioScheduler.register("follow-up", { tick: () => followUp.tick() });
  scenarioScheduler.register("idle-exit", { tick: () => idleExit.tick() });
  scenarioScheduler.register("group-participation", {
    tick: () => groupParticipation.tick(),
  });
  scenarioScheduler.register("goodnight", { tick: () => goodnight.tick() });
  scenarioScheduler.register("qzone-scenario", { tick: () => qzoneScenario.tick() });
  // 进程内真实回执登记：覆盖 route 尚未登记、没有持久 attempt 的控制面
  // 发送（G1），并处理“回声先于 RPC 回执”的短暂窗口。
  const sentRegistry = createSentMessageRegistry();

  const binding = new BindingService(identity);
  const bindingRouter = new BindingCommandRouter({
    binding,
    getConfig,
    gate,
    canDeliver: (event, options) => hub.canDeliver(event, options),
    logger,
    queue: delivery,
    journal,
    registry: sentRegistry,
  });
  // 主动晚安偏好的唯一可信入口：私聊显式命令，写原关系 contact_preference；
  // 回复复用控制面静默发送，不进模型/历史。
  const goodnightPreference = new GoodnightPreferenceCommand({
    identity,
    relationships,
    getConfig,
    gate,
    canDeliver: (event, options) => hub.canDeliver(event, options),
    send: (adapter, event, text) =>
      bindingRouter.sendControl(adapter, event, text),
    logger,
  });
  const receivedEvents = new Map();
  const inflightEvents = new Map();

  function rememberEvent(key, outcome) {
    receivedEvents.set(key, outcome);
    while (receivedEvents.size > 1000) {
      receivedEvents.delete(receivedEvents.keys().next().value);
    }
  }

  async function markProcessed(eventId, state) {
    if (!eventId) return;
    try {
      await store.ledger.markProcessed(eventId, state);
    } catch (error) {
      safeLog(logger, "warn", "ledger process state update failed", error);
    }
  }

  const batcher = new MessageBatcher({
    handler: async ({
      event,
      events,
      context,
      signal,
      onBeforeSend,
      getSupplements,
      markSupplementsCommitted,
    }) => {
      const outcome = await runStage3Passive(event, (scope) =>
        coordinator.submit({
          event,
          adapter: context.adapter,
          scope: scope ?? null,
          signal,
          onBeforeSend,
          getSupplements,
          markSupplementsCommitted,
        }),
      );
      // 收集器中止发生在首 transport 前：让 batcher 按原语义重排事件，
      // 由下一轮合并后的 turn 统一生成，不提交旧 turn、不重复生成。
      if (
        signal?.aborted &&
        outcome?.status === "cancelled" &&
        outcome?.transportStarted !== true
      ) {
        throw new BatchCancelledError();
      }
      const state = ["suppressed", "duplicate"].includes(outcome?.status)
        ? "suppressed"
        : "handled";
      for (const merged of Array.isArray(events) ? events : [event]) {
        for (const eventId of merged?.sourceEventIds ?? []) {
          await markProcessed(eventId, state);
        }
      }
      return outcome;
    },
    silentMs: getConfig().inputDelayMs,
    logger,
  });

  // 人工切换 fence：只取消该真实账号尚未开始的合并批次；生成/传输中的
  // 工作保留原 adapter/原超时/原 Hub 槽，不提前退费或改投新实例。
  bridges.setFenceHandler(async ({ accountId, namespace }) => ({
    cancelled: batcher.cancelAccount(accountId, { namespace }),
  }));
  // owner 变化（首次核验或人工切换）后，空间 Cookie 会话必须作废并按新
  // provider 刷新 route；旧 NapCat Cookie 不会跨实例/账号继续使用。
  bridges.setOwnerChangeHandler(() => {
    try {
      qzoneEdge.invalidateSession?.();
    } catch (error) {
      safeLog(logger, "warn", "qzone session invalidate after owner change failed", error);
    }
    refreshBotRoute();
  });

  const routeTakeover = createRouteTakeoverService({
    getActivity: () => activityRef.current,
    journal,
    queue: delivery,
    batcher,
    cancelCorrections: (scope) => replyFlow.cancelCorrections(scope),
    cancelPending: async (routeId, reason) => {
      const cancelled = await followUp.cancelForRoute(
        routeId,
        `takeover_${reason ?? "engaged"}`,
      );
      if (goodnight) {
        await goodnight
          .cancelForRoute(routeId, `takeover_${reason ?? "engaged"}`)
          .catch((error) =>
            safeLog(logger, "warn", "goodnight takeover cancel failed", error),
          );
      }
      return cancelled;
    },
    getConfig,
    logger,
  });

  const messageSent = createMessageSentHandler({
    journal,
    registry: sentRegistry,
    // 标准入口已在 Ingress 完成唯一账本登记；处理器只做回声分类/接管，
    // 不再二次 ingress.accept。
    ingress: null,
    takeover: routeTakeover,
    logger,
  });

  const interactions = createLocalInteractionService({
    getConfig,
    journal,
    queue: delivery,
    isTakeover: routeInTakeover,
    isDebugActive: (event) => {
      const route = routeForEvent(event);
      return route ? Boolean(debugSessions.capture(route)) : false;
    },
    isRouteBlocked: (routeId) => hub.isRouteBlocked(routeId),
    isSourceCurrent: async (event) => {
      const ids = eventSourceIds(event);
      if (!ids.length) return false;
      return readGate.isCurrentForEventIds(ids);
    },
    // 轻互动必须作为真实 stage3 候选进入统一槽/动作与作息门；
    // 未建立 Hub 时明确失败，不旁路本地直发。
    runWork: async (options, work) => {
      const hub = stage3State.instance;
      if (!hub?.runWork) {
        const error = new Error("stage3 hub unavailable");
        error.code = "STAGE3_BLOCKED";
        throw error;
      }
      return hub.runWork(options, work);
    },
    logger,
  });

  // 入站消息同时记入 hub ActivityService（care/takeover/夜间联系的真实来源）。
  // 按 eventId 幂等；没有合法 sourceKey/route 时明确跳过，不伪造来源。
  async function noteStage3User(event) {
    if (!event?.fact?.route || event.fact.route.platform === "local") return;
    const routeId = routeIdForEvent(event);
    if (!routeId) return;
    const ids = eventSourceIds(event);
    if (!ids.length) return;
    const keys = await readGate.sourceKeysForEventIds(ids);
    const sourceKey = Array.isArray(keys) ? keys[0] : null;
    if (!sourceKey) return;
    const result = await stage3Activity.noteUser({
      routeId,
      eventId: event.ledgerEventId ?? ids[0],
      sourceKey,
      text: String(event.text ?? ""),
      effective: event.interactionEligible !== false,
    });
    if (!result?.ok) {
      safeLog(logger, "warn", `stage3 activity noteUser skipped: ${result?.code ?? "unknown"}`);
    }
  }

  async function handleRecallEvent(adapter, event) {
      const recalledRouteId = routeIdForEvent(event);
      const platformEventId = event.fact?.platformEventId ?? null;
      // 感知与年库统一 ledger 事件 ID；平台消息 ID 先经来源登记解析。
      const resolved = platformEventId
        ? await readGate.resolveEventIdsForPlatformMessageIds([platformEventId])
        : [];
      const decision = perception.onRecall({
        routeIds: recalledRouteId ? [recalledRouteId] : [],
        eventIds: resolved.length
          ? resolved
          : platformEventId
            ? [String(platformEventId)]
            : [],
      });
      const handled = await hub.handleRecallNotice(event.fact, {
        config: getConfig(),
      });
      if (!handled.ok) {
        safeLog(logger, "warn", "recall projection failed", handled?.message);
        return { status: "failed" };
      }
      if (decision.regenerate && recalledRouteId) {
        // 只清内存缓存；未发出的旧草稿在发送前会因来源已失效被 verifyAllowed 拦截，已发送/unknown 不回滚。
        engine?.invalidateRouteCaches?.([recalledRouteId]);
      }
      if (recalledRouteId) {
        const recalledIds = resolved.length
          ? resolved
          : platformEventId
            ? [String(platformEventId)]
            : [];
        await followUp
          .cancelForSource({
            routeId: recalledRouteId,
            eventIds: recalledIds,
            reason: "source_withdrawn",
          })
          .catch((error) =>
            safeLog(logger, "warn", "follow-up source cancel failed", error),
          );
        if (goodnight) {
          await goodnight
            .cancelForRoute(recalledRouteId, "source_withdrawn")
            .catch((error) =>
              safeLog(logger, "warn", "goodnight source cancel failed", error),
            );
        }
      }
      safeLog(logger, "debug", "recall perception", decision);
      return { status: "handled", recall: handled.value.status };
  }

  async function handleMessageSentEvent(adapter, event) {
      // 本程序/本账号发送回声：先归类，绝不作为新的用户指令或聊天轮次。
      let outcome;
      try {
        outcome = await messageSent.handle({ adapter, event });
      } catch (error) {
        safeLog(logger, "warn", "message_sent handling failed", error);
        return { status: "handled", selfMessage: "uncertain", reason: "handler_failed" };
      }
      const acceptedEventId =
        outcome?.ingress?.eventId ?? event?.ledgerEventId ?? null;
      // 标准入口已把回声登记入账；只在确认是外发回声时标记已处理。
      if (acceptedEventId) {
        await markProcessed(
          acceptedEventId,
          outcome?.selfMessage === "external_self" ? "handled" : "suppressed",
        );
      }
      return outcome;
  }

  async function handleTrustedNoticeEvent(adapter, event) {
      // 可信通知不是用户聊天文本：账本已由标准 Ingress 唯一登记；这里只交
      // 初见场景或自涉取消，绝不进入 batcher/Engine、不 noteUser、不重置关系。
      const noticeEvent = {
        ...event,
        ledgerEventId: event?.ledgerEventId ?? null,
        sourceEventIds: [event?.ledgerEventId],
      };
      let outcome;
      try {
        outcome = FIRST_CONTACT_KINDS.includes(noticeEvent.fact.kind)
          ? await firstContact.ingest(noticeEvent)
          : await firstContact.cancelForSelfNotice(noticeEvent.fact);
      } catch (error) {
        safeLog(logger, "warn", "first contact handling failed", error);
        return { status: "failed" };
      }
      try {
        groupParticipation?.observeLifecycle(noticeEvent.fact);
      } catch (error) {
        safeLog(logger, "warn", "group lifecycle handling failed", error);
      }
      await markProcessed(
        noticeEvent.ledgerEventId,
        outcome?.ok && outcome.value?.status !== "failed"
          ? "handled"
          : "suppressed",
      );
      return {
        status: "handled",
        firstContact: outcome?.ok ? outcome.value : { error: outcome?.code },
      };
  }

  async function handlePokeEvent(adapter, event) {
      // poke 不是聊天消息：账本已由标准 Ingress 唯一登记；只有真正采集到
      // ledger/source 的 poke 才能进入轻互动；未采集不洗白、不拍回。
      const pokeEvent = {
        ...event,
        ledgerEventId: event?.ledgerEventId ?? null,
        sourceEventIds: [event?.ledgerEventId],
      };
      let interaction;
      try {
        interaction = await interactions.handlePoke({ adapter, event: pokeEvent });
      } catch (error) {
        safeLog(logger, "warn", "local poke interaction failed", error);
        interaction = { status: "failed", code: error?.code ?? "INTERACTION_FAILED" };
      }
      if (pokeEvent.ledgerEventId) {
        await markProcessed(
          pokeEvent.ledgerEventId,
          interaction.status === "sent" ? "handled" : "suppressed",
        );
      }
      return { status: "handled", interaction };
  }

  async function handleMessageInPreHooks(adapter, event) {
      // 等待期真实用户先说话：独立欢迎立即取消，只走既有正常首轮一次。
      try {
        await firstContact.cancelForInput(event);
      } catch (error) {
        safeLog(logger, "warn", "first contact cancel failed", error);
      }
      // 用户重新开口：只撤销尚未外发的晚安 pending；在途 sending 等真实 settle。
      try {
        await goodnight?.cancelForInput(event);
      } catch (error) {
        safeLog(logger, "warn", "goodnight cancel failed", error);
      }
      const preferenceMatch = goodnightPreference.match(event);
      if (preferenceMatch) {
        return goodnightPreference.handle(adapter, event);
      }
      const bindingMatch = bindingRouter.match(event);
      if (bindingMatch) {
        return bindingRouter.handle(adapter, event);
      }
      const bindingPlatform = event.fact.route?.platform;
      if (
        ["onebot", "qq"].includes(bindingPlatform) &&
        event.fact.route?.conversationType !== "private" &&
        (bindingRouter.isBindingShaped(event) ||
          goodnightPreference.isShaped(event))
      ) {
        return { status: "suppressed" };
      }
      return null;
  }

  async function handleGenericEvent(adapter, event) {
    const ledgerEventId = event?.ledgerEventId ?? null;
    if (event?.fact) {
      if (event.fact.kind === "message") {
        const observed = await hub.observeInbound({
          fact: event.fact,
          eventId: ledgerEventId,
        });
        if (!observed.ok) {
          const routeId = routeIdForEvent(event);
          if (routeId) hub.markRouteBlocked(routeId, "source_observe_failed");
          safeLog(logger, "warn", "inbound source observe failed", observed.message);
          return { status: "failed" };
        }
        // 明确 @ 本 bot 的群消息可有一次本地表情回应；不阻塞正常聊天，
        // 真实调用仍走 delivery plan/attempt 与能力声明。
        void interactions.handleMessage({ adapter, event }).catch((error) => {
          safeLog(logger, "warn", "local reaction interaction failed", error);
        });
        // 群参与只观察已由 ingress/observeInbound 登记来源的合法消息；
        // 必须在普通互动资格提前 return 之前，否则未 @ 的合法采集永远
        // 到不了本地统计。观察本身不发送、不调用模型、不阻塞消息。
        try {
          await groupParticipation?.observe(event, {
            sourceKey: observed.value.key,
            sourceEventId: ledgerEventId,
          });
        } catch (error) {
          safeLog(logger, "warn", "group participation observe failed", error);
        }
        // 旁听学习只消费已成功入账的来源事实；默认 listen.enabled=false
        // 时这里完全不执行，保持旧行为。观察与后续执行均不阻塞当前互动。
        const passiveConfig = getConfig();
        const passiveRouteId = routeIdForEvent(event);
        const passiveText = typeof event.text === "string" ? event.text.trim() : "";
        if (
          passiveRouteId &&
          passiveText &&
          event.fact &&
          !isSelfFact(event.fact) &&
          passiveLegacyAllowed(passiveConfig) &&
          passiveApplyMode(passiveConfig) !== "off"
        ) {
          void backgroundAttention
            .observe({
              personaId: String(
                passiveConfig.persona?.package ||
                  passiveConfig.persona?.name ||
                  "default",
              ),
              routeId: passiveRouteId,
              eventId: ledgerEventId,
              sourceKey: observed.value.key,
              sourceVersion: observed.value.version ?? 1,
              speakerId: event.senderId ?? event.userId ?? null,
              speakerLinkId: event.senderId ?? event.userId ?? null,
              platformMessageId:
                event.fact?.platformEventId ?? event.fact?.messageId ?? null,
              text: passiveText,
              metadata: event.metadata ?? {},
            })
            .catch((error) => {
              safeLog(logger, "warn", "passive learning observe failed", error);
            });
        }
      }
      const gateConfig = getConfig();
      const restrictedSupport = restrictedLocalSupportDanger(event, gateConfig);
      if (
        (event.interactionEligible === false ||
          !canInteractEvent(gateConfig, event)) &&
        !restrictedSupport
      ) {
        await markProcessed(ledgerEventId, "suppressed");
        return { status: "suppressed" };
      }
    }
    const current = getConfig();
    const restrictedSupport = restrictedLocalSupportDanger(event, current);
    if (current.policy?.paused) {
      await markProcessed(ledgerEventId, "suppressed");
      return { status: "suppressed" };
    }
    if (
      !replyFlow.conversationAllowed(event, current.policy) &&
      !restrictedSupport
    ) {
      await markProcessed(ledgerEventId, "suppressed");
      return { status: "suppressed" };
    }
    if (event?.fact) {
      const decision = await hub.canDeliver(event, { config: current, gate });
      if (
        !decision.allowed &&
        !(
          restrictedSupport &&
          RESTRICTED_SUPPORT_LIST_REASONS.has(decision.reason)
        )
      ) {
        await markProcessed(ledgerEventId, "suppressed");
        return { status: "suppressed" };
      }
    }
    // 新 typed 纠正一旦进入真实互动轮，就先把明确更正落成带来源的新修订，
    // 让旧媒体任务的 pending 槽失效，不等 provider/旧 ASR 占槽结束。
    try {
      await noteInputMediaInbound({ event });
    } catch (error) {
      safeLog(logger, "warn", "input media correction note failed", error);
    }

    if (event.channel !== "local") {
      // 过渡期：标准入口 accepted 后由兼容处理器喂现有 batcher，保持键/合并/打断。
      const result = feedLegacyBatcher({
        batcher,
        legacyEvent: event,
        adapter,
        status: "accepted",
      });
      if (["batched", "supplemented"].includes(result.status)) {
        try {
          await activity.noteUser(event);
        } catch (error) {
          safeLog(logger, "warn", "chat activity update failed", error);
        }
        try {
          await noteStage3User(event);
        } catch (error) {
          safeLog(logger, "warn", "stage3 activity noteUser failed", error);
        }
      } else if (result.status === "duplicate" || result.status === "cancelled") {
        await markProcessed(ledgerEventId, "suppressed");
      }
      return result;
    }

    const key = event.id
      ? `${event.channel}:${event.id}`
      : `${event.channel}:${Date.now()}:${Math.random()}`;
    if (receivedEvents.has(key)) return receivedEvents.get(key);
    if (inflightEvents.has(key)) return inflightEvents.get(key);
    const operation = (async () => {
      try {
        await activity.noteUser(event);
      } catch (error) {
        safeLog(logger, "warn", "chat activity update failed", error);
      }
      const outcome = await runStage3Passive(event, (scope) =>
        coordinator.submit({
          event,
          adapter,
          scope: event?.channel === "local" ? null : (scope ?? null),
          onStatus: (status, extra) => rememberEvent(key, { status, ...extra }),
        }),
      );
      rememberEvent(key, outcome);
      await markProcessed(
        ledgerEventId,
        ["suppressed", "duplicate"].includes(outcome?.status)
          ? "suppressed"
          : "handled",
      );
      return outcome;
    })();
    inflightEvents.set(key, operation);
    try {
      return await operation;
    } finally {
      inflightEvents.delete(key);
    }
  }

  // BridgeModuleManager 模块事件 → 既有 Ingress/Router 单链。每个实例只
  // 构建一个 sink，legacyEvent 到 adapter 的映射用于 Router 上下文回查，
  // 不建立第二套连接/第二权威；事件串行进入 sink，保持同 route 串行。
  function getModuleLegacySink(instanceId, moduleId, epoch, adapter) {
    const existing = moduleSinkByInstance.get(instanceId);
    if (
      existing &&
      existing.moduleId === moduleId &&
      existing.epoch === epoch &&
      existing.adapter === adapter
    ) {
      return existing.sink;
    }
    const namespace =
      adapter?.target?.()?.namespace &&
      typeof adapter.target().namespace === "string"
        ? adapter.target().namespace
        : "default";
    const sink = createLegacyEventSink({
      ingress,
      router,
      bridgeId: `${moduleId}:${instanceId}`,
      instanceId,
      instanceEpoch:
        Number.isInteger(epoch) && epoch >= 0 ? epoch : 0,
      platform: "onebot",
      namespace,
      onLegacyEvent: (legacyEvent) =>
        handleLegacyFallbackEvent(adapter, legacyEvent),
    });
    moduleSinkByInstance.set(instanceId, {
      moduleId,
      epoch,
      adapter,
      sink,
    });
    return sink;
  }

  function queueModuleBridgeEvent(envelope) {
    if (!envelope || typeof envelope !== "object") return;
    const { moduleId, instanceId, epoch, event } = envelope;
    if (!event || typeof event !== "object") return;
    const adapter = event.adapter ?? null;
    if (adapter && typeof adapter === "object") {
      const listed = adapter.target?.() ?? {};
      const previous = moduleAdapterByInstance.get(instanceId);
      if (
        !previous ||
        previous.adapter !== adapter ||
        previous.epoch !== epoch
      ) {
        moduleSinkByInstance.delete(instanceId);
      }
      moduleAdapterByInstance.set(instanceId, {
        adapter,
        moduleId,
        instanceId,
        epoch,
        namespace:
          typeof listed.namespace === "string" && listed.namespace.trim()
            ? listed.namespace
            : "default",
        platform:
          typeof listed.platform === "string" && listed.platform.trim()
            ? listed.platform
            : "onebot",
      });
      if (!moduleOneBotPrimaryInstanceId) {
        moduleOneBotPrimaryInstanceId = instanceId;
      }
    }
    if (event.kind === "legacy-event") {
      const legacyEvent = event.legacyEvent;
      if (!adapter || !legacyEvent || typeof legacyEvent !== "object") return;
      moduleLegacyAdapters.set(legacyEvent, adapter);
      const sink = getModuleLegacySink(instanceId, moduleId, epoch, adapter);
      moduleEventChain = moduleEventChain
        .then(() => sink(legacyEvent))
        .catch((error) => {
          safeLog(logger, "warn", "bridge module event failed", error);
          return null;
        });
      return;
    }
    if (event.kind === "friend-request") {
      if (!adapter || !event.fact) return;
      moduleEventChain = moduleEventChain
        .then(() => friendRequests.ingest(event.fact))
        .then((result) => {
          if (result && result.ok === false) {
            safeLog(logger, "warn", `friend request pending: ${result.code}`);
          }
          return result;
        })
        .catch((error) => {
          safeLog(logger, "warn", "bridge module friend request failed", error);
          return null;
        });
      return;
    }
    if (event.kind === "adapter-status") {
      try {
        refreshBotRoute();
      } catch (error) {
        safeLog(logger, "warn", "bridge module route refresh failed", error);
      }
      if (moduleOwnerChangeHandler) {
        const ownerKey = `${adapter?.target?.().namespace ?? "default"}:${
          adapter?.observedAccountId ?? ""
        }`;
        if (ownerKey !== lastModuleOwnerKey) {
          lastModuleOwnerKey = ownerKey;
          try {
            moduleOwnerChangeHandler();
          } catch (error) {
            safeLog(logger, "warn", "bridge module owner handler failed", error);
          }
        }
      }
    }
  }

  // 缺少原生 platformEventId 的消息不能合成标准键：留在旧路径，
  // 先经旧 ingress 采集门，再由兼容处理器喂 batcher（保持旧账本键/幂等）。
  function adapterForLegacyEvent(event) {
    const mapped =
      event && typeof event === "object"
        ? moduleLegacyAdapters.get(event)
        : null;
    if (mapped) return mapped;
    return event?.channel === "qq" ? qqModule.adapter : bridges.primary;
  }

  function admittedLegacyEvent(context) {
    return {
      ...context.legacyEvent,
      ...(context.eventId
        ? {
            ledgerEventId: context.eventId,
            sourceEventIds: [context.eventId],
          }
        : {}),
    };
  }

  async function handleLegacyFallbackEvent(adapter, legacyEvent) {
    const richEvent = {
      ...legacyEvent,
      fact: legacyEvent.fact ?? legacyEvent,
      channel: legacyEvent.channel ?? adapter.channel,
      interactionEligible: legacyEvent.interactionEligible !== false,
    };
    const factKind = richEvent.fact?.kind;
    if (
      factKind === "message" &&
      richEvent.fact.direction === "in" &&
      ["onebot", "qq"].includes(richEvent.fact.route?.platform)
    ) {
      const preHooks = await handleMessageInPreHooks(adapter, richEvent);
      if (preHooks) return preHooks;
    }
    // 旧路径：canCollect/not_collected/duplicate 仍由旧 ingress 判定。
    let accepted;
    try {
      accepted = await ingress.accept(richEvent.fact);
    } catch (error) {
      safeLog(logger, "warn", "legacy ledger ingress failed", error);
      return { status: "failed" };
    }
    if (!accepted?.ok) {
      safeLog(logger, "warn", "legacy ledger ingress rejected", accepted?.message);
      return { status: "failed" };
    }
    if (accepted.value.status === "not_collected") {
      return { status: "suppressed" };
    }
    if (accepted.value.status === "duplicate") {
      return { status: "duplicate" };
    }
    const event = {
      ...richEvent,
      ledgerEventId: accepted.value.eventId,
      sourceEventIds: [accepted.value.eventId],
    };
    if (factKind === "recall") return handleRecallEvent(adapter, event);
    if (factKind === "message_sent") return handleMessageSentEvent(adapter, event);
    if (factKind === "poke") return handlePokeEvent(adapter, event);
    if (event.fact && isTrustedNoticeFact(event.fact)) {
      return handleTrustedNoticeEvent(adapter, event);
    }
    return handleGenericEvent(adapter, event);
  }

  // 装配：Bridge 模块 → Manager/Fleet → Ingress（唯一账本）→ Router（只接
  // accepted；同 route 串行、跨 route 并行）→ 现有 Hub/Core/Gateway。
  router.register("message.received", async (context) => {
    const adapter = adapterForLegacyEvent(context.legacyEvent);
    const preHooks = await handleMessageInPreHooks(
      adapter,
      admittedLegacyEvent(context),
    );
    if (preHooks) {
      if (
        context.eventId &&
        ["handled", "suppressed"].includes(preHooks.status)
      ) {
        await markProcessed(context.eventId, preHooks.status);
      }
      return;
    }
    return handleGenericEvent(adapter, admittedLegacyEvent(context));
  });

  router.register("message.sent", async (context) => {
    const adapter = adapterForLegacyEvent(context.legacyEvent);
    const event = admittedLegacyEvent(context);
    // 用原始富事件（fact.kind 仍为 message_sent）做回声分类/接管；
    // 账本事件可能是标准转换后的 message/out，不用于分类。
    if (context.legacyEvent?.fact?.kind === "message_sent") {
      return handleMessageSentEvent(adapter, event);
    }
    return handleGenericEvent(adapter, event);
  });

  router.register("message.recalled", async (context) => {
    const adapter = adapterForLegacyEvent(context.legacyEvent);
    return handleRecallEvent(adapter, admittedLegacyEvent(context));
  });

  router.register("poke", async (context) => {
    const adapter = adapterForLegacyEvent(context.legacyEvent);
    return handlePokeEvent(adapter, admittedLegacyEvent(context));
  });

  for (const kind of ["friend.added", "group.member"]) {
    router.register(kind, async (context) => {
      const adapter = adapterForLegacyEvent(context.legacyEvent);
      const event = admittedLegacyEvent(context);
      if (event.fact && isTrustedNoticeFact(event.fact)) {
        return handleTrustedNoticeEvent(adapter, event);
      }
      return handleGenericEvent(adapter, event);
    });
  }

  for (const kind of ["friend.request", "presence.typing", "reaction"]) {
    router.register(kind, async (context) => {
      const adapter = adapterForLegacyEvent(context.legacyEvent);
      return handleGenericEvent(adapter, admittedLegacyEvent(context));
    });
  }

  async function startModule(module, name) {
    try {
      await module.start();
    } catch (error) {
      safeLog(logger, "error", `${name} adapter failed to start`, error);
    }
  }

  async function reconnect() {
    typing.stopAll();
    if (bridgeControlPlane === "modules") {
      const errors = [];
      let closeResult = null;
      try {
        closeResult = await bridgeModuleManager.close();
      } catch (error) {
        errors.push(`OneBot 模块停止: ${error?.message ?? "失败"}`);
      }
      for (const item of closeResult?.modules ?? []) {
        if (item && item.ok === false) {
          errors.push(
            `${item.moduleId ?? "module"}: ${item.error?.message ?? "停止失败"}`,
          );
        }
      }
      let reconcileResult = null;
      try {
        reconcileResult = await bridgeModuleManager.reconcile();
      } catch (error) {
        errors.push(`OneBot 模块启动: ${error?.message ?? "失败"}`);
      }
      for (const item of reconcileResult?.modules ?? []) {
        if (item && item.ok === false) {
          errors.push(
            `${item.moduleId ?? "module"}: ${item.error?.message ?? "启动失败"}`,
          );
        }
        for (const instance of item?.instanceResults ?? []) {
          if (instance && instance.ok === false) {
            errors.push(
              `${item.moduleId ?? "module"}/${instance.instanceId ?? "instance"}: ${
                instance.error?.message ?? "启动失败"
              }`,
            );
          }
        }
      }
      try {
        qzoneEdge.invalidateSession?.();
      } catch (error) {
        safeLog(logger, "warn", "qzone session invalidate after reconnect failed", error);
      }
      refreshBotRoute();
      return {
        status: errors.length ? "partial" : "ok",
        errors,
        qq: await qqModule.status(),
        onebot: await bridges.status(),
      };
    }
    await Promise.allSettled([qqModule.stop(), onebotModule.stop()]);
    const results = await Promise.allSettled([
      qqModule.start(),
      onebotModule.start(),
    ]);
    const errors = results
      .map((result, index) =>
        result.status === "rejected"
          ? `${index === 0 ? "QQ" : "OneBot"}: ${result.reason?.message ?? "启动失败"}`
          : null,
      )
      .filter(Boolean);
    try {
      qzoneEdge.invalidateSession?.();
    } catch (error) {
      safeLog(logger, "warn", "qzone session invalidate after reconnect failed", error);
    }
    refreshBotRoute();
    return {
      status: errors.length ? "partial" : "ok",
      errors,
      qq: await qqModule.status(),
      onebot: await bridges.status(),
    };
  }

  refreshBotRoute();
  autonomy = new Autonomy({
    root: stateRoot,
    getConfig,
    qzone,
    logger,
    chat: budgetedChat,
    weather: capabilityHost.weather,
    stage3,
    route: botRoute,
  });
  // 不调用 autonomy.init()/start()：旧空间定时生产的唯一 owner 已交给
  // qzoneScenario；保留实例仅为 Web 状态展示与显式转发入口。

  async function persistConfig(root, patch, options) {
    return controller.setConfig(await saveConfig(root, patch, options));
  }

  async function onConfigChanged(next, { policyOnly = false } = {}) {
    controller.setConfig(next);
    if (!policyOnly) {
      await qzoneScenario.reconcile();
      await bridges.reconcile();
      refreshBotRoute();
    }
  }

  const disableWebEnv =
    process.env.CLOTHO_DISABLE_WEB !== undefined
      ? process.env.CLOTHO_DISABLE_WEB
      : process.env.ALICE_DISABLE_WEB;
  const disableWeb = process.argv.includes("--no-web") || disableWebEnv === "1";
  let server = null;
  if (disableWeb) {
    console.log("Web 控制台已禁用，OneBot 和后台任务继续运行。");
  } else {
    server = createWebServer({
      root: ROOT,
      stateRoot,
      getConfig,
      saveConfig: persistConfig,
      store,
      engine: runtimeEngine,
      adapters: { qq: qqModule, onebot: bridges },
      bridgeModuleManager:
        bridgeControlPlane === "modules" ? bridgeModuleManager : null,
      qzone,
      qzoneComments,
      autonomy,
      stickers,
      conversationState,
      userUnderstanding,
      memoryService,
      profileService,
      memoryCompat,
      profileCompat,
      candidateService,
      extensionCapabilities,
      personaPublishService,
      personaDraftService,
      reconnect,
      configChanged: onConfigChanged,
      governance: { hub, identity, lists, binding, friendRequests, sources, gate },
      debugSessions,
      rhythm,
      budget,
      actions,
      readGate,
      storage,
      backupManager,
      cutoverService,
      logger,
    });

    let address;
    try {
      address = await listenLocal(
        server,
        controller.getConfig().port ?? defaultConfig.port,
      );
    } catch (error) {
      if (error?.code === "EADDRINUSE") {
        console.error(
          `端口 ${controller.getConfig().port} 已被占用。关闭占用该端口的程序，或在 data/config.json 中修改 port。`,
        );
        process.exitCode = 1;
        return;
      }
      throw error;
    }

    const url = `http://127.0.0.1:${address.port}/#token=${encodeURIComponent(
      server.consoleToken,
    )}`;
    console.log(`bot-clotho 控制台：${url}`);
    console.log("控制台仅监听 127.0.0.1。上面的随机令牌只保存在当前浏览器会话。");
  }

  if (bridgeControlPlane === "modules") {
    // modules 只启动状态里显式 enabled/desiredEnabled 的模块/实例；
    // 不自动导入或启用旧 config.onebot，不建立第二条连接。
    try {
      const result = await bridgeModuleManager.reconcile();
      for (const item of result?.modules ?? []) {
        if (item && item.ok === false) {
          safeLog(
            logger,
            "error",
            `bridge module ${item.moduleId ?? "unknown"} failed to reconcile`,
            item.error,
          );
        }
      }
    } catch (error) {
      safeLog(logger, "error", "bridge modules reconcile failed", error);
    }
  } else {
    await Promise.all([
      startModule(qqModule, "QQ"),
      startModule(onebotModule, "OneBot"),
    ]);
  }
  refreshBotRoute();
  await followUp.start();
  await scenarioScheduler.start();
  await backgroundRunner.start();

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.log(`收到 ${signal}，正在停止…`);
    gate.setReady(false);
    batcher.stop();
    typing.stopAll();
    await backgroundObserver.flush().catch(() => {});
    await backgroundRunner.stop();
    backgroundObserver.close();
    await userUnderstanding.stop();
    if (server) {
      server.closeIdleConnections?.();
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await Promise.allSettled([
      autonomy.stop(),
      qzoneComments.stop(),
      qzoneScenario.stop(),
      scenarioScheduler.stop(),
      followUp.stop(),
      bridgeControlPlane === "modules"
        ? bridgeModuleManager.close()
        : qqModule.stop(),
      bridgeControlPlane === "modules" ? Promise.resolve() : onebotModule.stop(),
      qzone.stop(),
    ]);
    await Promise.allSettled([...inflightEvents.values()]);
    // 先停初见/群参与的等待候选；已 started 的真实发送仍由 stage3 等待
    // settle，不在关闭时伪造取消。
    await groupParticipation?.close();
    firstContact.close();
    await goodnight?.close();
    await stage3.close();
    await firstContact.drain();
    await groupParticipation?.drain();
    await goodnight?.drain();
    await debugSessions.close();
    if (actions) await actions.close();
    await backupManager?.close();
    backupManager = null;
    await Promise.allSettled([
      engine.flushMemory({ timeoutMs: 2000 }),
      conversationState.flush(),
      userUnderstanding.flush(),
    ]);
    await Promise.allSettled([
      vectorRuntime.close(),
      store.close(),
    ]);
    await Promise.allSettled([
      stickers?.stop?.(),
      resources.cleanupTemporaryFiles(),
    ]);
    await storage.close();
  }

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      shutdown(signal)
        .catch((error) => safeLog(logger, "error", "Shutdown failed", error))
        .finally(() => process.exit());
    });
  }
}

const entry = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entry === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    safeLog(console, "error", "bot-clotho 启动失败", error);
    process.exitCode = 1;
  });
}
