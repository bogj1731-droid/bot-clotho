// 向量检索配置边界（可单独测试，主配置接线由 host 通过 normalizeVectorConfig 调用）。
//
// 边界：默认关闭；只有 enabled===true 且 backend 为 local/remote 才进入 ready。
// 远程端点、允许用途与每百万 token 价格必须显式给出，绝不沿用聊天密钥或授权。

import {
  buildModelKey,
  MAX_DIMENSION,
  parseModelKey,
} from "./model-key.js";

export const VECTOR_BACKENDS = Object.freeze(["off", "local", "remote"]);
export const VECTOR_PURPOSES = Object.freeze(["index", "query"]);
export const DEFAULT_MIN_SIMILARITY = 0.72;
export const DEFAULT_TIMEOUT_MS = 15000;
export const MIN_TIMEOUT_MS = 10;
export const MAX_TIMEOUT_MS = 120000;

export const DEFAULT_VECTOR_LIMITS = Object.freeze({
  maxBatchTexts: 16,
  maxBatchChars: 24000,
  maxQueryChars: 4000,
  maxAllowedEntries: 1000,
  maxQueryCandidates: 200,
  maxBatchesPerRun: 4,
});

const LIMIT_BOUNDS = Object.freeze({
  maxBatchTexts: [1, 256],
  maxBatchChars: [256, 200000],
  maxQueryChars: [1, 32000],
  maxAllowedEntries: [1, 10000],
  maxQueryCandidates: [4, 2000],
  maxBatchesPerRun: [1, 100],
});

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function shell() {
  return {
    status: "off",
    reason: "disabled",
    enabled: false,
    backend: "off",
    provider: null,
    model: null,
    revision: null,
    dimension: null,
    normalization: null,
    modelKey: null,
    minSimilarity: DEFAULT_MIN_SIMILARITY,
    currency: "CNY",
    timeoutMs: DEFAULT_TIMEOUT_MS,
    limits: { ...DEFAULT_VECTOR_LIMITS },
    remote: null,
  };
}

function unavailable(base, reason) {
  return { ...base, status: "unavailable", reason };
}

function parseLimits(raw) {
  const limits = { ...DEFAULT_VECTOR_LIMITS };
  if (raw === undefined || raw === null) return { ok: true, limits };
  if (!isRecord(raw)) return { ok: false, reason: "invalid_limits" };
  for (const [field, [minimum, maximum]] of Object.entries(LIMIT_BOUNDS)) {
    if (raw[field] === undefined) continue;
    const value = raw[field];
    if (
      !Number.isSafeInteger(value) ||
      value < minimum ||
      value > maximum
    ) {
      return { ok: false, reason: `invalid_limit:${field}` };
    }
    limits[field] = value;
  }
  return { ok: true, limits };
}

function normalizeTimeout(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: DEFAULT_TIMEOUT_MS };
  if (
    !Number.isSafeInteger(raw) ||
    raw < MIN_TIMEOUT_MS ||
    raw > MAX_TIMEOUT_MS
  ) {
    return { ok: false, value: null };
  }
  return { ok: true, value: raw };
}

function matchesComponent(rawValue, canonical) {
  if (rawValue === undefined) return true;
  if (typeof rawValue !== "string") return false;
  return rawValue.trim() === canonical;
}

/**
 * 归一化并校验 memory.vector 配置。返回对象始终带 status/reason，调用方不得用
 * 未校验的原始配置直接发请求。
 */
