import { randomUUID } from "node:crypto";

import { assertRoute, fail, ok } from "../core/contracts.js";
import { routeFromConversationKey } from "../core/conversation.js";
import { routeKey } from "../core/keys.js";
import {
  createRuntimeContext,
  runWithRuntimeContext,
} from "./runtime-context.js";

/**
 * 候选动作队列。设计边界：
 * - 候选持久化（主库），执行器/调试 overlay 只存在内存；
 * - 进程启动只恢复“未完成/旧执行”事实，不自动重放；
 * - 同 route 最多 1 个执行槽，全局默认 2（配置范围 1..8）；
 * - abort 只发取消信号，未 settle 的执行仍占槽，避免把 unknown 当空闲；
 * - 发送/副作用/提交前由执行器显式调用 hook，重新核对来源、权限、接管、
 *   调试版本与取消状态。
 */

export const ACTION_KINDS = Object.freeze([
  "support",
  "direct",
  "continuation",
  "followup",
  "proactive",
]);

export const ACTION_PRIORITIES = Object.freeze({
  support: 100,
  direct: 80,
  continuation: 60,
  followup: 40,
  proactive: 20,
});

const KIND_BUCKETS = Object.freeze({
  support: "support",
  direct: "passive",
  continuation: "passive",
  followup: "proactive",
  proactive: "proactive",
});

const DEFAULT_TTL_MS = Object.freeze({
  support: 10 * 60_000,
  direct: 5 * 60_000,
  continuation: 15 * 60_000,
  followup: 30 * 60_000,
  proactive: 30 * 60_000,
});

const MAX_TTL_MS = 7 * 24 * 60 * 60_000;
const MAX_SOURCE_KEYS = 64;
const MAX_INPUT_BYTES = 4096;
const MAX_RESULT_BYTES = 2048;
const MAX_ID_LENGTH = 200;
const MAX_DEDUPE_LENGTH = 256;
const STATUSES = Object.freeze([
  "pending",
  "selected",
  "running",
  "completed",
  "failed",
  "cancelled",
  "expired",
  "unknown",
]);
const TERMINAL = new Set(["completed", "failed", "cancelled", "expired", "unknown"]);
const FORBIDDEN_INPUT_KEYS = new Set(["messages", "systemPrompt", "prompt"]);

