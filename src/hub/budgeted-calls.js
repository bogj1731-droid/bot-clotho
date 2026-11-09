import { randomUUID } from "node:crypto";

import { normalizeUsage, tokensFromUsage } from "./budget.js";
import { createRuntimeContext, currentRuntimeContext } from "./runtime-context.js";

/**
 * 真实付费调用的公共预算包装。
 *
 * 约定：
 * - 每次真实 HTTP 调用都有独立 requestId；预占先于网络。
 * - 价格/usage 未知时传 null，绝不把未知当成 0；BudgetService 会把这类
 *   请求记为 unknownMoney/unknownTokens 并保留占额。
 * - debug token 在调用前复检；失效立即失败，不发起网络。
 * - 不保存提示词、消息正文或模型输出，只记录数量上界与计费元数据。
 */

const DEFAULT_MAX_OUTPUT_TOKENS = 1024;
const MIN_OUTPUT_TOKENS = 128;
const MAX_OUTPUT_TOKENS = 8192;
const MICROS_PER_UNIT = 1_000_000;

export class BudgetGuardError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message ?? code, cause === undefined ? undefined : { cause });
    this.name = "BudgetGuardError";
    this.code = code;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function safeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function jsonBytes(value) {
  if (value === undefined || value === null) return 0;
  try {
    const text = JSON.stringify(value);
    return typeof text === "string" ? Buffer.byteLength(text, "utf8") : 0;
  } catch {
    return null;
  }
}

/**
 * 普通输出上限：默认 1024，夹在 [128, 8192]；调用方或 ai 配置里更低的
 * cap 保留（不会因为统一默认值被抬高）。
 */
export function resolveMaxOutputTokens(requested, aiConfig = null, appConfig = null) {
  let cap = appConfig?.generation?.maxOutputTokens;
  cap = safeInteger(cap) ?? DEFAULT_MAX_OUTPUT_TOKENS;
  cap = clamp(cap, MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS);
  for (const candidate of [requested, aiConfig?.maxOutputTokens]) {
    if (safeInteger(candidate) !== null) {
      cap = Math.min(cap, clamp(candidate, MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS));
    }
  }
  return cap;
}

function pickPrice(base, override, field) {
  const fromOverride = nonNegativeNumber(override?.[field]);
  if (fromOverride !== null) return fromOverride;
  return nonNegativeNumber(base?.[field]);
}

/**
 * 聊天价格。prices.models[model] 可按模型覆盖 prices.chat 的字段。
 * 字段单位：微货币 / 百万 token，或微货币 / 张图片。
 */
export function resolveChatPricing(config) {
  const prices = config?.budget?.prices ?? {};
  const base = isRecord(prices.chat) ? prices.chat : {};
  const model = typeof config?.ai?.model === "string" ? config.ai.model : "";
  const models = isRecord(prices.models) ? prices.models : {};
  const override = model && isRecord(models[model]) ? models[model] : {};
  return {
    inputMicrosPerMillionTokens: pickPrice(base, override, "inputMicrosPerMillionTokens"),
    outputMicrosPerMillionTokens: pickPrice(base, override, "outputMicrosPerMillionTokens"),
    imageMicrosPerCall: pickPrice(base, override, "imageMicrosPerCall"),
    imageTokensPerCall: pickPrice(base, override, "imageTokensPerCall"),
  };
}

export function resolveWebSearchPricing(config, kind) {
  const web = config?.budget?.prices?.webSearch;
  const base = isRecord(web) ? web : {};
  if (kind === "search") {
    return { microsPerCall: nonNegativeNumber(base.searchMicrosPerCall) };
  }
  if (kind === "fetch") {
    return { microsPerCall: nonNegativeNumber(base.fetchMicrosPerCall) };
  }
  throw new TypeError(`未知联网价格类型：${kind}`);
}

function countImageParts(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== "object") return 0;
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) total += countImageParts(item, depth + 1);
    return total;
  }
  let total = 0;
  if (value.type === "image_url" || Object.hasOwn(value, "image_url")) total += 1;
  for (const key of Object.keys(value)) {
    if (key === "image_url" || key === "type") continue;
    total += countImageParts(value[key], depth + 1);
  }
  return total;
}

