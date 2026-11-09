// 预算请求账本（阶段3 A1-budget）。
//
// 边界：
// - 只负责本地预算/用量账本；接受的额度、币种、桶和 debug 归属全部由
//   可信 Hub/调用包装通过参数与 getPolicy() 传入，不接受模型自报豁免。
// - 金额一律微货币整数，token 与时间为整数，未知一律 null；未知成本不会
//   被当成 0，也不会伪造实际费用。
// - 公开方法除 run() 的原始调用包装外均返回 core/contracts 的 Result；
//   预期拒绝是 fail(code)，程序错误（未初始化数据库、非法策略）直接抛出。
// - 本批不接线任何现有生产者/发送/学习路径，也不注册迁移；迁移 006 由
//   后续串行任务接线。
import { fail, ok } from "../core/contracts.js";

export const BUDGET_BUCKETS = Object.freeze([
  "passive",
  "proactive",
  "background",
  "media",
  "support",
]);

export const BUDGET_STATUSES = Object.freeze([
  "reserved",
  "submitted",
  "settled",
  "uncertain",
  "released",
]);

export const USAGE_NUMBER_FIELDS = Object.freeze([
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "prompt_cache_hit_tokens",
  "prompt_cache_miss_tokens",
  "reasoning_tokens",
  "input_tokens",
  "output_tokens",
]);

export const BUDGET_ERROR = Object.freeze({
  INVALID_ARGUMENT: "INVALID_ARGUMENT",
  INVALID_CLOCK: "INVALID_CLOCK",
  POLICY_INVALID: "POLICY_INVALID",
  REQUEST_CONFLICT: "REQUEST_CONFLICT",
  REQUEST_NOT_FOUND: "REQUEST_NOT_FOUND",
  REQUEST_ALREADY_SUBMITTED: "REQUEST_ALREADY_SUBMITTED",
  REQUEST_RELEASED: "REQUEST_RELEASED",
  CURRENCY_REQUIRED: "CURRENCY_REQUIRED",
  CURRENCY_MISMATCH: "CURRENCY_MISMATCH",
  PRICE_UNKNOWN: "PRICE_UNKNOWN",
  TOKENS_UNKNOWN: "TOKENS_UNKNOWN",
  BUDGET_EXCEEDED: "BUDGET_EXCEEDED",
  TOKEN_LIMIT_EXCEEDED: "TOKEN_LIMIT_EXCEEDED",
  REQUEST_LIMIT_EXCEEDED: "REQUEST_LIMIT_EXCEEDED",
  CONFLICTING_SETTLEMENT: "CONFLICTING_SETTLEMENT",
  SETTLEMENT_FAILED: "SETTLEMENT_FAILED",
});

