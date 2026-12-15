import { chat as defaultChat } from "./ai.js";
import { followUpDefaults } from "./config.js";
import { conversationStateKey } from "./conversation-state.js";
import { STYLE_CONTRACT } from "./style.js";
import { conversationKeyFor, routeFromConversationKey } from "./core/conversation.js";
import { routeKey } from "./core/keys.js";
import { buildExpressionPlan } from "./gateway/expression-plan.js";
import { loadPersonaSnapshot } from "./persona/loader.js";
import { buildCandidate, personaDescriptor } from "./hub/candidates/catalog.js";
import {
  createBudgetCheck,
  createGateContext,
  createRhythmCheck,
} from "./hub/candidates/integration.js";

const MAX_FOLLOW_UP_ATTEMPTS = 3;

function settingsFor(config) {
  return {
    ...followUpDefaults,
    ...(config?.followUp ?? {}),
    quietHours: {
      ...followUpDefaults.quietHours,
      ...(config?.followUp?.quietHours ?? {}),
    },
  };
}

function contextText(history, text) {
  const lines = Array.isArray(history)
    ? history.map((message) => {
        const role = message.role === "user" ? "用户" : "角色";
        return `${role}：${String(message.content ?? "").slice(0, 300)}`;
      })
    : [];
  if (typeof text === "string" && text.trim()) {
    lines.push(`用户：${text.trim().slice(0, 300)}`);
  }
  return lines.slice(-20).join("\n") || "（无）";
}

function profileLabels(value, labels, limit = 4) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value)]
    .filter((item) => Object.hasOwn(labels, item))
    .map((item) => labels[item])
    .slice(0, limit);
}

function unfinishedTexts(value, limit = 4) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) =>
      typeof item === "string"
        ? item
        : typeof item?.text === "string" &&
            item.status !== "done" &&
            item.status !== "cancelled"
          ? item.text
          : "",
    )
    .filter((item) => item.trim())
    .map((item) => item.trim().slice(0, 160))
    .slice(0, limit);
}

function memeTexts(value, limit = 4) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) =>
      typeof item === "string"
        ? item
        : typeof item?.text === "string"
          ? item.text
          : "",
    )
    .filter((item) => item.trim())
    .map((item) => item.trim().slice(0, 80))
    .slice(0, limit);
}

const PROFILE_PREFERENCE_LABELS = Object.freeze({
  short_replies: "喜欢短句",
  direct_tone: "偏好直接表达",
  gentle_tone: "偏好温和语气",
  no_nickname: "不喜欢昵称或称呼",
  no_teasing: "不喜欢被调侃玩梗",
  no_topic_push: "不希望被追问特定话题",
});

const PROFILE_BOUNDARY_LABELS = Object.freeze({
  nickname: "不要擅自使用昵称",
  joke: "不要拿玩笑或玩梗越界",
  topic: "不要追问他明确避开的话题",
  contact_frequency: "不要频繁催促或连续找",
});

const USER_EMOTION_LABELS = Object.freeze({
  neutral: "平静",
  happy: "开心",
  excited: "兴奋",
  sad: "难过",
  hurt: "受伤",
  anxious: "焦虑",
  angry: "生气",
  tired: "疲惫",
  confused: "困惑",
});

function visibleContextText(visibleState) {
  if (!visibleState || typeof visibleState !== "object") return "";
  const lines = [];
  const profile = visibleState.profile;
  if (typeof profile?.relationship?.label === "string" && profile.relationship.label.trim()) {
    lines.push(`关系阶段：${profile.relationship.label.trim().slice(0, 40)}`);
  }
  const preferences = profileLabels(profile?.preferences, PROFILE_PREFERENCE_LABELS);
  if (preferences.length) {
    lines.push(`稳定偏好：${preferences.join("、")}`);
  }
  const boundaries = profileLabels(profile?.boundaries, PROFILE_BOUNDARY_LABELS);
  if (boundaries.length) {
    lines.push(`已确认边界：${boundaries.join("、")}`);
  }

  const contexts = Array.isArray(visibleState.contexts)
    ? visibleState.contexts.slice(0, 3)
    : visibleState.conversation
      ? [visibleState.conversation]
      : [];
  contexts.forEach((context, index) => {
    if (!context || typeof context !== "object") return;
    const contextLines = [];
    if (typeof context.topic === "string" && context.topic.trim()) {
      contextLines.push(`话题：${context.topic.trim().slice(0, 180)}`);
    }
    const unfinishedItems = unfinishedTexts(context.unfinishedItems);
    if (unfinishedItems.length) {
      contextLines.push(`未完成：${unfinishedItems.join("；")}`);
    } else if (
      typeof context.unfinished === "string" &&
      context.unfinished.trim()
    ) {
      contextLines.push(`未完成：${context.unfinished.trim().slice(0, 160)}`);
    }
    if (typeof context.preference === "string" && context.preference.trim()) {
      contextLines.push(`交流偏好：${context.preference.trim().slice(0, 160)}`);
    }
    const rawUserEmotion =
      typeof context.userEmotion === "string"
        ? context.userEmotion
        : typeof context.userEmotion?.emotion === "string"
          ? context.userEmotion.emotion
          : "";
    const userEmotion = USER_EMOTION_LABELS[rawUserEmotion] ?? rawUserEmotion;
    if (userEmotion && rawUserEmotion !== "neutral") {
      const intensity =
        typeof context.userEmotion?.intensity === "number" &&
        Number.isFinite(context.userEmotion.intensity)
          ? `（约 ${Math.round(
              Math.max(0, Math.min(1, context.userEmotion.intensity)) * 100,
            )}%）`
          : "";
      contextLines.push(
        `用户当前情绪：${userEmotion.trim().slice(0, 40)}${intensity}`,
      );
    }
    const commonMemes = memeTexts(context.commonMemes);
    if (commonMemes.length) {
      contextLines.push(`已确认共同梗：${commonMemes.join("、")}`);
    }
    if (contextLines.length) {
      const scope = context.scope === "group" ? "同账号可见群内上下文" : "私聊上下文";
      lines.push(`${scope} ${index + 1}：\n${contextLines.join("\n")}`);
    }
  });

  if (!lines.length) return "";
  return `跨场景用户可见状态（仅用于自然接续，不要逐项复述）：\n${lines.join(
    "\n",
  )}`;
}

