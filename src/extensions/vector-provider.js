// 09-Vector：embedding 供应商边界（本地或远程可选能力）。
//
// 约束：
// - 仅消费已经 normalizeVectorConfig 校验后的向量配置；默认关闭。
// - 远程调用必须先经既有 BudgetService 预占/提交/结算，不复用聊天密钥或授权。
// - 不重试；失败、预算不足、取消都返回结构化降级结果，不伪成功。
// - 不返回或记录正文、endpoint、密钥；usage/金额未知时保持 null。

import { randomUUID } from "node:crypto";
import {
  BUDGET_BUCKETS,
  normalizeUsage,
  tokensFromUsage,
} from "../hub/budget.js";
import {
  VECTOR_PURPOSES,
  isVectorPurposeAllowed,
} from "../vector/config.js";
import { l2Normalize } from "../vector/vectors.js";

const MICROS_PER_MILLION = 1_000_000;
const MAX_REQUEST_ID_LENGTH = 512;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function ceilMicros(tokens, priceMicrosPerMillionTokens) {
  const product = tokens * priceMicrosPerMillionTokens;
  if (!Number.isSafeInteger(product)) return null;
  return Math.ceil(product / MICROS_PER_MILLION);
}

function codedError(code, message, extra = {}) {
  const error = new Error(message);
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function abortError() {
  const error = new Error("vector call aborted");
  error.name = "AbortError";
  error.code = "VECTOR_ABORTED";
  error.vectorAbort = true;
  return error;
}

function createDeadline(parentSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const onAbort = () => {
    try {
      controller.abort();
    } catch {
      // ignore
    }
  };
  const hasParent = parentSignal && typeof parentSignal.addEventListener === "function";
  if (hasParent) {
    if (parentSignal.aborted) onAbort();
    else parentSignal.addEventListener("abort", onAbort, { once: true });
  }
  // 不 unref：超时本身就是等待中的工作时，定时器必须保持事件循环存活，
  // 否则仅剩未决 Promise 的调用（例如嵌入式本地传输）会让进程提前退出。
  const timer = setTimeout(() => {
    timedOut = true;
    onAbort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose() {
      clearTimeout(timer);
      if (hasParent) parentSignal.removeEventListener("abort", onAbort);
    },
  };
}

function awaitWithAbort(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      promise.catch(() => {});
      reject(abortError());
      return;
    }
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function safeNormalizeUsage(raw) {
  if (raw === undefined || raw === null) return null;
  try {
    return normalizeUsage(raw);
  } catch {
    return null;
  }
}

/** 默认仅按 UTF-8 字节估算 token，加固定开销；调用方可注入更准确的估算器。 */
export function defaultVectorTokenEstimator(texts) {
  let total = 0;
  for (const text of texts) {
    const bytes = Buffer.byteLength(text, "utf8");
    total += Math.ceil(bytes / 3) + 16;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

function usageTokenCount(usage) {
  if (!usage) return null;
  const known = tokensFromUsage(usage);
  if (known !== null) return known;
  for (const field of ["total_tokens", "input_tokens", "prompt_tokens"]) {
    if (safeInteger(usage[field]) && usage[field] > 0) return usage[field];
  }
  return null;
}

export class VectorProvider {
  #config;
  #localTransport;
  #fetchFn;
  #budget;
  #estimateTokens;
  #newRequestId;
  #bucketByPurpose;

  constructor(options = {}) {
    if (!isRecord(options)) throw new TypeError("options 必须是对象");
    const config = options.config;
    if (!isRecord(config) || typeof config.status !== "string") {
      throw new TypeError("createVectorProvider 需要 normalizeVectorConfig 的结果");
    }
    this.#config = config;
    this.#localTransport = options.localTransport ?? null;
    this.#fetchFn =
      options.fetchFn ??
      (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);
    this.#budget = options.budget ?? null;
    this.#estimateTokens =
      options.estimateTokens ?? defaultVectorTokenEstimator;
    if (typeof this.#estimateTokens !== "function") {
      throw new TypeError("estimateTokens 必须是函数");
    }
    this.#newRequestId =
      options.newRequestId ?? (() => `vec_${randomUUID()}`);
    if (typeof this.#newRequestId !== "function") {
      throw new TypeError("newRequestId 必须是函数");
    }
    const bucketByPurpose = options.bucketByPurpose ?? {
      index: "background",
      query: "passive",
    };
    if (!isRecord(bucketByPurpose)) throw new TypeError("bucketByPurpose 必须是对象");
    for (const purpose of VECTOR_PURPOSES) {
      if (!BUDGET_BUCKETS.includes(bucketByPurpose[purpose])) {
        throw new TypeError(`bucketByPurpose.${purpose} 不合法`);
      }
    }
    this.#bucketByPurpose = { ...bucketByPurpose };
  }

  /** 管理端可读的安全状态；绝不包含 endpoint 或密钥。 */
  describe() {
    const config = this.#config;
    return {
      capability: "embed",
      status: config.status,
      reason: config.reason ?? null,
      backend: config.backend ?? null,
      modelKey: config.modelKey ?? null,
      provider: config.provider ?? null,
      model: config.model ?? null,
      revision: config.revision ?? null,
      dimension: config.dimension ?? null,
      normalization: config.normalization ?? null,
      minSimilarity: config.minSimilarity ?? null,
      currency: config.currency ?? null,
      timeoutMs: config.timeoutMs ?? null,
      limits: config.limits ? { ...config.limits } : null,
      purposes:
        config.status === "ready"
          ? VECTOR_PURPOSES.filter((purpose) =>
              isVectorPurposeAllowed(config, purpose),
            )
          : [],
      credentialsConfigured:
        config.status === "ready" && config.backend === "remote"
          ? Boolean(config.remote?.apiKey)
          : false,
    };
  }

  /**
   * 粗估待发送文本的 token 与费用；只用于重建前显示和预算预占。
   * 不发送请求；无法计算时返回 known:false（null 不是 0）。
   */
  estimate(input) {
    try {
      const config = this.#config;
      if (config.status !== "ready") {
        return { known: false, reason: config.reason ?? "unavailable" };
      }
      if (!isRecord(input)) return { known: false, reason: "invalid_input" };
      if (
        !VECTOR_PURPOSES.includes(input.purpose) ||
        !isVectorPurposeAllowed(config, input.purpose)
      ) {
        return { known: false, reason: "purpose_not_allowed" };
      }
      if (
        !Array.isArray(input.texts) ||
        input.texts.length === 0 ||
        input.texts.some(
          (text) => typeof text !== "string" || text.trim().length === 0,
        )
      ) {
        return { known: false, reason: "invalid_texts" };
      }
      const tokens = this.#estimateTokens(input.texts, this.#config);
      if (!safeInteger(tokens) || tokens < 1) {
        return { known: false, reason: "tokens_estimate_invalid" };
      }
      if (config.backend === "remote") {
        const micros = ceilMicros(
          tokens,
          config.remote.priceMicrosPerMillionTokens,
        );
        if (micros === null) return { known: false, reason: "cost_overflow" };
        return { known: true, tokens, micros, currency: config.currency };
      }
      return { known: true, tokens, micros: 0, currency: null };
    } catch {
      return { known: false, reason: "estimate_failed" };
    }
  }

  async embed(input = {}) {
    const config = this.#config;
    const base = {
      ok: false,
      status: "unavailable",
      reason: null,
      vectors: null,
      dimension: config.dimension ?? null,
      modelKey: config.modelKey ?? null,
      modelRevision: config.revision ?? null,
      usage: null,
      usageTokens: null,
      budgetStatus: null,
      actualMicros: null,
      actualTokens: null,
      currency: config.currency ?? null,
      requestId: null,
      requestState: "not_sent",
      cancelled: false,
      errorClass: null,
      errorCode: null,
    };
    try {
      if (config.status === "off") {
        return { ...base, status: "off", reason: config.reason ?? "disabled" };
      }
      if (config.status !== "ready") {
        return { ...base, status: "unavailable", reason: config.reason ?? "unavailable" };
      }
      if (config.normalization !== "l2") {
        return { ...base, status: "unavailable", reason: "normalization_unsupported" };
      }
      if (!isRecord(input)) {
        return { ...base, status: "unavailable", reason: "invalid_input", errorClass: "invalid" };
      }
      const validated = this.#validateEmbedInput(input);
      if (!validated.ok) {
        return {
          ...base,
          status: validated.status,
          reason: validated.reason,
          cancelled: validated.status === "cancelled",
          errorClass: validated.status === "cancelled" ? "cancelled" : "invalid",
        };
      }
      const { purpose, texts } = validated;

      let requestId = input.requestId;
      if (requestId === undefined || requestId === null) {
        requestId = this.#newRequestId();
      }
      if (
        typeof requestId !== "string" ||
        !requestId.trim() ||
        requestId.trim().length > MAX_REQUEST_ID_LENGTH
      ) {
        return { ...base, status: "unavailable", reason: "invalid_request_id", errorClass: "invalid" };
      }
      requestId = requestId.trim();

      if (config.backend === "local") {
        return await this.#embedLocal({ ...validated, requestId, signal: input.signal });
      }
      return await this.#embedRemote({
        ...validated,
        requestId,
        signal: input.signal,
      });
    } catch {
      return {
        ...base,
        status: "failed",
        reason: "provider_internal_error",
        requestState: "unknown",
        errorClass: "internal",
      };
    }
  }

  #validateEmbedInput(input) {
    const config = this.#config;
    const purpose = input.purpose;
    if (!VECTOR_PURPOSES.includes(purpose)) {
      return { ok: false, status: "unavailable", reason: "invalid_purpose" };
    }
    if (!isVectorPurposeAllowed(config, purpose)) {
      return { ok: false, status: "unavailable", reason: "purpose_not_allowed" };
    }
    if (typeof input.modelKey !== "string" || input.modelKey !== config.modelKey) {
      return { ok: false, status: "unavailable", reason: "model_key_mismatch" };
    }
    const texts = input.texts;
    if (
      !Array.isArray(texts) ||
      texts.length === 0 ||
      texts.some((text) => typeof text !== "string" || text.trim().length === 0)
    ) {
      return { ok: false, status: "unavailable", reason: "invalid_texts" };
    }
    if (purpose === "query" && texts.length !== 1) {
      return { ok: false, status: "unavailable", reason: "query_single_text_required" };
    }
    if (texts.length > config.limits.maxBatchTexts) {
      return { ok: false, status: "unavailable", reason: "too_many_texts" };
    }
    let totalChars = 0;
    for (const text of texts) {
      totalChars += text.length;
      if (!Number.isSafeInteger(totalChars)) {
        return { ok: false, status: "unavailable", reason: "batch_too_large" };
      }
    }
    if (purpose === "query" && totalChars > config.limits.maxQueryChars) {
      return { ok: false, status: "unavailable", reason: "query_too_long" };
    }
    if (totalChars > config.limits.maxBatchChars) {
      return { ok: false, status: "unavailable", reason: "batch_too_large" };
    }
    if (input.signal?.aborted === true) {
      return { ok: false, status: "cancelled", reason: "cancelled" };
    }
    return { ok: true, purpose, texts: [...texts], totalChars };
  }

  async #embedLocal({ purpose, texts, requestId, signal }) {
    const config = this.#config;
    const base = {
      ok: false,
      status: "unavailable",
      reason: null,
      vectors: null,
      dimension: config.dimension,
      modelKey: config.modelKey,
      modelRevision: config.revision,
      usage: null,
      usageTokens: null,
      budgetStatus: null,
      actualMicros: null,
      actualTokens: null,
      currency: config.currency,
      requestId,
      requestState: "not_sent",
      cancelled: false,
      errorClass: null,
      errorCode: null,
    };
    if (typeof this.#localTransport !== "function") {
      return { ...base, reason: "local_transport_unavailable" };
    }
    const deadline = createDeadline(signal, config.timeoutMs);
    let payload;
    try {
      const call = Promise.resolve().then(() =>
        this.#localTransport({
          purpose,
          modelKey: config.modelKey,
          model: config.model,
          revision: config.revision,
          dimension: config.dimension,
          normalization: config.normalization,
          texts,
          requestId,
          timeoutMs: config.timeoutMs,
          signal: deadline.signal,
        }),
      );
      payload = await awaitWithAbort(call, deadline.signal);
    } catch (error) {
      const aborted = this.#classifyAbort(error, deadline, signal);
      if (aborted) {
        return {
          ...base,
          status: aborted.cancelled ? "cancelled" : "failed",
          reason: aborted.reason,
          cancelled: aborted.cancelled,
          errorClass: aborted.errorClass,
          requestState: "local",
        };
      }
      return {
        ...base,
        status: "failed",
        reason: "transport_failed",
        errorClass: "transport",
        requestState: "local",
      };
    } finally {
      deadline.dispose();
    }
    const parsed = this.#parsePayload(payload, texts.length);
    if (!parsed.ok) {
      return {
        ...base,
        status: "failed",
        reason: parsed.reason,
        usage: parsed.usage ?? null,
        usageTokens: usageTokenCount(parsed.usage ?? null),
        errorClass: "protocol",
        requestState: "local",
      };
    }
    return {
      ...base,
      ok: true,
      status: "ok",
      vectors: parsed.vectors,
      usage: parsed.usage,
      usageTokens: usageTokenCount(parsed.usage),
      modelRevision: parsed.modelRevision,
      requestState: "local",
    };
  }

  async #embedRemote({ purpose, texts, requestId, signal }) {
    const config = this.#config;
    const base = {
      ok: false,
      status: "unavailable",
      reason: null,
      vectors: null,
      dimension: config.dimension,
      modelKey: config.modelKey,
      modelRevision: config.revision,
      usage: null,
      usageTokens: null,
      budgetStatus: null,
      actualMicros: null,
      actualTokens: null,
      currency: config.currency,
      requestId,
      requestState: "not_sent",
      cancelled: false,
      errorClass: null,
      errorCode: null,
    };
    const fetchFn = this.#fetchFn;
    if (typeof fetchFn !== "function") {
      return { ...base, reason: "fetch_unavailable" };
    }
    if (!this.#budget || typeof this.#budget.run !== "function") {
      return { ...base, reason: "budget_unavailable" };
    }
    const price = config.remote.priceMicrosPerMillionTokens;
    const estimatedTokens = this.#estimateTokens(texts, config);
    if (!safeInteger(estimatedTokens) || estimatedTokens < 1) {
      return { ...base, reason: "tokens_estimate_invalid" };
    }
    const reservedMicros = ceilMicros(estimatedTokens, price);
    if (reservedMicros === null) {
      return { ...base, reason: "cost_overflow" };
    }

    const body = JSON.stringify({
      model: config.model,
      input: texts,
      encoding_format: "float",
    });
    const headers = { "content-type": "application/json" };
    if (config.remote.apiKey) headers.authorization = `Bearer ${config.remote.apiKey}`;

    let callStarted = false;
    let outcome = null;
    let thrown = null;
    const request = {
      requestId,
      bucket: this.#bucketByPurpose[purpose],
      currency: config.currency,
      reservedMicros,
      reservedTokens: estimatedTokens,
    };
    try {
      outcome = await this.#budget.run(
        request,
        async () => {
          callStarted = true;
          return await this.#remoteCall({
            purpose,
            texts,
            requestId,
            signal,
            fetchFn,
            body,
            headers,
          });
        },
        {
          settlement: (result) => {
            const usage = safeNormalizeUsage(result?.usage);
            const tokens = usageTokenCount(usage);
            let actualMicros = null;
            if (price === 0) {
              // 零价格下费用恒为 0，即使供应商没有返回 usage 也可确定结算金额。
              actualMicros = 0;
            } else if (tokens !== null) {
              actualMicros = ceilMicros(tokens, price);
            }
            return {
              usage,
              actualTokens: tokens,
              actualMicros,
            };
          },
        },
      );
    } catch (error) {
      thrown = error;
    }
    const record = await this.#safeBudgetGet(requestId);
    const budgetStatus = record?.status ?? null;
    const requestState = this.#requestStateFromBudget(record, callStarted);
    const errorCode =
      typeof thrown?.code === "string" ? thrown.code.slice(0, 80) : null;

    if (thrown) {
      if (!callStarted) {
        const limitReasons = {
          BUDGET_EXCEEDED: "budget_exhausted",
          TOKEN_LIMIT_EXCEEDED: "budget_token_limit",
          REQUEST_LIMIT_EXCEEDED: "budget_request_limit",
        };
        const deferredReason = limitReasons[thrown.code];
        if (deferredReason) {
          return {
            ...base,
            status: "deferred",
            reason: deferredReason,
            budgetStatus,
            requestState,
            errorClass: "budget",
            errorCode,
          };
        }
        return {
          ...base,
          status: "unavailable",
          reason: "budget_rejected",
          budgetStatus,
          requestState,
          errorClass: "budget",
          errorCode,
        };
      }
      if (errorCode === "SETTLEMENT_FAILED") {
        return {
          ...base,
          status: "failed",
          reason: "settlement_failed",
          budgetStatus,
          requestState,
          errorClass: "budget",
          errorCode,
        };
      }
      const aborted = this.#classifyAbort(thrown, null, signal);
      if (aborted) {
        return {
          ...base,
          status: aborted.cancelled ? "cancelled" : "failed",
          reason: aborted.reason,
          cancelled: aborted.cancelled,
          budgetStatus,
          requestState,
          errorClass: aborted.errorClass,
          errorCode,
        };
      }
      if (thrown?.vectorHttpStatus !== undefined) {
        return {
          ...base,
          status: "failed",
          reason: "http_error",
          budgetStatus,
          requestState,
          errorClass: "http",
          errorCode: thrown.vectorHttpStatus ? errorCode : "HTTP_ERROR",
        };
      }
      return {
        ...base,
        status: "failed",
        reason:
          thrown?.vectorCode === "VECTOR_PROTOCOL"
            ? "provider_protocol_error"
            : "network_error",
        budgetStatus,
        requestState,
        errorClass: thrown?.vectorCode === "VECTOR_PROTOCOL" ? "protocol" : "network",
        errorCode,
      };
    }

    const parsed = outcome;
    const safeVectorOutcome =
      parsed && typeof parsed === "object" ? parsed : { ok: false, reason: "invalid_response" };
    const usage = safeNormalizeUsage(safeVectorOutcome.usage);
    const usageTokens = usageTokenCount(usage);
    if (!safeVectorOutcome.ok) {
      return {
        ...base,
        status: "failed",
        reason:
          typeof safeVectorOutcome.reason === "string"
            ? safeVectorOutcome.reason
            : "invalid_response",
        usage,
        usageTokens,
        budgetStatus,
        requestState,
        errorClass:
          typeof safeVectorOutcome.errorClass === "string"
            ? safeVectorOutcome.errorClass
            : "protocol",
      };
    }
    return {
      ...base,
      ok: true,
      status: "ok",
      vectors: safeVectorOutcome.vectors,
      usage,
      usageTokens,
      modelRevision: safeVectorOutcome.modelRevision ?? config.revision,
      budgetStatus,
      requestState,
      actualMicros: record?.actualMicros ?? null,
      actualTokens: record?.actualTokens ?? null,
    };
  }

  async #remoteCall({
    purpose,
    texts,
    requestId,
    signal,
    fetchFn,
    body,
    headers,
  }) {
    const config = this.#config;
    const deadline = createDeadline(signal, config.timeoutMs);
    const mapAbort = (error) => {
      if (!deadline.signal.aborted) return null;
      if (signal?.aborted) {
        return codedError("VECTOR_CANCELLED", "vector call cancelled");
      }
      if (deadline.timedOut()) {
        return codedError("VECTOR_TIMEOUT", "vector call timed out");
      }
      return error;
    };
    try {
      let response;
      try {
        const call = Promise.resolve().then(() =>
          fetchFn(config.remote.endpoint, {
            method: "POST",
            headers,
            body,
            signal: deadline.signal,
          }),
        );
        response = await awaitWithAbort(call, deadline.signal);
      } catch (error) {
        throw mapAbort(error) ?? error;
      }
      if (!response || typeof response !== "object") {
        throw codedError("VECTOR_PROTOCOL", "embedding response missing", {
          vectorCode: "VECTOR_PROTOCOL",
        });
      }
      const status = Number(response.status);
      const ok =
        response.ok === true ||
        (response.ok === undefined &&
          Number.isFinite(status) &&
          status >= 200 &&
          status < 300);
      if (!ok) {
        throw codedError(
          "VECTOR_HTTP",
          `embedding HTTP ${Number.isFinite(status) ? status : "unknown"}`,
          {
            vectorHttpStatus: Number.isFinite(status) ? status : 0,
          },
        );
      }
      let payload;
      try {
        if (typeof response.json !== "function") {
          throw new Error("response.json missing");
        }
        payload = await awaitWithAbort(
          Promise.resolve().then(() => response.json()),
          deadline.signal,
        );
      } catch (error) {
        const aborted = mapAbort(error);
        if (aborted) throw aborted;
        return {
          ok: false,
          reason: "invalid_json",
          usage: null,
          errorClass: "protocol",
        };
      }
      return this.#parsePayload(payload, texts.length);
    } finally {
      deadline.dispose();
    }
  }

  #parsePayload(payload, count) {
    const config = this.#config;
    if (!isRecord(payload)) {
      return { ok: false, reason: "invalid_response", usage: null, errorClass: "protocol" };
    }
    let usage = null;
    try {
      usage = safeNormalizeUsage(payload.usage);
    } catch {
      usage = null;
    }
    const fail = (reason) => ({ ok: false, reason, usage, errorClass: "protocol" });
    if (
      payload.model !== undefined &&
      payload.model !== null &&
      (typeof payload.model !== "string" || payload.model.trim() !== config.model)
    ) {
      return fail("model_mismatch");
    }
    if (
      payload.revision !== undefined &&
      payload.revision !== null &&
      String(payload.revision).trim() !== config.revision
    ) {
      return fail("revision_mismatch");
    }
    if (
      payload.dimension !== undefined &&
      payload.dimension !== null &&
      payload.dimension !== config.dimension
    ) {
      return fail("dimension_mismatch");
    }
    if (
      payload.modelKey !== undefined &&
      payload.modelKey !== null &&
      payload.modelKey !== config.modelKey
    ) {
      return fail("model_key_mismatch");
    }

    let entries;
    if (Array.isArray(payload.data)) {
      entries = payload.data.map((item, position) => {
        if (!isRecord(item)) return null;
        return {
          embedding: item.embedding,
          index: item.index === undefined ? position : item.index,
        };
      });
    } else if (Array.isArray(payload.embeddings)) {
      entries = payload.embeddings.map((embedding, position) => ({
        embedding,
        index: position,
      }));
    } else {
      return fail("invalid_response");
    }
    if (entries.length !== count || entries.some((entry) => entry === null)) {
      return fail("invalid_vector_count");
    }
    const vectors = new Array(count);
    const seen = new Set();
    for (const entry of entries) {
      const index = entry.index;
      if (
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= count ||
        seen.has(index)
      ) {
        return fail("invalid_vector_index");
      }
      seen.add(index);
      let normalized;
      try {
        if (!Array.isArray(entry.embedding)) throw new Error("not an array");
        normalized = l2Normalize(entry.embedding);
      } catch {
        return fail("invalid_vector");
      }
      if (normalized.length !== config.dimension) {
        return fail("invalid_dimension");
      }
      vectors[index] = normalized;
    }
    return {
      ok: true,
      vectors,
      usage,
      modelRevision:
        payload.revision !== undefined && payload.revision !== null
          ? String(payload.revision).trim()
          : config.revision,
    };
  }

  #classifyAbort(error, deadline, parentSignal) {
    if (typeof error?.vectorCode === "string" && error.vectorCode === "VECTOR_CANCELLED") {
      return { cancelled: true, reason: "cancelled", errorClass: "cancelled" };
    }
    if (typeof error?.vectorCode === "string" && error.vectorCode === "VECTOR_TIMEOUT") {
      return { cancelled: false, reason: "timeout", errorClass: "timeout" };
    }
    const parentAborted = Boolean(parentSignal?.aborted);
    if (parentAborted) {
      return { cancelled: true, reason: "cancelled", errorClass: "cancelled" };
    }
    if (deadline?.timedOut?.() === true || error?.name === "TimeoutError") {
      return { cancelled: false, reason: "timeout", errorClass: "timeout" };
    }
    if (error?.vectorAbort === true) {
      return { cancelled: true, reason: "cancelled", errorClass: "cancelled" };
    }
    return null;
  }

  async #safeBudgetGet(requestId) {
    try {
      const result = await this.#budget.get(requestId);
      return result?.ok ? result.value : null;
    } catch {
      return null;
    }
  }

  #requestStateFromBudget(record, callStarted) {
    if (!callStarted) return "not_sent";
    if (!record) return "unknown";
    if (record.status === "released") return "released";
    if (record.status === "settled") return "settled";
    return "unknown";
  }
}

export function createVectorProvider(options) {
  return new VectorProvider(options);
}