/**
 * 估算一次聊天的保守上界。返回的 reservedMicros/reservedTokens 为 null
 * 表示未知，调用方必须原样传给 BudgetService，不得替换成 0。
 */
export function estimateChatCost({
  messages,
  tools,
  imageUrls,
  maxOutputTokens,
  pricing,
} = {}) {
  const imagesFromArgs = Array.isArray(imageUrls) ? imageUrls.length : 0;
  const imageCount = imagesFromArgs + countImageParts(messages);
  const outputTokens = safeInteger(maxOutputTokens) ?? DEFAULT_MAX_OUTPUT_TOKENS;

  const messageBytes = jsonBytes(messages);
  const toolBytes = jsonBytes(tools);
  const promptTokensUpper =
    messageBytes === null || toolBytes === null
      ? null
      : Math.ceil((messageBytes + toolBytes) / 3) + 1024;

  const inputRate = nonNegativeNumber(pricing?.inputMicrosPerMillionTokens);
  const outputRate = nonNegativeNumber(pricing?.outputMicrosPerMillionTokens);
  const imageCost = nonNegativeNumber(pricing?.imageMicrosPerCall);
  const imageTokens = nonNegativeNumber(pricing?.imageTokensPerCall);

  const imageTokensKnown = imageCount === 0 ? 0 : imageTokens;
  const tokenBase =
    promptTokensUpper === null || imageTokensKnown === null
      ? null
      : promptTokensUpper + imageCount * imageTokensKnown + outputTokens;
  const reservedTokens = tokenBase === null ? null : safeInteger(tokenBase);

  const moneyKnown =
    promptTokensUpper !== null &&
    inputRate !== null &&
    outputRate !== null &&
    (imageCount === 0 || (imageCost !== null && imageTokensKnown !== null));
  let reservedMicros = null;
  if (moneyKnown) {
    const micros =
      Math.ceil(
        (promptTokensUpper * inputRate + outputTokens * outputRate) / MICROS_PER_UNIT,
      ) + imageCount * imageCost;
    reservedMicros = safeInteger(micros);
  }

  return {
    reservedMicros,
    reservedTokens,
    moneyKnown: reservedMicros !== null,
    tokensKnown: reservedTokens !== null,
    promptTokensUpper,
    imageCount,
    maxOutputTokens: outputTokens,
  };
}

function usageTokensPair(usage) {
  const input = safeInteger(usage?.prompt_tokens) ?? safeInteger(usage?.input_tokens);
  const output =
    safeInteger(usage?.completion_tokens) ?? safeInteger(usage?.output_tokens);
  return { input, output };
}

/**
 * 用提供商返回的 usage 与价格计算实际微货币。缺 input/output token、
 * 缺价格或缺币种时返回 null（unknown），不返回 0。
 */
export function computeActualMicros({ usage, pricing, currency, imageCount = 0 } = {}) {
  if (!currency || !isRecord(usage)) return null;
  const { input, output } = usageTokensPair(usage);
  if (input === null || output === null) return null;
  const inputRate = nonNegativeNumber(pricing?.inputMicrosPerMillionTokens);
  const outputRate = nonNegativeNumber(pricing?.outputMicrosPerMillionTokens);
  if (inputRate === null || outputRate === null) return null;
  const imageCost = nonNegativeNumber(pricing?.imageMicrosPerCall);
  if (imageCount > 0 && imageCost === null) return null;
  const total = input * inputRate + output * outputRate;
  if (!Number.isSafeInteger(total)) return null;
  const micros = Math.ceil(total / MICROS_PER_UNIT) + imageCount * (imageCost ?? 0);
  return safeInteger(micros);
}

function callContext() {
  return (
    currentRuntimeContext() ??
    createRuntimeContext({ bucket: "passive", source: "unattributed" })
  );
}

function resolveDebugState(context, debug) {
  const ignoreCost = context.ignoreCost === true;
  if (!context.debugToken) return { debugSessionId: null, ignoreCost };
  if (!debug || typeof debug.isCurrent !== "function") {
    throw new BudgetGuardError(
      "DEBUG_SESSION_INVALID",
      "上下文带有 debug token，但未注入 DebugController",
    );
  }
  if (!debug.isCurrent(context.debugToken)) {
    throw new BudgetGuardError("DEBUG_SESSION_INVALID", "debug 会话已失效，拒绝发起付费调用");
  }
  return {
    debugSessionId: context.debugToken.sessionId,
    ignoreCost:
      ignoreCost || (typeof debug.ignoreCostFor === "function"
        ? debug.ignoreCostFor(context.debugToken.sessionId) === true
        : false),
  };
}

