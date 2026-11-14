/**
 * OpenAI 兼容的图片生成 / 语音合成 provider。
 *
 * - 只在显式配置、默认关闭的开关下被调用；不读取聊天 provider 的 key。
 * - 只支持 `images/generations`（b64_json）与 `audio/speech`（wav/二进制）。
 * - 不接受返回里的远程 URL（避免把任意 URL 变成下载器）；不记录 key、prompt
 *   正文或二进制。
 * - 429/5xx/网络/超时报 retryable，但调用方必须按“未知”处理，不能自动重发。
 */
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;

export class MediaGenerationProviderError extends Error {
  constructor(code, message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = "MediaGenerationProviderError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function baseUrlOf(value) {
  const text = String(value ?? "").trim().replace(/\/+$/u, "");
  if (!text) {
    throw new MediaGenerationProviderError("not_configured", "生成媒体 provider 未配置 baseUrl");
  }
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw new MediaGenerationProviderError("not_configured", "生成媒体 provider baseUrl 无效");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new MediaGenerationProviderError("not_configured", "生成媒体 provider baseUrl 必须是 http(s)");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new MediaGenerationProviderError(
      "not_configured",
      "生成媒体 provider baseUrl 不能带凭据、查询串或片段",
    );
  }
  return text;
}

function apiKeyOf(value) {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new MediaGenerationProviderError("not_configured", "生成媒体 provider 未配置 apiKey");
  }
  return text;
}

function timeoutOf(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(120000, Math.max(1000, Math.floor(ms)));
}

async function readLimitedBytes(response, maxBytes, timeoutMs) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MediaGenerationProviderError("response_too_large", "provider 响应超过本地大小上限");
  }
  if (typeof response.arrayBuffer !== "function") {
    throw new MediaGenerationProviderError("invalid_response", "provider 响应不是二进制");
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > maxBytes) {
    throw new MediaGenerationProviderError("response_too_large", "provider 响应超过本地大小上限");
  }
  return new Uint8Array(buffer);
}

async function readLimitedText(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new MediaGenerationProviderError("response_too_large", "provider 响应超过本地大小上限");
  }
  if (typeof response.text !== "function") {
    throw new MediaGenerationProviderError("invalid_response", "provider 响应不是文本");
  }
  const text = await response.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new MediaGenerationProviderError("response_too_large", "provider 响应超过本地大小上限");
  }
  return text;
}

function statusError(status) {
  const retryable = status === 408 || status === 429 || status >= 500;
  return new MediaGenerationProviderError("http_error", `provider 返回 HTTP ${status}`, {
    status,
    retryable,
  });
}

function abortError(controller, timedOut) {
  if (timedOut) {
    return new MediaGenerationProviderError("timeout", "provider 请求超时", { retryable: true });
  }
  return new MediaGenerationProviderError("cancelled", "provider 请求已取消");
}

async function requestWithTimeout(fetchImpl, url, init, { timeoutMs, signal }) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutOf(timeoutMs));
  const onAbort = () => controller.abort();
  if (signal?.aborted) {
    clearTimeout(timer);
    throw abortError(controller, false);
  }
  signal?.addEventListener?.("abort", onAbort, { once: true });
  try {
    return await fetchImpl(url, { ...init, signal: controller.signal });
  } catch (error) {
    if (error?.name === "AbortError") throw abortError(controller, timedOut);
    if (error instanceof MediaGenerationProviderError) throw error;
    throw new MediaGenerationProviderError("network_error", "provider 网络请求失败", {
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

function providerRequestIdOf(response) {
  const value =
    response.headers?.get?.("x-request-id") ??
    response.headers?.get?.("request-id") ??
    null;
  return value ? String(value).slice(0, 200) : null;
}

function parseImageResponse(text) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new MediaGenerationProviderError("invalid_response", "provider 图片响应不是合法 JSON");
  }
  const item = Array.isArray(payload?.data) ? payload.data[0] : null;
  const b64 = typeof item?.b64_json === "string" ? item.b64_json : "";
  if (!b64) {
    throw new MediaGenerationProviderError(
      "invalid_response",
      "provider 图片响应缺少 b64_json（不下载远程 URL）",
    );
  }
  let bytes;
  try {
    bytes = Buffer.from(b64, "base64");
  } catch {
    throw new MediaGenerationProviderError("invalid_response", "provider 图片 base64 无效");
  }
  if (!bytes.length) {
    throw new MediaGenerationProviderError("invalid_response", "provider 图片为空");
  }
  return {
    bytes,
    mime: "image/png",
    usage: payload?.usage ?? null,
  };
}

export function createMediaGenerationProvider({
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("createMediaGenerationProvider 需要 fetchImpl");
  }
  return {
    async generateImage({ baseUrl, apiKey, model, prompt, size, timeoutMs: callTimeout, signal }) {
      const url = `${baseUrlOf(baseUrl)}/images/generations`;
      const response = await requestWithTimeout(
        fetchImpl,
        url,
        {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${apiKeyOf(apiKey)}`,
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            model: String(model ?? "").trim(),
            prompt: String(prompt ?? "").trim(),
            size: String(size ?? "1024x1024"),
            response_format: "b64_json",
            n: 1,
          }),
        },
        { timeoutMs: callTimeout ?? timeoutMs, signal },
      );
      if (!response?.ok) throw statusError(Number(response?.status) || 0);
      const text = await readLimitedText(response, MAX_JSON_BYTES);
      const parsed = parseImageResponse(text);
      return {
        ...parsed,
        providerRequestId: providerRequestIdOf(response),
      };
    },

    async synthesizeSpeech({
      baseUrl,
      apiKey,
      model,
      input,
      voice,
      format = "wav",
      timeoutMs: callTimeout,
      signal,
    }) {
      const url = `${baseUrlOf(baseUrl)}/audio/speech`;
      const response = await requestWithTimeout(
        fetchImpl,
        url,
        {
          method: "POST",
          redirect: "error",
          headers: {
            authorization: `Bearer ${apiKeyOf(apiKey)}`,
            "content-type": "application/json",
            accept: "audio/wav, application/octet-stream",
          },
          body: JSON.stringify({
            model: String(model ?? "").trim(),
            input: String(input ?? ""),
            voice: String(voice ?? "alloy"),
            response_format: String(format ?? "wav"),
          }),
        },
        { timeoutMs: callTimeout ?? timeoutMs, signal },
      );
      if (!response?.ok) throw statusError(Number(response?.status) || 0);
      const bytes = await readLimitedBytes(response, MAX_MEDIA_BYTES, callTimeout ?? timeoutMs);
      if (bytes.length < 12 || bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46) {
        throw new MediaGenerationProviderError(
          "invalid_response",
          "provider 语音响应不是 RIFF/WAV（不支持解码器）",
        );
      }
      const contentType = String(response.headers?.get?.("content-type") ?? "").toLowerCase();
      const mime = contentType.startsWith("audio/x-wav")
        ? "audio/x-wav"
        : "audio/wav";
      return {
        bytes,
        mime,
        usage: null,
        providerRequestId: providerRequestIdOf(response),
      };
    },
  };
}
