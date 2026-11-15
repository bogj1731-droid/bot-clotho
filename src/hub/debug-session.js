/**
 * 单 Hub 进程内的 debug 会话底座。
 *
 * 会话只保存在内存：不读/写数据库或文件，不恢复旧会话，也不负责实际配置
 * API、发送、学习或费用。overrides 只接受本批白名单字段；正常配置只读。
 *
 * 撤销顺序：同步清计时器、移除活动会话、提升版本、令旧 token 立即无效，
 * 然后 await onInvalidate 取消旧候选/发送单元/异步任务。回调失败时本地
 * 仍保持已撤销，并如实记录失败，不伪称清理成功。
 */

import { randomUUID } from "node:crypto";
import { assertRoute, fail, ok } from "../core/contracts.js";
import { routeKey } from "../core/keys.js";

const MIN_DURATION_MINUTES = 1;
const MAX_DURATION_MINUTES = 120;
const MINUTE_MS = 60_000;

// 与 T02 rhythm 状态枚举保持同一组值。
const RHYTHM_STATES = new Set([
  "active",
  "normal",
  "low",
  "preparing_sleep",
  "sleep",
]);

const OVERRIDE_RULES = Object.freeze({
  relationships: Object.freeze({
    closeness: Object.freeze({ kind: "number", min: 0, max: 100 }),
  }),
  rhythm: Object.freeze({
    state: Object.freeze({ kind: "enum", values: RHYTHM_STATES }),
  }),
  generation: Object.freeze({
    maxConcurrent: Object.freeze({ kind: "integer", min: 1, max: 8 }),
    maxOutputTokens: Object.freeze({ kind: "integer", min: 128, max: 8192 }),
  }),
  gateway: Object.freeze({
    maxUnits: Object.freeze({ kind: "integer", min: 1, max: 8 }),
    typoProbability: Object.freeze({ kind: "number", min: 0, max: 0.1 }),
    takeoverMinutes: Object.freeze({ kind: "integer", min: 1, max: 120 }),
  }),
  budget: Object.freeze({
    dailyLimitMicros: Object.freeze({ kind: "positive-or-null" }),
    maxRequestsPerDay: Object.freeze({ kind: "positive-or-null" }),
    maxTokensPerDay: Object.freeze({ kind: "positive-or-null" }),
  }),
  activity: Object.freeze({
    cooldownMs: Object.freeze({ kind: "integer", min: 0, max: 86_400_000 }),
  }),
  night: Object.freeze({
    minCloseness: Object.freeze({ kind: "number", min: 0, max: 100 }),
    effectiveMessages: Object.freeze({ kind: "integer", min: 1, max: 20 }),
    windowMs: Object.freeze({ kind: "integer", min: 60_000, max: 3_600_000 }),
    probability: Object.freeze({ kind: "number", min: 0, max: 1 }),
    retryMs: Object.freeze({ kind: "integer", min: 0, max: 86_400_000 }),
  }),
});

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isRecord(value)) {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = cloneValue(item);
    }
    return copy;
  }
  return value;
}

function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    return Object.freeze(value);
  }
  return value;
}

/**
 * 解析并重建完整 routeKey；非规范五元组返回 null。
 */
function parseRouteKeyString(key) {
  if (typeof key !== "string") return null;
  let tuple;
  try {
    tuple = JSON.parse(key);
  } catch {
    return null;
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 5 ||
    tuple.some((part) => !isNonEmptyString(part))
  ) {
    return null;
  }
  const route = {
    platform: tuple[0],
    namespace: tuple[1],
    botAccountId: tuple[2],
    conversationType: tuple[3],
    conversationId: tuple[4],
  };
  try {
    assertRoute(route);
    return routeKey(route) === key ? route : null;
  } catch {
    return null;
  }
}