function baseRequest(context, debugState, bucket, currency) {
  return {
    requestId: `req_${randomUUID()}`,
    turnId: context.turnId ?? null,
    actionId: context.actionId ?? null,
    routeId: context.routeId ?? null,
    debugSessionId: debugState.debugSessionId,
    bucket,
    currency,
    ignoreCost: debugState.ignoreCost,
  };
}

function debugAwareConfig(getConfig, context, debug) {
  const config = getConfig() ?? {};
  if (!debug || typeof debug.effectiveConfig !== "function" || !context.route) {
    return config;
  }
  return debug.effectiveConfig(config, context.route);
}

/**
 * 包装一个 chat 函数（默认 src/ai.js 的 aiChat）。保留原 config/返回结构，
 * 只在调用前预占、调用后结算。
 */
export function createBudgetedChat({ chat, budget, getConfig, debug = null } = {}) {
  if (typeof chat !== "function") throw new TypeError("chat 必须是函数");
  if (!budget || typeof budget.run !== "function") {
    throw new TypeError("budget 必须提供 run()");
  }
  if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");

  return async function budgetedChat(options = {}) {
    if (!isRecord(options)) throw new TypeError("chat 选项必须是普通对象");
    const context = callContext();
    const debugState = resolveDebugState(context, debug);
    const config = debugAwareConfig(getConfig, context, debug);
    const currency = config?.budget?.currency ?? null;
    const pricing = resolveChatPricing(config);
    const maxOutputTokens = resolveMaxOutputTokens(
      options.maxTokens,
      options.config,
      config,
    );
    const estimate = estimateChatCost({
      messages: options.messages,
      tools: options.tools,
      imageUrls: options.imageUrls,
      maxOutputTokens,
      pricing,
    });
    const request = {
      ...baseRequest(context, debugState, context.bucket, currency),
      reservedMicros:
        estimate.moneyKnown && currency !== null ? estimate.reservedMicros : null,
      reservedTokens: estimate.reservedTokens,
    };

    const settlement = (result) => {
      let usage = null;
      try {
        usage = normalizeUsage(result?.usage);
      } catch {
        usage = null;
      }
      return {
        usage,
        actualTokens: tokensFromUsage(usage),
        actualMicros: computeActualMicros({
          usage,
          pricing,
          currency,
          imageCount: estimate.imageCount,
        }),
      };
    };

    return budget.run(
      request,
      () => chat({ ...options, maxTokens: maxOutputTokens }),
      { settlement },
    );
  };
}

function webSettlement(price, currency) {
  return () => ({
    usage: null,
    actualTokens: 0,
    actualMicros: price !== null && currency !== null ? price : null,
  });
}

/**
 * 包装 WebSearchClient 的 search/fetch。每次调用独立预占；NO_API_KEY 等
 * 会被 BudgetService 释放（confirmedNotAccepted），其余失败记 uncertain。
 */
export function createBudgetedWebSearch({
  client,
  budget,
  getConfig,
  debug = null,
} = {}) {
  if (!client || typeof client.search !== "function" || typeof client.fetch !== "function") {
    throw new TypeError("client 必须是 WebSearchClient");
  }
  if (!budget || typeof budget.run !== "function") {
    throw new TypeError("budget 必须提供 run()");
  }
  if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");

  async function call(kind, operation) {
    const context = callContext();
    const debugState = resolveDebugState(context, debug);
    const config = debugAwareConfig(getConfig, context, debug);
    const currency = config?.budget?.currency ?? null;
    const price = resolveWebSearchPricing(config, kind).microsPerCall;
    const request = {
      ...baseRequest(context, debugState, context.bucket, currency),
      reservedMicros: price !== null && currency !== null ? price : null,
      reservedTokens: 0,
    };
    return budget.run(request, operation, {
      settlement: webSettlement(price, currency),
    });
  }

  return {
    search(args) {
      return call("search", () => client.search(args));
    },
    fetch(args) {
      return call("fetch", () => client.fetch(args));
    },
  };
}
