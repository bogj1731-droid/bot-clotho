// 阶段4 D-HOST：现有 provider 的最小统一门面。
//
// 边界：
// - 只包装原始 transport（ai.chat、web-search、weather），不 reserve/settle；
//   预算仍在 hub/budgeted-calls.js 外层，一次真实调用只记一次。
// - 不改供应商 HTTP 协议、配置、鉴权；旧调用者拿到的仍是原对象/文本。
// - 平台 Cookie 不进入本模块通用参数或日志；这里不读取任何 Cookie。
// - signal/timeoutMs 原样转发给 transport，由 transport 真正中断网络；
//   本模块不做 Promise.race，避免上游提前把未 settle 的调用当成已结束。
import { normalizeUsage } from "../hub/budget.js";

export const HOST_CAPABILITIES = Object.freeze(["chat", "search", "fetch", "weather"]);

// 统一错误分类只用于内部结果/测试观察，不替换原错误对象本身。
const ERROR_CLASS_BY_CODE = Object.freeze({
  CANCELLED: "cancelled",
  TIMEOUT: "timeout",
  NO_API_KEY: "auth",
  NO_FETCH: "unavailable",
  NETWORK_ERROR: "network",
  HTTP_ERROR: "http",
  BAD_RESPONSE: "protocol",
  BAD_TOOL_ARGUMENTS: "protocol",
  INVALID_QUERY: "invalid",
  INVALID_URL: "invalid",
  INVALID_COUNT: "invalid",
  BAD_BASE_URL: "invalid",
  EMPTY_CONTENT: "empty",
  CAPABILITY_UNAVAILABLE: "unavailable",
});

const USAGE_BY_CAPABILITY = Object.freeze({
  search: Object.freeze({ kind: "per_call", tokens: null }),
  fetch: Object.freeze({ kind: "per_call", tokens: null }),
  weather: Object.freeze({ kind: "not_applicable", tokens: null }),
});

function classifyError(error, signal) {
  if (error?.name === "AbortError") {
    return signal?.aborted ? "cancelled" : "timeout";
  }
  const code = typeof error?.code === "string" ? error.code : null;
  if (code && Object.prototype.hasOwnProperty.call(ERROR_CLASS_BY_CODE, code)) {
    if (code === "HTTP_ERROR" && (error.status === 401 || error.status === 403)) {
      return "auth";
    }
    return ERROR_CLASS_BY_CODE[code];
  }
  if (error?.name === "TimeoutError") return "timeout";
  if (error?.name === "TypeError") return "invalid";
  return "upstream";
}

function cancelledError(capability) {
  const error = new Error(`${capability} 请求已取消`);
  error.name = "AbortError";
  error.code = "CANCELLED";
  return error;
}

function unavailableError(capability) {
  const error = new Error(`${capability} 能力不可用`);
  error.code = "CAPABILITY_UNAVAILABLE";
  return error;
}

function usageFor(capability, value) {
  if (capability === "chat") {
    let tokens = null;
    try {
      tokens = normalizeUsage(value?.usage);
    } catch {
      // 供应商 usage 畸形只表示未知；未知不是 0。
      tokens = null;
    }
    return { kind: "tokens", tokens };
  }
  return { ...USAGE_BY_CAPABILITY[capability] };
}

/**
 * 统一四类能力的取消/超时/usage/错误分类；返回值仍是旧 transport 形状。
 *
 * @param {object} options
 * @param {Function|null} [options.chat]     ai.chat(options) -> {content, toolCalls, usage, ...}
 * @param {Function|null} [options.search]   searchServer.search(options)
 * @param {Function|null} [options.fetch]    searchServer.fetch(options)
 * @param {Function|null} [options.weather]  fetchNanjingWeather(options)
 * @param {() => number} [options.now]       毫秒时钟（测试注入）
 */
export function createCapabilityHost({
  chat = null,
  search = null,
  fetch = null,
  weather = null,
  now = () => Date.now(),
} = {}) {
  if (typeof now !== "function") throw new TypeError("now 必须是函数");
  const transports = { chat, search, fetch, weather };
  for (const capability of HOST_CAPABILITIES) {
    const transport = transports[capability];
    if (transport !== null && typeof transport !== "function") {
      throw new TypeError(`${capability} transport 必须是函数或 null`);
    }
  }

  async function invoke(capability, options = {}) {
    if (!HOST_CAPABILITIES.includes(capability)) {
      throw new TypeError(`未知能力 ${capability}`);
    }
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      throw new TypeError("能力参数必须是普通对象");
    }
    const startedAt = now();
    const signal = options.signal ?? null;
    const timeout = Number(options.timeoutMs);
    const forwarded = { ...options };
    if (Number.isFinite(timeout) && timeout > 0) forwarded.timeoutMs = timeout;
    const base = {
      capability,
      ok: false,
      value: null,
      usage: usageFor(capability, null),
      error: null,
      errorClass: null,
      errorCode: null,
      cancelled: false,
      timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : null,
      startedAt,
      durationMs: 0,
    };
    const transport = transports[capability];
    if (typeof transport !== "function") {
      const error = unavailableError(capability);
      return {
        ...base,
        error,
        errorClass: "unavailable",
        errorCode: error.code,
        durationMs: now() - startedAt,
      };
    }
    if (signal?.aborted) {
      const error = cancelledError(capability);
      return {
        ...base,
        error,
        errorClass: "cancelled",
        errorCode: error.code,
        cancelled: true,
        durationMs: now() - startedAt,
      };
    }
    try {
      const value = await transport(forwarded);
      return {
        ...base,
        ok: true,
        value,
        usage: usageFor(capability, value),
        durationMs: now() - startedAt,
      };
    } catch (error) {
      const errorClass = classifyError(error, signal);
      return {
        ...base,
        error,
        errorClass,
        errorCode: typeof error?.code === "string" ? error.code : null,
        cancelled: errorClass === "cancelled",
        durationMs: now() - startedAt,
      };
    }
  }

  function adapter(capability) {
    return async function callCapability(options) {
      const result = await invoke(capability, options);
      if (!result.ok) throw result.error;
      return result.value;
    };
  }

  const host = {
    capabilities: HOST_CAPABILITIES,
    chat: adapter("chat"),
    search: adapter("search"),
    fetch: adapter("fetch"),
    weather: adapter("weather"),
    invoke,
  };
  // createBudgetedWebSearch 需要 {search, fetch} 形状的 client；旧调用者继续用原对象。
  host.webSearch = Object.freeze({ search: host.search, fetch: host.fetch });
  return Object.freeze(host);
}