function normalizeScope(scope) {
  if (!isRecord(scope)) throw new TypeError("scope 必须是普通对象");
  if (scope.type === "route") {
    if (!Array.isArray(scope.routeIds) || scope.routeIds.length === 0) {
      throw new TypeError("route scope 需要非空 routeIds");
    }
    const routeIds = [];
    for (const id of scope.routeIds) {
      if (parseRouteKeyString(id) === null) {
        throw new TypeError("routeIds 每项必须是完整 routeKey");
      }
      if (!routeIds.includes(id)) routeIds.push(id);
    }
    return deepFreeze({ type: "route", routeIds });
  }
  if (scope.type === "account") {
    for (const field of ["platform", "namespace", "botAccountId"]) {
      if (!isNonEmptyString(scope[field])) {
        throw new TypeError(`account scope 需要非空字符串 ${field}`);
      }
    }
    return deepFreeze({
      type: "account",
      platform: scope.platform,
      namespace: scope.namespace,
      botAccountId: scope.botAccountId,
    });
  }
  if (scope.type === "global") {
    return deepFreeze({ type: "global" });
  }
  throw new TypeError("scope.type 必须是 route、account 或 global");
}

function validateOverrideValue(path, value, rule) {
  if (rule.kind === "enum") {
    if (typeof value !== "string" || !rule.values.has(value)) {
      throw new TypeError(`${path} 不在允许枚举内`);
    }
    return value;
  }
  if (rule.kind === "positive-or-null") {
    if (value === null) return null;
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new TypeError(`${path} 必须是 null 或正整数`);
    }
    return value;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${path} 必须是有限数字`);
  }
  if (rule.kind === "integer" && !Number.isSafeInteger(value)) {
    throw new TypeError(`${path} 必须是整数`);
  }
  if (value < rule.min || value > rule.max) {
    throw new TypeError(`${path} 必须在 [${rule.min}, ${rule.max}] 内`);
  }
  return value;
}

function normalizeOverrides(overrides) {
  if (!isRecord(overrides)) throw new TypeError("overrides 必须是普通对象");
  const normalized = {};
  for (const [section, fields] of Object.entries(overrides)) {
    const rules = OVERRIDE_RULES[section];
    if (rules === undefined) {
      throw new TypeError(`overrides.${section} 不在白名单内`);
    }
    if (!isRecord(fields)) {
      throw new TypeError(`overrides.${section} 必须是普通对象`);
    }
    const sectionValues = {};
    for (const [field, value] of Object.entries(fields)) {
      const rule = rules[field];
      if (rule === undefined) {
        throw new TypeError(`overrides.${section}.${field} 不在白名单内`);
      }
      sectionValues[field] = validateOverrideValue(
        `overrides.${section}.${field}`,
        value,
        rule,
      );
    }
    if (Object.keys(sectionValues).length > 0) {
      normalized[section] = sectionValues;
    }
  }
  return deepFreeze(normalized);
}

function sessionView(session) {
  return {
    sessionId: session.sessionId,
    version: session.version,
    scope: cloneValue(session.scope),
    ignoreCost: session.ignoreCost,
    durationMinutes: session.durationMinutes,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    overrides: cloneValue(session.overrides),
  };
}

function invalidationFailure(outcome) {
  return fail(
    "INVALIDATION_FAILED",
    `调试会话 ${outcome.info.sessionId} 的取消回调失败：${outcome.error}`,
  );
}

/**
 * @typedef {{
 *   sessionId: string,
 *   version: number,
 *   routeId?: string
 * }} DebugToken
 */

export class DebugSessionService {
  #session = null;
  #transition = null;
  #lastInvalidation = null;
  #now;
  #onInvalidate;
  #setTimerFn;
  #clearTimerFn;

  constructor({
    now = Date.now,
    onInvalidate = async () => {},
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {}) {
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    if (typeof onInvalidate !== "function") {
      throw new TypeError("onInvalidate 必须是函数");
    }
    if (typeof setTimer !== "function") {
      throw new TypeError("setTimer 必须是函数");
    }
    if (typeof clearTimer !== "function") {
      throw new TypeError("clearTimer 必须是函数");
    }
    this.#now = now;
    this.#onInvalidate = onInvalidate;
    this.#setTimerFn = setTimer;
    this.#clearTimerFn = clearTimer;
  }

  /**
   * 开启唯一调试会话。成功时返回会话快照（不含内部计时器）。
   * 已有活动会话或正在撤销时拒绝。
   *
   * @param {{scope: object, durationMinutes?: number, ignoreCost?: boolean, overrides?: object}} options
   */
  async start({
    scope,
    durationMinutes = 30,
    ignoreCost = false,
    overrides = {},
  } = {}) {
    this.#expireIfDue();
    if (this.#session !== null || this.#transition !== null) {
      return fail("SESSION_ACTIVE", "已有调试会话处于活动或撤销中");
    }

    let normalizedScope;
    try {
      normalizedScope = normalizeScope(scope);
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_SCOPE", error.message);
      throw error;
    }

    if (
      !Number.isSafeInteger(durationMinutes) ||
      durationMinutes < MIN_DURATION_MINUTES ||
      durationMinutes > MAX_DURATION_MINUTES
    ) {
      return fail(
        "INVALID_DURATION",
        `durationMinutes 必须是 ${MIN_DURATION_MINUTES}–${MAX_DURATION_MINUTES} 的整数`,
      );
    }
    if (typeof ignoreCost !== "boolean") {
      return fail("INVALID_IGNORE_COST", "ignoreCost 必须是布尔值");
    }

    let normalizedOverrides;
    try {
      normalizedOverrides = normalizeOverrides(overrides);
    } catch (error) {
      if (error instanceof TypeError) {
        return fail("INVALID_OVERRIDE", error.message);
      }
      throw error;
    }

    const startedAt = this.#now();
    const session = {
      sessionId: randomUUID(),
      version: 1,
      scope: normalizedScope,
      ignoreCost,
      durationMinutes,
      startedAt,
      expiresAt: startedAt + durationMinutes * MINUTE_MS,
      overrides: normalizedOverrides,
      timer: null,
    };
    this.#session = session;
    try {
      this.#schedule(session);
    } catch (error) {
      this.#session = null;
      const message = error instanceof Error ? error.message : String(error);
      return fail("TIMER_FAILED", `无法安排过期计时器：${message}`);
    }
    return ok(sessionView(session));
  }

  /**
   * 更新活动会话并递增版本。旧版本在取消回调完成前立即无效；回调成功
   * 后才启用新版本。范围不可通过 update 修改。
   *
   * @param {string} sessionId
   * @param {{overrides?: object, ignoreCost?: boolean, durationMinutes?: number, expectedVersion?: number}} [changes]
   */
  async update(
    sessionId,
    { overrides, ignoreCost, durationMinutes, expectedVersion } = {},
  ) {
    if (!isNonEmptyString(sessionId)) {
      return fail("INVALID_SESSION_ID", "sessionId 必须是非空字符串");
    }
    this.#expireIfDue();
    if (this.#transition !== null) {
      return fail("SESSION_BUSY", "调试会话正在撤销，暂不能更新");
    }
    const current = this.#session;
    if (current === null || current.sessionId !== sessionId) {
      return fail("SESSION_NOT_FOUND", "没有匹配的活动调试会话");
    }
    if (
      expectedVersion !== undefined &&
      (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
    ) {
      return fail("INVALID_EXPECTED_VERSION", "expectedVersion 必须是正整数");
    }
    if (expectedVersion !== undefined && expectedVersion !== current.version) {
      return fail(
        "VERSION_CONFLICT",
        `调试会话版本已变化：期望 ${expectedVersion}，当前 ${current.version}`,
      );
    }

    let nextOverrides = current.overrides;
    if (overrides !== undefined) {
      try {
        nextOverrides = normalizeOverrides(overrides);
      } catch (error) {
        if (error instanceof TypeError) {
          return fail("INVALID_OVERRIDE", error.message);
        }
        throw error;
      }
    }
    let nextIgnoreCost = current.ignoreCost;
    if (ignoreCost !== undefined) {
      if (typeof ignoreCost !== "boolean") {
        return fail("INVALID_IGNORE_COST", "ignoreCost 必须是布尔值");
      }
      nextIgnoreCost = ignoreCost;
    }
    let nextExpiresAt = current.expiresAt;
    let nextDurationMinutes = current.durationMinutes;
    if (durationMinutes !== undefined) {
      if (
        !Number.isSafeInteger(durationMinutes) ||
        durationMinutes < MIN_DURATION_MINUTES ||
        durationMinutes > MAX_DURATION_MINUTES
      ) {
        return fail(
          "INVALID_DURATION",
          `durationMinutes 必须是 ${MIN_DURATION_MINUTES}–${MAX_DURATION_MINUTES} 的整数`,
        );
      }
      nextDurationMinutes = durationMinutes;
      nextExpiresAt = this.#now() + durationMinutes * MINUTE_MS;
    }

    const nextVersion = current.version + 1;
    const transition = this.#invalidate(current, "update");
    const outcome = await transition.settled;
    if (!outcome.ok) return invalidationFailure(outcome);
    if (nextExpiresAt <= this.#now()) {
      return fail(
        "SESSION_EXPIRED",
        "更新完成前原会话已到期，没有启用新版本",
      );
    }

    const next = {
      sessionId: current.sessionId,
      version: nextVersion,
      scope: current.scope,
      ignoreCost: nextIgnoreCost,
      durationMinutes: nextDurationMinutes,
      startedAt: this.#now(),
      expiresAt: nextExpiresAt,
      overrides: nextOverrides,
      timer: null,
    };
    this.#session = next;
    try {
      this.#schedule(next);
    } catch (error) {
      this.#session = null;
      const message = error instanceof Error ? error.message : String(error);
      return fail("TIMER_FAILED", `无法重新安排过期计时器：${message}`);
    }
    return ok(sessionView(next));
  }

  /**
   * 幂等停止：撤销活动会话并等待 onInvalidate 在本地结束。不等待在途
   * 平台回执，也不因回调失败恢复任何本地状态。
   *
   * @param {string} sessionId
   * @param {{reason?: string}} [options]
   */
  async stop(sessionId, { reason = "manual" } = {}) {
    if (!isNonEmptyString(sessionId)) {
      return fail("INVALID_SESSION_ID", "sessionId 必须是非空字符串");
    }
    if (!isNonEmptyString(reason)) {
      return fail("INVALID_REASON", "reason 必须是非空字符串");
    }
    this.#expireIfDue();

    if (this.#transition !== null) {
      const transition = this.#transition;
      if (transition.info.sessionId !== sessionId) {
        return ok({ stopped: false, sessionId, reason });
      }
      const outcome = await transition.settled;
      if (!outcome.ok) return invalidationFailure(outcome);
      return ok({ stopped: false, sessionId, reason });
    }

    const current = this.#session;
    if (current === null || current.sessionId !== sessionId) {
      return ok({ stopped: false, sessionId, reason });
    }

    const transition = this.#invalidate(current, reason);
    const outcome = await transition.settled;
    if (!outcome.ok) return invalidationFailure(outcome);
    return ok({
      stopped: true,
      sessionId,
      version: outcome.info.version,
      reason,
    });
  }

  /**
   * 状态快照。撤销回调尚未结束时 active=false、closing=true，不会有可用的
   * 旧 token；lastInvalidation 只保留最近一次回调结果（含失败信息）。
   */
  async status() {
    this.#expireIfDue();
    return ok({
      active: this.#session !== null,
      closing: this.#transition !== null,
      session: this.#session === null ? null : sessionView(this.#session),
      lastInvalidation:
        this.#lastInvalidation === null
          ? null
          : cloneValue(this.#lastInvalidation),
    });
  }

  /**
   * 同步捕获当前会话 token；已过期或 route 不匹配返回 null。
   * route 必须完整五字段，非法 route 会由 assertRoute 抛出 TypeError。
   *
   * @param {object} route
   * @returns {DebugToken | null}
   */
  capture(route) {
    assertRoute(route);
    this.#expireIfDue();
    if (!this.#matches(route)) return null;
    return {
      sessionId: this.#session.sessionId,
      version: this.#session.version,
      routeId: routeKey(route),
    };
  }

  /**
   * 同步校验 token。过期检查在这里也会立即触发撤销，即使定时器尚未执行；
   * 撤销回调未完成时同样返回 false。
   *
   * @param {unknown} token
   */
  isCurrent(token) {
    if (!isRecord(token)) return false;
    if (
      !isNonEmptyString(token.sessionId) ||
      !Number.isSafeInteger(token.version) ||
      !isNonEmptyString(token.routeId)
    ) {
      return false;
    }
    this.#expireIfDue();
    const current = this.#session;
    if (current === null) return false;
    if (
      current.sessionId !== token.sessionId ||
      current.version !== token.version
    ) {
      return false;
    }
    const route = parseRouteKeyString(token.routeId);
    if (route === null) return false;
    return this.#matches(route);
  }

  /**
   * 返回应用了当前会话白名单覆盖后的深克隆；原配置和原嵌套对象不变。
   * route 不在会话范围内时只返回普通配置克隆。非法 route 抛 TypeError。
   *
   * @param {object} config
   * @param {object} route
   */
  effectiveConfig(config, route) {
    assertRoute(route);
    if (!isRecord(config)) throw new TypeError("config 必须是普通对象");
    this.#expireIfDue();

    const effective = cloneValue(config);
    if (!this.#matches(route)) return effective;

    const overrides = this.#session.overrides;
    for (const [section, fields] of Object.entries(overrides)) {
      const current = isRecord(effective[section])
        ? { ...effective[section] }
        : {};
      for (const [field, value] of Object.entries(fields)) {
        current[field] = value;
      }
      effective[section] = current;
    }
    return effective;
  }

  /**
   * 停止计时并撤销活动会话；若正在进行撤销则等待本地回调结束。不会等待
   * 在途平台回执，也不负责清理外部费用/发送状态。
   */
  async close() {
    this.#expireIfDue();
    while (this.#transition !== null) {
      await this.#transition.settled;
    }
    const current = this.#session;
    if (current === null) return ok({ closed: false });
    const result = await this.stop(current.sessionId, { reason: "close" });
    if (!result.ok) return result;
    return ok({
      closed: true,
      sessionId: current.sessionId,
      version: result.value.version,
    });
  }

  #expireIfDue() {
    const current = this.#session;
    if (current === null) return;
    if (this.#now() < current.expiresAt) return;
    this.#invalidate(current, "expired");
  }

  #matches(route) {
    const current = this.#session;
    if (current === null) return false;
    const scope = current.scope;
    if (scope.type === "global") return true;
    if (scope.type === "account") {
      return (
        route.platform === scope.platform &&
        route.namespace === scope.namespace &&
        route.botAccountId === scope.botAccountId
      );
    }
    return scope.routeIds.includes(routeKey(route));
  }

  #clearSessionTimer(session) {
    if (session.timer === null || session.timer === undefined) return;
    this.#clearTimerFn(session.timer);
    session.timer = null;
  }

  #schedule(session) {
    const delay = Math.max(0, session.expiresAt - this.#now());
    const timer = this.#setTimerFn(() => {
      if (this.#session !== session) return;
      session.timer = null;
      if (this.#now() < session.expiresAt) {
        this.#schedule(session);
        return;
      }
      this.#invalidate(session, "expired");
    }, delay);
    if (timer !== null && timer !== undefined && typeof timer.unref === "function") {
      timer.unref();
    }
    session.timer = timer ?? null;
  }

  #invalidate(session, reason) {
    if (this.#session !== session) return this.#transition;
    this.#clearSessionTimer(session);
    this.#session = null;
    session.version += 1;

    const info = {
      sessionId: session.sessionId,
      version: session.version,
      reason,
    };
    const at = this.#now();
    const record = {
      info,
      at,
      settled: null,
    };
    const promise = (async () => {
      try {
        await this.#onInvalidate({ ...info });
        return { ok: true, info, at, error: null };
      } catch (error) {
        return {
          ok: false,
          info,
          at,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();
    record.settled = promise.then((outcome) => {
      this.#lastInvalidation = {
        ...outcome.info,
        at: outcome.at,
        error: outcome.error,
      };
      if (this.#transition === record) this.#transition = null;
      return outcome;
    });
    this.#transition = record;
    return record;
  }
}
