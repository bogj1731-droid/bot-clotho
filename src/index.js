import path from "node:path";
import { fileURLToPath } from "node:url";

import { OneBotAdapter } from "./adapters/onebot.js";
import { QQAdapter } from "./adapters/qq.js";
import { chat as aiChat } from "./ai.js";
import { Autonomy } from "./autonomy.js";
import { ChatActivityTracker, IdleExitScheduler } from "./chat-activity.js";
import { ChatExitManager } from "./chat-exit.js";
import { defaultConfig, loadConfig, saveConfig } from "./config.js";
import { ConversationState } from "./conversation-state.js";
import {
  ConversationDeliveryQueue,
  calculateReplyDelay,
  conversationDeliveryKey,
  deliverPlannedReply,
  planReplySegments,
  segmentReply,
} from "./delivery.js";
import { Engine } from "./engine.js";
import { FollowUpScheduler } from "./follow-up.js";
import { MemoryManager } from "./memory.js";
import {
  BatchCancelledError,
  MessageBatcher,
  eventHistoryText,
  isBatchCancelled,
  sleepWithSignal,
} from "./message-batcher.js";
import { QzoneCommentsManager } from "./qzone-comments.js";
import { QzonePublisher } from "./qzone.js";
import { createWebServer, listenLocal } from "./server.js";
import { StickerLibrary } from "./stickers.js";
import { Store } from "./store.js";
import {
  eventSourceIds,
  routeForEvent,
  routeFromConversationKey,
  routeIdForEvent,
} from "./core/conversation.js";
import { ActionService } from "./hub/actions.js";
import { BudgetService } from "./hub/budget.js";
import {
  createBudgetedChat,
  createBudgetedWebSearch,
} from "./hub/budgeted-calls.js";
import { DebugController } from "./hub/debug-controller.js";
import {
  createEventRuntimeContext,
  currentRuntimeContext,
  runWithRuntimeContext,
} from "./hub/runtime-context.js";
import { IngressService } from "./hub/ingress.js";
import { LocalChatService } from "./hub/local-chat.js";
import {
  canCollectEvent,
  canInteractEvent,
  loadRuntimeGate,
} from "./hub/runtime-policy.js";
import { BindingCommandRouter } from "./hub/binding-commands.js";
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
import { TypingIndicator } from "./typing.js";
import { UserUnderstanding } from "./user-understanding.js";
import { WebSearchClient } from "./web-search.js";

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