export class ActionError extends Error {
  constructor(code, message, { outcome = "cancelled", retryable = false } = {}) {
    super(message);
    this.name = "ActionError";
    this.code = code;
    this.outcome = outcome;
    this.retryable = retryable;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function byteLength(value) {
  return Buffer.byteLength(value, "utf8");
}

function clampInteger(value, min, max, fallback) {
  if (!Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function requireString(value, field, max = MAX_ID_LENGTH) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${field} 必须是非空字符串`);
  }
  if (value.length > max) throw new TypeError(`${field} 过长`);
  return value;
}

function normalizeSourceKeys(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError("sourceKeys 必须是数组");
  if (value.length > MAX_SOURCE_KEYS) throw new TypeError("sourceKeys 最多 64 条");
  const keys = [];
  for (const item of value) {
    const key = requireString(item, "sourceKey", 512);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
}

function normalizeInput(value) {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) throw new TypeError("input 必须是普通对象");
  for (const key of FORBIDDEN_INPUT_KEYS) {
    if (Object.hasOwn(value, key)) {
      throw new TypeError(`input 不能包含提示词字段 ${key}；只放执行所需引用`);
    }
  }
  if (byteLength(JSON.stringify(value)) > MAX_INPUT_BYTES) {
    throw new TypeError(`input 不能超过 ${MAX_INPUT_BYTES} 字节`);
  }
  return value;
}

function parseJson(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function truncate(value, max) {
  if (typeof value !== "string") return null;
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function normalizeOutcome(result) {
  if (result === undefined || result === null) return { status: "completed" };
  if (!isRecord(result)) return { status: "completed" };
  const status = result.status;
  if (status === "sent") return { status: "completed" };
  if (status === "aborted") return { status: "unknown" };
  if (["completed", "failed", "unknown", "cancelled"].includes(status)) {
    return {
      status,
      code: typeof result.code === "string" ? result.code : null,
      message: truncate(result.message, 500),
    };
  }
  return { status: "completed" };
}

function errorOutcome(error, { aborted = false } = {}) {
  if (error instanceof ActionError) {
    return {
      status: error.outcome,
      code: error.code,
      message: truncate(error.message, 500),
    };
  }
  if (
    typeof error?.code === "string" &&
    [
      "SOURCE_INVALID",
      "ACCESS_DENIED",
      "TAKEOVER_ACTIVE",
      "DEBUG_SESSION_INVALID",
      "ACTION_CANCELLED",
    ].includes(error.code)
  ) {
    return {
      status: "cancelled",
      code: error.code,
      message: truncate(error?.message, 500),
    };
  }
  if (error?.name === "AbortError" || aborted) {
    return {
      status: "unknown",
      code: typeof error?.code === "string" ? error.code : "ACTION_ABORTED",
      message: truncate(error?.message, 500),
    };
  }
  return {
    status: "failed",
    code: typeof error?.code === "string" ? error.code : "EXECUTION_FAILED",
    message: truncate(error?.message, 500),
  };
}

export class ActionService {
  #storage;
  #now;
  #getConfig;
  #debug;
  #logger;
  #verifySources;
  #verifyAccess;
  #verifyTakeover;
  #executors = new Map();
  #active = new Map();
  #closed = false;

  constructor({
    storage,
    now = Date.now,
    getConfig = () => ({}),
    debug = null,
    logger = console,
    verifySources = null,
    verifyAccess = null,
    verifyTakeover = null,
  } = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("ActionService 需要 SqliteStorage");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    for (const [name, fn] of [
      ["verifySources", verifySources],
      ["verifyAccess", verifyAccess],
      ["verifyTakeover", verifyTakeover],
    ]) {
      if (fn !== null && typeof fn !== "function") {
        throw new TypeError(`${name} 必须是函数或 null`);
      }
    }
    this.#storage = storage;
    this.#now = now;
    this.#getConfig = getConfig;
    this.#debug = debug;
    this.#logger = logger;
    this.#verifySources = verifySources;
    this.#verifyAccess = verifyAccess;
    this.#verifyTakeover = verifyTakeover;
  }

  #nowMs() {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("now 必须返回 UTC 毫秒非负安全整数");
    }
    return value;
  }

  #limits(route = null) {
    let config = this.#getConfig() ?? {};
    if (this.#debug && route) {
      try {
        config = this.#debug.effectiveConfig(config, route);
      } catch {
        // 调试 overlay 不可用不应把正常限制降为 0；继续用正常配置。
      }
    }
    const generation = config?.generation ?? {};
    return {
      global: clampInteger(generation.maxConcurrent, 1, 8, 2),
      perRoute: 1,
    };
  }

  #routeFor(row) {
    return routeFromConversationKey(row.route_id);
  }

  #rowToView(row) {
    let route = null;
    try {
      route = this.#routeFor(row);
    } catch {
      route = null;
    }
    return {
      candidateId: row.candidate_id,
      dedupeKey: row.dedupe_key,
      kind: row.kind,
      turnId: row.turn_id ?? null,
      route,
      routeId: row.route_id,
      bucket: row.bucket,
      priority: row.priority,
      status: row.status,
      sourceKeys: parseJson(row.source_keys_json, []),
      input: parseJson(row.input_json, {}),
      inputVersion: row.input_version,
      accessVersion: row.access_version,
      permissionVersion: row.permission_version,
      debugSessionId: row.debug_session_id,
      debugVersion: row.debug_version,
      ignoreCost: row.ignore_cost === 1,
      notBefore: row.not_before,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      attempt: row.attempt,
      error:
        row.error_code === null
          ? null
          : { code: row.error_code, message: row.error_message ?? null },
      cancelledAt: row.cancelled_at,
      cancelReason: row.cancel_reason,
    };
  }

  #select(candidateId) {
    return this.#storage.main
      .prepare("SELECT * FROM action_candidates WHERE candidate_id = ?")
      .get(candidateId);
  }

  async offer(input = {}) {
    if (this.#closed) return fail("SERVICE_CLOSED", "动作服务已关闭");
    if (!isRecord(input)) return fail("INVALID_ARGUMENT", "offer 参数必须是普通对象");
    let route;
    try {
      assertRoute(input.route);
      route = { ...input.route };
    } catch (error) {
      return fail("INVALID_ROUTE", error.message);
    }
    const routeId = routeKey(route);
    const kind = input.kind;
    if (!ACTION_KINDS.includes(kind)) {
      return fail("INVALID_KIND", `kind 必须是 ${ACTION_KINDS.join("/")}`);
    }
    if (
      input.priority !== undefined &&
      input.priority !== ACTION_PRIORITIES[kind]
    ) {
      return fail("PRIORITY_FIXED", `kind ${kind} 的优先级固定为 ${ACTION_PRIORITIES[kind]}`);
    }
    let dedupeKey;
    let sourceKeys;
    let payload;
    let candidateId;
    let turnId = null;
    try {
      dedupeKey = requireString(input.dedupeKey, "dedupeKey", MAX_DEDUPE_LENGTH);
      sourceKeys = normalizeSourceKeys(input.sourceKeys);
      payload = normalizeInput(input.input);
      candidateId =
        input.candidateId === undefined || input.candidateId === null
          ? `act_${randomUUID()}`
          : requireString(input.candidateId, "candidateId", 128);
      if (input.turnId !== undefined && input.turnId !== null) {
        turnId = requireString(input.turnId, "turnId", MAX_ID_LENGTH);
      }
    } catch (error) {
      return fail("INVALID_ARGUMENT", error.message);
    }

    const now = this.#nowMs();
    let notBefore = now;
    if (input.notBefore !== undefined) {
      if (!Number.isSafeInteger(input.notBefore) || input.notBefore < 0) {
        return fail("INVALID_ARGUMENT", "notBefore 必须是 UTC 毫秒非负安全整数");
      }
      notBefore = input.notBefore;
    }
    let expiresAt;
    if (input.expiresAt !== undefined) {
      if (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= notBefore) {
        return fail("INVALID_ARGUMENT", "expiresAt 必须晚于 notBefore");
      }
      expiresAt = input.expiresAt;
    } else {
      const ttl = DEFAULT_TTL_MS[kind];
      expiresAt = notBefore + ttl;
    }
    if (expiresAt - notBefore > MAX_TTL_MS) {
      return fail("INVALID_ARGUMENT", "候选 TTL 不能超过 7 天");
    }
    for (const [field, value] of [
      ["inputVersion", input.inputVersion ?? 1],
      ["accessVersion", input.accessVersion ?? 0],
      ["permissionVersion", input.permissionVersion ?? 0],
    ]) {
      if (!Number.isSafeInteger(value) || value < 0) {
        return fail("INVALID_ARGUMENT", `${field} 必须是非负安全整数`);
      }
    }

    let debugSessionId = null;
    let debugVersion = null;
    let ignoreCost = false;
    if (input.debugToken !== undefined && input.debugToken !== null) {
      if (!this.#debug) return fail("DEBUG_UNAVAILABLE", "没有可用的调试会话服务");
      const token = input.debugToken;
      if (
        !isRecord(token) ||
        typeof token.sessionId !== "string" ||
        !Number.isInteger(token.version)
      ) {
        return fail("INVALID_ARGUMENT", "debugToken 必须是 {sessionId, version, routeId}");
      }
      if (token.routeId !== routeId) {
        return fail("DEBUG_SCOPE_MISMATCH", "debugToken 不属于该 route");
      }
      if (!this.#debug.isCurrent(token)) {
        return fail("DEBUG_SESSION_INVALID", "调试会话已结束或版本已失效");
      }
      debugSessionId = token.sessionId;
      debugVersion = token.version;
      ignoreCost = this.#debug.ignoreCostFor?.(token.sessionId) === true;
    }

    const priority = ACTION_PRIORITIES[kind];
    const bucket = KIND_BUCKETS[kind];
    const inputJson = JSON.stringify(payload);
    const sourceJson = JSON.stringify(sourceKeys);

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const existing = db
          .prepare(
            "SELECT * FROM action_candidates WHERE dedupe_key = ? OR candidate_id = ?",
          )
          .get(dedupeKey, candidateId);
        if (existing) {
          if (existing.dedupe_key !== dedupeKey) {
            return fail("CANDIDATE_ID_CONFLICT", "candidateId 已被其他候选使用");
          }
          if (existing.kind !== kind || existing.route_id !== routeId) {
            return fail("DEDUPE_CONFLICT", "dedupeKey 已用于不同的 kind/route");
          }
          return ok({ candidate: this.#rowToView(existing), created: false });
        }
        const at = this.#nowMs();
        db.prepare(
          `INSERT INTO action_candidates (
             candidate_id, dedupe_key, kind, turn_id, route_id, bucket, priority, status,
             source_keys_json, input_json, input_version, access_version,
             permission_version, debug_session_id, debug_version, ignore_cost,
             not_before, expires_at, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          candidateId,
          dedupeKey,
          kind,
          turnId,
          routeId,
          bucket,
          priority,
          sourceJson,
          inputJson,
          input.inputVersion ?? 1,
          input.accessVersion ?? 0,
          input.permissionVersion ?? 0,
          debugSessionId,
          debugVersion,
          ignoreCost ? 1 : 0,
          notBefore,
          expiresAt,
          at,
          at,
        );
        return ok({ candidate: this.#rowToView(this.#select(candidateId)), created: true });
      }),
    );
  }

  async get(candidateId) {
    let id;
    try {
      id = requireString(candidateId, "candidateId");
    } catch (error) {
      return fail("INVALID_ARGUMENT", error.message);
    }
    const row = this.#select(id);
    if (!row) return fail("CANDIDATE_NOT_FOUND", `未找到候选 ${id}`);
    return ok(this.#rowToView(row));
  }

  async list({ status = null, routeId = null, limit = 50 } = {}) {
    const clauses = [];
    const values = [];
    if (status !== null) {
      if (!STATUSES.includes(status)) return fail("INVALID_STATUS", "未知候选状态");
      clauses.push("status = ?");
      values.push(status);
    }
    if (routeId !== null) {
      clauses.push("route_id = ?");
      values.push(requireString(routeId, "routeId", 1024));
    }
    const size = clampInteger(limit, 1, 200, 50);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.#storage.main
      .prepare(
        `SELECT * FROM action_candidates ${where}
          ORDER BY priority DESC, not_before ASC, created_at ASC LIMIT ?`,
      )
      .all(...values, size);
    return ok({ candidates: rows.map((row) => this.#rowToView(row)) });
  }

  /** 只读取到期的 pending 候选；不 claim、不执行、不自动重放。 */
  async tick({ limit = 50 } = {}) {
    if (this.#closed) return fail("SERVICE_CLOSED", "动作服务已关闭");
    const now = this.#nowMs();
    const size = clampInteger(limit, 1, 200, 50);
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const expired = db
          .prepare(
            `UPDATE action_candidates
                SET status = 'expired', finished_at = ?, updated_at = ?
              WHERE status = 'pending' AND expires_at <= ?`,
          )
          .run(now, now, now);
        const rows = db
          .prepare(
            `SELECT * FROM action_candidates
              WHERE status = 'pending' AND not_before <= ?
              ORDER BY priority DESC, not_before ASC, created_at ASC
              LIMIT ?`,
          )
          .all(now, size);
        return ok({
          candidates: rows.map((row) => this.#rowToView(row)),
          expired: Number(expired.changes),
          limits: this.#limits(),
          active: this.#active.size,
        });
      }),
    );
  }

  registerExecutor(candidateId, executor) {
    const id = requireString(candidateId, "candidateId");
    if (executor !== null && typeof executor !== "function") {
      throw new TypeError("executor 必须是函数或 null");
    }
    if (executor === null) this.#executors.delete(id);
    else this.#executors.set(id, executor);
  }

  #claim(candidateId, now) {
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const result = db
          .prepare(
            `UPDATE action_candidates
                SET status = 'running', started_at = ?, updated_at = ?,
                    attempt = attempt + 1
              WHERE candidate_id = ? AND status = 'pending'`,
          )
          .run(now, now, candidateId);
        return Number(result.changes) === 1;
      }),
    );
  }

