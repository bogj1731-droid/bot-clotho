import { createHash } from "node:crypto";

import { routeKey } from "../../core/keys.js";
import { buildExpressionPlan } from "../../gateway/expression-plan.js";
import { collectionAllowsRoute } from "../runtime-policy.js";
import { buildCandidate, personaDescriptor } from "../candidates/catalog.js";
import { createGateContext } from "../candidates/integration.js";

/**
 * 群参与（S6B）：只消费已由 collection 合法采集的群消息，生成两类
 * 低优先、纯本地模板候选：
 *
 * - interest：某条人类消息命中 persona 公开偏好/观点里的本地关键词；
 * - bubble：群在最近窗口内有过人类活动，随后安静达到阈值，主动冒个泡。
 *
 * 边界：
 * - 默认全关；未 @ 的主动资格由内部 synthetic fact 标记 + 显式配置 +
 *   collection route 共同授予，用户载荷不能伪造；
 * - 只保存有界统计（时间/长度/确认 bot/工作词，不存正文），不扫成员、
 *   不拉历史、不逐条调用模型；
 * - 候选与执行分离：observation 只入内存 pending，tick 到期后经
 *   Stage3Hub（group_participation）→ ActionService 父槽/预算/来源门 →
 *   原 gateway/unit/attempt；
 * - 只发一次本地模板，0 次生成；sent/partial 且有真实 unitId 才写
 *   assistant-only 历史并 activity.noteBot；失败/unknown 不重发；
 * - 任何新群消息取消 bubble；同一 actor 新话取消其 interest；跨 actor
 *   只在可核验引用 + 有限纠正证据时取消，不做 AI 分类；
 * - 自身禁言/离群/群关闭立即取消 pending；解禁/新入群只清状态，不重放。
 * - 自身禁言、整群禁言、自身离群是三个独立派生位，落 SQLite
 *   group_participation_state；重启后仍拦截，只有对应解除或真实重新入群
 *   才恢复，解除不重放旧稿。
 *
 * 本模块没有自己的永久 interval：由 index 的既有 60s tick 显式调用，
 * close/drain/tick/cancelForRoute 已导出给 S6C 统一调度。
 */

const INTEREST_TTL_MS = 180_000;
const BUBBLE_TTL_MS = 180_000;
// 候选与执行分离：留一个短窗口让同一 actor 的补充/可核验纠正取消旧稿，
// 也避免“刚看到一句就抢答”。60s tick 下实际在下一轮派发。
const DISPATCH_SETTLE_MS = 30_000;
const PLAN_TTL_MS = 60_000;
const MAX_TEMPLATE_CHARS = 120;
const MAX_DISPATCH_PER_TICK = 2;
const MAX_SEEN_INTERESTS = 500;
const MAX_MISSED_BUBBLES = 5;
const AWAITING_RESPONSE_MS = 15 * 60_000;
const CORRECTION_WINDOW_MS = 30 * 60_000;
const MAX_CORRECTION_CHARS = 200;
const MAX_STAT_TEXT_CHARS = 400;

const BUILTIN_BUBBLES = Object.freeze([
  "你们继续，我在这儿听着。",
  "这个话题挺日常的，我也冒个泡。",
  "路过看一眼，你们聊。",
]);

const INTEREST_TEMPLATES = Object.freeze([
  (keyword) => `${keyword}这个我也挺感兴趣。`,
  (keyword) => `${keyword}啊，我也挺喜欢的。`,
  (keyword) => `看到你们聊${keyword}，我也想说两句。`,
]);

const CORRECTION_PATTERN = /不是|不对|说错|纠正|其实|错了|误会|别听/u;
const WORK_PATTERN = /通知|公告|开会|会议|上线|发布|需求|任务|值班|报表|工单|部署|审批|打卡/u;
const INTEREST_SPLIT = /[，。、；：！？,.;:!?和与及但比\s]+/u;
const INTEREST_PREFIX = /^(喜欢|偏爱|觉得|认为|不太能接受|不能接受|能接受|需要|应该)/u;

