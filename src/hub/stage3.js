import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";

import { routeKey } from "../core/keys.js";
import {
  canFirstContactEvent,
  canGroupParticipationEvent,
  canInteractEvent,
} from "./runtime-policy.js";
import {
  classifySupport,
  decideSupport,
  supportFallback,
} from "./support.js";
import { runWithRuntimeContext } from "./runtime-context.js";
import { jobTypeForStage3WorkType } from "../background/job-envelope.js";

/**
 * 阶段3最终组装层：把「一次业务工作」收束为一个统一入口。
 *
 * - captureWork() 同步冻结当时的 route/来源/权限/debug/config（后台晚到不重捕漂移）；
 * - runWork() 为该工作创建真实 ActionService 候选，并返回业务函数原值；
 * - currentWork() 暴露 ALS 中的执行作用域，供同 route 主工具 join；
 * - canLearn() 只回答「这次工作现在还能不能写学习事实」。
 *
 * ActionService 的 outcome 只是执行状态，不是业务返回值；业务结果经内存
 * deferred 原样返回。队列只消费 ActionService 的候选与槽位，不另建选择器。
 */

const WORK_TYPES = Object.freeze([
  "passive",
  "continuation",
  "exit",
  "memory",
  "summary",
  "understanding",
  "followup",
  "autonomy",
  "qzone_publish",
  "qzone_comment",
  "qzone_like",
  "sticker",
  "interaction",
  "goodnight",
  "first_contact",
  "group_participation",
]);

const REPLY_TYPES = new Set([
  "passive",
  "continuation",
  "exit",
  "followup",
  "autonomy",
  "qzone_publish",
  "qzone_comment",
]);

const LEARNING_TYPES = new Set(["memory", "summary", "understanding", "sticker"]);

const PRIORITY = Object.freeze({
  support: 100,
  direct: 80,
  continuation: 60,
  followup: 40,
  proactive: 20,
});

const SKIP_CODES = new Set([
  "STAGE3_BLOCKED",
  "STAGE3_SLEEP",
  "STAGE3_STALE",
  "STAGE3_CANCELLED",
  "STAGE3_NO_ROUTE",
]);

const MAX_DEDUPE_LENGTH = 256;
const MAX_SOURCE_KEYS = 64;
const MAX_OUTCOME_CACHE = 256;

export class Stage3Error extends Error {
  constructor(code, message, options = {}) {
    super(String(message ?? code), options.cause ? { cause: options.cause } : undefined);
    this.name = "Stage3Error";
    this.code = typeof code === "string" ? code : "STAGE3_BLOCKED";
    this.retryable = options.retryable === true;
    this.skip = SKIP_CODES.has(this.code);
  }
}