export function normalizeVectorConfig(raw) {
  const base = shell();
  if (raw === undefined || raw === null) {
    base.reason = "disabled";
    return base;
  }
  if (!isRecord(raw)) {
    return unavailable(base, "invalid_config");
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    return unavailable(base, "invalid_config");
  }
  if (raw.enabled !== true) {
    base.reason = "disabled";
    return base;
  }

  if (raw.backend !== undefined && typeof raw.backend !== "string") {
    return unavailable(base, "invalid_backend");
  }
  const backend = raw.backend === undefined ? "off" : raw.backend.trim();
  base.backend = backend;
  if (backend === "off") {
    base.reason = "backend_off";
    return base;
  }
  if (!VECTOR_BACKENDS.includes(backend)) {
    return unavailable(base, "invalid_backend");
  }
  base.enabled = true;

  let explicit = null;
  if (raw.modelKey !== undefined) {
    explicit = parseModelKey(raw.modelKey);
    if (!explicit) return unavailable(base, "invalid_model_key");
  }

  let provider;
  let model;
  let revision;
  let dimension;
  let normalization;
  let modelKey;

  if (explicit) {
    if (!matchesComponent(raw.provider, explicit.provider)) {
      return unavailable(base, "model_key_mismatch");
    }
    if (!matchesComponent(raw.model, explicit.model)) {
      return unavailable(base, "model_key_mismatch");
    }
    if (!matchesComponent(raw.revision, explicit.revision)) {
      return unavailable(base, "model_key_mismatch");
    }
    if (raw.normalization !== undefined) {
      if (!matchesComponent(raw.normalization, explicit.normalization)) {
        return unavailable(base, "model_key_mismatch");
      }
    }
    if (raw.dimension !== undefined && raw.dimension !== explicit.dimension) {
      return unavailable(base, "model_key_mismatch");
    }
    provider = explicit.provider;
    model = explicit.model;
    revision = explicit.revision;
    dimension = explicit.dimension;
    normalization = explicit.normalization;
    modelKey = raw.modelKey;
  } else {
    provider = trimString(raw.provider);
    model = trimString(raw.model);
    revision = trimString(raw.revision);
    normalization =
      raw.normalization === undefined ? "l2" : trimString(raw.normalization);
    const dimensionValue = raw.dimension;
    if (
      !provider ||
      !model ||
      !revision ||
      !normalization ||
      dimensionValue === undefined ||
      dimensionValue === null
    ) {
      return unavailable(base, "incomplete_model_config");
    }
    if (
      !Number.isSafeInteger(dimensionValue) ||
      dimensionValue < 1 ||
      dimensionValue > MAX_DIMENSION
    ) {
      return unavailable(base, "invalid_dimension");
    }
    dimension = dimensionValue;
    try {
      modelKey = buildModelKey({
        provider,
        model,
        revision,
        dimension,
        normalization,
      });
    } catch {
      return unavailable(base, "invalid_model_config");
    }
  }

  const minSimilarity =
    raw.minSimilarity === undefined ? DEFAULT_MIN_SIMILARITY : raw.minSimilarity;
  if (
    typeof minSimilarity !== "number" ||
    !Number.isFinite(minSimilarity) ||
    minSimilarity < 0 ||
    minSimilarity > 1
  ) {
    return unavailable(base, "invalid_min_similarity");
  }

  const currencyRaw = raw.currency ?? raw.remote?.currency ?? "CNY";
  const currency = trimString(currencyRaw).toUpperCase();
  if (!currency || currency.length > 32) {
    return unavailable(base, "invalid_currency");
  }

  const timeoutRaw =
    backend === "remote"
      ? raw.remote?.timeoutMs ?? raw.timeoutMs
      : raw.timeoutMs;
  const timeout = normalizeTimeout(timeoutRaw);
  if (!timeout.ok) return unavailable(base, "invalid_timeout");

  const limits = parseLimits(raw.limits);
  if (!limits.ok) return unavailable(base, limits.reason);

  let remote = null;
  if (backend === "remote") {
    if (!isRecord(raw.remote)) {
      return unavailable(base, "remote_config_missing");
    }
    const endpointRaw = trimString(raw.remote.endpoint);
    if (!endpointRaw) return unavailable(base, "remote_endpoint_missing");
    let parsedUrl;
    try {
      parsedUrl = new URL(endpointRaw);
    } catch {
      return unavailable(base, "remote_endpoint_invalid");
    }
    if (
      parsedUrl.protocol !== "http:" &&
      parsedUrl.protocol !== "https:"
    ) {
      return unavailable(base, "remote_endpoint_invalid");
    }
    if (endpointRaw.length > 2048) {
      return unavailable(base, "remote_endpoint_invalid");
    }

    const purposesRaw = raw.remote.allowedPurposes ?? [];
    if (!Array.isArray(purposesRaw)) {
      return unavailable(base, "remote_purposes_invalid");
    }
    const allowedPurposes = [];
    for (const purpose of purposesRaw) {
      if (typeof purpose !== "string" || !VECTOR_PURPOSES.includes(purpose)) {
        return unavailable(base, "remote_purposes_invalid");
      }
      if (!allowedPurposes.includes(purpose)) allowedPurposes.push(purpose);
    }

    const price = raw.remote.priceMicrosPerMillionTokens;
    if (price === undefined || price === null) {
      return unavailable(base, "remote_price_missing");
    }
    if (!Number.isSafeInteger(price) || price < 0) {
      return unavailable(base, "remote_price_invalid");
    }

    let apiKey = null;
    if (raw.remote.apiKey !== undefined && raw.remote.apiKey !== null) {
      if (
        typeof raw.remote.apiKey !== "string" ||
        raw.remote.apiKey.trim().length === 0 ||
        raw.remote.apiKey.length > 4096
      ) {
        return unavailable(base, "remote_api_key_invalid");
      }
      // 仅供远程 embedding 供应商使用；不得复用聊天密钥，也不得进入日志或导出。
      apiKey = raw.remote.apiKey.trim();
    }

    remote = {
      endpoint: endpointRaw,
      allowedPurposes,
      timeoutMs: timeout.value,
      priceMicrosPerMillionTokens: price,
      apiKey,
    };
  }

  return {
    ...base,
    status: "ready",
    reason: null,
    enabled: true,
    backend,
    provider,
    model,
    revision,
    dimension,
    normalization,
    modelKey,
    minSimilarity,
    currency,
    timeoutMs: timeout.value,
    limits: limits.limits,
    remote,
  };
}

/**
 * 远程模型按用途分别授权；本地模型不把文本送出本机，不需要用途授权字段。
 */
export function isVectorPurposeAllowed(config, purpose) {
  if (!config || config.status !== "ready") return false;
  if (!VECTOR_PURPOSES.includes(purpose)) return false;
  if (config.backend !== "remote") return true;
  return Boolean(config.remote?.allowedPurposes?.includes(purpose));
}