function localParts(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    const minute = Number(parts.find((part) => part.type === "minute")?.value);
    if (Number.isInteger(hour) && Number.isInteger(minute)) return { hour, minute };
  } catch {
    // Fall back to Asia/Shanghai below.
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  return {
    hour: Number(parts.find((part) => part.type === "hour")?.value),
    minute: Number(parts.find((part) => part.type === "minute")?.value),
  };
}

function isQuietHour(hour, { start, end }) {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

function nextQuietEnd(date, quietHours, timeZone) {
  const candidate = new Date(date);
  candidate.setSeconds(0, 0);
  candidate.setMinutes(candidate.getMinutes() + 1);
  for (let index = 0; index < 24 * 60; index += 1) {
    const parts = localParts(candidate, timeZone);
    if (parts.hour === quietHours.end && parts.minute === 0) return candidate;
    candidate.setMinutes(candidate.getMinutes() + 1);
  }
  return new Date(date.getTime() + 60 * 60 * 1000);
}

/**
 * 创建回访时的唯一一次作息顺延：落在安静时段内则推到安静结束整点，
 * 不在这里重试、不滑动；之后 dueAt 固定不变。
 */
export function deferFollowUpAt(at, { quietHours, timezone } = {}) {
  if (!quietHours) return new Date(at);
  const date = new Date(at);
  const parts = localParts(date, timezone || "Asia/Shanghai");
  if (!isQuietHour(parts.hour, quietHours)) return date;
  return nextQuietEnd(date, quietHours, timezone || "Asia/Shanghai");
}

function formatLocalTime(date, timeZone) {
  try {
    return date.toLocaleString("zh-CN", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return date.toISOString();
  }
}

export function buildFollowUpMessages({
  config,
  history = [],
  entry,
  now,
  timeZone,
  visibleState = null,
  persona = null,
}) {
  const personaName = persona?.name ?? config.persona?.name ?? "角色";
  const personaPrompt = persona?.systemPrompt ?? config.ai.systemPrompt;
  const recent = history
    .slice(-8)
    .map((message) => {
      const role = message.role === "user" ? "用户" : personaName;
      return `${role}：${String(message.content ?? "").slice(0, 300)}`;
    })
    .join("\n");
  const systemPrompt = [
    personaPrompt,
    `你的名字是${personaName}。`,
    STYLE_CONTRACT,
    "现在你要主动给对方发一条 QQ 私聊消息。必须接续 user 消息里给出的具体理由、未完成话题或明确事件；理由不足时不要改成空泛问候。可见状态只帮助你选择自然接续，不要逐项复述，也不要把群里的内容带入私聊之外的输出。不要解释为什么现在发，不要提“结束/离开/终止/回访”，不要道歉，不要连续追问。只输出消息正文，不要引号。",
  ].join("\n\n");
  const content = [
    `最近对话：\n${recent || "（无）"}`,
    visibleContextText(visibleState),
    `当前时间：${formatLocalTime(now, timeZone ?? "Asia/Shanghai")}`,
    entry?.followupReason
      ? `本次回访理由：${String(entry.followupReason).slice(0, 200)}`
      : "本次没有额外回访理由，请仅在最近对话确实留下自然由头时接续；不要机械问候。",
    "请只发一条很短、很自然、有上下文承接口的消息。",
  ].join("\n\n");
  return [
    { role: "system", content: systemPrompt },
    { role: "user", content },
  ];
}

export class FollowUpScheduler {
  constructor({
    getConfig,
    state,
    store,
    conversationState = null,
    chat = defaultChat,
    deliver,
    isReady = () => true,
    requireRoute = false,
    logger = console,
    now = () => new Date(),
    fetchImpl,
    random = Math.random,
    readGate = null,
    activity = null,
    stage3 = null,
    getPersona = null,
    governance = null,
    candidateService = null,
  } = {}) {
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (!state) throw new TypeError("state 不能为空");
    if (!store || typeof store.history !== "function" || typeof store.append !== "function") {
      throw new TypeError("store 必须提供 history/append");
    }
    if (typeof chat !== "function") throw new TypeError("chat 必须是函数");
    if (typeof deliver !== "function") throw new TypeError("deliver 必须是函数");
    if (typeof isReady !== "function") throw new TypeError("isReady 必须是函数");
    if (
      conversationState !== null &&
      typeof conversationState?.visibleContext !== "function" &&
      typeof conversationState?.context !== "function"
    ) {
      throw new TypeError(
        "conversationState.visibleContext/context 必须提供函数或未提供",
      );
    }
    if (
      readGate !== null &&
      (typeof readGate?.access !== "function" ||
        typeof readGate?.captureSnapshot !== "function" ||
        typeof readGate?.snapshotIsCurrent !== "function")
    ) {
      throw new TypeError("readGate 必须提供 access/captureSnapshot/snapshotIsCurrent");
    }
    if (
      activity !== null &&
      typeof activity?.noteBot !== "function"
    ) {
      throw new TypeError("activity 必须提供 noteBot 或未提供");
    }
    if (
      stage3 !== null &&
      (typeof stage3?.runWork !== "function" ||
        typeof stage3?.currentWork !== "function" ||
        typeof stage3?.canLearn !== "function")
    ) {
      throw new TypeError("stage3 必须提供 runWork/currentWork/canLearn");
    }
    this.stage3 = stage3;
    this.getConfig = getConfig;
    this.state = state;
    this.store = store;
    this.conversationState = conversationState;
    this.chat = chat;
    this.deliver = deliver;
    this.isReady = isReady;
    this.requireRoute = requireRoute;
    this.logger = logger;
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.random = random;
    this.readGate = readGate;
    this.activity = activity;
    this.started = false;
    this.stopped = true;
    this.queue = Promise.resolve();
    this.inflight = null;
    this.getPersona = typeof getPersona === "function" ? getPersona : null;
    this.governance = governance;
    this.candidateService = candidateService;
    if (candidateService) {
      candidateService.register({
        id: "follow-up",
        capability: "followup",
        produce: (context) => this._produceCandidate(context),
        gateContext: (candidate, context) =>
          this._candidateGateContext(candidate, context),
      });
    }
  }

  async _produceCandidate({ entry, route, sourceIds }) {
    let persona = null;
    if (this.getPersona) {
      try {
        persona = await this.getPersona({
          routeId: routeKey(route),
          route,
          purpose: "followup",
        });
      } catch {
        persona = null;
      }
    }
    const descriptor = personaDescriptor(persona) ?? {
      personaId: null,
      bindingRev: null,
      packageRev: null,
      bindingActive: null,
      personaSource: null,
    };
    let sourceKeys = [];
    try {
      const result = await this.readGate?.sourceKeysForEventIds?.(sourceIds);
      if (Array.isArray(result)) {
        sourceKeys = result.filter(
          (key) => typeof key === "string" && key.length > 0,
        );
      }
    } catch {
      sourceKeys = [];
    }
    const expiry = this._expiryFor(entry, settingsFor(this.getConfig() ?? {}));
    return [
      buildCandidate(
        {
          producer: "follow-up",
          capability: "followup",
          dedupeKey: `followup:send:${routeKey(route)}:${
            entry.followUpAt ?? entry.nextAttemptAt ?? entry.terminatedAt
          }`,
          route,
          accountId: route?.botAccountId ?? null,
          persona: descriptor,
          target: {
            kind: "chat",
            conversationType: route?.conversationType ?? "private",
          },
          intent: {
            kind: "followup",
            entryKey: entry.key,
            sourceEventIds: sourceIds.slice(0, 8),
          },
          evidenceRefs: [
            entry.key,
            ...sourceIds.slice(0, 8),
          ].filter((value) => typeof value === "string" && value),
          sourceKeys,
          expiresAt:
            expiry === null ? null : new Date(Number(expiry)).toISOString(),
          metadata: {
            key: entry.key,
            followUpAt: entry.followUpAt ?? null,
            nextAttemptAt: entry.nextAttemptAt ?? null,
          },
        },
        { now: this._now().getTime() },
      ),
    ];
  }

  _candidateGateContext(candidate, { entry, route, sourceIds, config }) {
    const settings = settingsFor(config ?? {});
    const event = {
      id: `followup-candidate-${entry.key}`,
      channel: route.platform,
      scope: "private",
      userId: route.conversationId,
      conversationId: route.conversationId,
      text: "",
      timestamp: this._now().toISOString(),
      fact: { route, senderId: route.conversationId, direction: "in" },
    };
    return createGateContext({
      candidate,
      context: { now: this._now().getTime(), purpose: "followup" },
      getConfig: this.getConfig,
      readGate: this.readGate,
      governance: this.governance,
      stage3: this.stage3,
      getPersona: this.getPersona,
      accessRequest: { event, purpose: "chat" },
      switchEnabled: () => {
        if (settings.enabled !== true) return false;
        if (config?.demo || !config?.ai?.apiKey) return false;
        if (config?.policy?.paused || config?.policy?.autoActions === false) {
          return false;
        }
        return Boolean(this.isReady(entry));
      },
      idempotencyCheck: async () => {
        const live = await this.state.getEntryByKey(entry.key);
        if (!live || live.followUpStatus !== "scheduled") {
          return { ok: false, code: "idempotency_duplicate", reason: "回访状态已变化" };
        }
        if (live.terminatedAt !== entry.terminatedAt) {
          return { ok: false, code: "idempotency_duplicate", reason: "回访已失效" };
        }
        const expiry = this._expiryFor(entry, settings);
        if (expiry !== null && this._now().getTime() > expiry) {
          return { ok: false, code: "CANDIDATE_EXPIRED", reason: "回访窗口已过期" };
        }
        return { ok: true, version: live.lastAttemptAt ?? null };
      },
      sourceCheck: async () => {
        if (!sourceIds.length) {
          return { ok: false, code: "source_unavailable", reason: "缺少来源" };
        }
        if (!this.readGate) {
          return { ok: false, code: "source_unavailable", reason: "缺少来源服务" };
        }
        try {
          const snapshot = await this.readGate.captureSnapshot({
            eventIds: sourceIds,
          });
          if (!(await this.readGate.snapshotIsCurrent(snapshot))) {
            return { ok: false, code: "source_stale", reason: "来源已变化" };
          }
          return { ok: true, version: snapshot?.digest ?? null };
        } catch (error) {
          return {
            ok: false,
            code: "source_unavailable",
            reason: error?.message ?? "来源快照失败",
          };
        }
      },
      rhythmCheck: createRhythmCheck({ stage3: this.stage3, personaId: "alice" }),
      budgetCheck: createBudgetCheck({ stage3: this.stage3 }),
    });
  }

  async init() {
    return this;
  }

  /**
   * 兼容旧调用：不再创建自己的永久 interval。生产 tick 由统一场景调度驱动；
   * start() 只标记启用并立即做一次本地恢复（不发起任何模型调用）。
   */
  async start() {
    if (this.started && !this.stopped) return this;
    this.started = true;
    this.stopped = false;
    this.notifyNeedsTime().catch((error) =>
      this._warn("回访恢复失败", error),
    );
    return this;
  }

  async stop() {
    this.stopped = true;
    this.started = false;
    await this.queue.catch(() => {});
    return { stopped: true };
  }

  async tick() {
    if (this.inflight) return this.inflight;
    this.inflight = this._serialize(() => this._tickNow());
    try {
      return await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  /**
   * 兼容旧调用（chat-exit onNeedsTime）：不再解析时间，直接本地过期。
   * 缺少本地可确定时间的记录不进入模型，也不会从 now 续命。
   */
  async notifyNeedsTime() {
    const expired = await this.state.expireNeedsTime(
      "legacy_needs_time_no_local_time",
    );
    return { expired };
  }

  async resolvePendingTimes() {
    return this.notifyNeedsTime();
  }

  /** 只读：给统一调度/D 场景查看某 route 的待执行回访。 */
  inspect(routeId) {
    return { routeId, entries: this.state.pendingEntriesForRoute(routeId) };
  }

  async cancelForRoute(routeId, reason = "cancelled") {
    return this.state.cancelPendingForRoute(routeId, reason);
  }

  async cancelForSource({ routeId, eventIds, reason = "source_withdrawn" }) {
    return this.state.cancelPendingForSource({ routeId, eventIds, reason });
  }

  async cancelAll(reason = "cancelled", { routeIds = null } = {}) {
    return this.state.cancelAllPending(reason, { routeIds });
  }




  _sourceIdsFromHistory(history) {
    const ids = [];
    if (!Array.isArray(history)) return ids;
    for (let index = history.length - 1; index >= 0 && ids.length < 64; index -= 1) {
      const values =
        history[index]?.sourceEventIds ?? history[index]?.__sourceEventIds;
      if (!Array.isArray(values)) continue;
      for (const value of values) {
        if (typeof value === "string" && value && !ids.includes(value)) {
          ids.push(value);
        }
        if (ids.length >= 64) break;
      }
    }
    return ids;
  }

  async _sourceIdsFromStore(entry) {
    const repository = this.store?.repository;
    if (!repository || typeof repository.historyMeta !== "function") return [];
    try {
      const rows = await repository.historyMeta(entry.conversationKey, {
        limit: 80,
      });
      const ids = [];
      for (let index = rows.length - 1; index >= 0 && ids.length < 64; index -= 1) {
        const value = rows[index]?.source_event_id;
        if (typeof value === "string" && value && !ids.includes(value)) {
          ids.push(value);
        }
      }
      return ids;
    } catch {
      return [];
    }
  }

  _mergeSourceIds(...groups) {
    const ids = [];
    for (const group of groups) {
      if (!Array.isArray(group)) continue;
      for (const value of group) {
        if (typeof value === "string" && value && !ids.includes(value)) {
          ids.push(value);
        }
        if (ids.length >= 64) break;
      }
    }
    return ids;
  }

  _isStage3Error(error) {
    const code = typeof error?.code === "string" ? error.code : "";
    return (
      code.startsWith("STAGE3_") ||
      code.startsWith("BUDGET_") ||
      code === "CONCURRENCY_LIMIT"
    );
  }

  _stage3Reason(error) {
    const code = typeof error?.code === "string" ? error.code.trim().toLowerCase() : "";
    if (!code) return "stage3_blocked";
    return code.startsWith("stage3_") ? code : `stage3_${code}`;
  }

  async _stage3Skip(key, terminatedAt, error) {
    const reason = this._stage3Reason(error);
    await this.state.markFollowUpSkipped(key, reason, terminatedAt);
    return { key, status: "skipped", reason };
  }

  async _rhythmState(settings, now) {
    const rhythm = this.stage3?.rhythm;
    if (!rhythm || typeof rhythm.current !== "function") {
      return { available: false, sleeping: false };
    }
    try {
      const result = await rhythm.current({
        personaId: "alice",
        timeZone: settings.timezone,
      });
      if (!result?.ok) return { available: false, sleeping: false };
      const state = result.value?.state;
      return {
        available: true,
        sleeping: state === "sleep" || state === "preparing_sleep",
        state: state ?? null,
        nextChangeAt: result.value?.nextChangeAt ?? null,
      };
    } catch (error) {
      this._warn("读取共享作息失败，回退旧安静时段", error);
      return { available: false, sleeping: false };
    }
  }

  async _activityState(route) {
    const activity = this.stage3?.activity;
    if (!activity || !route || typeof activity.get !== "function") {
      return { available: false };
    }
    try {
      const result = await activity.get(routeKey(route));
      if (!result?.ok) {
        return {
          available: true,
          error: typeof result?.code === "string" ? result.code : "activity_unavailable",
        };
      }
      return {
        available: true,
        mode: result.value?.mode ?? null,
        care: result.value?.care ?? null,
      };
    } catch (error) {
      return {
        available: true,
        error: String(error?.message ?? error).slice(0, 200),
      };
    }
  }

  _parseClock(value) {
    if (typeof value !== "string" || !value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
  }

  _serialize(operation) {
    const current = this.queue.then(operation, operation);
    this.queue = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  }

  _warn(message, error) {
    try {
      this.logger?.warn?.(message, String(error?.message ?? error).slice(0, 300));
    } catch {
      // Logging must not affect scheduling.
    }
  }

  _now() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError("now() 返回了无效日期");
    return date;
  }

  async _visibleContext(entry, config, now) {
    if (
      !this.conversationState ||
      config?.conversationState?.enabled === false
    ) {
      return null;
    }
    const event = {
      channel: entry.channel,
      scope: "private",
      conversationId: entry.conversationId,
      userId: entry.userId,
    };
    try {
      if (typeof this.conversationState.visibleContext === "function") {
        return await this.conversationState.visibleContext(
          event,
          config,
          now.getTime(),
        );
      }
      const context = await this.conversationState.context(
        conversationStateKey(event),
        config,
        now.getTime(),
      );
      return {
        profile: null,
        contexts: context?.conversation ? [context.conversation] : [],
      };
    } catch (error) {
      this._warn("读取回访可见会话状态失败，按历史上下文继续", error);
      return null;
    }
  }

  async _tickNow() {
    const config = await this.getConfig();
    const settings = settingsFor(config);
    if (!settings.enabled) return { processed: 0, skipped: "disabled" };
    // 旧 needs_time/resolving 没有本地明确时间：本地过期，绝不进入模型。
    await this.state.expireNeedsTime("legacy_needs_time_no_local_time");
    const entries = await this.state.dueFollowUps(this._now());
    const results = [];
    for (const entry of entries) {
      results.push(await this._process(entry, config, settings));
    }
    return { processed: results.length, results };
  }

  /** 创建时固定的执行窗口；旧记录从可信 followUpAt 推导，绝不从 now 续命。 */
  _expiryFor(entry, settings) {
    const explicit = Date.parse(entry.expiresAt ?? "");
    if (Number.isFinite(explicit)) return explicit;
    const due = Date.parse(entry.followUpAt ?? "");
    if (Number.isFinite(due)) {
      return due + Math.max(1, settings.expiresMinutes ?? 30) * 60_000;
    }
    return null;
  }

  async _process(entry, config, settings) {
    if (entry.channel !== "onebot") {
      await this.state.markFollowUpSkipped(
        entry.key,
        "unsupported_channel",
        entry.terminatedAt,
      );
      return { key: entry.key, status: "skipped", reason: "unsupported_channel" };
    }
    const allowedUsers = Array.isArray(config.policy?.allowedUsers)
      ? config.policy.allowedUsers
      : [];
    if (allowedUsers.length && !allowedUsers.includes(entry.userId)) {
      await this.state.markFollowUpSkipped(
        entry.key,
        "user_not_allowed",
        entry.terminatedAt,
      );
      return { key: entry.key, status: "skipped", reason: "user_not_allowed" };
    }

    const now = this._now();
    const expiry = this._expiryFor(entry, settings);
    if (expiry !== null && now.getTime() > expiry) {
      await this.state.markFollowUpExpired(
        entry.key,
        "expired_window",
        entry.terminatedAt,
      );
      return { key: entry.key, status: "expired", reason: "expired_window" };
    }
    // 作息与安静时段在创建时已经顺延过一次；执行时不合格就本地跳过，不再顺延。
    const rhythm = await this._rhythmState(settings, now);
    if (rhythm.available) {
      if (rhythm.sleeping) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "rhythm_sleep",
          entry.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "rhythm_sleep" };
      }
    } else {
      const current = localParts(now, settings.timezone);
      if (isQuietHour(current.hour, settings.quietHours)) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "quiet_hours",
          entry.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "quiet_hours" };
      }
    }

    if (
      config.demo ||
      !config.ai?.apiKey ||
      config.policy?.paused ||
      config.policy?.autoActions === false
    ) {
      return this._retryBeforeExpiry(entry, now, settings, "not_ready");
    }
    if (!this.isReady(entry)) {
      return this._retryBeforeExpiry(entry, now, settings, "onebot_not_ready");
    }

    const route = entry.route ?? routeFromConversationKey(entry.conversationKey);

    if (this.stage3) {
      if (!route) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "missing_route",
          entry.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "missing_route" };
      }
      const activity = await this._activityState(route);
      if (activity.error) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "activity_unavailable",
          entry.terminatedAt,
        );
        return {
          key: entry.key,
          status: "skipped",
          reason: "activity_unavailable",
        };
      }
      if (activity.mode === "takeover") {
        await this.state.markFollowUpSkipped(
          entry.key,
          "takeover",
          entry.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "takeover" };
      }
      if (activity.care && activity.care.state !== "unresolved") {
        const reason = `care_${String(activity.care.state).toLowerCase()}`;
        await this.state.markFollowUpSkipped(
          entry.key,
          reason,
          entry.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason };
      }

      let history;
      let visibleState;
      try {
        [history, visibleState] = await Promise.all([
          this.store.history(entry.conversationKey),
          this._visibleContext(entry, config, now),
        ]);
      } catch (error) {
        return this._retryBeforeExpiry(entry, now, settings, "history_failed", error);
      }
      const sourceIds = this._mergeSourceIds(
        Array.isArray(entry.provenance?.sourceEventIds)
          ? entry.provenance.sourceEventIds
          : [],
        this._sourceIdsFromHistory(history),
        await this._sourceIdsFromStore(entry),
      );
      if (sourceIds.length === 0) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "missing_source",
          entry.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "missing_source" };
      }

      const execute = async (scope) => {
        const claimed = await this.state.claimFollowUp(
          entry.key,
          this._now().toISOString(),
        );
        if (!claimed) {
          return { key: entry.key, status: "skipped", reason: "not_due" };
        }
        claimed.key = entry.key;
        return this._processClaimed(
          entry,
          claimed,
          scope?.config ?? config,
          scope?.config ? settingsFor(scope.config) : settings,
          history,
          visibleState,
          route,
          this._now(),
          scope,
          sourceIds,
        );
      };

      const workOptions = {
        type: "followup",
        route,
        sourceEventIds: sourceIds,
        dedupeKey: `followup:send:${routeKey(route)}:${
          entry.followUpAt ?? entry.nextAttemptAt ?? entry.terminatedAt
        }`,
        joinExisting: false,
      };
      try {
        if (this.candidateService) {
          const serviceResult = await this.candidateService.run("follow-up", {
            entry,
            route,
            sourceIds,
            config,
            now,
            workOptions,
            work: execute,
          });
          const first = serviceResult?.results?.[0];
          if (!first) {
            const error = new Error("回访候选未产生");
            error.code = "CANDIDATE_NOT_PRODUCED";
            throw error;
          }
          if (!first.executed) {
            const error = new Error(first.reason ?? "回访候选未通过统一门");
            error.code = first.code ?? "CANDIDATE_DENIED";
            throw error;
          }
          if (!first.ok) throw first.error ?? new Error(first.reason ?? "回访执行失败");
          return first.value;
        }
        return await this.stage3.runWork(workOptions, execute);
      } catch (error) {
        return this._stage3Skip(entry.key, entry.terminatedAt, error);
      }
    }

    const claimed = await this.state.claimFollowUp(entry.key, now.toISOString());
    if (!claimed) {
      return { key: entry.key, status: "skipped", reason: "not_due" };
    }
    claimed.key = entry.key;

    let history;
    let visibleState;
    try {
      [history, visibleState] = await Promise.all([
        this.store.history(entry.conversationKey),
        this._visibleContext(entry, config, now),
      ]);
    } catch (error) {
      return this._retryOrSkip(
        claimed,
        now,
        settings,
        "history_failed",
        error,
      );
    }

    return this._processClaimed(
      entry,
      claimed,
      config,
      settings,
      history,
      visibleState,
      route,
      now,
      null,
      this._mergeSourceIds(
        Array.isArray(entry.provenance?.sourceEventIds)
          ? entry.provenance.sourceEventIds
          : [],
        this._sourceIdsFromHistory(history),
        await this._sourceIdsFromStore(entry),
      ),
    );
  }

  async _processClaimed(
    entry,
    claimed,
    config,
    settings,
    history,
    visibleState,
    route,
    now,
    scope,
    sourceIds,
  ) {
    const chat = scope ? (options) => scope.chat(options) : this.chat;

    let live = await this.state.getEntryByKey(entry.key);
    if (!live || live.followUpStatus !== "sending") {
      return { key: entry.key, status: "cancelled", reason: "state_changed" };
    }
    if (live.terminatedAt !== claimed.terminatedAt) {
      return { key: entry.key, status: "cancelled", reason: "state_changed" };
    }
    // managed Bridge 的回访必须使用创建时捕获的精确实例目标。旧条目没有
    // target，或目标实例已不在当前启用配置中，都在生成/发送前保守跳过；
    // 不得在发送时改选当前默认实例，也不得把旧 unknown 重放到新 owner。
    if (config?.bridges?.mode === "managed") {
      const target = live.bridgeTarget;
      const configured =
        target &&
        Array.isArray(config.bridges.instances) &&
        config.bridges.instances.some(
          (item) =>
            String(item?.instanceId ?? "") === target.instanceId &&
            item.enabled === true,
        );
      const reason = !target
        ? "missing_bridge_target"
        : configured
          ? null
          : "stale_bridge_target";
      if (reason) {
        await this.state.markFollowUpSkipped(
          entry.key,
          reason,
          claimed.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason };
      }
    }
    const claimExpiry = this._expiryFor(entry, settings);
    if (claimExpiry !== null && this._now().getTime() > claimExpiry) {
      await this.state.markFollowUpExpired(
        entry.key,
        "expired_window",
        claimed.terminatedAt,
      );
      return { key: entry.key, status: "expired", reason: "expired_window" };
    }

    let care = null;
    if (scope && route) {
      const activity = await this._activityState(route);
      if (activity.error) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "activity_unavailable",
          claimed.terminatedAt,
        );
        return {
          key: entry.key,
          status: "skipped",
          reason: "activity_unavailable",
        };
      }
      if (activity.mode === "takeover") {
        await this.state.markFollowUpSkipped(
          entry.key,
          "takeover",
          claimed.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "takeover" };
      }
      if (activity.care) {
        if (activity.care.state !== "unresolved") {
          const reason = `care_${String(activity.care.state).toLowerCase()}`;
          await this.state.markFollowUpSkipped(
            entry.key,
            reason,
            claimed.terminatedAt,
          );
          return { key: entry.key, status: "skipped", reason };
        }
        care = activity.care;
      }
    }

    const persona = await loadPersonaSnapshot({
      config,
      warn: (message) => this.logger?.warn?.(message),
    });
    let generated;
    try {
      generated = await chat({
        config: {
          ...config.ai,
          temperature: config.ai.temperature ?? 0.8,
        },
        messages: buildFollowUpMessages({
          config,
          persona,
          history,
          entry: claimed,
          now,
          timeZone: settings.timezone,
          visibleState,
        }),
        timeoutMs: 30_000,
        maxTokens: 120,
        thinking: "disabled",
        fetchImpl: this.fetchImpl,
      });
    } catch (error) {
      if (scope && this._isStage3Error(error)) {
        return this._stage3Skip(entry.key, claimed.terminatedAt, error);
      }
      return this._retryOrSkip(
        claimed,
        now,
        settings,
        "generation_failed",
        error,
      );
    }

    const text = typeof generated?.content === "string" ? generated.content.trim() : "";
    if (!text || text.length > 500) {
      return this._retryOrSkip(
        claimed,
        now,
        settings,
        "invalid_follow_up_text",
      );
    }

    live = await this.state.getEntryByKey(entry.key);
    if (
      !live ||
      live.followUpStatus !== "sending" ||
      live.terminatedAt !== claimed.terminatedAt
    ) {
      return { key: entry.key, status: "cancelled", reason: "state_changed" };
    }

    if (!route && this.requireRoute) {
      await this.state.markFollowUpSkipped(
        entry.key,
        "missing_route",
        claimed.terminatedAt,
      );
      return { key: entry.key, status: "skipped", reason: "missing_route" };
    }

    if (scope && typeof scope.beforeSend === "function") {
      try {
        await scope.beforeSend();
      } catch (error) {
        const reason = this._stage3Reason(error);
        await this.state.markFollowUpSkipped(
          entry.key,
          reason,
          claimed.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason };
      }
    }

    if (care) {
      let claimResult;
      try {
        claimResult = await this.stage3.activity.claimCare(routeKey(route), {
          validSourceKeys: sourceIds,
          contactAllowed: true,
        });
      } catch (error) {
        this._warn("占用一次关心失败", error);
        claimResult = null;
      }
      const value = claimResult?.value;
      if (!claimResult?.ok || value?.claimed !== true) {
        const detail = String(
          value?.reason ?? claimResult?.code ?? "not_claimed",
        ).toLowerCase();
        const reason = `care_${detail}`;
        await this.state.markFollowUpSkipped(
          entry.key,
          reason,
          claimed.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason };
      }
    }

    const event = {
      id: `followup-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      channel: route?.platform ?? "onebot",
      scope: "private",
      userId: entry.userId,
      conversationId: entry.conversationId,
      text: "",
      timestamp: now.toISOString(),
      target: live.bridgeTarget ?? entry.bridgeTarget ?? null,
      ...(route ? { fact: { route } } : {}),
    };
    const origin = scope?.origin ?? null;
    // 发送前重新取当前 access 并复核持久化来源版本；固定窗口不豁免。
    const access = await this.readGate.access({ event, purpose: "chat" });
    if (!access) {
      await this.state.markFollowUpSkipped(
        entry.key,
        "access_unavailable",
        claimed.terminatedAt,
      );
      return {
        key: entry.key,
        status: "skipped",
        reason: "access_unavailable",
      };
    }
    const provenanceIds = Array.isArray(entry.provenance?.sourceEventIds)
      ? entry.provenance.sourceEventIds
      : [];
    let sourceSnapshot = origin?.sourceSnapshot ?? null;
    if (provenanceIds.length > 0) {
      sourceSnapshot = await this.readGate.captureSnapshot({
        eventIds: provenanceIds,
      });
      if (!(await this.readGate.snapshotIsCurrent(sourceSnapshot))) {
        await this.state.markFollowUpSkipped(
          entry.key,
          "source_stale",
          claimed.terminatedAt,
        );
        return { key: entry.key, status: "skipped", reason: "source_stale" };
      }
    }
    const planAccess = origin?.access ?? access;
    // 主动回访也是一次真实的逐单元外发：正文、来源与 access 版本进入同一
    // 可信计划；unknown 由 gateway 保持为未知事实，绝不补发。
    const plan = buildExpressionPlan({
      text,
      conversationKey: conversationKeyFor(event),
      route,
      access: planAccess,
      sourceSnapshot,
      sourceEventIds: sourceIds,
      inputVersion: Number.isSafeInteger(origin?.inputVersion)
        ? origin.inputVersion
        : 1,
      maxUnits: 1,
    });
    let outcome;
    try {
      outcome = await this.deliver(
        event,
        { text, faces: [], images: [] },
        {
          plan,
          access: planAccess,
          sourceEventIds: sourceIds,
          inputVersion: plan.source.inputVersion,
          accessVersion: plan.versions?.access ?? 0,
        },
      );
    } catch (error) {
      if (scope && this._isStage3Error(error)) {
        return this._stage3Skip(entry.key, claimed.terminatedAt, error);
      }
      return this._retryOrSkip(claimed, now, settings, "send_failed", error);
    }
    if (outcome?.status === "unknown") {
      // 传输结果未知：既不算失败也不补发，固定窗口结束后自然失效。
      await this.state.markFollowUpUnknown(
        entry.key,
        "send_unknown",
        claimed.terminatedAt,
      );
      return { key: entry.key, status: "unknown", reason: "send_unknown" };
    }
    if (outcome?.status !== "sent") {
      return this._retryOrSkip(
        claimed,
        now,
        settings,
        outcome?.status ?? "send_failed",
      );
    }

    const sentUnit = Array.isArray(outcome.sentUnits)
      ? outcome.sentUnits.find(
          (unit) =>
            unit?.kind === "text" &&
            typeof unit.unitId === "string" &&
            unit.unitId,
        )
      : null;
    const assistantText = sentUnit?.text ?? text;
    const assistantUnitId = sentUnit?.unitId ?? outcome.unitId;
    if (typeof assistantUnitId === "string" && assistantUnitId) {
      try {
        await this.store.append(entry.conversationKey, [
          { role: "assistant", content: assistantText, unitId: assistantUnitId },
        ]);
      } catch (error) {
        this._warn("保存主动回访消息失败", error);
      }
    } else {
      this._warn("主动回访缺少投递单元，跳过历史写入");
    }
    if (typeof assistantUnitId === "string" && assistantUnitId && route) {
      try {
        await this.activity.noteBot({
          routeId: routeKey(route),
          unitId: assistantUnitId,
        });
      } catch (error) {
        this._warn("记录主动回访活动失败", error);
      }
    }
    await this.state.markFollowUpSent(
      entry.key,
      now.toISOString(),
      claimed.terminatedAt,
    );
    return { key: entry.key, status: "sent", text };
  }

  async _retryBeforeExpiry(entry, now, settings, reason, error = null) {
    const expiry = this._expiryFor(entry, settings);
    const retryAt =
      now.getTime() + Math.max(1, settings.retryDelayMinutes) * 60_000;
    if (expiry !== null && retryAt > expiry) {
      await this.state.markFollowUpExpired(
        entry.key,
        "expired_window",
        entry.terminatedAt,
      );
      return { key: entry.key, status: "expired", reason: "expired_window" };
    }
    await this._retry(
      entry.key,
      now,
      settings,
      reason,
      error,
      entry.terminatedAt,
    );
    return { key: entry.key, status: "deferred", reason };
  }

  async _retryOrSkip(entry, now, settings, reason, error = null) {
    const expiry = this._expiryFor(entry, settings);
    if (expiry !== null && now.getTime() > expiry) {
      await this.state.markFollowUpExpired(
        entry.key,
        "expired_window",
        entry.terminatedAt,
      );
      return { key: entry.key, status: "expired", reason: "expired_window" };
    }
    const retryAt =
      now.getTime() + Math.max(1, settings.retryDelayMinutes) * 60_000;
    if (expiry !== null && retryAt > expiry) {
      await this.state.markFollowUpExpired(
        entry.key,
        "expired_window",
        entry.terminatedAt,
      );
      return { key: entry.key, status: "expired", reason: "expired_window" };
    }
    if (entry.followUpAttempts >= MAX_FOLLOW_UP_ATTEMPTS) {
      await this.state.markFollowUpSkipped(
        entry.key,
        `${reason}_retry_exhausted`,
        entry.terminatedAt,
      );
      return {
        key: entry.key,
        status: "skipped",
        reason: `${reason}_retry_exhausted`,
      };
    }
    await this._retry(
      entry.key,
      now,
      settings,
      reason,
      error,
      entry.terminatedAt,
    );
    return { key: entry.key, status: "retry", reason };
  }

  async _retry(
    key,
    now,
    settings,
    reason,
    error,
    expectedTerminatedAt = null,
  ) {
    const next = new Date(
      now.getTime() + Math.max(1, settings.retryDelayMinutes) * 60_000,
    );
    await this.state.rescheduleFollowUp(
      key,
      next.toISOString(),
      error ? `${reason}: ${String(error?.message ?? error).slice(0, 200)}` : reason,
      expectedTerminatedAt,
    );
  }
}