function isPlainObject(value) {
  return (
    typeof value === "object" &&
    value !== null &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function nowMs() {
  return Date.now();
}

function normalizeRoute(value) {
  if (!isPlainObject(value)) return null;
  const fields = ["platform", "namespace", "botAccountId", "conversationType", "conversationId"];
  const route = {};
  for (const field of fields) {
    if (!isNonEmptyString(value[field])) return null;
    route[field] = value[field];
  }
  return Object.freeze(route);
}

function routeOf(...candidates) {
  for (const candidate of candidates) {
    const route = normalizeRoute(candidate);
    if (route) return route;
  }
  return null;
}

function eventRoute(event) {
  return isPlainObject(event?.fact?.route) ? event.fact.route : null;
}

function normalizeIds(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  const seen = new Set();
  for (const item of value) {
    if (!isNonEmptyString(item)) continue;
    if (seen.has(item)) continue;
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

function eventIds(event) {
  const ids = normalizeIds(event?.sourceEventIds);
  if (!ids.length && isNonEmptyString(event?.ledgerEventId)) {
    ids.push(event.ledgerEventId);
  }
  return ids;
}

function normalizeKeys(value) {
  return normalizeIds(value).slice(0, MAX_SOURCE_KEYS);
}

function normalizeDedupeKey(value) {
  if (!isNonEmptyString(value)) return null;
  const text = value.trim();
  if (text.length <= MAX_DEDUPE_LENGTH) return text;
  return `${text.slice(0, 200)}:${createHash("sha256")
    .update(text)
    .digest("hex")
    .slice(0, 32)}`;
}

function combineSignals(primary, secondary) {
  const signals = [primary, secondary].filter(
    (signal) => signal && typeof signal.aborted === "boolean",
  );
  if (!signals.length) return undefined;
  if (signals.length === 1) return signals[0];
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const controller = new AbortController();
  const abort = (signal) => {
    if (!controller.signal.aborted) controller.abort(signal.reason);
  };
  for (const signal of signals) {
    if (signal.aborted) abort(signal);
    else signal.addEventListener("abort", () => abort(signal), { once: true });
  }
  return controller.signal;
}

function abortedError() {
  const error = new Error("操作已取消");
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

function isAbortError(error) {
  return (
    error?.name === "AbortError" ||
    error?.code === "ABORT_ERR" ||
    error?.code === "ACTION_CANCELLED" ||
    error?.code === "STAGE3_CANCELLED"
  );
}

function mapHookError(error) {
  if (!error) return new Stage3Error("STAGE3_BLOCKED", "统一工作门拒绝了本次操作");
  if (error instanceof Stage3Error || isAbortError(error)) return error;
  const code = typeof error?.code === "string" ? error.code : "";
  if (code === "SOURCE_INVALID") {
    return new Stage3Error("STAGE3_STALE", "来源已失效，拒绝副作用", { cause: error });
  }
  if (code === "ACCESS_DENIED" || code === "TAKEOVER_ACTIVE") {
    return new Stage3Error("STAGE3_BLOCKED", "权限或接管状态已变化，拒绝副作用", {
      cause: error,
    });
  }
  if (code === "DEBUG_SESSION_INVALID") return error;
  if (code === "BudgetError" || code.startsWith("BUDGET_")) return error;
  if (code === "ACTION_CANCELLED") {
    return new Stage3Error("STAGE3_CANCELLED", "动作已取消", { cause: error });
  }
  return error;
}

function ownError(error) {
  if (error instanceof Stage3Error) return error;
  if (isAbortError(error)) {
    return new Stage3Error("STAGE3_CANCELLED", "工作已取消", { cause: error });
  }
  return error;
}

const SIDE_EFFECT_ACTIONS = new Set(["like", "publish_qzone"]);

export class Stage3Hub {
  #actions;
  #budgetedChat;
  #budgetedWebSearch;
  #budget;
  #getConfig;
  #debug;
  #readGate;
  #relationships;
  #rhythm;
  #activity;
  #isRouteBlocked;
  #isPlatformReady;
  #isRestoreReady;
  #logger;
  #now;
  #timeZone;
  #store = new AsyncLocalStorage();
  #queue = new Map();
  #byDedupe = new Map();
  #outcomes = new Map();
  #inflight = new Set();
  // 本 Hub 签发的作用域；平台外发计划只接受这些作用域，避免伪造计划绕过来源。
  #scopes = new WeakSet();
  // 真实同 route 占用计数：候选从取得本地执行机会到 ActionService.run 结算
  // 期间都占住 route；abort 后即使业务已完成，也要等动作真正结算才释放。
  #routeInflight = new Map();
  #timers = new Set();
  #pumpTimer = null;
  #closed = false;
  #seq = 0;

  constructor(options = {}) {
    const {
      actions,
      budgetedChat,
      budgetedWebSearch,
      budget = null,
      getConfig,
      debug = null,
      readGate = null,
      relationships = null,
      rhythm = null,
      activity = null,
      isRouteBlocked = null,
      isPlatformReady = null,
      isRestoreReady = null,
      logger = console,
      now = null,
      timeZone = "Asia/Shanghai",
    } = options;

    for (const [name, value] of [
      ["actions", actions],
      ["budgetedChat", budgetedChat],
      ["getConfig", getConfig],
    ]) {
      if (!value) throw new TypeError(`Stage3Hub 需要 ${name}`);
    }
    if (typeof actions.offer !== "function" || typeof actions.run !== "function") {
      throw new TypeError("Stage3Hub 的 actions 必须提供 offer/run");
    }
    if (typeof budgetedChat !== "function") {
      throw new TypeError("Stage3Hub 的 budgetedChat 必须是函数");
    }
    if (typeof getConfig !== "function") {
      throw new TypeError("Stage3Hub 的 getConfig 必须是函数");
    }
    if (relationships !== null && typeof relationships.get !== "function") {
      throw new TypeError("Stage3Hub 的 relationships 必须提供 get");
    }
    if (activity !== null && typeof activity.get !== "function") {
      throw new TypeError("Stage3Hub 的 activity 必须提供 get");
    }
    if (rhythm !== null && typeof rhythm.current !== "function") {
      throw new TypeError("Stage3Hub 的 rhythm 必须提供 current");
    }

    this.#actions = actions;
    this.#budgetedChat = budgetedChat;
    this.#budgetedWebSearch = budgetedWebSearch ?? null;
    this.#budget = budget;
    this.#getConfig = getConfig;
    this.#debug = debug;
    this.#readGate = readGate;
    this.#relationships = relationships;
    this.#rhythm = rhythm;
    this.#activity = activity;
    this.#isRouteBlocked = isRouteBlocked;
    this.#isPlatformReady = isPlatformReady;
    this.#isRestoreReady = isRestoreReady;
    this.#logger = logger;
    this.#now = typeof now === "function" ? now : nowMs;
    this.#timeZone = isNonEmptyString(timeZone) ? timeZone : "Asia/Shanghai";

    this.relationships = relationships;
    this.rhythm = rhythm;
    this.activity = activity;
  }

  static get workTypes() {
    return WORK_TYPES;
  }

  static get skipCodes() {
    return [...SKIP_CODES];
  }

  /**
   * 学习类工作到统一后台 Job 类型的映射；未登记的学习类型返回 null，
   * 调用方必须继续使用其既有路径，不能猜测成新 Job 或静默启用。
   */
  static jobTypeForWork(workOrType) {
    const type =
      typeof workOrType === "string" ? workOrType : workOrType?.type ?? null;
    if (!type || !LEARNING_TYPES.has(type)) return null;
    return jobTypeForStage3WorkType(type);
  }

  jobTypeForWork(workOrType) {
    return Stage3Hub.jobTypeForWork(workOrType);
  }

  currentWork() {
    return this.#store.getStore() ?? null;
  }

  /**
   * 09 候选门前置只读探测：只报告当前预算/平台/恢复/槽位状态，
   * 不预占、不扣费、不改变任何工作状态。真实放行仍由 runWork 复核。
   */
  async candidateBudgetAvailable() {
    return this.#budgetAvailable();
  }

  async candidatePlatformAvailable(route) {
    if (!route || typeof route !== "object") return false;
    if (!this.#isPlatformReady) return true;
    try {
      return (await this.#isPlatformReady(route)) === true;
    } catch {
      return false;
    }
  }

  async candidateRestoreReady() {
    if (!this.#isRestoreReady) return true;
    try {
      return (await this.#isRestoreReady()) === true;
    } catch {
      return false;
    }
  }

  candidateRouteBusy(routeId) {
    return Boolean(routeId && this.#routeInflight.has(routeId));
  }

  captureWork(options = {}) {
    if (!isPlainObject(options)) {
      throw new TypeError("captureWork 参数必须是普通对象");
    }
    const type = options.type;
    if (!WORK_TYPES.includes(type)) {
      throw new Stage3Error("STAGE3_BLOCKED", `未知工作类型：${String(type)}`);
    }
    const event = isPlainObject(options.event) ? options.event : null;
    const access = isPlainObject(options.access) ? options.access : null;
    const current = this.currentWork();
    const route = routeOf(
      options.route,
      eventRoute(event),
      access?.route,
      current?.origin?.route,
    );
    if (options.route !== undefined && options.route !== null && !route) {
      throw new Stage3Error("STAGE3_BLOCKED", "工作 route 无效");
    }
    const config = this.#captureConfig(route);
    const debugToken = this.#captureDebugToken(route);
    const sourceEventIds = normalizeIds(options.sourceEventIds);
    const sourceKeys = normalizeKeys(options.sourceKeys);
    const routeId = route ? routeKey(route) : null;
    const identity =
      (isNonEmptyString(event?.ledgerEventId) && event.ledgerEventId) ||
      sourceEventIds[0] ||
      null;
    const explicitDedupe = normalizeDedupeKey(options.dedupeKey);
    const derivedDedupe =
      explicitDedupe ??
      `${type}:${routeId ?? "no-route"}:${identity ?? `local-${++this.#seq}`}`;

    return Object.freeze({
      version: 1,
      id: `s3_${++this.#seq}_${randomUUID().slice(0, 8)}`,
      type,
      route,
      routeId,
      config,
      debugToken,
      event,
      access,
      sourceEventIds: Object.freeze(sourceEventIds),
      sourceKeys: Object.freeze(sourceKeys),
      sourceSnapshot: options.sourceSnapshot ?? null,
      // 采集资格由合法入口显式传入（interactionEligible 只表示交互未放行，
      // 不能反推为未采集）；未传入时保持旧的 event 快照推断。
      collectionAllowed:
        typeof options.collectionAllowed === "boolean"
          ? options.collectionAllowed
          : null,
      dedupeKey: normalizeDedupeKey(derivedDedupe),
      inputVersion:
        Number.isSafeInteger(options.inputVersion) && options.inputVersion > 0
          ? options.inputVersion
          : access?.inputVersion ?? 1,
      accessVersion:
        Number.isSafeInteger(options.accessVersion) && options.accessVersion >= 0
          ? options.accessVersion
          : access?.accessVersion ?? 0,
      permissionVersion:
        Number.isSafeInteger(options.permissionVersion) &&
        options.permissionVersion >= 0
          ? options.permissionVersion
          : access?.permissionVersion ?? 0,
      createdAt: this.#now(),
    });
  }

  async runWork(options = {}, work) {
    if (this.#closed) {
      throw new Stage3Error("STAGE3_CANCELLED", "阶段3已关闭，拒绝新工作");
    }
    if (!isPlainObject(options)) {
      throw new TypeError("runWork 参数必须是普通对象");
    }
    if (typeof work !== "function") {
      throw new TypeError("runWork 需要业务函数");
    }

    let origin = isPlainObject(options.origin) ? options.origin : null;
    const event = isPlainObject(options.event)
      ? options.event
      : origin?.event ?? null;
    const access = isPlainObject(options.access)
      ? options.access
      : origin?.access ?? null;
    const current = this.currentWork();
    const route = routeOf(
      options.route,
      origin?.route,
      eventRoute(event),
      access?.route,
      current?.origin?.route,
    );
    if (!origin) {
      origin = this.captureWork({ ...options, route, event, access });
    }
    // 事件型工作由门内补一次真实来源/权限；调用方已捕获的 origin 不被重捕洗白。
    if (!origin.access && event && this.#readGate?.access && route) {
      const fresh = await this.#readGate.access({ event, purpose: "chat" });
      if (!fresh) {
        throw new Stage3Error("STAGE3_BLOCKED", "当前来源没有可用的访问授权");
      }
      origin = Object.freeze({
        ...origin,
        access: fresh,
        route: origin.route ?? fresh.route,
        routeId: origin.routeId ?? fresh.routeId,
      });
    }
    if (!origin.sourceKeys?.length && origin.sourceEventIds?.length && this.#readGate?.sourceKeysForEventIds) {
      const keys = await this.#readGate.sourceKeysForEventIds(origin.sourceEventIds);
      if (Array.isArray(keys) && keys.length) {
        origin = Object.freeze({
          ...origin,
          sourceKeys: Object.freeze(keys.slice(0, MAX_SOURCE_KEYS)),
        });
      }
    }
    const finalRoute = routeOf(origin.route, route);
    if (!finalRoute) {
      throw new Stage3Error(
        "STAGE3_NO_ROUTE",
        "缺少可核验的 route/source，拒绝执行统一工作",
      );
    }
    const type = isNonEmptyString(options.type) ? options.type : origin.type;
    if (!WORK_TYPES.includes(type)) {
      throw new Stage3Error("STAGE3_BLOCKED", `未知工作类型：${String(type)}`);
    }

    // qzone 等主工具会复用父 origin 但显式给 bot route；同父执行域时仍按
    // 父 route 判断“同一条会话”，否则会在父 action 未结算时另起一个槽。
    const joinExisting =
      options.joinExisting === true &&
      current?.origin?.routeId &&
      (current.origin.routeId === routeKey(finalRoute) ||
        (origin?.routeId && current.origin.routeId === origin.routeId));
    if (joinExisting) {
      return work(current);
    }

    const support = await this.#decideWorkSupport(origin, type);
    await this.#syncCare(origin, type, support);

    const dedupeKey = normalizeDedupeKey(
      options.dedupeKey ?? origin.dedupeKey,
    );
    if (!dedupeKey) {
      throw new Stage3Error("STAGE3_BLOCKED", "缺少稳定 dedupeKey");
    }
    const existing = this.#byDedupe.get(dedupeKey);
    if (existing) return existing.promise;
    if (this.#outcomes.has(dedupeKey)) {
      // 上一次同键工作已经成功结束，不能把业务动作再执行一次。
      throw new Stage3Error("STAGE3_STALE", "相同工作已完成，不重放");
    }

    const kind = this.#kindFor(type, support);
    const notBefore = this.#validTime(options.notBefore) ?? this.#now();
    const expiresAt = this.#validTime(options.expiresAt) ?? null;
    const offer = await this.#actions.offer({
      route: finalRoute,
      kind,
      dedupeKey,
      sourceKeys: origin.sourceKeys,
      input: {
        type,
        originId: origin.id,
        debug: Boolean(origin.debugToken),
      },
      notBefore,
      ...(expiresAt !== null ? { expiresAt } : {}),
      inputVersion: origin.inputVersion,
      accessVersion: origin.accessVersion,
      permissionVersion: origin.permissionVersion,
      ...(origin.debugToken ? { debugToken: origin.debugToken } : {}),
    });
    if (!offer?.ok) {
      throw this.#actionError(offer);
    }
    const candidate = offer.value.candidate;
    if (!offer.value.created) {
      if (candidate?.status === "pending" || candidate?.status === "selected") {
        throw new Stage3Error("STAGE3_STALE", "候选已存在但没有本进程执行器，不补放", {
          retryable: false,
        });
      }
      throw new Stage3Error("STAGE3_STALE", "候选已结束，不重放");
    }

    let resolveBusiness;
    let rejectBusiness;
    const promise = new Promise((resolve, reject) => {
      resolveBusiness = resolve;
      rejectBusiness = reject;
    });
    // 调用方若因上层取消而不再等待，避免未处理拒绝。
    promise.catch(() => {});

    const work_ = {
      candidateId: candidate.candidateId,
      dedupeKey,
      origin,
      support,
      kind,
      routeId: routeKey(finalRoute),
      priority: PRIORITY[kind] ?? 0,
      notBefore: candidate.notBefore,
      expiresAt: candidate.expiresAt,
      promise,
      resolve: resolveBusiness,
      reject: rejectBusiness,
      fn: work,
      started: false,
      done: false,
      businessOk: false,
      value: undefined,
      error: null,
      context: null,
      scope: null,
      timer: null,
      retryScheduled: false,
    };
    work_.timer = this.#scheduleAt(candidate.expiresAt, () =>
      this.#expireWork(work_),
    );

    this.#queue.set(candidate.candidateId, work_);
    this.#byDedupe.set(dedupeKey, work_);
    this.#pump();
    return promise;
  }

  async canLearn(origin) {
    if (!origin) return true;
    try {
      if (origin.debugToken) return false;
      const config = await Promise.resolve(this.#getConfig());
      if (!isPlainObject(config)) return false;
      if (config.policy?.paused === true) return false;
      if (origin.routeId && this.#isRouteBlocked?.(origin.routeId)) return false;
      if (
        origin.sourceEventIds?.length &&
        this.#readGate?.isCurrentForEventIds &&
        !(await this.#readGate.isCurrentForEventIds(origin.sourceEventIds))
      ) {
        return false;
      }
      if (
        origin.sourceSnapshot &&
        this.#readGate?.snapshotIsCurrent &&
        !(await this.#readGate.snapshotIsCurrent(origin.sourceSnapshot))
      ) {
        return false;
      }
      if (origin.event && origin.access && this.#readGate?.access) {
        const fresh = await this.#readGate.access({
          event: origin.event,
          purpose: "chat",
        });
        if (!fresh) return false;
        if (
          (origin.access.routeId ?? null) !== (fresh.routeId ?? null) ||
          (origin.access.identityVersion ?? null) !==
            (fresh.identityVersion ?? null) ||
          (origin.access.permissionVersion ?? null) !==
            (fresh.permissionVersion ?? null)
        ) {
          return false;
        }
      }
      return true;
    } catch (error) {
      this.#warn("canLearn 检查失败，按不可学习处理", error);
      return false;
    }
  }

  // 平台外发的受检查计划入口：只在候选自身作用域内复查治理门并调用业务方法。
  // 不复用第二套队列/预算/权限库；计划被接受不等于成功，invoke 的真实回执
  // 才决定结果，调用方不得在未拿到回执时宣称已发送。
  async executeSideEffectPlan(scope, plan = {}, invoke) {
    if (!this.#scopes.has(scope)) {
      throw new Stage3Error("STAGE3_BLOCKED", "副作用计划必须来自本 Hub 签发的作用域");
    }
    if (typeof invoke !== "function") {
      throw new TypeError("副作用计划需要执行函数");
    }
    if (!isPlainObject(plan)) {
      throw new TypeError("副作用计划必须是普通对象");
    }
    if (this.#closed) {
      throw new Stage3Error("STAGE3_CANCELLED", "阶段3已关闭，拒绝副作用");
    }
    if (!isPlainObject(scope.origin)) {
      throw new Stage3Error("STAGE3_BLOCKED", "副作用计划缺少可信来源");
    }
    const { action } = plan;
    if (!SIDE_EFFECT_ACTIONS.has(action)) {
      throw new Stage3Error("STAGE3_BLOCKED", `不支持的外发计划：${String(action)}`);
    }
    if (scope.signal?.aborted) {
      throw new Stage3Error("STAGE3_CANCELLED", "作用域已取消");
    }
    // 计划只携带受限业务参数；route/source/access 一律取自已冻结的 origin，
    // 调用方不能借计划自行扩权或改写来源。
    const params = isPlainObject(plan.params)
      ? Object.freeze({ ...plan.params })
      : Object.freeze({});
    // 与普通副作用同一套复查：钩子（取消/takeover）→ 暂停/封禁/debug/来源/权限版本。
    await scope.beforeSideEffect();
    await this.#assertSideEffectReady(scope.origin, action);
    return invoke({ action, params });
  }

  async cancelForDebug({ sessionId = null, scope = null, reason = "debug_stop" } = {}) {
    if (!isNonEmptyString(sessionId) && !isPlainObject(scope)) {
      throw new TypeError("cancelForDebug 需要 sessionId 或 scope");
    }
    const result = { cancelled: 0, aborting: 0, sessionId, routeIds: [] };
    const routeIds = new Set();
    for (const work of [...this.#queue.values()]) {
      if (work.done) continue;
      const token = work.origin.debugToken;
      const matchesSession =
        token && isNonEmptyString(sessionId) && token.sessionId === sessionId;
      const matchesScope =
        Boolean(token) &&
        isPlainObject(scope) &&
        this.#matchesDebugScope(work.origin, scope);
      if (!matchesSession && !matchesScope) continue;
      routeIds.add(work.origin.routeId);
      const outcome = await this.#cancelWork(work, "STAGE3_CANCELLED", reason);
      if (outcome.aborting) result.aborting += 1;
      else result.cancelled += 1;
    }
    result.routeIds = [...routeIds].filter(Boolean);
    return result;
  }

  async close() {
    if (this.#closed) return { closed: true, cancelled: 0, aborted: 0 };
    this.#closed = true;
    if (this.#pumpTimer) {
      clearTimeout(this.#pumpTimer);
      this.#pumpTimer = null;
    }
    let cancelled = 0;
    let aborted = 0;
    const waits = [];
    for (const work of [...this.#queue.values()]) {
      if (work.done) continue;
      const outcome = await this.#cancelWork(work, "STAGE3_CANCELLED", "service_close");
      if (outcome.aborting) aborted += 1;
      else cancelled += 1;
    }
    for (const entry of this.#inflight) waits.push(entry.catch(() => {}));
    await Promise.allSettled(waits);
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#queue.clear();
    this.#byDedupe.clear();
    this.#outcomes.clear();
    this.#routeInflight.clear();
    return { closed: true, cancelled, aborted };
  }

  // 支持来源的关心状态：危险/困扰接触登记一次 unresolved，后续普通新接触
  // 解决旧关心；claim/发送由 FollowUp 消费者读取，不在这里重发。
  async #syncCare(origin, type, support) {
    if (!this.#activity || !origin?.event) return;
    if (type !== "passive" && type !== "continuation") return;
    if (!origin.routeId || support?.mode === "suppressed") return;
    try {
      if (support?.level && support.level !== "ordinary") {
        if (!Array.isArray(origin.sourceKeys) || origin.sourceKeys.length === 0) return;
        await this.#activity.setCare({
          routeId: origin.routeId,
          sourceKeys: origin.sourceKeys,
          operationId: `stage3-care:${origin.id}`,
        });
      } else if (support?.level === "ordinary" && support.mode === "ordinary") {
        await this.#activity.resolveCare(origin.routeId, { reason: "new_contact" });
      }
    } catch (error) {
      this.#warn("关心状态同步失败", error);
    }
  }

  async #decideWorkSupport(origin, type) {
    const liveConfig = await Promise.resolve(this.#getConfig()).catch(() => null);
    const config = isPlainObject(liveConfig) ? liveConfig : origin.config ?? {};
    const paused = config.policy?.paused === true;
    const routeBlocked = Boolean(origin.routeId && this.#isRouteBlocked?.(origin.routeId));
    // debug 允许真实发送/动作（发送前仍由 debug token 当前性把关）；只禁止新学习，
    // 避免调试会话污染 normal 记忆。
    const debugActive = Boolean(origin.debugToken);
    if (LEARNING_TYPES.has(type) && debugActive) {
      throw new Stage3Error("STAGE3_BLOCKED", "调试会话不产生新学习");
    }
    if (!LEARNING_TYPES.has(type)) {
      const assessment = classifySupport({
        text: String(origin.event?.text ?? ""),
      });
      let takeover = false;
      if (origin.routeId && this.#activity) {
        try {
          const state = await this.#activity.get(origin.routeId);
          if (!state?.ok) takeover = true;
          else takeover = state.value?.mode === "takeover";
        } catch {
          takeover = true;
        }
      }
      let platformAvailable = true;
      if (this.#isPlatformReady && origin.route) {
        try {
          platformAvailable = (await this.#isPlatformReady(origin.route)) === true;
        } catch {
          platformAvailable = false;
        }
      }
      let restoreBlocked = false;
      if (this.#isRestoreReady) {
        try {
          restoreBlocked = (await this.#isRestoreReady()) === false;
        } catch {
          restoreBlocked = true;
        }
      }
      const collectionAllowed =
        typeof origin.collectionAllowed === "boolean"
          ? origin.collectionAllowed
          : !origin.event || origin.event.interactionEligible !== false;
      let interactionAllowed = true;
      // 本机网页聊天走 local ingress，不受 QQ 名单/群@条件约束；接收层已单独
      // 校验本机访问，这里保持同一口径，避免把本机对话误判为受限来源。
      if (origin.event && origin.route?.platform !== "local") {
        try {
          // 初见只由可信好友建立/自身入群通知触发，不能用普通消息互动门
          // 放宽或收紧；窄信任门同时核对默认关闭、名单与自身入群开关。
          interactionAllowed =
            type === "first_contact"
              ? canFirstContactEvent(config, origin.event) === true
              : type === "group_participation"
                ? canGroupParticipationEvent(config, origin.event) === true
                : canInteractEvent(config, origin.event) === true;
        } catch {
          interactionAllowed = false;
        }
      }
      // 初见只用本地纯文本模板，不调用模型；不因 demo/API key 缺失或
      // 模型预算耗尽而阻断，也不占用一次生成预算。
      const templateOnly =
        type === "first_contact" ||
        type === "group_participation" ||
        type === "goodnight" ||
        type === "qzone_like";
      const providerAvailable = templateOnly
        ? true
        : config.demo !== true && Boolean(config.ai?.apiKey);
      const budgetAvailable = templateOnly ? true : await this.#budgetAvailable();
      const assessmentLevel = assessment.level;
      const decision = decideSupport({
        assessment,
        globallyPaused: paused || routeBlocked,
        takeover,
        platformAvailable,
        restoreBlocked,
        collectionAllowed,
        interactionAllowed,
        providerAvailable,
        budgetAvailable,
      });
      const support = {
        level: assessmentLevel,
        mode: decision.mode,
        reason: decision.reason,
        allowHistory: decision.allowHistory,
        allowTools: decision.allowTools,
        style: decision.style,
        fallbackText: supportFallback(assessmentLevel),
      };
      if (decision.mode === "suppressed") {
        throw new Stage3Error("STAGE3_BLOCKED", `统一工作门拒绝执行：${decision.reason}`);
      }
      if (assessment.bypassOrdinaryGates) {
        return support;
      }
      // 作息只作为普通聊天回复的单一门；followup/autonomy/qzone 自己已有
      // rhythm/quiet 处理，这里不重复判夜。轻互动按“正常动作”同样受作息门，
      // 但不生成任何 AI 文本。
      if (
        [
          "passive",
          "continuation",
          "exit",
          "interaction",
          "first_contact",
          "group_participation",
        ].includes(type)
      ) {
        const night = await this.#sleepState(origin, config);
        if (night.sleeping) {
          throw new Stage3Error("STAGE3_SLEEP", "休眠时段，普通工作不发送");
        }
      }
      return support;
    }

    // 学习/后台工作不生成对外回复：只受全局暂停、route 封禁与 debug 关学习约束。
    if (paused || routeBlocked) {
      throw new Stage3Error(
        "STAGE3_BLOCKED",
        "全局暂停或 route 封禁，拒绝学习工作",
      );
    }
    return {
      level: "ordinary",
      mode: "ordinary",
      reason: "learning",
      allowHistory: true,
      allowTools: false,
      style: classifySupport({ text: "" }).style,
      fallbackText: null,
    };
  }

  async #sleepState(origin, config) {
    if (!this.#rhythm || origin.route?.platform === "local") {
      return { sleeping: false };
    }
    try {
      const settings = isPlainObject(config.rhythm) ? config.rhythm : {};
      await this.#rhythm.ensureDay({
        personaId: "alice",
        timeZone: this.#timeZone,
        config: {
          wakeHour: settings.wakeHour,
          sleepStartHour: settings.sleepStartHour,
        },
      });
      const current = await this.#rhythm.current({
        personaId: "alice",
        timeZone: this.#timeZone,
      });
      const state = current?.ok ? current.value?.state : null;
      const sleeping = state === "sleep" || state === "preparing_sleep";
      if (!sleeping) return { sleeping: false };
      if (origin.route?.conversationType !== "private") return { sleeping: true };
      if (origin.event) {
        const allowed = await this.#nightContactAllowed(origin);
        return { sleeping: !allowed };
      }
      return { sleeping: true };
    } catch (error) {
      this.#warn("作息状态不可用，按非休眠处理", error);
      return { sleeping: false };
    }
  }

  async #nightContactAllowed(origin) {
    if (!this.#activity || !this.#relationships) return false;
    const event = origin.event;
    const eventId =
      (isNonEmptyString(event?.ledgerEventId) && event.ledgerEventId) ||
      origin.sourceEventIds[0] ||
      null;
    const sourceKey = origin.sourceKeys[0] ?? null;
    if (!eventId || !sourceKey) return false;
    const subjectId =
      origin.access?.actor?.identityId ??
      origin.route?.conversationId ??
      null;
    if (!isNonEmptyString(subjectId)) return false;
    let closeness = 0;
    try {
      const view = await this.#relationships.get(
        { type: "user", id: subjectId },
        { known: false },
      );
      closeness = view?.ok ? Number(view.value?.closeness ?? 0) : 0;
    } catch {
      return false;
    }
    try {
      const result = await this.#activity.nightContact({
        routeId: origin.routeId,
        eventId,
        sourceKey,
        text: String(event?.text ?? ""),
        closeness,
        sleeping: true,
      });
      return result?.ok === true && result.value?.allowed === true;
    } catch {
      return false;
    }
  }

  async #budgetAvailable() {
    if (!this.#budget || typeof this.#budget.summary !== "function") return true;
    try {
      const summary = await this.#budget.summary();
      if (!summary?.ok) return false;
      const value = summary.value ?? {};
      if (Number.isInteger(value.remainingMicros) && value.remainingMicros <= 0) {
        return false;
      }
      if (Number.isInteger(value.remainingTokens) && value.remainingTokens <= 0) {
        return false;
      }
      if (
        Number.isInteger(value.maxRequestsPerDay) &&
        Number.isInteger(value.requests) &&
        value.requests >= value.maxRequestsPerDay
      ) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  #kindFor(type, support) {
    if (type === "passive") {
      return support.level === "ordinary" ? "direct" : "support";
    }
    if (type === "continuation" || type === "exit") {
      return "continuation";
    }
    if (type === "followup") return "followup";
    if (type === "first_contact" || type === "group_participation") {
      return "proactive";
    }
    if (type === "goodnight") return "proactive";
    if (
      type === "autonomy" ||
      type === "qzone_publish" ||
      type === "qzone_comment" ||
      type === "qzone_like" ||
      type === "interaction"
    ) {
      return "proactive";
    }
    return "continuation";
  }

  #captureConfig(route) {
    let config;
    try {
      config = this.#getConfig();
    } catch (error) {
      throw new Stage3Error("STAGE3_BLOCKED", "读取有效配置失败", { cause: error });
    }
    if (!isPlainObject(config)) {
      throw new Stage3Error("STAGE3_BLOCKED", "有效配置不可用");
    }
    if (this.#debug?.effectiveConfig) {
      try {
        return this.#debug.effectiveConfig(config, route ?? undefined);
      } catch (error) {
        throw new Stage3Error("STAGE3_BLOCKED", "调试配置覆盖失败", { cause: error });
      }
    }
    return config;
  }

  #captureDebugToken(route) {
    if (!this.#debug?.capture || !route) return null;
    try {
      return this.#debug.capture(route) ?? null;
    } catch {
      return null;
    }
  }

  #makeScope(origin, context, support) {
    const signal = context?.signal ?? null;
    const runChat = async (options = {}) => {
      if (signal?.aborted) throw abortedError();
      const merged = combineSignals(signal, options.signal);
      const call = () =>
        this.#budgetedChat({
          ...options,
          ...(merged ? { signal: merged } : {}),
        });
      if (context) return runWithRuntimeContext(context, call);
      return call();
    };
    const runWeb = (method) => async (options = {}) => {
      if (!this.#budgetedWebSearch || typeof this.#budgetedWebSearch[method] !== "function") {
        throw new Stage3Error("STAGE3_BLOCKED", "没有可用的联网预算服务");
      }
      if (signal?.aborted) throw abortedError();
      const merged = combineSignals(signal, options.signal);
      const call = () =>
        this.#budgetedWebSearch[method]({
          ...options,
          ...(merged ? { signal: merged } : {}),
        });
      if (context) return runWithRuntimeContext(context, call);
      return call();
    };
    const guard = async (hook) => {
      try {
        if (signal?.aborted) throw abortedError();
        if (context?.hooks?.[hook]) await context.hooks[hook]();
        await this.#assertOriginCurrent(origin);
      } catch (error) {
        throw mapHookError(error);
      }
    };
    const scope = {
      origin,
      config: origin.config,
      signal,
      context,
      debugToken: origin.debugToken,
      support,
      chat: runChat,
      webSearch: {
        search: runWeb("search"),
        fetch: runWeb("fetch"),
      },
      beforeSend: () => guard("beforeSend"),
      beforeSideEffect: () => guard("beforeSideEffect"),
      beforeCommit: async () => {
        if (signal?.aborted) throw new Stage3Error("STAGE3_CANCELLED", "作用域已取消");
        if (!(await this.canLearn(origin))) {
          throw new Stage3Error("STAGE3_BLOCKED", "学习门已关闭，拒绝写入");
        }
        if (context?.hooks?.beforeCommit) {
          try {
            await context.hooks.beforeCommit();
          } catch (error) {
            throw mapHookError(error);
          }
        }
      },
      canLearn: () => this.canLearn(origin),
      planSideEffect: (plan, invoke) =>
        this.executeSideEffectPlan(scope, plan, invoke),
    };
    this.#scopes.add(scope);
    return scope;
  }

  async #assertOriginCurrent(origin) {
    const config = await Promise.resolve(this.#getConfig()).catch(() => null);
    if (!isPlainObject(config)) {
      throw new Stage3Error("STAGE3_BLOCKED", "当前配置不可用");
    }
    if (config.policy?.paused === true) {
      throw new Stage3Error("STAGE3_BLOCKED", "全局暂停，拒绝副作用");
    }
    if (origin.routeId && this.#isRouteBlocked?.(origin.routeId)) {
      throw new Stage3Error("STAGE3_BLOCKED", "route 已被治理封禁");
    }
    if (origin.debugToken && this.#debug?.isCurrent) {
      if (!this.#debug.isCurrent(origin.debugToken)) {
        const error = new Error("调试会话已结束或版本已失效");
        error.code = "DEBUG_SESSION_INVALID";
        throw error;
      }
    }
    if (origin.sourceEventIds?.length && this.#readGate?.isCurrentForEventIds) {
      if (!(await this.#readGate.isCurrentForEventIds(origin.sourceEventIds))) {
        throw new Stage3Error("STAGE3_STALE", "来源已失效，拒绝副作用");
      }
    }
    if (origin.sourceSnapshot && this.#readGate?.snapshotIsCurrent) {
      if (!(await this.#readGate.snapshotIsCurrent(origin.sourceSnapshot))) {
        throw new Stage3Error("STAGE3_STALE", "来源快照已失效，拒绝副作用");
      }
    }
    if (origin.event && origin.access && this.#readGate?.access) {
      const fresh = await this.#readGate.access({
        event: origin.event,
        purpose: "chat",
      });
      if (!fresh) {
        throw new Stage3Error("STAGE3_BLOCKED", "当前来源不再被授权");
      }
      if (
        (origin.access.identityVersion ?? null) !==
          (fresh.identityVersion ?? null) ||
        (origin.access.permissionVersion ?? null) !==
          (fresh.permissionVersion ?? null) ||
        (origin.access.routeId ?? null) !== (fresh.routeId ?? null)
      ) {
        throw new Stage3Error("STAGE3_BLOCKED", "身份/权限版本已变化");
      }
    }
  }

  // 计划执行的额外真实门：恢复治理、平台就绪与平台/动作一致性。
  // 暂停/封禁/debug/来源/权限版本已由 #assertOriginCurrent 复查，不在此重复。
  async #assertSideEffectReady(origin, action) {
    if (this.#isRestoreReady) {
      let ready = false;
      try {
        ready = (await this.#isRestoreReady()) === true;
      } catch {
        ready = false;
      }
      if (!ready) {
        throw new Stage3Error("STAGE3_BLOCKED", "恢复治理未完成，拒绝外发操作");
      }
    }
    if (this.#isPlatformReady && origin.route) {
      let ready = false;
      try {
        ready = (await this.#isPlatformReady(origin.route)) === true;
      } catch {
        ready = false;
      }
      if (!ready) {
        throw new Stage3Error("STAGE3_BLOCKED", "平台当前不可用，拒绝外发操作");
      }
    }
    const platform = origin.route?.platform ?? null;
    if (action === "like" && platform !== "onebot") {
      throw new Stage3Error("STAGE3_BLOCKED", "点赞仅支持 OneBot 通道");
    }
    if (action === "publish_qzone" && platform === "qq") {
      throw new Stage3Error("STAGE3_BLOCKED", "官方 QQ 通道不支持发布空间动态");
    }
  }

  #pump() {
    if (this.#closed) return;
    if (this.#pumpTimer) {
      clearTimeout(this.#pumpTimer);
      this.#pumpTimer = null;
    }
    const now = this.#now();
    const pending = [...this.#queue.values()]
      .filter((work) => !work.done && !work.started)
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          a.notBefore - b.notBefore ||
          (a.candidateId < b.candidateId ? -1 : 1),
      );
    let wakeAt = null;
    const maxConcurrent = this.#maxConcurrent();
    for (const work of pending) {
      if (work.done || work.started) continue;
      if (this.#inflight.size >= maxConcurrent) {
        // 全局槽满：等在执行的候选 settle 后由 finally 推进，不做固定间隔轮询。
        break;
      }
      if (work.notBefore > now) {
        if (wakeAt === null || work.notBefore < wakeAt) wakeAt = work.notBefore;
        continue;
      }
      if (work.retryAt && work.retryAt > now) {
        if (wakeAt === null || work.retryAt < wakeAt) wakeAt = work.retryAt;
        continue;
      }
      if (work.routeId && this.#routeInflight.has(work.routeId)) {
        // 真实同 route 占用：该 route 已有执行中的动作，候选保持 pending。
        // 不 break，避免同一 route 的排队把其它 route 饿死；占用释放时会 pump。
        continue;
      }
      work.retryAt = 0;
      work.started = true;
      if (work.routeId) this.#holdRoute(work.routeId);
      const run = this.#runCandidate(work)
        .catch((error) => this.#warn("候选执行失败", error))
        .finally(() => {
          this.#inflight.delete(run);
          if (work.routeId) this.#releaseRoute(work.routeId);
          // 结束的任务释放槽后必须立即推进 pending；#runCandidate 内部 pump
          // 发生在 finally 之前，此刻 #inflight 仍占位，不能作为唯一推进点。
          this.#pump();
        });
      this.#inflight.add(run);
    }
    if (wakeAt !== null) {
      this.#schedulePumpAt(wakeAt);
    }
  }

  #holdRoute(routeId) {
    if (!routeId) return;
    this.#routeInflight.set(routeId, (this.#routeInflight.get(routeId) ?? 0) + 1);
  }

  #releaseRoute(routeId) {
    if (!routeId) return;
    const count = this.#routeInflight.get(routeId) ?? 0;
    if (count <= 1) this.#routeInflight.delete(routeId);
    else this.#routeInflight.set(routeId, count - 1);
  }

  async #runCandidate(work) {
    const executor = async (context) => {
      work.context = context;
      work.scope = this.#makeScope(work.origin, context, work.support);
      if (work.done) {
        throw new Stage3Error("STAGE3_CANCELLED", "工作中途被取消");
      }
      try {
        const value = await this.#store.run(work.scope, () =>
          work.fn(work.scope),
        );
        work.value = value;
        work.businessOk = true;
        return { status: "completed" };
      } catch (error) {
        work.error = error;
        if (isAbortError(error) || work.done) {
          return { status: "unknown", code: "STAGE3_CANCELLED" };
        }
        return {
          status: "failed",
          code: isNonEmptyString(error?.code) ? error.code : "STAGE3_FAILED",
        };
      }
    };

    let result;
    try {
      result = await this.#actions.run(work.candidateId, executor);
    } catch (error) {
      result = { ok: false, code: error?.code ?? "STAGE3_FAILED", error };
    }

    if (!result?.ok) {
      if (work.done) return;
      if (result.code === "CANDIDATE_NOT_READY") {
        // 候选自身的 notBefore 才是真实时间边界：记回 work，由 finally 的
        // #pump 安排一次性唤醒，不再 300ms 轮询 actions.get。
        const view = await this.#actions.get?.(work.candidateId);
        if (view?.ok && Number.isSafeInteger(view.value?.notBefore)) {
          work.notBefore = view.value.notBefore;
          // 动作服务返回的 notBefore 若已过期，只做一次有界退避，避免在同一
          // 轮 pump 内立即重试形成忙循环。
          work.retryAt =
            work.notBefore > this.#now() ? 0 : this.#now() + 500;
        } else if (work.notBefore <= this.#now()) {
          // 动作服务没给出可读 notBefore 时只做一次有界退避，避免立即重试。
          work.retryAt = this.#now() + 500;
        } else {
          work.retryAt = 0;
        }
        work.started = false;
        return;
      }
      if (
        result.code === "CONCURRENCY_LIMIT" ||
        result.code === "CANDIDATE_BUSY"
      ) {
        // 并发冲突优先等真实在执行的候选 settle（其 finally 会 pump）。
        // 只有找不到可等待的本地执行时（例如配置上限变化或外部占用）才做
        // 一次有界退避，避免 120ms 连续重试。
        work.started = false;
        work.retryAt = 0;
        if (this.#inflight.size <= 1) {
          work.conflictRetries = (work.conflictRetries ?? 0) + 1;
          const delay = Math.min(
            4000,
            500 * 2 ** Math.min(work.conflictRetries - 1, 3),
          );
          work.retryAt = this.#now() + delay;
        }
        return;
      }
      this.#finishWork(
        work,
        this.#candidateError(result.code, result.error),
      );
      this.#pump();
      return;
    }

    if (work.done) return;
    if (work.businessOk) {
      this.#finishWork(work, null, work.value);
    } else {
      const error =
        ownError(work.error) ??
        new Stage3Error("STAGE3_BLOCKED", `候选未完成：${result.value?.outcome?.status ?? "unknown"}`);
      this.#finishWork(work, error);
    }
    this.#pump();
  }

  async #cancelWork(work, code, reason) {
    if (work.done) return { aborting: false, cancelled: false };
    let aborting = false;
    try {
      const outcome = await this.#actions.cancel?.(work.candidateId);
      if (outcome?.ok) {
        aborting = outcome.value?.status === "running" && outcome.value?.aborting === true;
      } else if (outcome?.value?.status === "running") {
        aborting = true;
      }
    } catch (error) {
      this.#warn("取消候选失败", error);
    }
    this.#finishWork(
      work,
      new Stage3Error(code, `工作已取消：${reason}`),
    );
    return { aborting, cancelled: !aborting };
  }

  async #expireWork(work) {
    if (work.done) return;
    try {
      await this.#actions.cancel?.(work.candidateId);
    } catch {
      // 过期取消失败不改变调用方结果。
    }
    this.#finishWork(work, new Stage3Error("STAGE3_STALE", "工作已过期，未执行"));
    this.#pump();
  }

  #finishWork(work, error, value) {
    if (work.done) return;
    work.done = true;
    if (work.timer) {
      clearTimeout(work.timer);
      this.#timers.delete(work.timer);
      work.timer = null;
    }
    this.#queue.delete(work.candidateId);
    if (this.#byDedupe.get(work.dedupeKey) === work) {
      this.#byDedupe.delete(work.dedupeKey);
    }
    if (error) {
      work.reject(error);
    } else {
      this.#rememberOutcome(work.dedupeKey);
      work.resolve(value);
    }
  }

  #rememberOutcome(dedupeKey) {
    this.#outcomes.set(dedupeKey, true);
    while (this.#outcomes.size > MAX_OUTCOME_CACHE) {
      this.#outcomes.delete(this.#outcomes.keys().next().value);
    }
  }

  #candidateError(code, cause) {
    if (code === "CANDIDATE_EXPIRED" || code === "CANDIDATE_NOT_FOUND") {
      return new Stage3Error("STAGE3_STALE", "候选已过期或不存在", { cause });
    }
    if (
      code === "CANDIDATE_TERMINAL" ||
      code === "SERVICE_CLOSED" ||
      code === "CANDIDATE_BUSY"
    ) {
      return new Stage3Error(
        code === "SERVICE_CLOSED" ? "STAGE3_CANCELLED" : "STAGE3_STALE",
        `候选不可执行：${code}`,
        { cause },
      );
    }
    if (code === "EXECUTOR_UNAVAILABLE" || code === "CLAIM_FAILED") {
      return new Stage3Error("STAGE3_STALE", `候选执行器不可用：${code}`, { cause });
    }
    return new Stage3Error("STAGE3_BLOCKED", `候选执行失败：${code ?? "unknown"}`, {
      cause,
    });
  }

  #actionError(result) {
    const code = result?.code ?? "STAGE3_BLOCKED";
    if (code === "DEBUG_SESSION_INVALID") {
      const error = new Error(result?.message ?? "调试会话已结束");
      error.code = "DEBUG_SESSION_INVALID";
      return error;
    }
    if (code === "SERVICE_CLOSED") {
      return new Stage3Error("STAGE3_CANCELLED", "动作服务已关闭");
    }
    if (code === "CONCURRENCY_LIMIT") {
      return new Stage3Error("STAGE3_BLOCKED", "动作槽位已满", { retryable: true });
    }
    if (code === "DEDUPE_CONFLICT" || code === "CANDIDATE_ID_CONFLICT") {
      return new Stage3Error("STAGE3_BLOCKED", "同一 dedupeKey 已用于不同工作");
    }
    return new Stage3Error("STAGE3_BLOCKED", `候选创建失败：${code}`);
  }

  #scheduleAt(at, fn) {
    const delay = Math.max(0, Number(at) - this.#now());
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      fn();
    }, Math.min(Math.max(delay, 0), 2_147_000_000));
    this.#timers.add(timer);
    return timer;
  }

  #schedulePump(delay) {
    if (this.#closed || this.#pumpTimer) return;
    this.#pumpTimer = setTimeout(() => {
      this.#pumpTimer = null;
      this.#pump();
    }, Math.max(0, delay));
  }

  #schedulePumpAt(at) {
    this.#schedulePump(Math.max(0, at - this.#now()));
  }

  #maxConcurrent() {
    try {
      const config = this.#getConfig();
      const value = config?.generation?.maxConcurrent;
      if (Number.isInteger(value) && value >= 1 && value <= 8) return value;
    } catch {
      // fall through
    }
    return 2;
  }

  #matchesDebugScope(origin, scope) {
    const route = origin.route;
    if (!route) return false;
    const kind = scope.type ?? scope.scope;
    if (kind === "global") return true;
    if (kind === "account") {
      return (
        route.platform === scope.platform &&
        route.namespace === scope.namespace &&
        route.botAccountId === scope.botAccountId
      );
    }
    if (kind === "route") {
      const ids = new Set(
        [
          ...(Array.isArray(scope.routeIds) ? scope.routeIds : []),
          scope.routeId,
          scope.route?.routeId,
          scope.routeKey,
        ].filter(isNonEmptyString),
      );
      return origin.routeId !== null && ids.has(origin.routeId);
    }
    return false;
  }

  #validTime(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  #warn(message, error) {
    try {
      this.#logger?.warn?.(
        `[stage3] ${message}`,
        String(error?.message ?? error).slice(0, 300),
      );
    } catch {
      // 日志不影响业务。
    }
  }
}

export function createStage3Hub(options) {
  return new Stage3Hub(options);
}

export { WORK_TYPES as STAGE3_WORK_TYPES, SKIP_CODES as STAGE3_SKIP_CODES };
