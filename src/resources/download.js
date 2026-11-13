import { lookup as defaultLookup } from "node:dns/promises";
import net from "node:net";

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * 只允许公开 HTTPS。主机名先做字面量判断，再对全部解析结果做私网检查；
 * 重定向的每一跳都重新检查，不能只信首跳。
 */
export function isPrivateAddress(address) {
  if (net.isIPv4(address)) {
    const parts = address.split(".").map(Number);
    if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
      return true;
    }
    const [a, b] = parts;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(address)) {
    const normalized = address.toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
      return true;
    }
    if (normalized.startsWith("::ffff:")) {
      return isPrivateAddress(normalized.slice("::ffff:".length));
    }
    return false;
  }
  return true;
}

/**
 * @param {string} value
 * @param {{ lookupImpl?: Function }} [options]
 * @returns {Promise<URL>}
 */
export async function assertPublicHttpsUrl(value, { lookupImpl = defaultLookup } = {}) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    throw Object.assign(new Error("URL 无效"), { code: "invalid_url" });
  }
  if (parsed.protocol !== "https:") {
    throw Object.assign(new Error("只允许 HTTPS"), { code: "https_required" });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error("URL 不得包含凭证"), { code: "url_credentials" });
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/u, "");
  if (
    !hostname ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw Object.assign(new Error("禁止本机/内网主机"), { code: "blocked_host" });
  }
  if (net.isIP(hostname)) {
    if (isPrivateAddress(hostname)) {
      throw Object.assign(new Error("禁止私网地址"), { code: "blocked_address" });
    }
    return parsed;
  }
  let records;
  try {
    records = await lookupImpl(hostname, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error("DNS 解析失败"), { code: "dns_failed" });
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw Object.assign(new Error("DNS 无结果"), { code: "dns_failed" });
  }
  for (const record of records) {
    const address = typeof record === "string" ? record : record?.address;
    if (!address || isPrivateAddress(address)) {
      throw Object.assign(new Error("DNS 返回私网地址"), { code: "blocked_address" });
    }
  }
  return parsed;
}

/** 有界读取响应体；超过上限立即取消流，避免无界内存占用。 */
export async function readLimitedBody(response, maxBytes) {
  if (!response?.body || typeof response.body.getReader !== "function") {
    return Buffer.alloc(0);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw Object.assign(new Error("响应过大"), { code: "too_large" });
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  }
  return Buffer.concat(chunks, total);
}

function abortError(error, timeout) {
  if (error?.name === "AbortError" || error?.code === "ABORT_ERR") {
    return { ok: false, reason: timeout ? "timeout" : "aborted" };
  }
  if (typeof error?.code === "string" && error.code.startsWith("blocked_")) {
    return { ok: false, reason: error.code };
  }
  if (error?.code === "too_large") return { ok: false, reason: "too_large" };
  return { ok: false, reason: "network_error" };
}

/**
 * 受控下载入口：HTTPS、公开 DNS、手动重定向、有限大小与总超时。
 * 只返回字节与最终 URL；不落盘、不暴露响应头或错误正文。
 *
 * @param {string} urlValue
 * @param {{ fetchImpl?: Function, lookupImpl?: Function, maxBytes?: number,
 *   timeoutMs?: number, signal?: AbortSignal, accept?: string }} [options]
 * @returns {Promise<{ok:true,bytes:Buffer,url:string} | {ok:false,reason:string}>}
 */
export async function downloadBytes(
  urlValue,
  {
    fetchImpl = globalThis.fetch,
    lookupImpl = defaultLookup,
    maxBytes = 8 * 1024 * 1024,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal = null,
    accept = "image/*",
  } = {},
) {
  if (typeof fetchImpl !== "function") return { ok: false, reason: "fetch_unavailable" };
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return { ok: false, reason: "invalid_limit" };
  }
  const acceptHeader =
    typeof accept === "string" && accept.trim() ? accept.trim() : "image/*";
  if (
    acceptHeader.length > 200 ||
    !/^[A-Za-z0-9!#$&^_.+*/-]+(?:\s*,\s*[A-Za-z0-9!#$&^_.+*/-]+)*$/u.test(
      acceptHeader,
    )
  ) {
    return { ok: false, reason: "invalid_accept" };
  }
  let current = String(urlValue ?? "");
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    try {
      await assertPublicHttpsUrl(current, { lookupImpl });
    } catch (error) {
      return { ok: false, reason: error?.code ?? "invalid_url" };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    const combined =
      signal && typeof AbortSignal.any === "function"
        ? AbortSignal.any([controller.signal, signal])
        : controller.signal;
    let response;
    try {
      response = await fetchImpl(current, {
        redirect: "manual",
        signal: combined,
        headers: { accept: acceptHeader },
      });
    } catch (error) {
      clearTimeout(timer);
      return abortError(error, controller.signal.aborted);
    }
    try {
      if (response.status >= 300 && response.status < 400) {
        if (hop === MAX_REDIRECTS) return { ok: false, reason: "redirect_limit" };
        const location = response.headers?.get?.("location");
        if (!location) return { ok: false, reason: "invalid_redirect" };
        try {
          await response.body?.cancel?.();
        } catch {
          // 重定向正文无需读取。
        }
        current = new URL(location, current).href;
        continue;
      }
      if (!response.ok) return { ok: false, reason: "http_error" };
      const declared = Number(response.headers?.get?.("content-length"));
      if (Number.isFinite(declared) && declared > maxBytes) {
        return { ok: false, reason: "too_large" };
      }
      let bytes;
      try {
        bytes = await readLimitedBody(response, maxBytes);
      } catch (error) {
        return abortError(error, controller.signal.aborted);
      }
      if (!bytes.length) return { ok: false, reason: "empty_body" };
      return { ok: true, bytes, url: current };
    } catch {
      return { ok: false, reason: "network_error" };
    } finally {
      clearTimeout(timer);
    }
  }
  return { ok: false, reason: "redirect_limit" };
}

/**
 * 只从字节识别图片格式；不信任扩展名、响应头或模型声明。
 * @param {Buffer} bytes
 * @returns {{ mime: string, ext: string } | null}
 */
export function detectImageMime(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 4) return null;
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  if (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a") {
    return { mime: "image/gif", ext: "gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  return null;
}