const INTEREST_STOPWORDS = new Set([
  "喜欢",
  "偏爱",
  "觉得",
  "认为",
  "接受",
  "应该",
  "需要",
  "不用",
  "不必",
  "每一",
  "一句",
  "回答",
  "完整",
  "方案",
  "聊天",
  "时候",
  "东西",
  "事情",
  "问题",
  "感觉",
  "可能",
  "其实",
  "就是",
  "比较",
  "非常",
  "特别",
  "一个",
  "这个",
  "那个",
  "重要",
  "只要",
  "可以",
  "没有",
]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

function nonEmptyString(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function clampInteger(value, fallback, min, max) {
  return Number.isInteger(value)
    ? Math.min(max, Math.max(min, value))
    : fallback;
}

function stableIndex(seed, length) {
  if (length <= 0) return 0;
  const digest = createHash("sha256").update(String(seed)).digest();
  return digest.readUInt32BE(0) % length;
}

function cancelledError() {
  const error = new Error("群参与候选已取消");
  error.code = "GROUP_PARTICIPATION_CANCELLED";
  return error;
}

function dayKeyFor(now, formatter) {
  try {
    return formatter.format(new Date(now));
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

function personaInterestTokens(persona) {
  if (!isPlainObject(persona)) return [];
  const lines = [];
  for (const list of [persona.preferences, persona.opinions]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item === "string" && item.trim()) lines.push(item.trim());
    }
  }
  const tokens = new Set();
  for (const line of lines) {
    for (const raw of line.split(INTEREST_SPLIT)) {
      const segment = raw.replace(INTEREST_PREFIX, "").trim();
      if (!segment) continue;
      if (segment.length >= 2 && segment.length <= 12) tokens.add(segment);
      if (segment.length > 4) {
        tokens.add(segment.slice(-3));
        tokens.add(segment.slice(-2));
      }
    }
  }
  return [...tokens]
    .filter((token) => token.length >= 2)
    .filter((token) => !INTEREST_STOPWORDS.has(token))
    .sort((a, b) => b.length - a.length)
    .slice(0, 64);
}

/**
 * 群参与协调器。依赖全部复用 Stage3/ActionService/governance/gateway：
 * 不新建正文库、预算、资源快照或第二时钟。
 */
export class GroupParticipationCoordinator {
  #getConfig;
  #getPersona;
  #stage3;
  #readGate;
  #governance;
  #activity;
  #store;
  #deliver;
  #logger;
  #now;
  #dayFormatter;
  #candidateService;
  #closed = false;
  #seq = 0;
  #states = new Map();
  #seenInterests = new Set();
  #inflight = new Set();
  #persistedLoaded = false;

  constructor({
    getConfig,
    getPersona = null,
    stage3,
    readGate,
    governance,
    activity,
    store,
    deliver,
    logger = console,
    now = Date.now,
    timeZone = "Asia/Shanghai",
    candidateService = null,
  }) {
    if (typeof getConfig !== "function") {
      throw new TypeError("群参与缺少 getConfig");
    }
    if (typeof getPersona !== "function") {
      throw new TypeError("群参与缺少 getPersona");
    }
    if (!stage3 || typeof stage3.runWork !== "function") {
      throw new TypeError("群参与缺少 stage3.runWork");
    }
    if (!readGate || typeof readGate.access !== "function") {
      throw new TypeError("群参与缺少 readGate.access");
    }
    if (!governance || typeof governance.sourceSnapshot !== "function") {
      throw new TypeError("群参与缺少 governance.sourceSnapshot");
    }
    if (!activity || typeof activity.noteBot !== "function") {
      throw new TypeError("群参与缺少 activity.noteBot");
    }
    if (!store || typeof store.append !== "function") {
      throw new TypeError("群参与缺少 store.append");
    }
    if (typeof deliver !== "function") {
      throw new TypeError("群参与缺少 deliver");
    }
    this.#getConfig = getConfig;
    this.#getPersona = getPersona;
    this.#stage3 = stage3;
    this.#readGate = readGate;
    this.#governance = governance;
    this.#activity = activity;
    this.#store = store;
    this.#deliver = deliver;
    this.#logger = logger;
    this.#now = typeof now === "function" ? now : Date.now;
    this.#dayFormatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    this.#candidateService = candidateService;
    if (candidateService) {
      candidateService.register({
        id: "group-participation",
        capability: "group_participation",
        produce: (ctx) => this.#produceCandidate(ctx),
        gateContext: (candidate, ctx) =>
          this.#candidateGateContext(candidate, ctx),
      });
    }
  }

  async #produceCandidate({ pending, config }) {
    let persona = null;
    try {
      persona = await this.#getPersona({
        routeId: pending.routeId,
        route: pending.route,
        purpose: "group_participation",
      });
    } catch {
      persona = null;
    }
    const descriptor = personaDescriptor(persona) ?? {
      personaId: null,
      bindingRev: null,
      packageRev: null,
      bindingActive: null,
      personaSource: null,
    };
    const dedupeKey = [
      "group_participation",
      pending.kind,
      pending.routeId,
      pending.sourceEventId ?? pending.createdAt,
    ].join(":");
    const evidenceRefs = [];
    if (typeof pending.sourceEventId === "string" && pending.sourceEventId) {
      evidenceRefs.push(pending.sourceEventId);
    }
    evidenceRefs.push(`group-participation:${pending.kind}:${pending.createdAt}`);
    const settings = this.#settings(config);
    return [
      buildCandidate(
        {
          producer: "group-participation",
          capability: "group_participation",
          dedupeKey,
          route: pending.route,
          accountId: pending.route?.botAccountId ?? null,
          persona: descriptor,
          target: {
            kind: "chat",
            conversationType: pending.route?.conversationType ?? "group",
          },
          intent: {
            kind: pending.kind,
            sourceEventId: pending.sourceEventId ?? null,
            keywordPresent: pending.keyword !== null,
          },
          evidenceRefs,
          sourceKeys: pending.sourceKey ? [pending.sourceKey] : [],
          templateRef: `group-participation:${pending.kind}`,
          expiresAt: new Date(Number(pending.expiresAt)).toISOString(),
          metadata: {
            kind: pending.kind,
            routeId: pending.routeId,
            interestReply: settings?.interestReply === true,
            bubble: settings?.bubble === true,
          },
        },
        { now: this.#now() },
      ),
    ];
  }

  #candidateGateContext(candidate, { state, pending, config, scene }) {
    return createGateContext({
      candidate,
      context: { now: this.#now(), purpose: "group_participation" },
      getConfig: this.#getConfig,
      readGate: this.#readGate,
      governance: this.#governance,
      stage3: this.#stage3,
      getPersona: this.#getPersona,
      access: scene?.access ?? null,
      accessRequest: scene?.event
        ? { event: scene.event, purpose: "chat" }
        : null,
      switchEnabled: () => {
        const settings = this.#settings(config);
        if (!settings || settings.enabled !== true) return false;
        if (!this.#groupAllowed(config, pending.route)) return false;
        const purpose = this.#purpose(state, settings, this.#now());
        return purpose !== "work" && purpose !== "quiet";
      },
      idempotencyCheck: async () => {
        if (this.#closed || pending.cancelled || state.pending !== pending) {
          return { ok: false, code: "idempotency_duplicate", reason: "群参与候选已变化" };
        }
        if (this.#now() >= Number(pending.expiresAt)) {
          return { ok: false, code: "CANDIDATE_EXPIRED", reason: "群参与候选已过期" };
        }
        return { ok: true, version: pending.createdAt };
      },
    });
  }

  get closed() {
    return this.#closed;
  }

  #warn(message, error) {
    try {
      if (this.#logger && typeof this.#logger.warn === "function") {
        this.#logger.warn(`[group-participation] ${message}`, error);
      }
    } catch {
      // 日志失败不影响业务。
    }
  }

  #config() {
    try {
      const config = this.#getConfig();
      return isPlainObject(config) ? config : null;
    } catch {
      return null;
    }
  }

  #settings(config) {
    if (!isPlainObject(config?.groupParticipation)) return null;
    return config.groupParticipation;
  }

  #policy(config) {
    return isPlainObject(config?.policy) ? config.policy : {};
  }

  #db() {
    try {
      const db = this.#store?.storage?.main;
      return db ?? null;
    } catch {
      return null;
    }
  }

  #lifecycleOf(state) {
    if (state.leftGroup) return "left";
    if (state.selfBanned || state.wholeBanned) return "banned";
    return "active";
  }

  #newState(routeId) {
    return {
      routeId,
      samples: [],
      pending: null,
      inflight: false,
      awaiting: null,
      missedBubbles: 0,
      lifecycle: "active",
      selfBanned: false,
      wholeBanned: false,
      leftGroup: false,
      lastBubbleAttemptAt: 0,
      lastInterestAttemptAt: 0,
      lastInterestAttemptActor: null,
      lastInterestAttemptActorAt: 0,
      interestDay: 0,
      bubbleDay: 0,
      dayKey: null,
    };
  }

  #ensurePersisted() {
    if (this.#persistedLoaded) return;
    this.#persistedLoaded = true;
    const db = this.#db();
    if (!db) return;
    try {
      const rows = db
        .prepare(
          "SELECT route_id, self_banned, whole_banned, left_group " +
            "FROM group_participation_state",
        )
        .all();
      for (const row of rows) {
        const routeId = String(row.route_id);
        const state = this.#states.get(routeId) ?? this.#newState(routeId);
        state.selfBanned = row.self_banned === 1;
        state.wholeBanned = row.whole_banned === 1;
        state.leftGroup = row.left_group === 1;
        state.lifecycle = this.#lifecycleOf(state);
        this.#states.set(routeId, state);
      }
    } catch (error) {
      this.#warn("群生命周期恢复失败", error);
    }
  }

  #persistState(state) {
    const db = this.#db();
    if (!db) return;
    try {
      db.prepare(
        "INSERT INTO group_participation_state " +
          "(route_id, self_banned, whole_banned, left_group, updated_at) " +
          "VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(route_id) DO UPDATE SET " +
          "self_banned = excluded.self_banned, " +
          "whole_banned = excluded.whole_banned, " +
          "left_group = excluded.left_group, " +
          "updated_at = excluded.updated_at",
      ).run(
        state.routeId,
        state.selfBanned ? 1 : 0,
        state.wholeBanned ? 1 : 0,
        state.leftGroup ? 1 : 0,
        this.#now(),
      );
    } catch (error) {
      this.#warn("群生命周期持久化失败", error);
    }
  }

  #state(routeId) {
    this.#ensurePersisted();
    let state = this.#states.get(routeId);
    if (!state) {
      state = this.#newState(routeId);
      this.#states.set(routeId, state);
    }
    return state;
  }

  #rollDay(state, at) {
    const key = dayKeyFor(at, this.#dayFormatter);
    if (state.dayKey === key) return;
    state.dayKey = key;
    state.interestDay = 0;
    state.bubbleDay = 0;
    state.missedBubbles = Math.min(state.missedBubbles, 2);
  }

  #prune(state, at, settings) {
    const windowMs =
      clampInteger(settings?.windowSeconds, 600, 60, 1800) * 1000;
    const maxSamples = clampInteger(settings?.maxSamples, 200, 20, 500);
    const cutoff = at - windowMs * 2;
    if (state.samples.length > 0) {
      state.samples = state.samples.filter((sample) => sample.at >= cutoff);
    }
    if (state.samples.length > maxSamples) {
      state.samples = state.samples.slice(-maxSamples);
    }
  }

  #isBot(config, fact) {
    const senderId = nonEmptyString(fact?.senderId);
    if (!senderId) return false;
    if (senderId === fact?.route?.botAccountId) return true;
    const metadata = fact?.metadata;
    if (
      metadata?.senderIsBot === true ||
      metadata?.isBot === true ||
      metadata?.bot === true
    ) {
      return true;
    }
    const botIds = config?.onebot?.botUserIds;
    return Array.isArray(botIds) && botIds.includes(senderId);
  }

  #workish(text) {
    return WORK_PATTERN.test(text);
  }

  #purpose(state, settings, at) {
    const purposes = isPlainObject(settings?.purposes) ? settings.purposes : {};
    const route = state.route;
    const routeId = state.routeId;
    const explicit =
      (routeId && purposes[routeId]) ||
      (route?.conversationId && purposes[route.conversationId]);
    if (explicit === "chat" || explicit === "work" || explicit === "quiet") {
      return explicit;
    }
    const windowMs =
      clampInteger(settings?.windowSeconds, 600, 60, 1800) * 1000;
    const samples = state.samples.filter((sample) => sample.at >= at - windowMs);
    if (samples.length < 8) return "unknown";
    const bots = samples.filter((sample) => sample.bot).length;
    const botShare = bots / samples.length;
    if (botShare >= 0.6) return "quiet";
    const work = samples.filter((sample) => sample.work).length;
    if (work / samples.length >= 0.4) return "work";
    const short = samples.filter((sample) => sample.length <= 6).length;
    if (samples.length >= 20 && short / samples.length >= 0.7) return "quiet";
    return "chat";
  }

  #actorAllowed(config, actorId) {
    const allowedUsers = this.#policy(config).allowedUsers;
    if (!Array.isArray(allowedUsers) || allowedUsers.length === 0) return true;
    return typeof actorId === "string" && allowedUsers.includes(actorId);
  }

  #groupAllowed(config, route) {
    const allowedGroups = this.#policy(config).allowedGroups;
    if (!Array.isArray(allowedGroups) || allowedGroups.length === 0) return true;
    return allowedGroups.includes(route?.conversationId);
  }

  async #matchInterest(text, context = null) {
    let persona;
    try {
      persona = await this.#getPersona({
        routeId: context?.routeId ?? null,
        route: context?.route ?? null,
        purpose: "group_participation",
      });
    } catch {
      persona = null;
    }
    const tokens = personaInterestTokens(persona);
    if (tokens.length === 0) return null;
    const lower = text.toLowerCase();
    for (const token of tokens) {
      if (lower.includes(token.toLowerCase())) return token;
    }
    return null;
  }

  #sample(state, at, fact, config, text, settings) {
    this.#prune(state, at, settings);
    state.samples.push({
      at,
      bot: this.#isBot(config, fact),
      length: Math.min(text.length, MAX_STAT_TEXT_CHARS),
      work: this.#workish(text),
    });
    this.#prune(state, at, settings);
  }

  #settleAwaiting(state, at) {
    if (!state.awaiting) return;
    if (at - state.awaiting.since > AWAITING_RESPONSE_MS) {
      state.missedBubbles = Math.min(
        MAX_MISSED_BUBBLES,
        state.missedBubbles + 1,
      );
      state.awaiting = null;
    }
  }

  #isCorrection(event, text, pending) {
    if (typeof event?.replyToKey !== "string" || !event.replyToKey) return false;
    const target = pending.sourcePlatformMessageId;
    if (!target || event.replyToKey !== target) return false;
    if (text.length > MAX_CORRECTION_CHARS) return false;
    return CORRECTION_PATTERN.test(text);
  }

  #cancelState(state, reason) {
    const pending = state.pending;
    if (!pending) return false;
    pending.cancelled = true;
    pending.cancelReason = reason;
    if (pending.controller) {
      try {
        // gateway 只在真正 adapter.send 之后停止响应中断；在此之前 abort
        // 会阻止首段发送，之后由真实回执 settle，不会把已发消息吞掉。
        pending.controller.abort();
      } catch {
        // 已结束的 controller 忽略。
      }
    }
    if (!state.inflight) {
      state.pending = null;
    }
    return true;
  }

  /**
   * 观察一条已由 index 通过 ingress + observeInbound 的合法群消息。
   * 只更新有界统计与内存候选；不发消息、不写 user 事实、不触发模型。
   *
   * @param {object} event 归一化事件（带 ledgerEventId / fact）
   * @param {{sourceKey?: string, sourceEventId?: string}} [options]
   */
  async observe(event, options = {}) {
    if (this.#closed) return;
    try {
      const config = this.#config();
      if (!config) return;
      const settings = this.#settings(config);
      if (!settings || settings.enabled !== true) return;
      const fact = event?.fact;
      if (!isPlainObject(fact)) return;
      if (fact.kind !== "message" || fact.direction !== "in") return;
      const route = fact.route;
      if (!isPlainObject(route) || route.conversationType !== "group") return;
      if (!collectionAllowsRoute(config, route)) return;
      const routeId = routeKey(route);
      if (!routeId) return;
      const state = this.#state(routeId);
      state.route = route;
      state.routeId = routeId;
      if (state.lifecycle !== "active") return;

      const at = this.#now();
      this.#rollDay(state, at);
      this.#settleAwaiting(state, at);
      const text = typeof event.text === "string" ? event.text : "";
      const human = !this.#isBot(config, fact);
      this.#sample(state, at, fact, config, text, settings);

      // 任何新群消息先让旧冒泡失效；同 actor 新话让兴趣候选失效。
      if (state.pending?.kind === "bubble") {
        this.#cancelState(state, "new_group_message");
      } else if (state.pending?.kind === "interest" && human) {
        if (fact.senderId && fact.senderId === state.pending.actorId) {
          this.#cancelState(state, "same_actor_supplement");
        } else if (this.#isCorrection(event, text, state.pending)) {
          this.#cancelState(state, "verified_correction");
        }
      }

      if (human && state.awaiting) {
        state.awaiting = null;
        state.missedBubbles = Math.max(0, state.missedBubbles - 1);
      }

      if (!human) return;
      if (event.interactionEligible === true) return;
      if (fact.metadata?.mentionedSelf === true) return;
      if (!this.#groupAllowed(config, route)) return;
      if (!this.#actorAllowed(config, fact.senderId)) return;

      const purpose = this.#purpose(state, settings, at);
      if (purpose === "work" || purpose === "quiet") return;
      if (state.pending || state.inflight) return;

      if (settings.interestReply === true) {
        await this.#maybeInterest(event, options, config, settings, state, fact, text, at);
      }
    } catch (error) {
      this.#warn("观察合法群消息失败", error);
    }
  }

  async #maybeInterest(event, options, config, settings, state, fact, text, at) {
    const value = text.trim();
    if (value.length < 8 || value.length > 200) return;

    const cooldownMs =
      clampInteger(settings.interestCooldownMinutes, 60, 0, 1440) * 60_000;
    if (at - state.lastInterestAttemptAt < cooldownMs) return;
    const maxPerDay = clampInteger(settings.interestMaxPerDay, 3, 0, 10);
    if (maxPerDay <= 0 || state.interestDay >= maxPerDay) return;

    const actorId = nonEmptyString(fact.senderId);
    if (!actorId) return;
    if (
      state.lastInterestAttemptActor === actorId &&
      at - state.lastInterestAttemptActorAt < 30 * 60_000
    ) {
      return;
    }

    const sourceEventId =
      nonEmptyString(event.ledgerEventId) ??
      nonEmptyString(options.sourceEventId) ??
      nonEmptyString(event.sourceEventIds?.[0]);
    const sourceKey = nonEmptyString(options.sourceKey);
    if (!sourceEventId || !sourceKey) return;

    const seenKey = `${state.routeId}|${sourceEventId}`;
    if (this.#seenInterests.has(seenKey)) return;

    const sourcePlatformMessageId =
      nonEmptyString(fact.platformEventId) ?? nonEmptyString(event.id);

    // 先把“准备中”意图放进既有单候选门：等待 getPersona 期间，同一
    // actor 的补充、可核验纠正、自身禁言/离群或 close 仍能取消它；
    // 解析完成后必须重新核对该候选仍是当前 pending。
    const pending = {
      kind: "interest",
      keyword: null,
      actorId,
      route: { ...fact.route },
      routeId: state.routeId,
      sourceEventId,
      sourceKey,
      sourceSnapshot: null,
      sourcePlatformMessageId,
      createdAt: at,
      expiresAt: at + INTEREST_TTL_MS,
      phase: "preparing",
      controller: null,
      cancelled: false,
    };
    state.pending = pending;
    const keyword = await this.#matchInterest(value, {
      routeId: pending.routeId,
      route: pending.route,
    });
    if (this.#closed || pending.cancelled || state.pending !== pending) {
      if (state.pending === pending) state.pending = null;
      return;
    }
    if (!keyword) {
      state.pending = null;
      return;
    }

    this.#rememberInterest(seenKey);
    pending.keyword = keyword;
    pending.phase = "queued";
    state.lastInterestAttemptAt = at;
    state.lastInterestAttemptActor = actorId;
    state.lastInterestAttemptActorAt = at;
  }

  #rememberInterest(key) {
    this.#seenInterests.add(key);
    while (this.#seenInterests.size > MAX_SEEN_INTERESTS) {
      const first = this.#seenInterests.values().next().value;
      this.#seenInterests.delete(first);
    }
  }

  #quietEnough(state, settings, at) {
    const windowMs =
      clampInteger(settings.windowSeconds, 600, 60, 1800) * 1000;
    const samples = state.samples.filter((sample) => sample.at >= at - windowMs);
    const humans = samples.filter((sample) => !sample.bot);
    const bots = samples.filter((sample) => sample.bot);
    const total = samples.length;
    const minHuman = clampInteger(settings.minHumanMessages, 3, 1, 20);
    if (total < minHuman || humans.length < minHuman) return false;
    const botShareLimit =
      typeof settings.botShareLimit === "number" ? settings.botShareLimit : 0.5;
    if (bots.length / total >= botShareLimit) return false;
    if (humans.length > 25) return false;
    const limit = clampInteger(settings.bubbleQuietMinutes, 5, 1, 120) * 60_000;
    const lastAnyAt = samples[samples.length - 1].at;
    if (at - lastAnyAt < limit) return false;
    const recentHuman = humans.filter((sample) => sample.at >= at - 10 * 60_000);
    if (
      state.missedBubbles >= 2 &&
      recentHuman.length < minHuman * 2
    ) {
      return false;
    }
    return true;
  }

  #bubbleAllowed(state, settings, config, at) {
    const cooldownMs =
      clampInteger(settings.bubbleCooldownMinutes, 120, 5, 1440) * 60_000;
    if (at - state.lastBubbleAttemptAt < cooldownMs) return false;
    const maxPerDay = clampInteger(settings.bubbleMaxPerDay, 2, 0, 10);
    if (maxPerDay <= 0 || state.bubbleDay >= maxPerDay) return false;
    const purpose = this.#purpose(state, settings, at);
    if (purpose === "work" || purpose === "quiet") return false;
    if (!this.#groupAllowed(config, state.route)) return false;
    return this.#quietEnough(state, settings, at);
  }

  /**
   * 由既有 FollowUpScheduler 每分钟转发的统一 tick。不要另建 interval。
   * 只做：等待回应结算、候选过期、必要时候选生成、每个 tick 至多派发
   * MAX_DISPATCH_PER_TICK 个候选。
   */
  tick() {
    if (this.#closed) return { dispatched: 0 };
    let dispatched = 0;
    try {
      const config = this.#config();
      if (!config) return { dispatched: 0 };
      const settings = this.#settings(config);
      if (!settings || settings.enabled !== true) return { dispatched: 0 };
      const at = this.#now();
      for (const state of this.#states.values()) {
        this.#rollDay(state, at);
        this.#settleAwaiting(state, at);
        this.#prune(state, at, settings);
        if (state.lifecycle !== "active") continue;
        if (state.pending) {
          if (state.pending.cancelled) {
            if (!state.inflight) state.pending = null;
            continue;
          }
          if (at >= state.pending.expiresAt) {
            state.pending = null;
            continue;
          }
          if (state.pending.phase === "preparing") continue;
          if (at - state.pending.createdAt < DISPATCH_SETTLE_MS) continue;
          if (!state.inflight && dispatched < MAX_DISPATCH_PER_TICK) {
            dispatched += 1;
            this.#track(this.#dispatch(state, state.pending, config));
          }
          continue;
        }
        if (state.inflight) continue;
        if (settings.bubble !== true) continue;
        if (!this.#bubbleAllowed(state, settings, config, at)) continue;
        const bubble = {
          kind: "bubble",
          keyword: null,
          actorId: null,
          route: { ...state.route },
          routeId: state.routeId,
          sourceEventId: null,
          sourceKey: null,
          sourceSnapshot: null,
          sourcePlatformMessageId: null,
          createdAt: at,
          expiresAt: at + BUBBLE_TTL_MS,
          phase: "queued",
          controller: null,
          cancelled: false,
        };
        // 本 tick 只生成候选；至少等到 DISPATCH_SETTLE_MS 后的下一轮
        // tick，期间任何新群话都可以让它作废。
        state.pending = bubble;
        state.lastBubbleAttemptAt = at;
      }
    } catch (error) {
      this.#warn("群参与 tick 失败", error);
    }
    return { dispatched };
  }

  #track(promise) {
    const tracked = Promise.resolve(promise)
      .catch((error) => this.#warn("群参与派发失败", error))
      .finally(() => this.#inflight.delete(tracked));
    this.#inflight.add(tracked);
  }

  #textFor(pending) {
    if (pending.kind === "bubble") {
      return BUILTIN_BUBBLES[stableIndex(`${pending.routeId}:${pending.createdAt}`, BUILTIN_BUBBLES.length)];
    }
    const template =
      INTEREST_TEMPLATES[
        stableIndex(
          `${pending.routeId}:${pending.sourceEventId}:${pending.keyword}`,
          INTEREST_TEMPLATES.length,
        )
      ];
    return template(pending.keyword).slice(0, MAX_TEMPLATE_CHARS);
  }

  #syntheticEvent(pending) {
    const route = pending.route;
    const at = this.#now();
    return {
      id: `group-participation-${pending.routeId}-${this.#seq++}`,
      channel: route.platform,
      userId: route.botAccountId,
      scope: "group",
      conversationId: route.conversationId,
      groupId: route.conversationId,
      text: "",
      attachments: [],
      links: [],
      timestamp: at,
      interactionEligible: false,
      fact: {
        kind: "message",
        direction: "out",
        platform: route.platform,
        namespace: route.namespace,
        route: { ...route },
        senderId: route.botAccountId,
        text: "",
        platformEventId: null,
        timestamp: at,
        metadata: {
          selfMessage: true,
          senderIsBot: true,
          groupParticipation: pending.kind,
        },
      },
      groupParticipation: {
        source: "group_participation",
        kind: pending.kind,
      },
    };
  }

  async #dispatch(state, pending, config) {
    if (this.#closed || pending.cancelled) {
      if (state.pending === pending) state.pending = null;
      return;
    }
    state.inflight = true;
    pending.phase = "dispatching";
    const controller = new AbortController();
    pending.controller = controller;
    let outcome = { status: "failed", reason: "not_started" };
    try {
      const event = this.#syntheticEvent(pending);
      const access = await this.#readGate.access({ event, purpose: "chat" });
      if (!access) {
        outcome = { status: "suppressed", reason: "no_access" };
        return;
      }
      let sourceSnapshot = null;
      const sourceKeys = pending.sourceKey ? [pending.sourceKey] : [];
      if (pending.sourceKey) {
        const snapshot = await this.#governance.sourceSnapshot(sourceKeys);
        if (!snapshot?.ok) {
          outcome = { status: "suppressed", reason: "source_unavailable" };
          return;
        }
        sourceSnapshot = snapshot.value;
        pending.sourceSnapshot = sourceSnapshot;
      }
      if (this.#closed || pending.cancelled) {
        outcome = { status: "cancelled", reason: "cancelled" };
        return;
      }
      const text = this.#textFor(pending);
      const at = this.#now();
      const plan = buildExpressionPlan({
        text,
        conversationKey: pending.routeId,
        route: pending.route,
        access,
        sourceSnapshot,
        sourceEventIds: pending.sourceEventId ? [pending.sourceEventId] : [],
        maxUnits: 1,
        now: at,
        ttlMs: PLAN_TTL_MS,
        inputVersion: undefined,
      });
      const sentText = plan.units?.[0]?.payload?.text ?? text;
      const reply = {
        conversationKey: pending.routeId,
        text: sentText,
        deferredCommit: true,
      };
      pending.phase = "sending";
      const dedupeKey = [
        "group_participation",
        pending.kind,
        pending.routeId,
        pending.sourceEventId ?? pending.createdAt,
      ].join(":");
      const workOptions = {
        type: "group_participation",
        event,
        route: pending.route,
        access,
        sourceEventIds: pending.sourceEventId ? [pending.sourceEventId] : [],
        sourceKeys,
        sourceSnapshot,
        collectionAllowed: true,
        dedupeKey,
        notBefore: at,
        expiresAt: Math.max(pending.expiresAt, at + 1),
      };
      const work = async (scope) =>
        this.#send(scope, pending, controller, {
          event,
          reply,
          plan,
          access,
          sentText,
          sourceEventIds: pending.sourceEventId ? [pending.sourceEventId] : [],
        });
      if (this.#candidateService) {
        const result = await this.#candidateService.run("group-participation", {
          state,
          pending,
          config,
          scene: { event, access, sourceSnapshot, sourceKeys },
          workOptions,
          work,
        });
        const first = result?.results?.[0];
        if (!first) {
          throw Object.assign(new Error(result?.error?.message ?? "候选未产出"), {
            code: result?.error?.code ?? "CANDIDATE_NOT_PRODUCED",
          });
        }
        if (!first.executed) {
          throw Object.assign(new Error(first.reason ?? "候选未放行"), {
            code: first.code ?? "CANDIDATE_DENIED",
          });
        }
        if (!first.ok) {
          throw (
            first.error ??
            Object.assign(new Error(first.reason ?? "候选执行失败"), {
              code: first.code ?? "CANDIDATE_FAILED",
            })
          );
        }
        outcome = first.value ?? { status: "failed", reason: "empty_outcome" };
      } else {
        outcome = await this.#stage3.runWork(workOptions, work);
      }
    } catch (error) {
      outcome = this.#outcomeFromError(error, controller);
    } finally {
      this.#finish(state, pending, outcome);
    }
  }

  #outcomeFromError(error, controller) {
    if (controller.signal.aborted || this.#closed) {
      return { status: "cancelled", reason: "aborted" };
    }
    const code = typeof error?.code === "string" ? error.code : "";
    if (
      code === "STAGE3_SLEEP" ||
      code === "STAGE3_BLOCKED" ||
      code === "DEBUG_SESSION_INVALID" ||
      code === "switch_disabled" ||
      code === "capability_unavailable" ||
      code === "route_access_denied" ||
      code === "permission_denied" ||
      code === "permission_route_mismatch" ||
      code.startsWith("source_") ||
      code.startsWith("persona_")
    ) {
      return { status: "suppressed", reason: code };
    }
    if (
      code === "STAGE3_STALE" ||
      code === "CANDIDATE_EXPIRED" ||
      code === "STAGE3_CANCELLED"
    ) {
      return { status: "failed", reason: code };
    }
    return { status: "failed", reason: code || "dispatch_error" };
  }

  async #send(scope, pending, controller, context) {
    if (this.#closed || pending.cancelled) {
      return { status: "cancelled", reason: "cancelled" };
    }
    if (controller.signal.aborted) {
      return { status: "cancelled", reason: "aborted" };
    }
    let suppressedReason = null;
    let outcome;
    try {
      outcome = await this.#deliver({
        event: context.event,
        reply: context.reply,
        plan: context.plan,
        access: context.access,
        sourceEventIds: context.sourceEventIds,
        inputVersion: undefined,
        accessVersion: context.access.permissionVersion ?? 0,
        signal: controller.signal,
        beforeSend: async () => {
          if (this.#closed || pending.cancelled) {
            throw cancelledError();
          }
          if (pending.phase !== "sending") {
            throw cancelledError();
          }
          if (scope && typeof scope.beforeSend === "function") {
            await scope.beforeSend();
          }
          if (this.#closed || pending.cancelled) {
            throw cancelledError();
          }
        },
        onStatus: (status, extra) => {
          if (status === "suppressed") {
            suppressedReason = extra?.reason ?? suppressedReason;
          }
        },
      });
    } catch (error) {
      if (controller.signal.aborted || this.#closed) {
        return { status: "cancelled", reason: "aborted" };
      }
      if (error?.code === "GROUP_PARTICIPATION_CANCELLED") {
        return { status: "cancelled", reason: "cancelled" };
      }
      this.#warn("群参与发送结果未知", error);
      return { status: "unknown", reason: error?.code ?? "deliver_error" };
    }

    const sentUnits = Array.isArray(outcome?.sentUnits)
      ? outcome.sentUnits
      : [];
    const status = typeof outcome?.status === "string" ? outcome.status : "unknown";
    const firstUnit = sentUnits[0] ?? null;
    const unitId = nonEmptyString(firstUnit?.unitId);

    if (unitId && (status === "sent" || status === "partial")) {
      await this.#recordSent(pending, context.sentText, unitId);
      return { status, unitId };
    }
    if (status === "suppressed") {
      return { status: "suppressed", reason: suppressedReason ?? "suppressed" };
    }
    if (status === "failed") {
      return {
        status: "failed",
        reason: typeof outcome?.reason === "string" ? outcome.reason : "failed",
      };
    }
    return {
      status: "unknown",
      reason: unitId === null ? "missing_unit" : `status_${status}`,
    };
  }

  async #recordSent(pending, text, unitId) {
    try {
      await this.#activity.noteBot({
        routeId: pending.routeId,
        unitId,
      });
    } catch (error) {
      this.#warn("群参与 noteBot 失败", error);
    }
    try {
      await this.#store.append(pending.routeId, [
        { role: "assistant", content: text, unitId },
      ]);
    } catch (error) {
      this.#warn("群参与 assistant-only 历史写入失败", error);
    }
  }

  #finish(state, pending, outcome) {
    if (state.pending === pending) state.pending = null;
    state.inflight = false;
    pending.controller = null;
    pending.phase = "done";
    const at = this.#now();
    if (outcome?.status === "sent" || outcome?.status === "partial") {
      if (pending.kind === "bubble") {
        state.awaiting = { since: at, unitId: outcome.unitId ?? null };
        state.bubbleDay += 1;
      } else {
        state.interestDay += 1;
      }
      return;
    }
    if (outcome?.status === "cancelled") {
      // 取消不惩罚：新群消息/同 actor 补充本身就是对话仍在继续。
      return;
    }
    // suppressed/failed/unknown 不伪造“用户冷落”，也不重发；只维持冷却。
    if (pending.kind === "interest") {
      state.lastInterestAttemptAt = at;
    } else {
      state.lastBubbleAttemptAt = at;
    }
  }

  /**
   * 可信群生命周期：只处理自身禁言/自身离群/群关闭（或明确全群状态）。
   * 普通成员被禁言/离群不影响本 route；解禁/新自身入群只清状态，不重放。
   */
  observeLifecycle(fact) {
    try {
      if (!isPlainObject(fact) || !isPlainObject(fact.route)) return;
      if (fact.route.conversationType !== "group") return;
      const routeId = routeKey(fact.route);
      if (!routeId) return;
      const state = this.#state(routeId);
      state.route = fact.route;
      state.routeId = routeId;
      const metadata = isPlainObject(fact.metadata) ? fact.metadata : {};
      if (fact.kind === "group_increase") {
        if (metadata.selfJoined === true) {
          // 真实自身重新入群是“当前已在群内”的可靠事实：清掉三类拦截。
          state.selfBanned = false;
          state.wholeBanned = false;
          state.leftGroup = false;
          state.lifecycle = this.#lifecycleOf(state);
          this.#persistState(state);
        }
        return;
      }
      if (fact.kind === "group_decrease") {
        if (metadata.selfAffected !== true) return;
        state.leftGroup = true;
        state.lifecycle = this.#lifecycleOf(state);
        this.#persistState(state);
        this.#cancelState(state, "self_left");
        return;
      }
      if (fact.kind !== "group_ban") return;
      const wholeGroup = metadata.wholeGroup === true || metadata.targetId === "all";
      if (metadata.selfAffected !== true && !wholeGroup) return;
      const subType =
        typeof metadata.subType === "string" ? metadata.subType.toLowerCase() : "";
      const lifted =
        subType.includes("lift") ||
        subType.includes("unban") ||
        subType.includes("解除") ||
        subType.includes("恢复");
      if (lifted) {
        // 只清与通知对应的位：整群解除不洗白自身禁言，自身解除也不清
        // 整群禁言；两者同时存在时仍需另一个可靠解除。
        if (wholeGroup) {
          state.wholeBanned = false;
        } else if (metadata.selfAffected === true) {
          state.selfBanned = false;
        }
      } else {
        if (wholeGroup) state.wholeBanned = true;
        if (metadata.selfAffected === true) state.selfBanned = true;
        this.#cancelState(state, "self_banned");
      }
      state.lifecycle = this.#lifecycleOf(state);
      this.#persistState(state);
    } catch (error) {
      this.#warn("群生命周期处理失败", error);
    }
  }

  /** 供生命周期/测试显式取消；已发送在途不伪造取消，只等真实 settle。 */
  cancelForRoute(routeId, reason = "cancelled") {
    const state = this.#states.get(routeId);
    if (!state) return false;
    return this.#cancelState(state, reason);
  }

  async close() {
    this.#closed = true;
    for (const state of this.#states.values()) {
      const pending = state.pending;
      if (!pending) continue;
      pending.cancelled = true;
      pending.cancelReason = "shutdown";
      // 已进入真实发送的候选不吞回执；让 gateway 按 sent/failed/unknown
      // 真实 settle。未发送的尽快中止。
      if (!state.inflight) state.pending = null;
    }
  }

  async drain() {
    await Promise.allSettled([...this.#inflight]);
  }

  /** 只为交接/测试观察，不参与选择。 */
  inspect(routeId) {
    this.#ensurePersisted();
    const state = this.#states.get(routeId);
    if (!state) return null;
    return {
      lifecycle: state.lifecycle,
      bans: {
        self: state.selfBanned === true,
        whole: state.wholeBanned === true,
        left: state.leftGroup === true,
      },
      pending: state.pending
        ? { kind: state.pending.kind, phase: state.pending.phase }
        : null,
      inflight: state.inflight,
      awaiting: state.awaiting !== null,
      missedBubbles: state.missedBubbles,
      samples: state.samples.length,
    };
  }
}

export {
  BUILTIN_BUBBLES,
  INTEREST_TEMPLATES,
  INTEREST_TTL_MS,
  BUBBLE_TTL_MS,
  personaInterestTokens,
};