export function createReplyFlow({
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

  function conversationAllowed(event, policy) {
    const allowedUsers = Array.isArray(policy?.allowedUsers) ? policy.allowedUsers : [];
    const allowedGroups = Array.isArray(policy?.allowedGroups) ? policy.allowedGroups : [];
    if (allowedUsers.length && !allowedUsers.includes(event.userId)) return false;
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
    if (latest.policy?.paused || !conversationAllowed(event, latest.policy)) {
      notify("suppressed");
      return { status: "suppressed", sentSegments: [] };
    }
    if (governance?.hub) {
      const decision = await governance.hub.canDeliver(event, {
        config: latest,
        gate: governance.gate ?? null,
      });
      if (!decision.allowed) {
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
    const segmentSettings = latest.replyPacing ?? {};
    const planned =
      segmentation && latest.replyDelay?.enabled !== false
        ? planReplySegments(reply, { event, settings: segmentSettings })
        : [{ index: 0, total: 1, text: String(reply?.text ?? "") }];
    const delayMs =
      Number.isFinite(delayOverride) && delayOverride >= 0
        ? delayOverride
        : calculateReplyDelay(segmentReply(reply, planned[0]), latest.replyDelay, {
            random,
          });
    notify("delayed", { delayMs });
    const outcome = await deliverPlannedReply({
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
      send: (target, segmentReply) => adapter.send(target, segmentReply),
      isAllowed: () => {
        const current = getConfig();
        if (current.policy?.paused || !conversationAllowed(event, current.policy)) {
          return false;
        }
        if (governance?.hub) {
          const routeId = routeIdForEvent(event);
          if (routeId && governance.hub.isRouteBlocked(routeId)) return false;
        }
        return true;
      },
      verifyAllowed: readGate
        ? async () => {
            const current = getConfig();
            if (
              current.policy?.paused ||
              !conversationAllowed(event, current.policy)
            ) {
              return false;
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
              return await readGate.snapshotIsCurrent(
                reply.turn.sourceSnapshot,
              );
            }
            return await readGate.isCurrentForEventIds(
              eventSourceIds(event),
            );
          }
        : null,
      pauseBetween: (segmentIndex) =>
        sleep(
          calculateReplyDelay(
            segmentReply(reply, planned[segmentIndex]),
            latest.replyDelay,
            { random },
          ),
          signal,
        ),
      beforeFirstSend: beforeSend,
      afterSegmentSent,
      onStatus: notify,
    });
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

  async function processEvent(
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
    const stopTyping = typing.start(event);
    try {
      const latest = getConfig();
      if (latest.policy?.paused || !conversationAllowed(event, latest.policy)) {
        return { status: "suppressed" };
      }
      if (governance?.hub) {
        const decision = await governance.hub.canDeliver(event, {
          config: latest,
          gate: governance.gate ?? null,
        });
        if (!decision.allowed) return { status: "suppressed" };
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

  return { conversationAllowed, deliverReply, processEvent };
}

async function main() {
  const logger = console;
  const stateRoot = process.env.ALICE_STATE_ROOT
    ? path.resolve(process.env.ALICE_STATE_ROOT)
    : ROOT;
  const gate = await loadRuntimeGate(stateRoot);
  const controller = createConfigController(await loadConfig(stateRoot));
  const baseGetConfig = controller.getConfig;
  const getConfig = () => gate.effectiveConfig(baseGetConfig());
  const delivery = new ConversationDeliveryQueue();
  const storage = new SqliteStorage(stateRoot);
  const store = new Store(stateRoot, { storage });
  await store.init();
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
  const budgetedChat = createBudgetedChat({
    chat: aiChat,
    budget,
    getConfig,
    debug: budgetDebugFacade,
  });

  const identity = new IdentityService(storage);
  const sources = new SourceService(storage);
  const sourcesInit = await sources.init();
  if (!sourcesInit.ok) {
    throw new Error(`治理日志不可用：${sourcesInit.message ?? sourcesInit.code}`);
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
  const perception = new Perception({ logger });
  let engine = null;
  let stickerLibrary = null;
  let qzonePublisher = null;
  const pendingStickerCleanup = new Set();
  const pendingQzoneCleanup = new Set();
  // 派生状态必须先于 hook/恢复构造：恢复投影也要走同一条真实清理链。
  const conversationState = new ConversationState({ root: stateRoot, logger, sources });
  await conversationState.init();
  const userUnderstanding = new UserUnderstanding({
    root: stateRoot,
    getConfig,
    chat: budgetedChat,
    logger,
    sources,
  });
  await userUnderstanding.init();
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
        if (operation?.kind === "delete") {
          await cleanupDeletedSources({
            storage,
            affectedSourceKeys,
            logger,
          });
          const deleteKeys = (Array.isArray(affectedSourceKeys) ? affectedSourceKeys : [])
            .map((key) => String(key ?? "").trim())
            .filter(Boolean);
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
  hub.registerRouteCancel(({ routeIds }) => {
    for (const routeId of routeIds) delivery.cancel(routeId);
  });

  // 恢复门之前的最后一步：动作候选与预算遗留必须已经收敛，debug 只存在
  // 内存中。顺序不能放到 setReady 之后，否则启动窗口内可能重放旧执行。
  const activityRef = { current: null };
  let actions = null;
  const debugSessions = new DebugController({
    onInvalidate: async ({ sessionId, scope, reason }) => {
      const routeIds = new Set();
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
      return canCollectEvent(getConfig(), event);
    },
  });
  const webSearchClient = new WebSearchClient({ getConfig, logger });
  const webSearch = createBudgetedWebSearch({
    client: webSearchClient,
    budget,
    getConfig,
    debug: debugSessions,
  });
  const chatExit = new ChatExitManager({ root: stateRoot, logger });
  await chatExit.init();
  const activity = new ChatActivityTracker({ root: stateRoot, logger });
  await activity.init();
  activityRef.current = activity;
  const stickers = new StickerLibrary({
    root: stateRoot,
    getConfig,
    logger,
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

  const sendGuard = async (event) =>
    hub.canDeliver(event, { config: getConfig(), gate });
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
  const qq = new QQAdapter({ getConfig, logger, guardSend: sendGuard });
  const onebot = new OneBotAdapter({
    getConfig,
    logger,
    guardSend: sendGuard,
    guardAction: actionGuard,
  });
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
  onebot.setFriendRequestHandler(async (fact) => {
    const result = await friendRequests.ingest(fact);
    if (!result.ok) {
      safeLog(logger, "warn", `friend request pending: ${result.code}`);
    }
    return result;
  });
  const typing = new TypingIndicator({ getConfig, adapter: onebot, logger });
  const qzoneComments = new QzoneCommentsManager({
    root: stateRoot,
    getConfig,
    onebot,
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
    onebot,
    onSent: () => qzoneComments.noteActivity(),
  });
  qzonePublisher = qzone;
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
  const memory = new MemoryManager({
    getConfig,
    store,
    logger,
    chat: budgetedChat,
  });
  let autonomy = null;
  let idleExit = null;
  let replyFlow = null;
  const followUp = new FollowUpScheduler({
    getConfig,
    state: chatExit.state,
    store,
    conversationState,
    deliver: (event, reply) =>
      replyFlow.deliverReply(onebot, event, reply, { segmentation: false }),
    isReady: () => onebot.status().ready === true,
    requireRoute: true,
    onTick: async () => {
      await Promise.allSettled([autonomy?.tick(), idleExit?.tick()]);
    },
    logger,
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
      stickers,
      memory,
      userUnderstanding,
      chatExit,
      conversationState,
      webSearch,
      qzoneComments,
      readGate,
      perception,
      sources,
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
  replyFlow = createReplyFlow({
    getConfig,
    engine: runtimeEngine,
    delivery,
    typing,
    activity,
    journal,
    governance: { hub, gate },
    readGate,
    logger,
  });
  const binding = new BindingService(identity);
  const bindingRouter = new BindingCommandRouter({
    binding,
    getConfig,
    gate,
    canDeliver: (event, options) => hub.canDeliver(event, options),
    logger,
  });
  const chatService = new LocalChatService({
    engine: runtimeEngine,
    journal,
    ingress,
    ledger: store.ledger,
    getConfig,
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
      const outcome = await replyFlow.processEvent(context.adapter, event, {
        signal,
        deferCommit: true,
        onBeforeSend,
        getSupplements,
        markSupplementsCommitted,
      });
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

  async function receive(adapter, event) {
    if (event?.fact?.kind === "recall") {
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
      safeLog(logger, "debug", "recall perception", decision);
      return { status: "handled", recall: handled.value.status };
    }
    if (event?.fact?.kind === "message" && event.fact.direction === "in") {
      const bindingMatch = bindingRouter.match(event);
      if (bindingMatch) {
        return bindingRouter.handle(adapter, event);
      }
      const bindingPlatform = event.fact.route?.platform;
      if (
        ["onebot", "qq"].includes(bindingPlatform) &&
        event.fact.route?.conversationType !== "private" &&
        bindingRouter.isBindingShaped(event)
      ) {
        return { status: "suppressed" };
      }
    }

    let ledgerEventId = null;
    if (event?.fact) {
      let accepted;
      try {
        accepted = await ingress.accept(event.fact);
      } catch (error) {
        safeLog(logger, "warn", "ledger ingress failed", error);
        return { status: "failed" };
      }
      if (!accepted?.ok) {
        safeLog(logger, "warn", "ledger ingress rejected", accepted?.message);
        return { status: "failed" };
      }
      if (accepted.value.status === "not_collected") {
        return { status: "suppressed" };
      }
      if (accepted.value.status === "duplicate") {
        return { status: "duplicate" };
      }
      ledgerEventId = accepted.value.eventId;
      event = {
        ...event,
        ledgerEventId,
        sourceEventIds: [ledgerEventId],
      };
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
      }
      if (
        event.interactionEligible === false ||
        !canInteractEvent(getConfig(), event)
      ) {
        await markProcessed(ledgerEventId, "suppressed");
        return { status: "suppressed" };
      }
    }
    const current = getConfig();
    if (current.policy?.paused || !replyFlow.conversationAllowed(event, current.policy)) {
      await markProcessed(ledgerEventId, "suppressed");
      return { status: "suppressed" };
    }
    if (event?.fact) {
      const decision = await hub.canDeliver(event, { config: current, gate });
      if (!decision.allowed) {
        await markProcessed(ledgerEventId, "suppressed");
        return { status: "suppressed" };
      }
    }

    if (event.channel !== "local") {
      const result = batcher.enqueue(event, { adapter });
      if (["batched", "supplemented"].includes(result.status)) {
        try {
          await activity.noteUser(event);
        } catch (error) {
          safeLog(logger, "warn", "chat activity update failed", error);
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
      const outcome = await replyFlow.processEvent(adapter, event, {
        onStatus: (status, extra) => rememberEvent(key, { status, ...extra }),
      });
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

  async function startAdapter(adapter, name) {
    try {
      await adapter.start((event) => receive(adapter, event));
    } catch (error) {
      safeLog(logger, "error", `${name} adapter failed to start`, error);
    }
  }

  async function reconnect() {
    typing.stopAll();
    await Promise.allSettled([qq.stop(), onebot.stop()]);
    const results = await Promise.allSettled([
      qq.start((event) => receive(qq, event)),
      onebot.start((event) => receive(onebot, event)),
    ]);
    const errors = results
      .map((result, index) =>
        result.status === "rejected"
          ? `${index === 0 ? "QQ" : "OneBot"}: ${result.reason?.message ?? "启动失败"}`
          : null,
      )
      .filter(Boolean);
    return {
      status: errors.length ? "partial" : "ok",
      errors,
      qq: await qq.status(),
      onebot: await onebot.status(),
    };
  }

  autonomy = new Autonomy({ root: stateRoot, getConfig, qzone, logger });
  await autonomy.init();

  async function persistConfig(root, patch) {
    return controller.setConfig(await saveConfig(root, patch));
  }

  async function onConfigChanged(next, { policyOnly = false } = {}) {
    controller.setConfig(next);
    if (!policyOnly) {
      await autonomy.reconcile();
      await qzoneComments.reconcile();
    }
  }

  const disableWeb =
    process.argv.includes("--no-web") || process.env.ALICE_DISABLE_WEB === "1";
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
      chatService,
      adapters: { qq, onebot },
      qzone,
      qzoneComments,
      autonomy,
      stickers,
      conversationState,
      userUnderstanding,
      reconnect,
      configChanged: onConfigChanged,
      governance: { hub, identity, lists, binding, friendRequests, sources, gate },
      debugSessions,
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
    console.log(`Alice 控制台：${url}`);
    console.log("控制台仅监听 127.0.0.1。上面的随机令牌只保存在当前浏览器会话。");
  }

  await Promise.all([startAdapter(qq, "QQ"), startAdapter(onebot, "OneBot")]);
  await qzoneComments.start();
  await autonomy.start();
  await followUp.start();
  await userUnderstanding.start();

  let closing = false;
  async function shutdown(signal) {
    if (closing) return;
    closing = true;
    console.log(`收到 ${signal}，正在停止…`);
    gate.setReady(false);
    batcher.stop();
    typing.stopAll();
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
      followUp.stop(),
      qq.stop(),
      onebot.stop(),
      qzone.stop(),
    ]);
    await Promise.allSettled([...inflightEvents.values()]);
    await debugSessions.close();
    if (actions) await actions.close();
    await Promise.allSettled([
      engine.flushMemory({ timeoutMs: 2000 }),
      conversationState.flush(),
      userUnderstanding.flush(),
    ]);
    await store.close();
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
    safeLog(console, "error", "Alice 启动失败", error);
    process.exitCode = 1;
  });
}