  #settle(candidateId, outcome, now) {
    const resultJson = JSON.stringify({
      status: outcome.status,
      code: outcome.code ?? null,
      message: truncate(outcome.message ?? null, 500),
    });
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const result = db
          .prepare(
            `UPDATE action_candidates
                SET status = ?, finished_at = ?, updated_at = ?, result_json = ?,
                    error_code = ?, error_message = ?
              WHERE candidate_id = ? AND status = 'running'`,
          )
          .run(
            outcome.status,
            now,
            now,
            byteLength(resultJson) <= MAX_RESULT_BYTES ? resultJson : null,
            outcome.code ?? null,
            truncate(outcome.message ?? null, 500),
            candidateId,
          );
        return Number(result.changes) === 1;
      }),
    );
  }

  #makeContext(row, controller, entry) {
    const route = this.#routeFor(row);
    const view = this.#rowToView(row);
    const debugToken =
      row.debug_session_id === null
        ? null
        : {
            sessionId: row.debug_session_id,
            version: row.debug_version,
            routeId: row.route_id,
          };
    const base = createRuntimeContext({
      route,
      routeId: row.route_id,
      bucket: row.bucket,
      source: "action",
      actionId: row.candidate_id,
      turnId: row.turn_id,
      debugToken,
      ignoreCost: row.ignore_cost === 1,
      inputVersion: row.input_version,
      accessVersion: row.access_version,
    });

    const checkCore = (phase) => {
      if (this.#closed) {
        throw new ActionError("SERVICE_CLOSED", "动作服务已关闭", {
          outcome: "cancelled",
        });
      }
      if (entry.controller.signal.aborted) {
        throw new ActionError("ACTION_CANCELLED", "动作已收到取消信号", {
          outcome: "cancelled",
        });
      }
      if (entry.cancelRequested && phase !== "start") {
        throw new ActionError("ACTION_CANCELLED", "动作正在取消，禁止继续产生副作用", {
          outcome: "cancelled",
        });
      }
      if (debugToken !== null) {
        if (!this.#debug || !this.#debug.isCurrent(debugToken)) {
          throw new ActionError(
            "DEBUG_SESSION_INVALID",
            "调试会话已结束、过期或版本已提升",
            { outcome: "cancelled" },
          );
        }
      }
    };

    const verify = async (phase, { sources = true, access = true, takeover = true } = {}) => {
      checkCore(phase);
      if (sources && this.#verifySources && view.sourceKeys.length > 0) {
        const result = await this.#verifySources({
          route,
          routeId: row.route_id,
          sourceKeys: view.sourceKeys,
          candidate: view,
          phase,
        });
        if (result === false || result?.ok === false || result?.allowed === false) {
          throw new ActionError(
            result?.code ?? "SOURCE_INVALID",
            result?.message ?? "来源已删除、撤回或不可用",
            { outcome: "cancelled" },
          );
        }
      }
      if (access && this.#verifyAccess) {
        const result = await this.#verifyAccess({
          route,
          routeId: row.route_id,
          candidate: view,
          phase,
        });
        if (result === false || result?.ok === false || result?.allowed === false) {
          throw new ActionError(
            result?.code ?? "ACCESS_DENIED",
            result?.message ?? "当前治理状态不允许该动作",
            { outcome: "cancelled" },
          );
        }
      }
      if (takeover && this.#verifyTakeover) {
        const result = await this.#verifyTakeover({
          route,
          routeId: row.route_id,
          candidate: view,
          phase,
        });
        if (result === false || result?.ok === false || result?.allowed === false) {
          throw new ActionError(
            result?.code ?? "TAKEOVER_ACTIVE",
            result?.message ?? "该会话已被接管",
            { outcome: "cancelled" },
          );
        }
      }
      checkCore(phase);
    };

    const hooks = Object.freeze({
      checkCurrent: checkCore,
      beforeStart: () => verify("start", { sources: true, access: true, takeover: true }),
      beforeSend: () => verify("send"),
      beforeSideEffect: () => verify("side_effect"),
      beforeCommit: () => verify("commit"),
    });

    const context = {
      ...base,
      candidate: Object.freeze(view),
      signal: controller.signal,
      hooks,
    };
    return Object.freeze(context);
  }

  async run(candidateId, executorOrOptions) {
    if (this.#closed) return fail("SERVICE_CLOSED", "动作服务已关闭");
    let id;
    try {
      id = requireString(candidateId, "candidateId");
    } catch (error) {
      return fail("INVALID_ARGUMENT", error.message);
    }
    const row = this.#select(id);
    if (!row) return fail("CANDIDATE_NOT_FOUND", `未找到候选 ${id}`);
    if (TERMINAL.has(row.status)) {
      return fail("CANDIDATE_TERMINAL", `候选已经结束：${row.status}`);
    }
    if (row.status !== "pending") {
      return fail("CANDIDATE_BUSY", `候选当前状态为 ${row.status}，不能重复执行`);
    }
    if (row.not_before > this.#nowMs()) {
      return fail("CANDIDATE_NOT_READY", "候选尚未到可执行时间");
    }
    if (row.expires_at <= this.#nowMs()) {
      await this.#storage.withWriteBarrier(() =>
        this.#storage.transaction((db) => {
          db.prepare(
            `UPDATE action_candidates
                SET status = 'expired', finished_at = ?, updated_at = ?
              WHERE candidate_id = ? AND status = 'pending'`,
          ).run(this.#nowMs(), this.#nowMs(), id);
        }),
      );
      return fail("CANDIDATE_EXPIRED", "候选已过期");
    }

    let executor;
    if (typeof executorOrOptions === "function") {
      executor = executorOrOptions;
    } else if (isRecord(executorOrOptions) && typeof executorOrOptions.execute === "function") {
      executor = executorOrOptions.execute;
    } else {
      executor = this.#executors.get(id) ?? null;
    }
    if (typeof executor !== "function") {
      return fail(
        "EXECUTOR_UNAVAILABLE",
        "没有注册内存执行器；重启后候选不会被自动重放",
      );
    }

    const limits = this.#limits(this.#routeFor(row));
    if (this.#active.size >= limits.global) {
      return fail("CONCURRENCY_LIMIT", `全局执行槽已满（${limits.global}）`, {
        retryable: true,
      });
    }
    for (const entry of this.#active.values()) {
      if (entry.routeId === row.route_id) {
        return fail("CONCURRENCY_LIMIT", "该 route 已有执行中的动作", {
          retryable: true,
        });
      }
    }

    const now = this.#nowMs();
    const controller = new AbortController();
    const entry = {
      candidateId: id,
      routeId: row.route_id,
      controller,
      cancelRequested: false,
      startedAt: now,
    };
    this.#active.set(id, entry);
    let claimed;
    try {
      claimed = await this.#claim(id, now);
    } catch (error) {
      this.#active.delete(id);
      return fail("CLAIM_FAILED", error.message);
    }
    if (!claimed) {
      this.#active.delete(id);
      return fail("CANDIDATE_BUSY", "候选已被其他执行者领取");
    }

    const context = this.#makeContext(row, controller, entry);
    let outcome;
    try {
      await context.hooks.beforeStart();
      const result = await runWithRuntimeContext(context, () => executor(context));
      outcome = normalizeOutcome(result);
    } catch (error) {
      outcome = errorOutcome(error, { aborted: controller.signal.aborted });
    }

    let settled = false;
    try {
      settled = await this.#settle(id, outcome, this.#nowMs());
    } catch (error) {
      this.#logger?.warn?.("action settle failed", error?.message ?? error);
    } finally {
      this.#active.delete(id);
    }
    const fresh = this.#select(id);
    return ok({
      candidate: fresh ? this.#rowToView(fresh) : null,
      outcome,
      settled,
    });
  }

  async cancel(candidateId, { reason = "manual" } = {}) {
    let id;
    try {
      id = requireString(candidateId, "candidateId");
    } catch (error) {
      return fail("INVALID_ARGUMENT", error.message);
    }
    if (typeof reason !== "string" || reason.length > 200) {
      return fail("INVALID_ARGUMENT", "reason 必须是 1..200 字符");
    }
    const now = this.#nowMs();
    const result = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = db
          .prepare("SELECT status FROM action_candidates WHERE candidate_id = ?")
          .get(id);
        if (!row) return fail("CANDIDATE_NOT_FOUND", `未找到候选 ${id}`);
        if (TERMINAL.has(row.status)) {
          return ok({ cancelled: false, status: row.status, slotReleased: true });
        }
        if (row.status === "pending" || row.status === "selected") {
          db.prepare(
            `UPDATE action_candidates
                SET status = 'cancelled', cancelled_at = ?, updated_at = ?,
                    cancel_reason = ?, error_code = 'CANCELLED'
              WHERE candidate_id = ? AND status IN ('pending','selected')`,
          ).run(now, now, reason, id);
          return ok({ cancelled: true, status: "cancelled", slotReleased: true });
        }
        const active = this.#active.get(id);
        if (active) active.cancelRequested = true;
        return ok({
          cancelled: false,
          status: "running",
          aborting: active !== undefined,
          slotReleased: false,
        });
      }),
    );
    // 不在事务里触发 signal 监听：监听器可能同步写库，导致写屏障重入。
    if (result.ok && result.value.aborting) {
      this.#active.get(id)?.controller.abort("cancelled");
    }
    return result;
  }

  /**
   * 调试会话撤销：按 scope 取消 pending/selected，向 running 发 abort，但不
   * 立即释放执行槽；返回受影响的 route 供投递队列取消待发单元。
   */
  async cancelForDebug({ sessionId = null, scope = null, reason = "debug_stop" } = {}) {
    const now = this.#nowMs();
    const result = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const rows = db
          .prepare(
            `SELECT candidate_id, route_id, status FROM action_candidates
              WHERE status IN ('pending','selected','running')`,
          )
          .all();
        const routeIds = new Set();
        const abortIds = [];
        let cancelled = 0;
        let aborting = 0;
        for (const row of rows) {
          if (!this.#matchesScope(row.route_id, scope)) continue;
          routeIds.add(row.route_id);
          if (row.status === "pending" || row.status === "selected") {
            db.prepare(
              `UPDATE action_candidates
                  SET status = 'cancelled', cancelled_at = ?, updated_at = ?,
                      cancel_reason = ?, error_code = 'DEBUG_INVALIDATED'
                WHERE candidate_id = ?`,
            ).run(now, now, reason, row.candidate_id);
            cancelled += 1;
            continue;
          }
          const active = this.#active.get(row.candidate_id);
          if (active) {
            active.cancelRequested = true;
            abortIds.push(row.candidate_id);
            aborting += 1;
          }
        }
        return ok({
          cancelled,
          aborting,
          sessionId,
          routeIds: [...routeIds].sort(),
          abortIds,
        });
      }),
    );
    if (result.ok) {
      for (const candidateId of result.value.abortIds) {
        this.#active.get(candidateId)?.controller.abort("debug_invalidated");
      }
    }
    return result;
  }

  #matchesScope(routeId, scope) {
    if (scope === null || scope === undefined) return true;
    if (!isRecord(scope)) return false;
    if (scope.type === "global") return true;
    if (scope.type === "route") {
      return Array.isArray(scope.routeIds) && scope.routeIds.includes(routeId);
    }
    if (scope.type === "account") {
      const route = routeFromConversationKey(routeId);
      return (
        route !== null &&
        route.platform === scope.platform &&
        route.namespace === scope.namespace &&
        route.botAccountId === scope.botAccountId
      );
    }
    return false;
  }

  /**
   * 启动恢复：pending 只做过期清理；selected 终止；running 标记 unknown，
   * 不重放、不假装成功。必须在恢复门 ready 之前调用。
   */
  async recover() {
    const now = this.#nowMs();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const expired = db
          .prepare(
            `UPDATE action_candidates
                SET status = 'expired', finished_at = ?, updated_at = ?
              WHERE status = 'pending' AND expires_at <= ?`,
          )
          .run(now, now, now);
        const cancelled = db
          .prepare(
            `UPDATE action_candidates
                SET status = 'cancelled', cancelled_at = ?, finished_at = ?,
                    updated_at = ?, cancel_reason = 'restart',
                    error_code = 'RESTART_INTERRUPTED'
              WHERE status = 'selected'`,
          )
          .run(now, now, now);
        const unknown = db
          .prepare(
            `UPDATE action_candidates
                SET status = 'unknown', finished_at = ?, updated_at = ?,
                    error_code = 'RESTART_INTERRUPTED'
              WHERE status = 'running'`,
          )
          .run(now, now);
        return ok({
          expired: Number(expired.changes),
          cancelled: Number(cancelled.changes),
          unknown: Number(unknown.changes),
          replayed: 0,
        });
      }),
    );
  }

  async status() {
    const rows = this.#storage.main
      .prepare("SELECT status, COUNT(*) AS count FROM action_candidates GROUP BY status")
      .all();
    const counts = Object.fromEntries(STATUSES.map((status) => [status, 0]));
    for (const row of rows) {
      if (Object.hasOwn(counts, row.status)) counts[row.status] = Number(row.count);
    }
    return ok({
      closed: this.#closed,
      counts,
      active: [...this.#active.values()].map((entry) => ({
        candidateId: entry.candidateId,
        routeId: entry.routeId,
        startedAt: entry.startedAt,
        cancelRequested: entry.cancelRequested,
        slotReleased: false,
      })),
      limits: this.#limits(),
      executors: this.#executors.size,
    });
  }

  close() {
    if (this.#closed) return ok({ closed: true, aborted: 0 });
    this.#closed = true;
    let aborted = 0;
    for (const entry of this.#active.values()) {
      entry.cancelRequested = true;
      entry.controller.abort("service_closed");
      aborted += 1;
    }
    return ok({ closed: true, aborted });
  }
}