const RELEASE_ON_CALL_ERROR_CODES = new Set(["NO_API_KEY", "NO_FETCH", "INVALID_INPUT"]);
const DEFAULT_TIME_ZONE = "Asia/Shanghai";
const PERIOD_KEY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export class BudgetError extends Error {
  constructor(code, message, { cause, requestId = null, retryable = false } = {}) {
    super(message);
    this.name = "BudgetError";
    this.code = code;
    this.requestId = requestId;
    this.retryable = retryable;
    if (cause !== undefined) this.cause = cause;
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeId(value, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new TypeError(`${field} 必须是字符串或 null`);
  const trimmed = value.trim();
  if (!trimmed) throw new TypeError(`${field} 不能为空字符串`);
  if (trimmed.length > 512) throw new TypeError(`${field} 过长`);
  return trimmed;
}

function requireRequestId(value) {
  const id = normalizeId(value, "requestId");
  if (id === null) throw new TypeError("requestId 不能为空");
  return id;
}

function normalizeCurrency(value, field = "currency") {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new TypeError(`${field} 必须是字符串或 null`);
  const trimmed = value.trim().toUpperCase();
  if (!trimmed) throw new TypeError(`${field} 不能为空字符串`);
  if (trimmed.length > 32) throw new TypeError(`${field} 过长`);
  return trimmed;
}

function optionalNonNegativeSafeInteger(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} 必须是非负安全整数或 null`);
  }
  return value;
}

function optionalPositiveSafeInteger(value, field) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`${field} 必须是正整数或 null`);
  }
  return value;
}

function normalizeBoolean(value, field) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new TypeError(`${field} 必须是布尔值`);
  return value;
}

// 只保留供应商 usage 中必要的数字计数；字符串/负数/小数/非安全整数一律丢弃。
export function normalizeUsage(usage) {
  if (usage === undefined || usage === null) return null;
  if (!isRecord(usage)) throw new TypeError("usage 必须是普通对象或 null");
  const filtered = {};
  for (const field of USAGE_NUMBER_FIELDS) {
    const value = usage[field];
    if (Number.isSafeInteger(value) && value >= 0) filtered[field] = value;
  }
  return Object.keys(filtered).length ? filtered : null;
}

export function tokensFromUsage(usage) {
  if (!isRecord(usage)) return null;
  if (Number.isSafeInteger(usage.total_tokens) && usage.total_tokens >= 0) {
    return usage.total_tokens;
  }
  const pairs = [
    ["prompt_tokens", "completion_tokens"],
    ["input_tokens", "output_tokens"],
  ];
  for (const [inputField, outputField] of pairs) {
    const input = usage[inputField];
    const output = usage[outputField];
    if (
      Number.isSafeInteger(input) &&
      input >= 0 &&
      Number.isSafeInteger(output) &&
      output >= 0
    ) {
      const total = input + output;
      if (Number.isSafeInteger(total)) return total;
    }
  }
  return null;
}

function normalizePolicy(value) {
  if (value === undefined || value === null) value = {};
  if (!isRecord(value)) throw new TypeError("getPolicy() 必须返回普通对象");
  const currency = normalizeCurrency(value.currency, "policy.currency");
  const dailyLimitMicros = optionalNonNegativeSafeInteger(
    value.dailyLimitMicros,
    "policy.dailyLimitMicros",
  );
  const supportReserveMicros =
    value.supportReserveMicros === undefined
      ? 0
      : optionalNonNegativeSafeInteger(value.supportReserveMicros, "policy.supportReserveMicros");
  if (supportReserveMicros === null) {
    throw new TypeError("policy.supportReserveMicros 不能是 null");
  }
  if (dailyLimitMicros !== null && supportReserveMicros > dailyLimitMicros) {
    throw new TypeError("policy.supportReserveMicros 不能超过 dailyLimitMicros");
  }
  return {
    currency,
    dailyLimitMicros,
    supportReserveMicros,
    maxRequestsPerDay: optionalPositiveSafeInteger(
      value.maxRequestsPerDay,
      "policy.maxRequestsPerDay",
    ),
    maxTokensPerDay: optionalPositiveSafeInteger(value.maxTokensPerDay, "policy.maxTokensPerDay"),
  };
}

function parseReserveInput(input) {
  if (!isRecord(input)) throw new TypeError("reserve 需要一个普通对象");
  const requestId = requireRequestId(input.requestId);
  const bucket = input.bucket === undefined ? "passive" : input.bucket;
  if (typeof bucket !== "string" || !BUDGET_BUCKETS.includes(bucket)) {
    throw new TypeError(`bucket 必须是 ${BUDGET_BUCKETS.join("/")} 之一`);
  }
  const ignoreCost = normalizeBoolean(input.ignoreCost, "ignoreCost");
  const reservedMicros = optionalNonNegativeSafeInteger(
    input.reservedMicros,
    "reservedMicros",
  );
  const reservedTokens = optionalNonNegativeSafeInteger(input.reservedTokens, "reservedTokens");
  const currency = normalizeCurrency(input.currency, "currency");
  return {
    requestId,
    turnId: normalizeId(input.turnId, "turnId"),
    actionId: normalizeId(input.actionId, "actionId"),
    routeId: normalizeId(input.routeId, "routeId"),
    debugSessionId: normalizeId(input.debugSessionId, "debugSessionId"),
    bucket,
    currency,
    reservedMicros,
    reservedTokens,
    ignoreCost,
  };
}

function parseSettlementInput(options) {
  if (options === undefined) options = {};
  if (!isRecord(options)) throw new TypeError("settle 选项必须是普通对象");
  const usage = normalizeUsage(options.usage);
  const actualMicros = optionalNonNegativeSafeInteger(options.actualMicros, "actualMicros");
  const actualTokens = optionalNonNegativeSafeInteger(options.actualTokens, "actualTokens");
  const confirmedNotAccepted = normalizeBoolean(
    options.confirmedNotAccepted,
    "confirmedNotAccepted",
  );
  if (confirmedNotAccepted && (actualMicros !== null || actualTokens !== null || usage !== null)) {
    throw new BudgetError(
      BUDGET_ERROR.CONFLICTING_SETTLEMENT,
      "confirmedNotAccepted 不能同时携带实际费用、token 或 usage",
    );
  }
  return { usage, actualMicros, actualTokens, confirmedNotAccepted };
}

function parsePeriodKey(value, field = "periodKey") {
  if (typeof value !== "string" || !PERIOD_KEY_PATTERN.test(value)) {
    throw new TypeError(`${field} 必须是 YYYY-MM-DD`);
  }
  return value;
}

function parseSummaryOptions(options) {
  if (options === undefined) options = {};
  if (!isRecord(options)) throw new TypeError("summary 选项必须是普通对象");
  return {
    periodKey: options.periodKey === undefined || options.periodKey === null
      ? null
      : parsePeriodKey(options.periodKey),
  };
}

function parseRunOptions(options) {
  if (options === undefined) options = {};
  if (!isRecord(options)) throw new TypeError("run 选项必须是普通对象");
  const settlement = options.settlement === undefined ? null : options.settlement;
  if (settlement !== null && typeof settlement !== "function") {
    throw new TypeError("settlement 必须是函数或 null");
  }
  return { settlement };
}

function aggregateRows(rows) {
  const byStatus = { reserved: 0, submitted: 0, settled: 0, uncertain: 0, released: 0 };
  const byBucket = { passive: 0, proactive: 0, background: 0, media: 0, support: 0 };
  let settledMicros = 0;
  let heldMicros = 0;
  let ordinaryUsedMicros = 0;
  let supportUsedMicros = 0;
  let settledTokens = 0;
  let heldTokens = 0;
  let unknownMoney = 0;
  let unknownTokens = 0;
  let requests = 0;
  const currencies = new Set();

  for (const row of rows) {
    if (Object.hasOwn(byStatus, row.status)) byStatus[row.status] += 1;
    if (Object.hasOwn(byBucket, row.bucket)) byBucket[row.bucket] += 1;
    if (row.currency !== null) currencies.add(row.currency);
    if (row.status === "released") continue;
    requests += 1;
    if (row.status === "settled") {
      if (row.actual_micros !== null) {
        settledMicros += row.actual_micros;
        if (row.bucket === "support") supportUsedMicros += row.actual_micros;
        else ordinaryUsedMicros += row.actual_micros;
      } else {
        unknownMoney += 1;
      }
    } else {
      if (row.reserved_micros !== null) {
        heldMicros += row.reserved_micros;
        if (row.bucket === "support") supportUsedMicros += row.reserved_micros;
        else ordinaryUsedMicros += row.reserved_micros;
      } else {
        unknownMoney += 1;
      }
    }
    // token 与费用独立：只要记录了实际 token，无论费用是否已核对都按实际计数；
    // 没有实际 token 时才退回预占，二者都未知才标为未核对。
    if (row.actual_tokens !== null) settledTokens += row.actual_tokens;
    else if (row.reserved_tokens !== null) heldTokens += row.reserved_tokens;
    else unknownTokens += 1;
  }

  return {
    byStatus,
    byBucket,
    currencies,
    requests,
    settledMicros,
    heldMicros,
    ordinaryUsedMicros,
    supportUsedMicros,
    usedMicros: settledMicros + heldMicros,
    settledTokens,
    heldTokens,
    usedTokens: settledTokens + heldTokens,
    unknownMoney,
    unknownTokens,
    moneyVerified: unknownMoney === 0 && currencies.size <= 1,
    tokensVerified: unknownTokens === 0,
  };
}

export class BudgetService {
  #now;
  #getPolicy;
  #periodFormatter;
  #timeZone;

  constructor(storage, options = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("BudgetService 需要 SqliteStorage");
    }
    if (!isRecord(options)) throw new TypeError("BudgetService 选项必须是普通对象");
    const { now = Date.now, timeZone = DEFAULT_TIME_ZONE, getPolicy = () => ({}) } = options;
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    if (typeof getPolicy !== "function") throw new TypeError("getPolicy 必须是函数");
    if (typeof timeZone !== "string" || !timeZone.trim()) {
      throw new TypeError("timeZone 必须是非空 IANA 时区");
    }
    let formatter;
    try {
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    } catch {
      throw new TypeError(`timeZone 无效: ${timeZone}`);
    }
    this.storage = storage;
    this.#now = now;
    this.#getPolicy = getPolicy;
    this.#periodFormatter = formatter;
    this.#timeZone = timeZone;
  }

  get timeZone() {
    return this.#timeZone;
  }

  get db() {
    if (!this.storage.main) throw new Error("SQLite 主库尚未打开");
    return this.storage.main;
  }

  #nowMs() {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("now() 必须返回非负安全整数 UTC 毫秒");
    }
    return value;
  }

  #periodKey(nowMs) {
    const parts = this.#periodFormatter.formatToParts(new Date(nowMs));
    const values = {};
    for (const part of parts) {
      if (part.type !== "literal") values[part.type] = part.value;
    }
    return `${values.year}-${values.month}-${values.day}`;
  }

  #readPolicy() {
    try {
      return normalizePolicy(this.#getPolicy());
    } catch (error) {
      throw new TypeError(`预算策略无效: ${error.message}`);
    }
  }

  #selectRow(db, requestId) {
    return db
      .prepare("SELECT * FROM budget_requests WHERE request_id = ?")
      .get(requestId);
  }

  #toRecord(row) {
    let usage = null;
    if (typeof row.usage_json === "string" && row.usage_json) {
      try {
        usage = normalizeUsage(JSON.parse(row.usage_json));
      } catch {
        usage = null;
      }
    }
    return {
      requestId: row.request_id,
      turnId: row.turn_id,
      actionId: row.action_id,
      routeId: row.route_id,
      bucket: row.bucket,
      periodKey: row.period_key,
      currency: row.currency,
      reservedMicros: row.reserved_micros,
      actualMicros: row.actual_micros,
      reservedTokens: row.reserved_tokens,
      actualTokens: row.actual_tokens,
      status: row.status,
      debugSessionId: row.debug_session_id,
      ignoreCost: row.ignore_cost === 1,
      usage,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      submittedAt: row.submitted_at,
      settledAt: row.settled_at,
      releasedAt: row.released_at,
    };
  }

  #sameReservation(existing, input) {
    if (existing.bucket !== input.bucket) return false;
    const fields = [
      ["turnId", input.turnId],
      ["actionId", input.actionId],
      ["routeId", input.routeId],
      ["debugSessionId", input.debugSessionId],
      ["currency", input.currency],
      ["reservedMicros", input.reservedMicros],
      ["reservedTokens", input.reservedTokens],
    ];
    for (const [field, value] of fields) {
      if (value !== null && existing[field] !== value) return false;
    }
    if (input.ignoreCost && !existing.ignoreCost) return false;
    return true;
  }

  async reserve(input) {
    let parsed;
    try {
      parsed = parseReserveInput(input);
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_ARGUMENT, error.message);
    }
    let nowMs;
    try {
      nowMs = this.#nowMs();
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_CLOCK, error.message);
    }
    let policy;
    try {
      policy = this.#readPolicy();
    } catch (error) {
      return fail(BUDGET_ERROR.POLICY_INVALID, error.message);
    }
    const periodKey = this.#periodKey(nowMs);
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) =>
        this.#reserveTx(db, parsed, policy, periodKey, nowMs),
      ),
    );
  }

  #reserveTx(db, input, policy, periodKey, nowMs) {
    const existingRow = this.#selectRow(db, input.requestId);
    if (existingRow) {
      const existing = this.#toRecord(existingRow);
      if (!this.#sameReservation(existing, input)) {
        return fail(
          BUDGET_ERROR.REQUEST_CONFLICT,
          `requestId ${input.requestId} 已存在且本次参数不同`,
        );
      }
      return ok(existing);
    }

    if (
      input.currency !== null &&
      policy.currency !== null &&
      input.currency !== policy.currency
    ) {
      return fail(
        BUDGET_ERROR.CURRENCY_MISMATCH,
        `请求币种 ${input.currency} 与预算币种 ${policy.currency} 不一致`,
      );
    }
    const effectiveCurrency = input.currency ?? policy.currency;
    if (input.reservedMicros !== null && effectiveCurrency === null) {
      return fail(
        BUDGET_ERROR.CURRENCY_REQUIRED,
        "提供了金额预占但没有可信币种（请求与策略都未给出）",
      );
    }

    const currencies = db
      .prepare(
        "SELECT DISTINCT currency FROM budget_requests WHERE period_key = ? AND currency IS NOT NULL",
      )
      .all(periodKey)
      .map((row) => row.currency);
    if (currencies.length) {
      if (effectiveCurrency === null) {
        return fail(
          BUDGET_ERROR.CURRENCY_REQUIRED,
          `周期 ${periodKey} 已按 ${currencies.join("/")} 记账，本次必须提供币种`,
        );
      }
      if (currencies.some((currency) => currency !== effectiveCurrency)) {
        return fail(
          BUDGET_ERROR.CURRENCY_MISMATCH,
          `周期 ${periodKey} 已按 ${currencies.join("/")} 记账，不能混用 ${effectiveCurrency}`,
        );
      }
    }

    if (!input.ignoreCost) {
      if (policy.dailyLimitMicros !== null && input.reservedMicros === null) {
        return fail(
          BUDGET_ERROR.PRICE_UNKNOWN,
          "已设置每日货币限额，但本次没有可信的价格估计，拒绝按 0 放行",
        );
      }
      if (policy.maxTokensPerDay !== null && input.reservedTokens === null) {
        return fail(
          BUDGET_ERROR.TOKENS_UNKNOWN,
          "已设置每日 token 限额，但本次没有 token 估计，拒绝按 0 放行",
        );
      }
    }

    const usage = aggregateRows(
      db.prepare("SELECT * FROM budget_requests WHERE period_key = ?").all(periodKey),
    );

    if (!input.ignoreCost) {
      if (policy.dailyLimitMicros !== null && usage.unknownMoney > 0) {
        return fail(
          BUDGET_ERROR.PRICE_UNKNOWN,
          `周期 ${periodKey} 存在未核对金额的请求，无法确认货币限额`,
        );
      }
      if (policy.maxTokensPerDay !== null && usage.unknownTokens > 0) {
        return fail(
          BUDGET_ERROR.TOKENS_UNKNOWN,
          `周期 ${periodKey} 存在未核对 token 的请求，无法确认 token 限额`,
        );
      }
      if (
        policy.maxRequestsPerDay !== null &&
        usage.requests + 1 > policy.maxRequestsPerDay
      ) {
        return fail(
          BUDGET_ERROR.REQUEST_LIMIT_EXCEEDED,
          `周期 ${periodKey} 的请求数已达上限 ${policy.maxRequestsPerDay}`,
        );
      }
      if (
        policy.maxTokensPerDay !== null &&
        usage.usedTokens + input.reservedTokens > policy.maxTokensPerDay
      ) {
        return fail(
          BUDGET_ERROR.TOKEN_LIMIT_EXCEEDED,
          `周期 ${periodKey} 的 token 额度不足`,
        );
      }
      if (policy.dailyLimitMicros !== null) {
        const exceedsTotal =
          usage.usedMicros + input.reservedMicros > policy.dailyLimitMicros;
        if (input.bucket === "support") {
          if (exceedsTotal) {
            return fail(
              BUDGET_ERROR.BUDGET_EXCEEDED,
              `周期 ${periodKey} 的可用额度不足（已用/在途 ${usage.usedMicros}，本次 ${input.reservedMicros}，上限 ${policy.dailyLimitMicros} 微货币）`,
            );
          }
        } else {
          // 支持份额是总额内为 support 桶保留的额度，普通桶不能挤占；
          // 同时总量仍受 dailyLimit 约束，避免 support 实际用量变大后超总额。
          const ordinaryLimit = Math.max(
            0,
            policy.dailyLimitMicros - policy.supportReserveMicros,
          );
          if (usage.ordinaryUsedMicros + input.reservedMicros > ordinaryLimit) {
            return fail(
              BUDGET_ERROR.BUDGET_EXCEEDED,
              `周期 ${periodKey} 的普通额度不足（已用/在途 ${usage.ordinaryUsedMicros}，本次 ${input.reservedMicros}，上限 ${ordinaryLimit} 微货币）`,
            );
          }
          if (exceedsTotal) {
            return fail(
              BUDGET_ERROR.BUDGET_EXCEEDED,
              `周期 ${periodKey} 的总额度不足（已用/在途 ${usage.usedMicros}，本次 ${input.reservedMicros}，上限 ${policy.dailyLimitMicros} 微货币）`,
            );
          }
        }
      }
    }

    db.prepare(
      `INSERT INTO budget_requests (
        request_id, turn_id, action_id, route_id, bucket, period_key, currency,
        reserved_micros, actual_micros, reserved_tokens, actual_tokens, status,
        debug_session_id, ignore_cost, usage_json, created_at, updated_at,
        submitted_at, settled_at, released_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      input.requestId,
      input.turnId,
      input.actionId,
      input.routeId,
      input.bucket,
      periodKey,
      effectiveCurrency,
      input.reservedMicros,
      null,
      input.reservedTokens,
      null,
      "reserved",
      input.debugSessionId,
      input.ignoreCost ? 1 : 0,
      null,
      nowMs,
      nowMs,
      null,
      null,
      null,
    );

    return ok(this.#toRecord(this.#selectRow(db, input.requestId)));
  }

  async markSubmitted(requestId) {
    let id;
    try {
      id = requireRequestId(requestId);
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_ARGUMENT, error.message);
    }
    let nowMs;
    try {
      nowMs = this.#nowMs();
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_CLOCK, error.message);
    }
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        const row = this.#selectRow(db, id);
        if (!row) {
          return fail(BUDGET_ERROR.REQUEST_NOT_FOUND, `未找到 requestId ${id}`);
        }
        if (row.status === "reserved") {
          db.prepare(
            "UPDATE budget_requests SET status = 'submitted', submitted_at = ?, updated_at = ? WHERE request_id = ? AND status = 'reserved'",
          ).run(nowMs, nowMs, id);
          return ok(this.#toRecord(this.#selectRow(db, id)));
        }
        if (row.status === "released") {
          return fail(BUDGET_ERROR.REQUEST_RELEASED, `requestId ${id} 已释放，不能提交`);
        }
        return fail(
          BUDGET_ERROR.REQUEST_ALREADY_SUBMITTED,
          `requestId ${id} 已取得提交权（当前 ${row.status}），不能再次提交`,
        );
      }),
    );
  }

  async settle(requestId, options = {}) {
    let id;
    try {
      id = requireRequestId(requestId);
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_ARGUMENT, error.message);
    }
    let parsed;
    try {
      parsed = parseSettlementInput(options);
    } catch (error) {
      const code =
        error instanceof BudgetError ? error.code : BUDGET_ERROR.INVALID_ARGUMENT;
      return fail(code, error.message);
    }
    let nowMs;
    try {
      nowMs = this.#nowMs();
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_CLOCK, error.message);
    }
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        const row = this.#selectRow(db, id);
        if (!row) {
          return fail(BUDGET_ERROR.REQUEST_NOT_FOUND, `未找到 requestId ${id}`);
        }
        if (row.status === "settled" || row.status === "released") {
          return ok(this.#toRecord(row));
        }

        if (parsed.actualMicros !== null && row.currency === null) {
          return fail(
            BUDGET_ERROR.CURRENCY_REQUIRED,
            `requestId ${id} 没有币种，不能记录实际金额；只能记录已知 token`,
          );
        }

        let status = row.status;
        let reservedMicros = row.reserved_micros;
        let actualMicros = row.actual_micros;
        let reservedTokens = row.reserved_tokens;
        let actualTokens = row.actual_tokens;
        let usageJson = row.usage_json;
        let settledAt = row.settled_at;
        let releasedAt = row.released_at;

        if (parsed.usage !== null) usageJson = JSON.stringify(parsed.usage);
        const resolvedTokens =
          parsed.actualTokens !== null ? parsed.actualTokens : tokensFromUsage(parsed.usage);
        if (resolvedTokens !== null) {
          actualTokens = resolvedTokens;
          reservedTokens = null;
        }

        if (parsed.confirmedNotAccepted) {
          status = "released";
          reservedMicros = null;
          actualMicros = null;
          reservedTokens = null;
          actualTokens = null;
          usageJson = null;
          releasedAt = nowMs;
        } else if (parsed.actualMicros !== null) {
          status = "settled";
          reservedMicros = null;
          actualMicros = parsed.actualMicros;
          settledAt = nowMs;
        } else if (
          row.status === "reserved" &&
          parsed.usage === null &&
          resolvedTokens === null
        ) {
          // 还没有取得提交权，也没有任何已用量证据：本地未产生费用，可释放。
          status = "released";
          reservedMicros = null;
          actualMicros = null;
          reservedTokens = null;
          actualTokens = null;
          releasedAt = nowMs;
        } else {
          // 已提交或已有用量证据但费用未知：保留预占，等待可信的实际计费。
          status = "uncertain";
        }

        db.prepare(
          `UPDATE budget_requests
             SET status = ?, reserved_micros = ?, actual_micros = ?,
                 reserved_tokens = ?, actual_tokens = ?, usage_json = ?,
                 updated_at = ?, settled_at = ?, released_at = ?
           WHERE request_id = ?`,
        ).run(
          status,
          reservedMicros,
          actualMicros,
          reservedTokens,
          actualTokens,
          usageJson,
          nowMs,
          settledAt,
          releasedAt,
          id,
        );

        return ok(this.#toRecord(this.#selectRow(db, id)));
      }),
    );
  }

  async get(requestId) {
    let id;
    try {
      id = requireRequestId(requestId);
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_ARGUMENT, error.message);
    }
    const row = this.#selectRow(this.db, id);
    if (!row) return fail(BUDGET_ERROR.REQUEST_NOT_FOUND, `未找到 requestId ${id}`);
    return ok(this.#toRecord(row));
  }

  async summary(options = {}) {
    let parsed;
    try {
      parsed = parseSummaryOptions(options);
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_ARGUMENT, error.message);
    }
    let nowMs;
    try {
      nowMs = this.#nowMs();
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_CLOCK, error.message);
    }
    let policy;
    try {
      policy = this.#readPolicy();
    } catch (error) {
      return fail(BUDGET_ERROR.POLICY_INVALID, error.message);
    }
    const periodKey = parsed.periodKey ?? this.#periodKey(nowMs);
    const rows = this.db
      .prepare("SELECT * FROM budget_requests WHERE period_key = ?")
      .all(periodKey);
    const aggregate = aggregateRows(rows);
    const periodCurrencies = [...aggregate.currencies];
    const currency =
      periodCurrencies.length === 1
        ? periodCurrencies[0]
        : periodCurrencies.length === 0
          ? policy.currency
          : null;
    return ok({
      periodKey,
      timeZone: this.#timeZone,
      currency,
      configuredCurrency: policy.currency,
      dailyLimitMicros: policy.dailyLimitMicros,
      supportReserveMicros: policy.supportReserveMicros,
      maxRequestsPerDay: policy.maxRequestsPerDay,
      maxTokensPerDay: policy.maxTokensPerDay,
      requests: aggregate.requests,
      settledMicros: aggregate.settledMicros,
      heldMicros: aggregate.heldMicros,
      usedMicros: aggregate.usedMicros,
      ordinaryUsedMicros: aggregate.ordinaryUsedMicros,
      supportUsedMicros: aggregate.supportUsedMicros,
      settledTokens: aggregate.settledTokens,
      heldTokens: aggregate.heldTokens,
      usedTokens: aggregate.usedTokens,
      remainingMicros:
        policy.dailyLimitMicros === null
          ? null
          : policy.dailyLimitMicros - aggregate.usedMicros,
      remainingTokens:
        policy.maxTokensPerDay === null
          ? null
          : policy.maxTokensPerDay - aggregate.usedTokens,
      unknownMoneyCount: aggregate.unknownMoney,
      unknownTokenCount: aggregate.unknownTokens,
      moneyVerified: aggregate.moneyVerified,
      tokensVerified: aggregate.tokensVerified,
      byStatus: aggregate.byStatus,
      byBucket: aggregate.byBucket,
      currencies: periodCurrencies,
    });
  }

  async recover() {
    let nowMs;
    try {
      nowMs = this.#nowMs();
    } catch (error) {
      return fail(BUDGET_ERROR.INVALID_CLOCK, error.message);
    }
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        const released = db
          .prepare(
            "UPDATE budget_requests SET status = 'released', released_at = ?, updated_at = ? WHERE status = 'reserved'",
          )
          .run(nowMs, nowMs);
        const markedUncertain = db
          .prepare(
            "UPDATE budget_requests SET status = 'uncertain', updated_at = ? WHERE status = 'submitted'",
          )
          .run(nowMs);
        return ok({
          released: Number(released.changes),
          markedUncertain: Number(markedUncertain.changes),
        });
      }),
    );
  }

  async run(request, call, options = {}) {
    if (typeof call !== "function") throw new TypeError("call 必须是函数");
    const { settlement } = parseRunOptions(options);
    const requestId =
      isRecord(request) && typeof request.requestId === "string"
        ? request.requestId
        : undefined;
    const reserved = await this.reserve(request);
    if (!reserved.ok) {
      throw new BudgetError(reserved.code, reserved.message, {
        requestId: requestId ?? null,
        retryable: reserved.retryable,
      });
    }
    const submitted = await this.markSubmitted(reserved.value.requestId);
    if (!submitted.ok) {
      throw new BudgetError(submitted.code, submitted.message, {
        requestId: reserved.value.requestId,
        retryable: submitted.retryable,
      });
    }

    let result;
    try {
      result = await call();
    } catch (error) {
      const confirmedNotAccepted =
        typeof error?.code === "string" && RELEASE_ON_CALL_ERROR_CODES.has(error.code);
      try {
        await this.settle(reserved.value.requestId, { confirmedNotAccepted });
      } catch {
        // 账本异常不覆盖原始调用异常；记录仍停留在 submitted，由 recover 收口。
      }
      throw error;
    }

    let settlementParams;
    try {
      if (settlement) {
        settlementParams = await settlement(result, submitted.value);
      }
      if (settlementParams === undefined || settlementParams === null) {
        let usage = null;
        try {
          usage = normalizeUsage(result?.usage);
        } catch {
          // 供应商 usage 畸形只表示用量未知，不能让已成功的调用变成失败。
          usage = null;
        }
        settlementParams = { usage, actualTokens: tokensFromUsage(usage) };
      }
      if (!isRecord(settlementParams)) {
        throw new TypeError("settlement 必须返回 settle 参数对象或 null");
      }
    } catch (error) {
      throw new BudgetError(
        BUDGET_ERROR.SETTLEMENT_FAILED,
        `调用已返回但结算参数不可用: ${error.message}`,
        { cause: error, requestId: reserved.value.requestId },
      );
    }

    const settled = await this.settle(reserved.value.requestId, settlementParams);
    if (!settled.ok) {
      throw new BudgetError(settled.code, settled.message, {
        requestId: reserved.value.requestId,
        retryable: settled.retryable,
      });
    }
    return result;
  }
}
