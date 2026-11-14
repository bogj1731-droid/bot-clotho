/**
 * OpenAI 兼容的输入媒体 provider 适配。
 *
 * - ASR 走 `POST {baseUrl}/audio/transcriptions` 的 multipart。
 * - 视觉提取走 `POST {baseUrl}/chat/completions` 的 image_url（OCR 只是
 *   提示词任务，不宣称专用 OCR 保真）。
 * - 这里只做协议与有界响应解析；预算、授权、临时 hydrate、超时槽位由
 *   service/Engine 外层负责。错误只暴露分类与 HTTP 状态，不带响应正文、
 *   URL、key 或图片字节。
 */
const MAX_RESPONSE_BYTES = 512 * 1024;

function endpoint(baseUrl, suffix) {
  return `${String(baseUrl).replace(/\/+$/u, "")}${suffix}`;
}

function authHeaders(apiKey) {
  return { authorization: `Bearer ${apiKey}` };
}

function errorResult(code, { status = null, retryable = false } = {}) {
  return { ok: false, code, status, retryable };
}

async function readBoundedText(response, signal) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    return { ok: false, reason: "too_large" };
  }
  const abortError = () => {
    const error = new Error("输入媒体响应读取已取消");
    error.name = "AbortError";
    return error;
  };
  const hasReader = response?.body && typeof response.body.getReader === "function";
  if (!hasReader) {
    try {
      const text = await response.text();
      if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
        return { ok: false, reason: "too_large" };
      }
      return { ok: true, text };
    } catch {
      return { ok: false, reason: "read_error" };
    }
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let text = "";
  let total = 0;
  let aborted = signal?.aborted === true;
  const onAbort = () => {
    aborted = true;
    reader.cancel().catch(() => {});
  };
  if (aborted) {
    await reader.cancel().catch(() => {});
    reader.releaseLock?.();
    throw abortError();
  }
  signal?.addEventListener?.("abort", onAbort, { once: true });
  try {
    while (true) {
      if (aborted) throw abortError();
      const { done, value } = await reader.read();
      if (aborted) throw abortError();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        return { ok: false, reason: "read_error" };
      }
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    if (aborted) throw abortError();
    return { ok: true, text };
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    reader.releaseLock?.();
  }
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const output = {};
  for (const key of [
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "prompt_tokens",
    "completion_tokens",
    "seconds",
  ]) {
    const item = value[key];
    if (typeof item === "number" && Number.isFinite(item) && item >= 0) {
      output[key] = item;
    }
  }
  return Object.keys(output).length ? output : null;
}

function contentText(message) {
  const content = message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("")
      .trim();
  }
  return "";
}

function combineSignal(signal, controller) {
  if (signal && typeof AbortSignal.any === "function") {
    return AbortSignal.any([controller.signal, signal]);
  }
  return controller.signal;
}

export function createInputMediaProvider({
  fetchImpl = globalThis.fetch,
  timeoutMs = 60_000,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new TypeError("InputMediaProvider 需要 fetch");
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120_000) {
    throw new TypeError("provider timeoutMs 必须是 1000..120000 的整数");
  }

  async function request(url, options, signal) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const requestSignal = combineSignal(signal, controller);
    try {
      const response = await fetchImpl(url, {
        ...options,
        redirect: "error",
        signal: requestSignal,
      });
      if (!response.ok) {
        return errorResult("http_error", {
          status: response.status,
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      const read = await readBoundedText(response, requestSignal);
      if (!read.ok) {
        return errorResult(read.reason === "too_large" ? "response_too_large" : "network_error");
      }
      return { ok: true, text: read.text, status: response.status };
    } catch (error) {
      if (error?.name === "AbortError") {
        return errorResult(signal?.aborted ? "cancelled" : "timeout");
      }
      return errorResult("network_error");
    } finally {
      clearTimeout(timer);
    }
  }

  return Object.freeze({
    async transcribe({ provider, bytes, fileName = "audio.wav", signal = null }) {
      if (!(bytes instanceof Uint8Array) || !bytes.length) {
        return errorResult("invalid_audio");
      }
      if (!provider?.apiKey || !provider?.model || !provider?.baseUrl) {
        return errorResult("not_configured");
      }
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "audio/wav" }), fileName);
      form.append("model", provider.model);
      form.append("response_format", "json");
      if (typeof provider.language === "string" && provider.language.trim()) {
        form.append("language", provider.language.trim());
      }
      const response = await request(
        endpoint(provider.baseUrl, "/audio/transcriptions"),
        {
          method: "POST",
          headers: authHeaders(provider.apiKey),
          body: form,
        },
        signal,
      );
      if (!response.ok) return response;
      const parsed = parseJson(response.text);
      if (!parsed || typeof parsed !== "object") {
        return errorResult("invalid_response");
      }
      const text = typeof parsed.text === "string" ? parsed.text.trim() : "";
      if (!text) return errorResult("empty_transcript");
      return { ok: true, text, usage: normalizeUsage(parsed.usage) };
    },

    async extractImage({ provider, dataUrl, signal = null }) {
      if (
        typeof dataUrl !== "string" ||
        !dataUrl.startsWith("data:image/") ||
        !dataUrl.includes(";base64,")
      ) {
        return errorResult("invalid_image");
      }
      if (!provider?.apiKey || !provider?.model || !provider?.baseUrl) {
        return errorResult("not_configured");
      }
      const response = await request(
        endpoint(provider.baseUrl, "/chat/completions"),
        {
          method: "POST",
          headers: {
            ...authHeaders(provider.apiKey),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            model: provider.model,
            temperature: 0,
            max_tokens: provider.maxOutputChars ?? 1200,
            messages: [
              {
                role: "system",
                content:
                  "只根据图片中清晰可见的内容回答，不猜测、不补全。输出简短纯文本，不要 Markdown 代码围栏。",
              },
              {
                role: "user",
                content: [
                  { type: "text", text: provider.prompt },
                  { type: "image_url", image_url: { url: dataUrl } },
                ],
              },
            ],
          }),
        },
        signal,
      );
      if (!response.ok) return response;
      const parsed = parseJson(response.text);
      const message = parsed?.choices?.[0]?.message;
      const text = contentText(message);
      if (!text) return errorResult("empty_extraction");
      return {
        ok: true,
        text: text.slice(0, provider.maxOutputChars ?? 1200),
        usage: normalizeUsage(parsed.usage),
      };
    },
  });
}
