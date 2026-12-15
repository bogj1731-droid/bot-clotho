import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { publicConfig, ConfigVersionConflictError } from "./config.js";
import { redactSecrets } from "./adapters/shared.js";
import { assertRoute } from "./core/contracts.js";
import { routeKey } from "./core/keys.js";
import { makeAccessContext } from "./security/access.js";
import { createLegacyStoreMemoryService } from "./compat/memory.js";
import { MEMORY_TYPES } from "./store.js";
import {
  CONFIG_SCHEMA_VERSION,
  configMetadata,
  configPresets,
} from "./console/settings.js";
import { createConsoleView } from "./console/view.js";
import { normalizeConsoleScopes, requiredScopeForRoute } from "./console/permissions.js";
import { listBridgeModules } from "./bridges/registry.js";
import { BRIDGE_API_PREFIX, createBridgeRoutes } from "./server/bridge-routes.js";
import {
  CUTOVER_API_PREFIX,
  DEFAULT_MAX_BODY_BYTES,
  createCutoverRoutes,
} from "./server/cutover-routes.js";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(MODULE_DIR, "..", "public");
const OWNER_ID = "local-owner";
const MAX_JSON_BYTES = 512 * 1024;
const MAX_BACKUP_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_STICKER_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_BYTES = 20 * 1024;
const STATIC_TYPES = new Map([
  [".html", "text/html; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
  [".ico", "image/x-icon"],
  [".woff2", "font/woff2"],
  [".txt", "text/plain; charset=utf-8"],
]);

class RequestError extends Error {
  constructor(status, message, code = "REQUEST_FAILED") {
    super(message);
    this.name = "RequestError";
    this.status = status;
    this.code = code;
  }
}

function securityHeaders(contentType) {
  return {
    "content-type": contentType,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), geolocation=(), microphone=(self)",
    "content-security-policy": [
      "default-src 'self'",
      "base-uri 'none'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob: https:",
      "connect-src 'self'",
      "font-src 'self'",
    ].join("; "),
  };
}

function sendJson(res, status, payload, extraHeaders = {}, { redact = true } = {}) {
  if (res.writableEnded) return;
  const safePayload = redact ? redactSecrets(payload) : payload;
  const body = Buffer.from(`${JSON.stringify(safePayload)}\n`);
  res.writeHead(status, {
    ...securityHeaders("application/json; charset=utf-8"),
    "content-length": String(body.length),
    ...extraHeaders,
  });
  res.end(body);
}

function sendEmpty(res, status = 204) {
  if (res.writableEnded) return;
  res.writeHead(status, securityHeaders("text/plain; charset=utf-8"));
  res.end();
}

function hostnameAllowed(hostname) {
  return hostname === "127.0.0.1" || hostname === "localhost";
}

function assertRequestBoundary(req) {
  const host = req.headers.host;
  if (typeof host !== "string" || !host) {
    throw new RequestError(400, "缺少有效的 Host", "BAD_HOST");
  }
  let parsedHost;
  try {
    parsedHost = new URL(`http://${host}`);
  } catch {
    throw new RequestError(400, "Host 不匹配", "BAD_HOST");
  }
  const port = Number(req.socket.localPort);
  if (
    !hostnameAllowed(parsedHost.hostname) ||
    Number(parsedHost.port || 80) !== port
  ) {
    throw new RequestError(403, "拒绝非本机 Host", "BAD_HOST");
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    let parsedOrigin;
    try {
      parsedOrigin = new URL(origin);
    } catch {
      throw new RequestError(403, "Origin 不匹配", "BAD_ORIGIN");
    }
    if (
      parsedOrigin.protocol !== "http:" ||
      parsedOrigin.host !== host ||
      !hostnameAllowed(parsedOrigin.hostname)
    ) {
      throw new RequestError(403, "Origin 不匹配", "BAD_ORIGIN");
    }
  }
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

function tokenMatches(received, expected) {
  return timingSafeEqual(digest(received), digest(expected));
}

function requireBearer(req, token) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ""));
  if (!match || !tokenMatches(match[1], token)) {
    throw new RequestError(401, "控制台令牌无效或已过期", "UNAUTHORIZED");
  }
}

async function readJsonBody(req, limit = MAX_JSON_BYTES) {
  const type = String(req.headers["content-type"] ?? "");
  if (!/^application\/json(?:\s*;|$)/i.test(type)) {
    throw new RequestError(415, "请求必须使用 application/json", "BAD_CONTENT_TYPE");
  }
  const declared = req.headers["content-length"];
  if (declared !== undefined) {
    const size = Number(declared);
    if (!Number.isFinite(size) || size < 0) {
      throw new RequestError(400, "Content-Length 无效", "BAD_LENGTH");
    }
    if (size > limit) {
      req.resume();
      throw new RequestError(413, "请求内容过大", "BODY_TOO_LARGE");
    }
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new RequestError(413, "请求内容过大", "BODY_TOO_LARGE");
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) throw new RequestError(400, "请求体不能为空", "EMPTY_BODY");
  try {
    return JSON.parse(text);
  } catch {
    throw new RequestError(400, "JSON 格式错误", "BAD_JSON");
  }
}

async function readOptionalJsonBody(req, limit = MAX_JSON_BYTES) {
  const length = req.headers["content-length"];
  if ((length === undefined || length === "0") && !req.headers["transfer-encoding"]) {
    return {};
  }
  try {
    return await readJsonBody(req, limit);
  } catch (error) {
    if (error instanceof RequestError && error.code === "EMPTY_BODY") return {};
    throw error;
  }
}

function plainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function requiredText(value, label, maxLength = MAX_TEXT_BYTES) {
  if (typeof value !== "string" || !value.trim()) {
    throw new RequestError(400, `${label}不能为空`, "VALIDATION_ERROR");
  }
  if (Buffer.byteLength(value, "utf8") > maxLength) {
    throw new RequestError(400, `${label}过长`, "VALIDATION_ERROR");
  }
  return value;
}

function ownerMemoryKey(config) {
  const linked = config?.identityLinks?.[`local:${OWNER_ID}`];
  if (typeof linked === "string" && linked.trim()) {
    return JSON.stringify(["identity-memory", linked.trim()]);
  }
  return JSON.stringify(["private-memory", "local", OWNER_ID]);
}

const MEMORY_TYPE_SET = new Set(MEMORY_TYPES);
const CHANNEL_LABELS = {
  local: "本机",
  onebot: "OneBot",
  qq: "QQ",
};

function parseMemoryScopeKey(key) {
  if (typeof key !== "string" || key.length > 500) return null;
  let parsed;
  try {
    parsed = JSON.parse(key);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    return null;
  }
  if (parsed[0] === "private-memory" && parsed.length === 3 && parsed[1] && parsed[2]) {
    return { kind: "private", channel: parsed[1], id: parsed[2] };
  }
  if (parsed[0] === "group-memory" && parsed.length === 3 && parsed[1] && parsed[2]) {
    return { kind: "group", channel: parsed[1], id: parsed[2] };
  }
  if (parsed[0] === "identity-memory" && parsed.length === 2 && parsed[1]) {
    return { kind: "identity", channel: null, id: parsed[1] };
  }
  return null;
}

function understandingEventsForMemoryScope(scope, config) {
  if (!scope) return [];
  const channels = new Set(["onebot", "qq"]);
  if (scope.kind === "private" && channels.has(scope.channel)) {
    return [
      {
        channel: scope.channel,
        scope: "private",
        userId: scope.id,
        conversationId: scope.id,
        text: "",
        timestamp: Date.now(),
      },
    ];
  }
  if (scope.kind !== "identity") return [];
  const events = [];
  for (const [key, linked] of Object.entries(config.identityLinks ?? {})) {
    if (linked !== scope.id) continue;
    const separator = key.indexOf(":");
    if (separator < 1) continue;
    const channel = key.slice(0, separator);
    const userId = key.slice(separator + 1);
    if (!channels.has(channel) || !userId) continue;
    events.push({
      channel,
      scope: "private",
      userId,
      conversationId: userId,
      text: "",
      timestamp: Date.now(),
    });
  }
  return events;
}

function memoryScopeLabel(scope) {
  if (!scope) return "未知范围";
  const channel = CHANNEL_LABELS[scope.channel] ?? scope.channel;
  if (scope.kind === "group") return `${channel} 群聊 · ${scope.id}（群内共享）`;
  if (scope.kind === "private") return `${channel} 私聊 · ${scope.id}`;
  if (scope.kind === "identity") return `身份绑定 · ${scope.id}`;
  return "未知范围";
}

function parseMemoryKey(value, config, { fallbackOwner = true } = {}) {
  if (value === undefined || value === null || value === "") {
    if (fallbackOwner) return ownerMemoryKey(config);
    throw new RequestError(400, "记忆范围不能为空", "VALIDATION_ERROR");
  }
  if (typeof value !== "string" || value.length > 500) {
    throw new RequestError(400, "记忆范围无效", "VALIDATION_ERROR");
  }
  const scope = parseMemoryScopeKey(value);
  if (!scope) throw new RequestError(400, "记忆范围无效", "VALIDATION_ERROR");
  return value;
}

// 控制台记忆操作显式使用 admin_audit 访问：保留本机路由身份，不冒充真实平台绑定。
function consoleMemoryAccess() {
  return makeAccessContext({
    actor: { identityId: OWNER_ID, linkId: null, refs: [] },
    route: {
      platform: "local",
      namespace: "local",
      botAccountId: "local",
      conversationType: "private",
      conversationId: OWNER_ID,
    },
    purpose: "admin_audit",
    identityVersion: 1,
    permissionVersion: 1,
  });
}

async function memoryScopesWithMeta(store, memoryService, access, config) {
  const ownerKey = ownerMemoryKey(config);
  const stored = typeof store.memoryScopes === "function" ? await store.memoryScopes() : [];
  const keys = [...new Set([ownerKey, ...stored])];
  const scopes = [];
  for (const key of keys) {
    const scope = parseMemoryScopeKey(key);
    if (!scope) continue;
    const result = memoryService
      ? await memoryService.read(access, { keys: [key], limit: null, includeCandidate: true })
      : { items: [] };
    const memories = Array.isArray(result.items) ? result.items : [];
    scopes.push({
      key,
      ...scope,
      label: memoryScopeLabel(scope),
      owner: key === ownerKey,
      count: memories.length,
    });
  }
  scopes.sort((a, b) => {
    if (a.owner !== b.owner) return a.owner ? -1 : 1;
    return a.label.localeCompare(b.label, "zh-CN");
  });
  return scopes;
}

function normalizeHttpsImages(value, { max = 9 } = {}) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) {
    throw new RequestError(400, `图片最多 ${max} 张`, "VALIDATION_ERROR");
  }
  return value.map((item) => {
    let url;
    try {
      url = new URL(String(item));
    } catch {
      throw new RequestError(400, "图片 URL 无效", "VALIDATION_ERROR");
    }
    if (url.protocol !== "https:" || url.toString().length > 2048) {
      throw new RequestError(400, "图片只允许 HTTPS URL", "VALIDATION_ERROR");
    }
    return url.toString();
  });
}

function stickerUploadError(reason) {
  switch (reason) {
    case "duplicate":
      return new RequestError(409, "相同表情已存在", "STICKER_DUPLICATE");
    case "library_full":
      return new RequestError(409, "表情库已满", "STICKER_LIBRARY_FULL");
    case "too_large":
      return new RequestError(413, "表情图片过大", "STICKER_TOO_LARGE");
    case "unsupported_type":
      return new RequestError(415, "只支持 PNG、JPEG、GIF、WebP", "STICKER_TYPE_UNSUPPORTED");
    case "empty_file":
      return new RequestError(400, "表情文件为空", "STICKER_EMPTY");
    default:
      return new RequestError(400, "表情保存失败", "STICKER_UPLOAD_FAILED");
  }
}

async function safeStatus(service) {
  if (!service || typeof service.status !== "function") {
    return { state: "unavailable" };
  }
  try {
    return redactSecrets((await service.status()) ?? null);
  } catch (error) {
    return {
      state: "error",
      error: redactSecrets(String(error?.message ?? "state unavailable")).slice(0, 300),
    };
  }
}

async function serveStatic(req, res, publicDir) {
  if (!["GET", "HEAD"].includes(req.method)) {
    throw new RequestError(405, "请求方法不受支持", "METHOD_NOT_ALLOWED");
  }
  const requestUrl = new URL(req.url, "http://127.0.0.1");
  let decoded;
  try {
    decoded = decodeURIComponent(requestUrl.pathname);
  } catch {
    throw new RequestError(400, "路径编码无效", "BAD_PATH");
  }
  if (decoded.includes("\0") || decoded.includes("\\")) {
    throw new RequestError(400, "路径无效", "BAD_PATH");
  }
  const relative = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const root = await realpath(publicDir).catch(() => null);
  if (!root) throw new RequestError(404, "文件不存在", "NOT_FOUND");
  const candidate = path.resolve(root, relative);
  const within = path.relative(root, candidate);
  if (within.startsWith("..") || path.isAbsolute(within)) {
    throw new RequestError(403, "禁止访问该路径", "BAD_PATH");
  }
  let file;
  try {
    file = await realpath(candidate);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new RequestError(404, "文件不存在", "NOT_FOUND");
    }
    throw error;
  }
  const realWithin = path.relative(root, file);
  if (realWithin.startsWith("..") || path.isAbsolute(realWithin)) {
    throw new RequestError(403, "禁止访问该路径", "BAD_PATH");
  }
  const extension = path.extname(file).toLowerCase();
  if (!STATIC_TYPES.has(extension)) {
    throw new RequestError(404, "文件不存在", "NOT_FOUND");
  }
  let info;
  try {
    info = await stat(file);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new RequestError(404, "文件不存在", "NOT_FOUND");
    }
    throw error;
  }
  if (!info.isFile()) throw new RequestError(404, "文件不存在", "NOT_FOUND");

  res.writeHead(200, {
    ...securityHeaders(STATIC_TYPES.get(extension)),
    "content-length": String(info.size),
    "cache-control": extension === ".html" ? "no-store" : "public, max-age=300",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

function requireMethod(req, method) {
  if (req.method !== method) {
    throw new RequestError(405, "请求方法不受支持", "METHOD_NOT_ALLOWED");
  }
}

function asSafeError(error) {
  if (error instanceof RequestError) {
    return {
      status: error.status,
      payload: { ok: false, error: error.message, code: error.code },
    };
  }
  if (error instanceof TypeError) {
    return {
      status: 400,
      payload: {
        ok: false,
        error: redactSecrets(String(error.message)).slice(0, 500),
        code: "VALIDATION_ERROR",
      },
    };
  }
  return {
    status: 500,
    payload: {
      ok: false,
      error: "请求处理失败，请查看本机日志",
      code: "INTERNAL_ERROR",
    },
  };
}

function bridgeInstanceFromStatus(status, instanceId) {
  const instances = Array.isArray(status?.instances)
    ? status.instances
    : status?.instance
      ? [status.instance]
      : [];
  return instances.find((item) => item && item.instanceId === instanceId) ?? null;
}

function bridgeActionError(error) {
  if (error instanceof RequestError) return error;
  if (error instanceof TypeError) {
    return new RequestError(
      400,
      redactSecrets(String(error.message)).slice(0, 500),
      "BRIDGE_MANAGED_ONLY",
    );
  }
  const code =
    typeof error?.code === "string" && error.code
      ? error.code
      : "BRIDGE_ACTION_FAILED";
  const message = redactSecrets(String(error?.message ?? "Bridge 操作失败")).slice(
    0,
    500,
  );
  const conflict =
    code === "BRIDGE_INSTANCE_DISABLED" ||
    code.startsWith("BRIDGE_SWITCH_") ||
    code === "account-in-use" ||
    code === "account-mismatch";
  return new RequestError(
    code === "BRIDGE_INSTANCE_NOT_FOUND" ? 404 : conflict ? 409 : 500,
    message,
    code,
  );
}

export function generateConsoleToken() {
  return randomBytes(32).toString("base64url");
}

/**
 * 控制台视图抛出的是带 status/code 的 ConsoleViewError；这里只做形状转换，
 * 不把未知异常伪装成 4xx。
 */
function toRequestError(error) {
  if (
    error &&
    Number.isInteger(error.status) &&
    typeof error.code === "string" &&
    typeof error.message === "string"
  ) {
    return new RequestError(error.status, error.message, error.code);
  }
  return error;
}

const PROFILE_WRITE_ACTIONS = new Set(["ingest", "correct", "forget"]);
const PROFILE_WRITE_FAILURES = {
  not_found: { status: 404, message: "画像字段不存在", code: "FIELD_NOT_FOUND" },
  forbidden: { status: 403, message: "无权访问该画像字段", code: "ACCESS_DENIED" },
  invalid: { status: 400, message: "画像操作无效", code: "PROFILE_INVALID" },
  conflict: { status: 409, message: "画像版本冲突", code: "REVISION_MISMATCH" },
  blocked: {
    status: 409,
    message: "画像写入被来源或访问策略阻止",
    code: "PROFILE_WRITE_BLOCKED",
  },
};

/**
 * 把 ProfileService 的失败 outcome 映射为 HTTP 失败响应，保留服务给出的
 * reason/fieldId/rev/outcome；未知 outcome 返回 null（按成功结果处理）。
 */
function profileWriteFailure(result) {
  const failure = Object.hasOwn(PROFILE_WRITE_FAILURES, result.outcome)
    ? PROFILE_WRITE_FAILURES[result.outcome]
    : null;
  if (!failure) return null;
  const payload = {
    ok: false,
    error: failure.message,
    code:
      typeof result.reason === "string" && result.reason
        ? result.reason
        : failure.code,
    outcome: result.outcome,
  };
  for (const key of ["reason", "fieldId", "rev"]) {
    if (Object.hasOwn(result, key)) payload[key] = result[key];
  }
  return { status: failure.status, payload };
}

function decodePathSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new RequestError(400, "路径编码无效", "BAD_PATH");
  }
}

const DRAFT_ID_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;

// 11-ExtensionManage：扩展开关只映射到既有持久化配置键，不构造或启动扩展运行时。
const EXTENSION_CONFIG_PATCH_BUILDERS = new Map([
  ["vector", (enabled) => ({ vector: { enabled } })],
  ["qzone-space", (enabled) => ({ qzoneSpace: { enabled } })],
  ["media-input", (enabled) => ({ inputMedia: { enabled } })],
  ["media-generation", (enabled) => ({ mediaGeneration: { enabled } })],
]);
const EXTENSION_PATCH_BODY_FIELDS = new Set([
  "expectedVersion",
  "extensionId",
  "enabled",
]);

function decodeDraftIdSegment(segment) {
  const draftId = decodePathSegment(segment);
  if (!DRAFT_ID_SEGMENT_PATTERN.test(draftId)) {
    throw new RequestError(400, "草稿 ID 无效", "VALIDATION_ERROR");
  }
  return draftId;
}

function sendPersonaDraftResult(res, result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error("PersonaDraftService 返回结果无效");
  }
  if (result.ok === true) {
    const value = result.value;
    sendJson(
      res,
      200,
      plainObject(value) ? { ok: true, ...value } : { ok: true, value: value ?? null },
    );
    return;
  }
  const status =
    Number.isInteger(result.status) && result.status >= 400 && result.status < 600
      ? result.status
      : String(result.code ?? "").includes("NOT_FOUND")
        ? 404
        : 400;
  sendJson(res, status, {
    ok: false,
    ...(typeof result.code === "string" && result.code
      ? { code: result.code }
      : { code: "PERSONA_DRAFT_FAILED" }),
    ...(typeof result.message === "string" && result.message
      ? { message: result.message }
      : { message: "人格草稿操作失败" }),
    ...(typeof result.retryable === "boolean"
      ? { retryable: result.retryable }
      : {}),
  });
}

export function createWebServer({
  root,
  stateRoot = root,
  token = generateConsoleToken(),
  publicDir = path.join(root, "public"),
  getConfig,
  saveConfig,
  store,
  engine,
  adapters = {},
  qzone,
  qzoneComments,
  autonomy,
  stickers,
  conversationState,
  userUnderstanding,
  reconnect,
  configChanged,
  governance = null,
  debugSessions = null,
  rhythm = null,
  budget = null,
  actions = null,
  readGate = null,
  storage = null,
  backupManager = null,
  memoryService = null,
  profileService = null,
  memoryCompat = null,
  profileCompat = null,
  // 11-ConsoleRestore：受限控制台 scope 注入；缺省（undefined/null）默认全部 scope。
  consoleScopes = undefined,
  // 11-ConsoleRestore：只读任务候选视图来源（CandidateService）；缺省时新路由诚实 503。
  candidateService = null,
  // 11-ConsoleRestore：扩展能力/降级只读视图来源；缺省时新路由诚实 503。
  extensionCapabilities = null,
  // 11-ConsoleRestore：人格发布服务；缺省时 POST /api/console/persona 诚实 503。
  personaPublishService = null,
  // 11-ConsoleRestore：人格草稿服务；缺省时 /api/console/persona/drafts* 诚实 503。
  personaDraftService = null,
  // Clotho v2：仅当 bridges.controlPlane === "modules" 时挂载新模块管理路由。
  bridgeModuleManager = null,
  // Clotho v2：CutoverService 由 index 在备份 manager 可用后装配；缺省返回 503。
  cutoverService = null,
  logger = console,
} = {}) {
  if (typeof root !== "string" || !root) throw new TypeError("root is required");
  if (typeof stateRoot !== "string" || !stateRoot) {
    throw new TypeError("stateRoot must be a non-empty path");
  }
  if (typeof token !== "string" || token.length < 16) throw new TypeError("token is too short");
  if (typeof getConfig !== "function") throw new TypeError("getConfig is required");
  if (typeof saveConfig !== "function") throw new TypeError("saveConfig is required");
  if (!store) throw new TypeError("store is required");
  if (!engine || typeof engine.handle !== "function") throw new TypeError("engine is required");
  const allowedConsoleScopes = normalizeConsoleScopes(consoleScopes);
  // 旧测试/注入式 store 没有 SqliteStorage 时使用显式兼容适配；生产由 index 注入 MemoryService。
  const memoryOps = memoryService ?? createLegacyStoreMemoryService(store);
  if (
    governance !== null &&
    (!governance || typeof governance !== "object" || !governance.hub || !governance.identity || !governance.lists)
  ) {
    throw new TypeError("governance must provide hub, identity and lists");
  }
  if (
    debugSessions !== null &&
    (typeof debugSessions !== "object" ||
      typeof debugSessions.start !== "function" ||
      typeof debugSessions.status !== "function")
  ) {
    throw new TypeError("debugSessions must provide start/status");
  }
  if (
    bridgeModuleManager !== null &&
    (typeof bridgeModuleManager !== "object" ||
      typeof bridgeModuleManager.listModules !== "function" ||
      typeof bridgeModuleManager.listAccounts !== "function")
  ) {
    throw new TypeError("bridgeModuleManager must be a BridgeModuleManager instance or null");
  }
  const bridgeRoutes = bridgeModuleManager
    ? createBridgeRoutes({
        manager: bridgeModuleManager,
        authorize: async (req) => {
          assertRequestBoundary(req);
          requireBearer(req, token);
          return true;
        },
        readJsonBody: (req, limit) => readOptionalJsonBody(req, limit),
        sendJson,
      })
    : null;
  const cutoverRoutes = cutoverService
    ? createCutoverRoutes({
        service: cutoverService,
        authorize: async (req) => {
          assertRequestBoundary(req);
          requireBearer(req, token);
          return true;
        },
        readJsonBody: (req, limit) => readOptionalJsonBody(req, limit),
        sendJson,
        maxBodyBytes: DEFAULT_MAX_BODY_BYTES,
      })
    : null;

  const extensionSources = Object.fromEntries(
    Object.entries({ qzone, qzoneComments, stickers, autonomy, reconnect }).filter(
      ([, value]) => value !== undefined && value !== null,
    ),
  );
  const consoleView = createConsoleView({
    getConfig,
    storage,
    ledger: store?.ledger ?? null,
    readGate,
    restoreGate: governance?.gate ?? null,
    rhythm,
    budget,
    actions,
    debugSessions,
    backupManager,
    extensions: extensionSources,
  });

  const requireBackupManager = () => {
    if (!backupManager) {
      throw new RequestError(503, "备份模块不可用", "BACKUP_UNAVAILABLE");
    }
    return backupManager;
  };

  async function handleGovernanceApi(req, res, route, requestUrl) {
    if (!governance) {
      throw new RequestError(503, "治理模块不可用", "GOVERNANCE_UNAVAILABLE");
    }
    const { hub, identity, lists, friendRequests, sources, gate } = governance;
    const statusFor = (result) => {
      const code = String(result?.code ?? "");
      if (code.includes("NOT_FOUND")) return 404;
      if (code.includes("CONFLICT") || code === "OPERATION_CONFLICT") return 409;
      return 400;
    };
    const respond = (result, status = 200) => {
      if (!result || result.ok !== true) {
        throw new RequestError(
          statusFor(result),
          result?.message ?? "治理操作失败",
          result?.code ?? "GOVERNANCE_FAILED",
        );
      }
      const value = result.value ?? null;
      sendJson(res, status, plainObject(value) ? { ok: true, ...value } : { ok: true, value });
      return true;
    };
    const requireAdminBody = async () => {
      const body = await readJsonBody(req);
      if (!plainObject(body)) {
        throw new RequestError(400, "请求体必须是 JSON 对象", "VALIDATION_ERROR");
      }
      return body;
    };
    const idFor = (prefix) =>
      `local-admin:${prefix}:${randomUUID()}`;
    const operationIdFrom = (body, prefix) =>
      typeof body?.operationId === "string" && body.operationId.trim()
        ? body.operationId.trim().slice(0, 200)
        : idFor(prefix);

    if (route === "/api/governance/status" && req.method === "GET") {
      const [listState, pending, blocked] = await Promise.all([
        lists.getState(),
        hub.pendingOperations(),
        hub.blockedRoutes(),
      ]);
      sendJson(res, 200, {
        ok: true,
        businessRead: gate?.isBusinessReadEnabled?.() ?? null,
        restore: gate?.restoreState?.() ?? null,
        lists: listState.ok ? listState.value : null,
        pendingOperations: pending.ok ? pending.value : [],
        blockedRoutes: blocked.ok ? blocked.value : [],
      });
      return true;
    }

    if (route === "/api/governance/lists" && req.method === "GET") {
      respond(await lists.getState());
      return true;
    }

    if (route === "/api/governance/lists/enabled" && req.method === "POST") {
      const body = await requireAdminBody();
      const patch = {};
      if (typeof body.allowlist === "boolean") patch.allowlist = body.allowlist;
      if (typeof body.denylist === "boolean") patch.denylist = body.denylist;
      if (Object.keys(patch).length === 0) {
        throw new RequestError(400, "需要 allowlist 或 denylist 布尔值", "VALIDATION_ERROR");
      }
      respond(await lists.setEnabled(patch, { operationId: operationIdFrom(body, "lists-enabled") }));
      return true;
    }

    if (route === "/api/governance/lists/entries" && req.method === "POST") {
      const body = await requireAdminBody();
      if (!["allow", "deny"].includes(body.list)) {
        throw new RequestError(400, "list 必须是 allow 或 deny", "VALIDATION_ERROR");
      }
      const entry = {
        id: typeof body.id === "string" && body.id.trim()
          ? body.id.trim().slice(0, 200)
          : randomUUID(),
        list: body.list,
        identityId: typeof body.identityId === "string" ? body.identityId : null,
        refs: body.refs,
        reason: typeof body.reason === "string" ? body.reason.slice(0, 240) : "",
      };
      respond(
        await lists.putEntry(entry, { operationId: operationIdFrom(body, "lists-entry") }),
        201,
      );
      return true;
    }

    const listEntryMatch = /^\/api\/governance\/lists\/entries\/([^/]+)$/u.exec(route);
    if (listEntryMatch && req.method === "DELETE") {
      let id;
      try {
        id = decodeURIComponent(listEntryMatch[1]);
      } catch {
        throw new RequestError(400, "名单条目 ID 无效", "VALIDATION_ERROR");
      }
      const operationId = requestUrl.searchParams.get("operationId") ||
        idFor("lists-remove");
      respond(await lists.removeEntry(id, { operationId }));
      return true;
    }

    if (route === "/api/governance/identities/merge" && req.method === "POST") {
      const body = await requireAdminBody();
      respond(await hub.mergeIdentities(body.linkIds, {
        operationId: operationIdFrom(body, "identity-merge"),
      }));
      return true;
    }

    if (route === "/api/governance/identities/split" && req.method === "POST") {
      const body = await requireAdminBody();
      respond(await hub.splitIdentity(body.linkId, {
        operationId: operationIdFrom(body, "identity-split"),
      }));
      return true;
    }

    if (route === "/api/governance/identities/share" && req.method === "POST") {
      const body = await requireAdminBody();
      respond(await hub.setSharing(body.identityId, body.routeIds, {
        operationId: operationIdFrom(body, "identity-share"),
      }));
      return true;
    }

    const identityShareMatch = /^\/api\/governance\/identities\/([^/]+)\/share$/u.exec(route);
    if (identityShareMatch && req.method === "GET") {
      let identityId;
      try {
        identityId = decodeURIComponent(identityShareMatch[1]);
      } catch {
        throw new RequestError(400, "身份 ID 无效", "VALIDATION_ERROR");
      }
      respond(await hub.getSharing(identityId));
      return true;
    }

    const identityLinksMatch = /^\/api\/governance\/identities\/([^/]+)\/links$/u.exec(route);
    if (identityLinksMatch && req.method === "GET") {
      let identityId;
      try {
        identityId = decodeURIComponent(identityLinksMatch[1]);
      } catch {
        throw new RequestError(400, "身份 ID 无效", "VALIDATION_ERROR");
      }
      respond(await hub.getLinks(identityId));
      return true;
    }

    if (route === "/api/governance/sources/invalidate" && req.method === "POST") {
      const body = await requireAdminBody();
      if (!["delete", "revoke"].includes(body.kind)) {
        throw new RequestError(400, "kind 必须是 delete 或 revoke", "VALIDATION_ERROR");
      }
      respond(await hub.invalidateSources({
        operationId: operationIdFrom(body, "sources"),
        kind: body.kind,
        sourceKeys: body.sourceKeys,
        routeIds: body.routeIds,
        actions: body.actions,
        reason: typeof body.reason === "string" ? body.reason.slice(0, 240) : "admin",
      }));
      return true;
    }

    if (route === "/api/governance/sources/snapshot" && req.method === "POST") {
      const body = await requireAdminBody();
      respond(await sources.snapshot(body.keys));
      return true;
    }

    if (route === "/api/governance/pending" && req.method === "GET") {
      const pending = await hub.pendingOperations();
      respond(pending);
      return true;
    }

    if (route === "/api/governance/routes/unblock" && req.method === "POST") {
      const body = await requireAdminBody();
      const routeId = typeof body.routeId === "string" ? body.routeId.trim() : "";
      if (!routeId) {
        throw new RequestError(400, "需要 routeId", "VALIDATION_ERROR");
      }
      await hub.unmarkRouteBlocked(routeId);
      sendJson(res, 200, { ok: true, routeId });
      return true;
    }

    if (route === "/api/governance/friend-requests" && req.method === "GET") {
      if (!friendRequests) {
        throw new RequestError(503, "好友申请模块不可用", "FRIEND_REQUESTS_UNAVAILABLE");
      }
      const state = requestUrl.searchParams.get("state");
      const limit = Number(requestUrl.searchParams.get("limit") ?? 100);
      respond(friendRequests.list({
        state: state || null,
        limit: Number.isSafeInteger(limit) ? limit : 100,
      }));
      return true;
    }

    const friendDecisionMatch = /^\/api\/governance\/friend-requests\/([^/]+)\/decision$/u.exec(route);
    if (friendDecisionMatch && req.method === "POST") {
      if (!friendRequests) {
        throw new RequestError(503, "好友申请模块不可用", "FRIEND_REQUESTS_UNAVAILABLE");
      }
      let id;
      try {
        id = decodeURIComponent(friendDecisionMatch[1]);
      } catch {
        throw new RequestError(400, "申请 ID 无效", "VALIDATION_ERROR");
      }
      const body = await requireAdminBody();
      if (typeof body.approve !== "boolean") {
        throw new RequestError(400, "approve 必须是布尔值", "VALIDATION_ERROR");
      }
      respond(await friendRequests.decide({ id, approve: body.approve }));
      return true;
    }

    const friendGetMatch = /^\/api\/governance\/friend-requests\/([^/]+)$/u.exec(route);
    if (friendGetMatch && req.method === "GET") {
      if (!friendRequests) {
        throw new RequestError(503, "好友申请模块不可用", "FRIEND_REQUESTS_UNAVAILABLE");
      }
      let id;
      try {
        id = decodeURIComponent(friendGetMatch[1]);
      } catch {
        throw new RequestError(400, "申请 ID 无效", "VALIDATION_ERROR");
      }
      respond(friendRequests.get(id));
      return true;
    }

    return false;
  }

  const debugErrorStatus = (code) => {
    if (code === "SESSION_NOT_FOUND") return 404;
    if (code === "VERSION_CONFLICT") return 409;
    if (["SESSION_ACTIVE", "SESSION_BUSY", "SESSION_EXPIRED", "INVALIDATION_FAILED"].includes(code)) {
      return 409;
    }
    return 400;
  };

  const debugRespond = (res, result, status = 200) => {
    if (!result || result.ok !== true) {
      throw new RequestError(
        debugErrorStatus(result?.code),
        result?.message ?? "debug 操作失败",
        result?.code ?? "DEBUG_FAILED",
      );
    }
    const value = result.value ?? null;
    sendJson(res, status, plainObject(value) ? { ok: true, ...value } : { ok: true, value });
    return true;
  };

  const requireDebugSessions = () => {
    if (!debugSessions) {
      throw new RequestError(503, "debug 模块不可用", "DEBUG_UNAVAILABLE");
    }
    return debugSessions;
  };

  const debugScopeFrom = (body) => {
    if (body.scope !== undefined) return body.scope;
    if (body.route !== undefined) {
      assertRoute(body.route);
      return { type: "route", routeIds: [routeKey(body.route)] };
    }
    if (typeof body.routeId === "string" && body.routeId.trim()) {
      return { type: "route", routeIds: [body.routeId.trim()] };
    }
    return undefined;
  };

  const debugIsActive = async () => {
    if (!debugSessions) return false;
    try {
      const result = await debugSessions.status();
      return Boolean(result?.ok && (result.value?.active || result.value?.closing));
    } catch {
      return false;
    }
  };

  const requireMemoryOperation = (name) => {
    if (!memoryOps || typeof memoryOps[name] !== "function") {
      throw new RequestError(503, "记忆服务不可用", "MEMORY_UNAVAILABLE");
    }
  };

  const memoryKeyFromQuery = (
    requestUrl,
    config,
    { allowScopeKey = false, fallbackOwner = true } = {},
  ) => {
    const raw =
      requestUrl.searchParams.get("key") ??
      (allowScopeKey ? requestUrl.searchParams.get("scopeKey") : null);
    if (raw === null || raw === "") {
      if (fallbackOwner) return ownerMemoryKey(config);
      throw new RequestError(400, "记忆范围无效", "VALIDATION_ERROR");
    }
    return parseMemoryKey(raw, config);
  };

  const memoryReadPayload = async (
    requestUrl,
    { allowScopeKey = false, allowLimit = false } = {},
  ) => {
    const config = await getConfig();
    const key = memoryKeyFromQuery(requestUrl, config, { allowScopeKey });
    const storedScopes =
      typeof store.memoryScopes === "function" ? await store.memoryScopes() : [];
    if (key !== ownerMemoryKey(config) && !storedScopes.includes(key)) {
      throw new RequestError(404, "记忆范围不存在", "MEMORY_SCOPE_NOT_FOUND");
    }
    let limit = null;
    if (allowLimit) {
      const raw = requestUrl.searchParams.get("limit");
      if (raw !== null && raw !== "") {
        if (!/^\d+$/.test(raw)) {
          throw new RequestError(400, "limit 必须是正整数", "VALIDATION_ERROR");
        }
        limit = Number(raw);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
          throw new RequestError(400, "limit 必须是 1..1000 的整数", "VALIDATION_ERROR");
        }
      }
    }
    requireMemoryOperation("read");
    const access = consoleMemoryAccess();
    const [listed, scopes] = await Promise.all([
      memoryOps.read(access, { keys: [key], limit, includeCandidate: true }),
      memoryScopesWithMeta(store, memoryOps, access, config),
    ]);
    const memories = Array.isArray(listed.items) ? listed.items : [];
    const scope = parseMemoryScopeKey(key);
    return {
      memories,
      owner: OWNER_ID,
      key,
      scope: { ...scope, label: memoryScopeLabel(scope) },
      scopes,
      count: memories.length,
      enabled: config.memory?.enabled !== false,
      autoExtract: config.memory?.autoExtract !== false,
      minImportance: config.memory?.minImportance ?? 7,
      maxPerKey: config.memory?.maxPerKey ?? 50,
      maxInjected: config.memory?.maxInjected ?? 10,
    };
  };

  const memoryWritePayload = async (req) => {
    const body = await readJsonBody(req);
    if (!plainObject(body)) {
      throw new RequestError(400, "记忆格式错误", "VALIDATION_ERROR");
    }
    const config = await getConfig();
    const key = parseMemoryKey(body.key, config);
    const text = requiredText(body.text, "记忆", 2000);
    const type = body.type ?? "fact";
    if (typeof type !== "string" || !MEMORY_TYPE_SET.has(type)) {
      throw new RequestError(400, "记忆类型无效", "VALIDATION_ERROR");
    }
    const importance = body.importance ?? 8;
    if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
      throw new RequestError(400, "记忆重要度必须是 1..10 的整数", "VALIDATION_ERROR");
    }
    requireMemoryOperation("apply");
    const access = consoleMemoryAccess();
    const result = await memoryOps.apply(access, {
      opId:
        typeof body.opId === "string" && body.opId
          ? body.opId
          : `console:memory:${randomUUID()}`,
      key,
      memory: { content: text, type, importance, source: "manual" },
      maxPerScope: config.memory?.maxPerKey ?? 50,
    });
    if (result.status !== "applied" && result.status !== "candidate") {
      throw new RequestError(
        result.status === "conflict" ? 409 : 400,
        "记忆写入被拒绝",
        "MEMORY_WRITE_REJECTED",
      );
    }
    const memory = {
      id: result.memoryId,
      memoryId: result.memoryId,
      key,
      text,
      type,
      importance,
      source: "manual",
      status: result.status === "applied" ? "confirmed" : "candidate",
      revision: result.revision ?? null,
      version: result.revision ?? null,
    };
    return { key, memory };
  };

  const memoryClearPayload = async (
    requestUrl,
    { allowScopeKey = false } = {},
  ) => {
    const config = await getConfig();
    const key = memoryKeyFromQuery(requestUrl, config, { allowScopeKey });
    if (!memoryOps || typeof memoryOps.clear !== "function") {
      throw new RequestError(503, "记忆清空功能不可用", "MEMORY_UNAVAILABLE");
    }
    const access = consoleMemoryAccess();
    const cleared = await memoryOps.clear(access, {
      opId: `console:clear:${randomUUID()}`,
      key,
      reason: "clear",
    });
    if (cleared.status !== "applied") {
      throw new RequestError(
        cleared.status === "conflict" ? 409 : 400,
        "记忆清空被拒绝",
        "MEMORY_CLEAR_REJECTED",
      );
    }
    const removed = Number(cleared.removedCount) || 0;
    const scope = parseMemoryScopeKey(key);
    if (userUnderstanding && typeof userUnderstanding.clearUser === "function") {
      for (const event of understandingEventsForMemoryScope(scope, config)) {
        await userUnderstanding.clearUser(event);
      }
    }
    return { key, removed };
  };

  const memoryForgetPayload = async (
    id,
    requestUrl,
    { allowScopeKey = false } = {},
  ) => {
    const config = await getConfig();
    const key = memoryKeyFromQuery(requestUrl, config, { allowScopeKey });
    requireMemoryOperation("forget");
    const access = consoleMemoryAccess();
    const result = await memoryOps.forget(access, {
      opId: `console:forget:${randomUUID()}`,
      memoryId: id,
      key,
      reason: "forget",
    });
    const removed = result.status === "applied" || result.removed === true;
    return { removed, key };
  };

  const requireProfileService = (method) => {
    if (!profileService || typeof profileService[method] !== "function") {
      throw new RequestError(
        503,
        "画像服务不可用：服务端未装配 ProfileService",
        "PROFILE_UNAVAILABLE",
      );
    }
    return profileService;
  };

  const requirePersonaDraftService = (method) => {
    if (
      !personaDraftService ||
      typeof personaDraftService[method] !== "function"
    ) {
      throw new RequestError(
        503,
        "人格草稿服务不可用：服务端未装配 PersonaDraftService",
        "PERSONA_DRAFTS_UNAVAILABLE",
      );
    }
    return personaDraftService;
  };

  const decodeMemoryId = (segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      throw new RequestError(400, "记忆 ID 无效", "VALIDATION_ERROR");
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const requestUrl = new URL(req.url, "http://127.0.0.1");
      if (!requestUrl.pathname.startsWith("/api/")) {
        await serveStatic(req, res, path.resolve(publicDir));
        return;
      }

      assertRequestBoundary(req);
      requireBearer(req, token);
      const route = requestUrl.pathname;
      const requiredScope = requiredScopeForRoute(req.method, route);
      if (!allowedConsoleScopes.has(requiredScope)) {
        throw new RequestError(
          403,
          "当前控制台令牌不具备该操作权限",
          "FORBIDDEN_SCOPE",
        );
      }
      if (
        route === CUTOVER_API_PREFIX ||
        route.startsWith(`${CUTOVER_API_PREFIX}/`)
      ) {
        if (!cutoverRoutes) {
          sendJson(res, 503, {
            ok: false,
            error: {
              code: "CUTOVER_UNAVAILABLE",
              message: "恢复/切换管理不可用：服务端未装配 CutoverService",
            },
          });
          return;
        }
        const handled = await cutoverRoutes(req, res);
        if (handled) return;
        sendJson(res, 404, {
          ok: false,
          error: { code: "ROUTE_NOT_FOUND", message: "未知恢复/切换管理路由" },
        });
        return;
      }
      const bridgePlane =
        getConfig()?.bridges?.controlPlane === "modules" ? "modules" : "legacy";
      if (
        route === BRIDGE_API_PREFIX ||
        route.startsWith(`${BRIDGE_API_PREFIX}/`)
      ) {
        if (bridgePlane === "modules") {
          if (!bridgeRoutes) {
            sendJson(res, 503, {
              ok: false,
              error: {
                code: "BRIDGE_CONTROL_PLANE_UNAVAILABLE",
                message: "bridges.controlPlane=modules 需要服务端装配 BridgeModuleManager",
              },
            });
            return;
          }
          const handled = await bridgeRoutes(req, res);
          if (handled) return;
          sendJson(res, 404, {
            ok: false,
            error: { code: "ROUTE_NOT_FOUND", message: "未知桥接管理路由" },
          });
          return;
        }
      }
      if (route.startsWith("/api/governance/")) {
        const handled = await handleGovernanceApi(req, res, route, requestUrl);
        if (handled) return;
      }

      if (route === "/api/bridges") {
        requireMethod(req, "GET");
        const bridgeManager = adapters.onebot;
        if (!bridgeManager || typeof bridgeManager.status !== "function") {
          sendJson(res, 200, {
            ok: false,
            available: false,
            reason: "服务端未装配 Bridge 管理",
            modules: listBridgeModules(),
          });
          return;
        }
        const status = await bridgeManager.status();
        const declared =
          typeof bridgeManager.configEffective === "function"
            ? publicConfig(await bridgeManager.configEffective())
            : null;
        sendJson(res, 200, {
          ok: true,
          available: true,
          mode: typeof status?.mode === "string" ? status.mode : "legacy",
          declared,
          status,
          modules: listBridgeModules(),
        });
        return;
      }

      const bridgeActionMatch = /^\/api\/bridges\/instances\/([^/]+)\/(start|stop|switch)$/.exec(
        route,
      );
      if (bridgeActionMatch) {
        requireMethod(req, "POST");
        const bridgeManager = adapters.onebot;
        const action = bridgeActionMatch[2];
        const managerMethod =
          action === "switch"
            ? bridgeManager?.switchTo
            : bridgeManager?.[`${action}Instance`];
        if (
          !bridgeManager ||
          typeof managerMethod !== "function" ||
          typeof bridgeManager.status !== "function"
        ) {
          throw new RequestError(503, "Bridge 管理不可用", "BRIDGE_UNAVAILABLE");
        }
        let instanceId;
        try {
          instanceId = decodeURIComponent(bridgeActionMatch[1]).trim();
        } catch {
          throw new RequestError(
            400,
            "实例 ID 编码无效",
            "BRIDGE_INSTANCE_ID_INVALID",
          );
        }
        if (!instanceId) {
          throw new RequestError(
            400,
            "实例 ID 不能为空",
            "BRIDGE_INSTANCE_ID_INVALID",
          );
        }
        const body =
          action === "switch" ? await readOptionalJsonBody(req) : {};
        if (!plainObject(body)) {
          throw new RequestError(
            400,
            "请求体必须是 JSON 对象",
            "VALIDATION_ERROR",
          );
        }
        const options = {};
        if (action === "switch") {
          if (body.expectedAccountId !== undefined && body.expectedAccountId !== null) {
            if (typeof body.expectedAccountId !== "string") {
              throw new RequestError(
                400,
                "expectedAccountId 必须是字符串",
                "VALIDATION_ERROR",
              );
            }
            const expected = body.expectedAccountId.trim();
            if (expected) options.expectedAccountId = expected;
          }
          if (body.timeoutMs !== undefined && body.timeoutMs !== null) {
            if (!Number.isSafeInteger(body.timeoutMs) || body.timeoutMs <= 0) {
              throw new RequestError(
                400,
                "timeoutMs 必须是正整数",
                "VALIDATION_ERROR",
              );
            }
            options.timeoutMs = body.timeoutMs;
          }
        }
        try {
          if (action === "start") {
            const status = await bridgeManager.startInstance(instanceId);
            const instance = bridgeInstanceFromStatus(status, instanceId);
            sendJson(res, 200, {
              ok: true,
              action: "start",
              instanceId,
              ready: instance?.ready === true,
              instance,
              status,
            });
            return;
          }
          if (action === "stop") {
            const status = await bridgeManager.stopInstance(instanceId);
            const instance = bridgeInstanceFromStatus(status, instanceId);
            sendJson(res, 200, {
              ok: true,
              action: "stop",
              instanceId,
              running: instance?.running === true,
              instance,
              status,
            });
            return;
          }
          const result = await bridgeManager.switchTo(instanceId, options);
          const status = await bridgeManager.status();
          sendJson(res, 200, {
            ok:
              result?.status === "switched" ||
              result?.status === "already-owner",
            action: "switch",
            instanceId,
            result,
            status,
          });
          return;
        } catch (error) {
          throw bridgeActionError(error);
        }
      }

      if (route === "/api/status" && req.method === "GET") {
        const config = await getConfig();
        const statuses = await Promise.all([
          engine.status?.(),
          safeStatus(adapters.qq),
          safeStatus(adapters.onebot),
          safeStatus(qzone),
          safeStatus(autonomy),
        ]);
        const debugStatus = debugSessions
          ? ((await debugSessions.status())?.value ?? null)
          : null;
        sendJson(res, 200, {
          server: {
            state: "running",
            bind: "127.0.0.1",
            port: req.socket.localPort,
          },
          demo: config.demo === true || !config.ai?.apiKey,
          paused: config.policy?.paused === true,
          ai: {
            ready: Boolean(config.ai?.apiKey),
            model: config.ai?.model,
            baseUrl: config.ai?.baseUrl,
          },
          aiReady: Boolean(config.ai?.apiKey),
          channels: {
            qq: statuses[1],
            onebot: statuses[2],
            qzone: statuses[3],
          },
          qq: statuses[1],
          onebot: statuses[2],
          qzone: statuses[3],
          autonomy: statuses[4],
          engine: statuses[0],
          debug: debugStatus,
          note: "仅监听 127.0.0.1；连接与发布状态均来自实际适配器。",
        });
        return;
      }

      if (route === "/api/stickers" && req.method === "GET") {
        if (!stickers || typeof stickers.listPublic !== "function") {
          throw new RequestError(503, "表情库模块不可用", "STICKERS_UNAVAILABLE");
        }
        const config = await getConfig();
        const items = await stickers.listPublic();
        const stats =
          typeof stickers.status === "function" ? stickers.status() : { rejected: 0 };
        sendJson(res, 200, {
          ok: true,
          count: items.length,
          maxItems: config.stickers?.maxItems ?? null,
          maxFileSizeBytes: config.stickers?.maxFileSizeBytes ?? null,
          enabled: config.stickers?.enabled !== false,
          autoCollect: config.stickers?.autoCollect !== false,
          rejected: Number(stats?.rejected ?? 0),
          items,
        });
        return;
      }

      if (route === "/api/stickers/upload" && req.method === "POST") {
        if (!stickers || typeof stickers.addUploaded !== "function") {
          throw new RequestError(503, "表情库模块不可用", "STICKERS_UNAVAILABLE");
        }
        const body = await readJsonBody(req, MAX_STICKER_UPLOAD_BYTES);
        if (!plainObject(body)) {
          throw new RequestError(400, "上传请求格式错误", "VALIDATION_ERROR");
        }
        const fileName = String(body.fileName ?? "").trim();
        if (fileName.length > 200) {
          throw new RequestError(400, "文件名过长", "VALIDATION_ERROR");
        }
        const raw = typeof body.data === "string" ? body.data : "";
        const encoded = (raw.startsWith("data:") ? raw.slice(raw.indexOf(",") + 1) : raw)
          .replace(/\s+/gu, "");
        if (!encoded || !/^[A-Za-z0-9+/=]+$/u.test(encoded)) {
          throw new RequestError(400, "图片数据无效", "VALIDATION_ERROR");
        }
        const bytes = Buffer.from(encoded, "base64");
        const summary = typeof body.summary === "string" ? body.summary.slice(0, 240) : "";
        const tags = Array.isArray(body.tags)
          ? body.tags
              .filter((item) => typeof item === "string")
              .map((item) => item.trim())
              .filter(Boolean)
              .slice(0, 8)
          : [];
        if (!tags.length) {
          throw new RequestError(400, "手动上传至少填写一个标签", "VALIDATION_ERROR");
        }
        const category = body.category === "interesting" ? "interesting" : "cute";
        const result = await stickers.addUploaded({
          bytes,
          fileName,
          summary,
          tags,
          category,
          config: await getConfig(),
        });
        if (!result.ok) throw stickerUploadError(result.reason);
        const items = await stickers.listPublic();
        const item = items.find((entry) => entry.id === result.entry.id) ?? null;
        sendJson(res, 201, { ok: true, item });
        return;
      }

      const stickerImageMatch = /^\/api\/stickers\/([^/]+)\/image$/u.exec(route);
      if (stickerImageMatch && req.method === "GET") {
        if (!stickers || typeof stickers.fileFor !== "function") {
          throw new RequestError(503, "表情库模块不可用", "STICKERS_UNAVAILABLE");
        }
        let id;
        try {
          id = decodeURIComponent(stickerImageMatch[1]);
        } catch {
          throw new RequestError(400, "表情 ID 无效", "VALIDATION_ERROR");
        }
        const found = await stickers.fileFor(id);
        if (!found) throw new RequestError(404, "表情不存在", "STICKER_NOT_FOUND");
        let info;
        try {
          info = await stat(found.filePath);
        } catch (error) {
          if (error?.code === "ENOENT") {
            throw new RequestError(404, "表情不存在", "STICKER_NOT_FOUND");
          }
          throw error;
        }
        if (!info.isFile()) {
          throw new RequestError(404, "表情不存在", "STICKER_NOT_FOUND");
        }
        res.writeHead(200, {
          ...securityHeaders(found.contentType),
          "content-length": String(info.size),
          "cache-control": "no-store",
        });
        createReadStream(found.filePath).on("error", () => res.destroy()).pipe(res);
        return;
      }

      const stickerMatch = /^\/api\/stickers\/([^/]+)$/u.exec(route);
      if (stickerMatch && req.method === "PATCH") {
        if (!stickers || typeof stickers.updateTags !== "function") {
          throw new RequestError(503, "表情库模块不可用", "STICKERS_UNAVAILABLE");
        }
        let id;
        try {
          id = decodeURIComponent(stickerMatch[1]);
        } catch {
          throw new RequestError(400, "表情 ID 无效", "VALIDATION_ERROR");
        }
        const body = await readJsonBody(req);
        if (!plainObject(body) || !Array.isArray(body.tags)) {
          throw new RequestError(400, "标签格式错误", "VALIDATION_ERROR");
        }
        if (body.tags.some((item) => typeof item !== "string")) {
          throw new RequestError(400, "标签格式错误", "VALIDATION_ERROR");
        }
        const updated = await stickers.updateTags(id, body.tags);
        if (!updated) throw new RequestError(404, "表情不存在", "STICKER_NOT_FOUND");
        sendJson(res, 200, { ok: true, item: updated });
        return;
      }

      if (stickerMatch && req.method === "DELETE") {
        if (!stickers || typeof stickers.remove !== "function") {
          throw new RequestError(503, "表情库模块不可用", "STICKERS_UNAVAILABLE");
        }
        let id;
        try {
          id = decodeURIComponent(stickerMatch[1]);
        } catch {
          throw new RequestError(400, "表情 ID 无效", "VALIDATION_ERROR");
        }
        const removed = await stickers.remove(id);
        if (!removed) throw new RequestError(404, "表情不存在", "STICKER_NOT_FOUND");
        sendJson(res, 200, { ok: true, id });
        return;
      }

      if (route === "/api/debug/status" && req.method === "GET") {
        debugRespond(res, await requireDebugSessions().status());
        return;
      }

      if (route === "/api/debug/start" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "debug 启动请求必须是对象", "VALIDATION_ERROR");
        }
        if (body.confirmed !== true) {
          throw new RequestError(
            400,
            "启动调试会话需要显式确认",
            "CONFIRMATION_REQUIRED",
          );
        }
        const result = await requireDebugSessions().start({
          scope: debugScopeFrom(body),
          durationMinutes: body.durationMinutes,
          ignoreCost: body.ignoreCost,
          overrides: body.overrides,
        });
        debugRespond(res, result, 201);
        return;
      }

      const debugStopMatch = /^\/api\/debug\/([^/]+)\/stop$/u.exec(route);
      if (debugStopMatch && req.method === "POST") {
        let sessionId;
        try {
          sessionId = decodeURIComponent(debugStopMatch[1]);
        } catch {
          throw new RequestError(400, "debug 会话 ID 无效", "VALIDATION_ERROR");
        }
        const body = await readOptionalJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "debug 停止请求必须是对象", "VALIDATION_ERROR");
        }
        const result = await requireDebugSessions().stop(sessionId, {
          reason: typeof body.reason === "string" ? body.reason : "manual",
        });
        debugRespond(res, result);
        return;
      }

      const debugPatchMatch = /^\/api\/debug\/([^/]+)$/u.exec(route);
      if (debugPatchMatch && req.method === "PATCH") {
        let sessionId;
        try {
          sessionId = decodeURIComponent(debugPatchMatch[1]);
        } catch {
          throw new RequestError(400, "debug 会话 ID 无效", "VALIDATION_ERROR");
        }
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "debug 更新请求必须是对象", "VALIDATION_ERROR");
        }
        if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
          throw new RequestError(
            400,
            "debug 更新必须携带正整数 expectedVersion",
            "VALIDATION_ERROR",
          );
        }
        const changes = { expectedVersion: body.expectedVersion };
        for (const key of ["overrides", "ignoreCost", "durationMinutes"]) {
          if (Object.hasOwn(body, key)) changes[key] = body[key];
        }
        const result = await requireDebugSessions().update(sessionId, changes);
        debugRespond(res, result);
        return;
      }

      if (route === "/api/config" && req.method === "GET") {
        sendJson(res, 200, publicConfig(await getConfig()));
        return;
      }

      if (route === "/api/runtime" && req.method === "GET") {
        sendJson(res, 200, await consoleView.runtime());
        return;
      }

      if (route === "/api/settings" && req.method === "GET") {
        const config = await getConfig();
        // metadata.secret 是布尔可见性标记，不是秘密值；此响应只含公开配置与
        // 静态元数据，跳过按键名脱敏，避免把 secret 标记本身替换成 [redacted]。
        sendJson(
          res,
          200,
          {
            ok: true,
            schemaVersion: CONFIG_SCHEMA_VERSION,
            version: config.version,
            config: publicConfig(config),
            metadata: configMetadata(),
            presets: configPresets(),
          },
          {},
          { redact: false },
        );
        return;
      }

      if (route === "/api/settings" && req.method === "PATCH") {
        if (await debugIsActive()) {
          throw new RequestError(
            409,
            "debug 会话期间正常配置只读；请先停止 debug",
            "DEBUG_CONFIG_LOCKED",
          );
        }
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "配置更新请求必须是对象", "VALIDATION_ERROR");
        }
        if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
          throw new RequestError(
            400,
            "expectedVersion 必须是正整数",
            "VALIDATION_ERROR",
          );
        }
        if (!plainObject(body.patch)) {
          throw new RequestError(400, "patch 必须是对象", "VALIDATION_ERROR");
        }
        if (
          Object.hasOwn(body.patch, "version") ||
          Object.hasOwn(body.patch, "schemaVersion")
        ) {
          throw new RequestError(
            400,
            "patch 不能覆盖版本元数据",
            "RESERVED_FIELD",
          );
        }
        let saved;
        try {
          saved = await saveConfig(stateRoot, body.patch, {
            expectedVersion: body.expectedVersion,
          });
        } catch (error) {
          if (error instanceof ConfigVersionConflictError) {
            throw new RequestError(409, error.message, "VERSION_CONFLICT");
          }
          if (error instanceof TypeError) {
            throw new RequestError(400, error.message, "VALIDATION_ERROR");
          }
          throw error;
        }
        await configChanged?.(saved);
        sendJson(res, 200, {
          ok: true,
          version: saved.version,
          config: publicConfig(saved),
          effectiveAt: new Date().toISOString(),
          transportRestartRequired:
            Object.hasOwn(body.patch, "qq") || Object.hasOwn(body.patch, "onebot"),
        });
        return;
      }

      if (route === "/api/console/memory") {
        if (req.method === "GET") {
          const payload = await memoryReadPayload(requestUrl, {
            allowScopeKey: true,
            allowLimit: true,
          });
          sendJson(res, 200, payload);
          return;
        }
        if (req.method === "POST") {
          const payload = await memoryWritePayload(req);
          sendJson(res, 201, { ok: true, ...payload });
          return;
        }
        if (req.method === "DELETE") {
          const memoryId =
            requestUrl.searchParams.get("memoryId") ??
            requestUrl.searchParams.get("id");
          if (memoryId !== null && memoryId !== "") {
            const { removed, key } = await memoryForgetPayload(
              memoryId,
              requestUrl,
              { allowScopeKey: true },
            );
            sendJson(
              res,
              removed ? 200 : 404,
              removed
                ? { ok: true, key }
                : { error: "记忆不存在", code: "MEMORY_NOT_FOUND" },
            );
            return;
          }
          const payload = await memoryClearPayload(requestUrl, {
            allowScopeKey: true,
          });
          sendJson(res, 200, { ok: true, ...payload });
          return;
        }
        requireMethod(req, "GET");
      }

      const consoleMemoryMatch = /^\/api\/console\/memory\/([^/]+)$/.exec(route);
      if (consoleMemoryMatch) {
        requireMethod(req, "DELETE");
        const id = decodePathSegment(consoleMemoryMatch[1]);
        const { removed, key } = await memoryForgetPayload(id, requestUrl, {
          allowScopeKey: true,
        });
        sendJson(
          res,
          removed ? 200 : 404,
          removed
            ? { ok: true, key }
            : { error: "记忆不存在", code: "MEMORY_NOT_FOUND" },
        );
        return;
      }

      if (route === "/api/console/profiles" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "画像写入格式错误", "VALIDATION_ERROR");
        }
        const action = body.action;
        if (typeof action !== "string" || !PROFILE_WRITE_ACTIONS.has(action)) {
          throw new RequestError(
            400,
            "action 必须是 ingest、correct 或 forget",
            "VALIDATION_ERROR",
          );
        }
        const input = { ...body };
        delete input.action;
        if (
          action !== "ingest" &&
          (!Number.isInteger(input.expectedRev) || input.expectedRev < 1)
        ) {
          throw new RequestError(
            400,
            "expectedRev 必须是正整数",
            "VALIDATION_ERROR",
          );
        }
        const service = requireProfileService(action);
        const access = consoleMemoryAccess();
        const result = await service[action](access, input);
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          throw new Error("ProfileService 返回结果无效");
        }
        const failure = profileWriteFailure(result);
        if (failure) {
          sendJson(res, failure.status, failure.payload);
          return;
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (route === "/api/console/profiles") {
        requireMethod(req, "GET");
        const service = requireProfileService("view");
        const subjectKey = (
          requestUrl.searchParams.get("subjectKey") ?? ""
        ).trim();
        if (!subjectKey) {
          throw new RequestError(
            400,
            "subjectKey 不能为空",
            "VALIDATION_ERROR",
          );
        }
        const input = { subjectKey };
        for (const name of ["scenario", "query", "personaId"]) {
          const value = requestUrl.searchParams.get(name);
          if (value !== null) input[name] = value;
        }
        for (const name of ["charBudget", "limit"]) {
          const raw = requestUrl.searchParams.get(name);
          if (raw === null || raw === "") continue;
          if (!/^\d+$/.test(raw)) {
            throw new RequestError(
              400,
              `${name} 必须是正整数`,
              "VALIDATION_ERROR",
            );
          }
          const number = Number(raw);
          if (!Number.isSafeInteger(number) || number < 1) {
            throw new RequestError(
              400,
              `${name} 必须是正整数`,
              "VALIDATION_ERROR",
            );
          }
          input[name] = number;
        }
        const kinds = requestUrl.searchParams
          .getAll("kinds")
          .flatMap((value) => value.split(","))
          .map((value) => value.trim())
          .filter(Boolean);
        if (kinds.length) input.kinds = kinds;
        const access = consoleMemoryAccess();
        const view = await service.view(access, input);
        sendJson(res, 200, { ok: true, ...view });
        return;
      }

      const consoleProfileMatch =
        /^\/api\/console\/profiles\/([^/]+)\/(history|explain)$/.exec(route);
      if (consoleProfileMatch) {
        requireMethod(req, "GET");
        const fieldId = decodePathSegment(consoleProfileMatch[1]);
        const action = consoleProfileMatch[2];
        const service = requireProfileService(action);
        const access = consoleMemoryAccess();
        const result = await service[action](access, { fieldId });
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (route === "/api/console/persona/drafts") {
        if (req.method === "GET") {
          const service = requirePersonaDraftService("listDrafts");
          const personaId = (requestUrl.searchParams.get("personaId") ?? "").trim();
          const result = await service.listDrafts(
            personaId ? { personaId } : {},
          );
          sendPersonaDraftResult(res, result);
          return;
        }
        if (req.method === "POST") {
          const service = requirePersonaDraftService("createDraft");
          const body = await readJsonBody(req);
          if (!plainObject(body)) {
            throw new RequestError(400, "请求体必须是 JSON 对象", "VALIDATION_ERROR");
          }
          const result = await service.createDraft(body);
          sendPersonaDraftResult(res, result);
          return;
        }
        throw new RequestError(405, "请求方法不受支持", "METHOD_NOT_ALLOWED");
      }

      const personaDraftMaterialsMatch =
        /^\/api\/console\/persona\/drafts\/([^/]+)\/materials$/.exec(route);
      if (personaDraftMaterialsMatch) {
        requireMethod(req, "GET");
        const draftId = decodeDraftIdSegment(personaDraftMaterialsMatch[1]);
        const service = requirePersonaDraftService("getDraftMaterials");
        const result = await service.getDraftMaterials(draftId);
        sendPersonaDraftResult(res, result);
        return;
      }

      const personaDraftApproveMatch =
        /^\/api\/console\/persona\/drafts\/([^/]+)\/approve$/.exec(route);
      if (personaDraftApproveMatch) {
        requireMethod(req, "POST");
        const draftId = decodeDraftIdSegment(personaDraftApproveMatch[1]);
        const service = requirePersonaDraftService("approveDraft");
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "请求体必须是 JSON 对象", "VALIDATION_ERROR");
        }
        const result = await service.approveDraft(draftId, body);
        sendPersonaDraftResult(res, result);
        return;
      }

      const personaDraftItemMatch =
        /^\/api\/console\/persona\/drafts\/([^/]+)$/.exec(route);
      if (personaDraftItemMatch) {
        if (req.method !== "GET" && req.method !== "PATCH") {
          throw new RequestError(405, "请求方法不受支持", "METHOD_NOT_ALLOWED");
        }
        const draftId = decodeDraftIdSegment(personaDraftItemMatch[1]);
        if (req.method === "GET") {
          const service = requirePersonaDraftService("getDraft");
          const result = await service.getDraft(draftId);
          sendPersonaDraftResult(res, result);
          return;
        }
        const service = requirePersonaDraftService("updateDraft");
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "请求体必须是 JSON 对象", "VALIDATION_ERROR");
        }
        const result = await service.updateDraft(draftId, body);
        sendPersonaDraftResult(res, result);
        return;
      }

      if (route.startsWith("/api/console/persona/drafts/")) {
        throw new RequestError(404, "接口不存在", "NOT_FOUND");
      }

      if (route === "/api/console/persona") {
        if (req.method === "GET") {
          try {
            sendJson(res, 200, await consoleView.effectivePersona());
          } catch (error) {
            throw toRequestError(error);
          }
          return;
        }
        if (req.method === "POST") {
          if (
            !personaPublishService ||
            typeof personaPublishService.publish !== "function"
          ) {
            throw new RequestError(
              503,
              "人格发布不可用：服务端未装配 PersonaPublishService",
              "PERSONA_PUBLISH_UNAVAILABLE",
            );
          }
          const body = await readJsonBody(req);
          const result = await personaPublishService.publish(body);
          if (!result || typeof result !== "object") {
            throw new Error("PersonaPublishService.publish 返回结果无效");
          }
          if (result.ok === true) {
            const value = result.value;
            sendJson(
              res,
              200,
              plainObject(value) ? { ok: true, ...value } : { ok: true, value: value ?? null },
            );
            return;
          }
          const status =
            Number.isInteger(result.status) &&
            result.status >= 400 &&
            result.status < 600
              ? result.status
              : String(result.code ?? "").includes("NOT_FOUND")
                ? 404
                : 400;
          sendJson(res, status, {
            ok: false,
            ...(typeof result.code === "string" && result.code
              ? { code: result.code }
              : { code: "PERSONA_PUBLISH_FAILED" }),
            ...(typeof result.message === "string" && result.message
              ? { message: result.message }
              : { message: "人格发布失败" }),
            ...(typeof result.retryable === "boolean"
              ? { retryable: result.retryable }
              : {}),
          });
          return;
        }
        requireMethod(req, "GET");
      }

      if (route === "/api/console/tasks") {
        requireMethod(req, "GET");
        if (!candidateService || typeof candidateService.viewAll !== "function") {
          throw new RequestError(
            503,
            "任务只读视图不可用：服务端未装配 CandidateService",
            "CANDIDATE_UNAVAILABLE",
          );
        }
        const view = await candidateService.viewAll();
        sendJson(
          res,
          200,
          plainObject(view) ? { ok: true, ...view } : { ok: true, value: view },
        );
        return;
      }

      if (route === "/api/console/extensions") {
        if (req.method === "PATCH") {
          const body = await readJsonBody(req);
          if (!plainObject(body)) {
            throw new RequestError(
              400,
              "扩展配置更新请求必须是对象",
              "VALIDATION_ERROR",
            );
          }
          for (const key of Object.keys(body)) {
            if (!EXTENSION_PATCH_BODY_FIELDS.has(key)) {
              throw new RequestError(
                400,
                `扩展配置更新不支持字段 ${key}`,
                "VALIDATION_ERROR",
              );
            }
          }
          const buildPatch = EXTENSION_CONFIG_PATCH_BUILDERS.get(body.extensionId);
          if (!buildPatch) {
            throw new RequestError(
              400,
              "extensionId 必须是 vector、qzone-space、media-input 或 media-generation",
              "VALIDATION_ERROR",
            );
          }
          if (typeof body.enabled !== "boolean") {
            throw new RequestError(400, "enabled 必须是布尔值", "VALIDATION_ERROR");
          }
          if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
            throw new RequestError(
              400,
              "expectedVersion 必须是正整数",
              "VALIDATION_ERROR",
            );
          }
          if (await debugIsActive()) {
            throw new RequestError(
              409,
              "debug 会话期间正常配置只读；请先停止 debug",
              "DEBUG_CONFIG_LOCKED",
            );
          }
          let saved;
          try {
            saved = await saveConfig(stateRoot, buildPatch(body.enabled), {
              expectedVersion: body.expectedVersion,
            });
          } catch (error) {
            if (error instanceof ConfigVersionConflictError) {
              throw new RequestError(409, error.message, "VERSION_CONFLICT");
            }
            if (error instanceof TypeError) {
              throw new RequestError(400, error.message, "VALIDATION_ERROR");
            }
            throw error;
          }
          await configChanged?.(saved);
          sendJson(res, 200, {
            ok: true,
            extensionId: body.extensionId,
            enabled: body.enabled,
            version: saved.version,
            config: publicConfig(saved),
            effectiveAt: new Date().toISOString(),
          });
          return;
        }
        requireMethod(req, "GET");
        if (
          !extensionCapabilities ||
          typeof extensionCapabilities.list !== "function"
        ) {
          throw new RequestError(
            503,
            "扩展能力视图不可用：服务端未装配 ExtensionCapabilities",
            "EXTENSION_UNAVAILABLE",
          );
        }
        const extensions = await extensionCapabilities.list();
        if (!Array.isArray(extensions)) {
          throw new RequestError(
            503,
            "扩展能力服务返回结果无效",
            "EXTENSION_UNAVAILABLE",
          );
        }
        sendJson(res, 200, { ok: true, extensions });
        return;
      }

      if (route === "/api/console" && req.method === "GET") {
        sendJson(res, 200, { ok: true, sections: await consoleView.sections() });
        return;
      }

      if (
        route === "/api/console/persona/effective" &&
        req.method === "GET"
      ) {
        try {
          sendJson(res, 200, await consoleView.effectivePersona());
        } catch (error) {
          throw toRequestError(error);
        }
        return;
      }

      if (route === "/api/console/objects" && req.method === "GET") {
        const query = {
          kind: requestUrl.searchParams.get("kind") ?? undefined,
          q: requestUrl.searchParams.get("q") ?? undefined,
          cursor: requestUrl.searchParams.get("cursor") ?? undefined,
          limit: requestUrl.searchParams.get("limit") ?? undefined,
        };
        try {
          sendJson(res, 200, { ok: true, ...(await consoleView.objects(query)) });
        } catch (error) {
          throw toRequestError(error);
        }
        return;
      }

      const contextsMatch = route.match(
        /^\/api\/console\/objects\/([^/]+)\/contexts$/,
      );
      if (contextsMatch && req.method === "GET") {
        const objectId = decodePathSegment(contextsMatch[1]);
        const query = {
          kind: requestUrl.searchParams.get("kind") ?? undefined,
          cursor: requestUrl.searchParams.get("cursor") ?? undefined,
          limit: requestUrl.searchParams.get("limit") ?? undefined,
        };
        try {
          sendJson(res, 200, {
            ok: true,
            ...(await consoleView.contexts(objectId, query)),
          });
        } catch (error) {
          throw toRequestError(error);
        }
        return;
      }

      const activityMatch = route.match(/^\/api\/console\/activity\/([^/]+)$/);
      if (activityMatch && req.method === "GET") {
        const recordId = decodePathSegment(activityMatch[1]);
        try {
          sendJson(res, 200, {
            ok: true,
            ...(await consoleView.activity(recordId)),
          });
        } catch (error) {
          throw toRequestError(error);
        }
        return;
      }

      if (
        (route === "/api/ledger" || route === "/api/ledger/export") &&
        req.method === "GET"
      ) {
        const query = {
          routeId: requestUrl.searchParams.get("routeId") ?? undefined,
          userId: requestUrl.searchParams.get("userId") ?? undefined,
          from: requestUrl.searchParams.get("from") ?? undefined,
          to: requestUrl.searchParams.get("to") ?? undefined,
          cursor: requestUrl.searchParams.get("cursor") ?? undefined,
          limit: requestUrl.searchParams.get("limit") ?? undefined,
        };
        try {
          const page =
            route === "/api/ledger/export"
              ? await consoleView.ledgerExport(query)
              : await consoleView.ledgerPage(query);
          sendJson(res, 200, { ok: true, ...page });
        } catch (error) {
          throw toRequestError(error);
        }
        return;
      }

      if (route === "/api/backups" && req.method === "GET") {
        const manager = requireBackupManager();
        const status = await manager.status();
        sendJson(res, 200, { ok: true, ...(plainObject(status) ? status : {}) });
        return;
      }

      if (route === "/api/backup" && req.method === "POST") {
        const manager = requireBackupManager();
        const body = await readOptionalJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "备份请求必须是对象", "VALIDATION_ERROR");
        }
        if (body.kind !== undefined && body.kind !== "manual") {
          throw new RequestError(400, "只支持手动备份 kind=manual", "VALIDATION_ERROR");
        }
        const result = await manager.request({ kind: "manual" });
        sendJson(res, 202, { ok: true, ...(plainObject(result) ? result : {}) });
        return;
      }

      if (route === "/api/backup/uploads" && req.method === "POST") {
        const manager = requireBackupManager();
        if (typeof manager.upload !== "function") {
          throw new RequestError(503, "备份上传不可用", "BACKUP_UNAVAILABLE");
        }
        const body = await readJsonBody(req, MAX_BACKUP_UPLOAD_BYTES);
        if (!plainObject(body) || !Array.isArray(body.files) || body.files.length === 0) {
          throw new RequestError(400, "files 必须是非空数组", "VALIDATION_ERROR");
        }
        const result = await manager.upload({ files: body.files });
        if (!plainObject(result) || typeof result.resourceId !== "string" || !result.resourceId) {
          throw new RequestError(500, "备份上传返回无效资源 ID", "BACKUP_INVALID_RESULT");
        }
        sendJson(res, 200, { ok: true, resourceId: result.resourceId });
        return;
      }

      if (route === "/api/restore/validate" && req.method === "POST") {
        const manager = requireBackupManager();
        if (typeof manager.validate !== "function") {
          throw new RequestError(503, "备份校验不可用", "BACKUP_UNAVAILABLE");
        }
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "恢复校验请求必须是对象", "VALIDATION_ERROR");
        }
        const resourceId = requiredText(body.resourceId, "resourceId", 200);
        const result = await manager.validate({ resourceId });
        sendJson(res, 200, { ok: true, result: result ?? null });
        return;
      }

      if (route === "/api/config" && req.method === "POST") {
        req.resume();
        throw new RequestError(
          410,
          "旧配置写入入口已退役，请使用 PATCH /api/settings",
          "ENDPOINT_RETIRED",
        );
      }

      if (route === "/api/chat" && req.method === "POST") {
        req.resume();
        throw new RequestError(
          410,
          "本机网页聊天入口已退役",
          "ENDPOINT_RETIRED",
        );
      }

      if (route === "/api/memories" && req.method === "GET") {
        sendJson(res, 200, await memoryReadPayload(requestUrl));
        return;
      }

      if (route === "/api/memories" && req.method === "POST") {
        sendJson(res, 201, { ok: true, ...(await memoryWritePayload(req)) });
        return;
      }

      if (route === "/api/memories" && req.method === "DELETE") {
        sendJson(res, 200, {
          ok: true,
          ...(await memoryClearPayload(requestUrl)),
        });
        return;
      }

      const memoryMatch = /^\/api\/memories\/([^/]+)$/.exec(route);
      if (memoryMatch && req.method === "DELETE") {
        const id = decodeMemoryId(memoryMatch[1]);
        const { removed, key } = await memoryForgetPayload(id, requestUrl);
        sendJson(
          res,
          removed ? 200 : 404,
          removed ? { ok: true, key } : { error: "记忆不存在", code: "MEMORY_NOT_FOUND" },
        );
        return;
      }

      if (route === "/api/export" && req.method === "GET") {
        throw new RequestError(
          410,
          "旧导出入口已退役，请使用 /api/ledger/export 与备份服务",
          "ENDPOINT_RETIRED",
        );
      }

      if (route === "/api/import" && req.method === "POST") {
        req.resume();
        throw new RequestError(
          410,
          "旧导入入口已退役，请使用隔离迁移 CLI",
          "ENDPOINT_RETIRED",
        );
      }

      if (route === "/api/qzone/comments/status" && req.method === "GET") {
        if (!qzoneComments || typeof qzoneComments.status !== "function") {
          throw new RequestError(503, "空间评论模块不可用", "QZONE_COMMENTS_UNAVAILABLE");
        }
        sendJson(res, 200, { ok: true, ...qzoneComments.status() });
        return;
      }

      if (route === "/api/qzone/comments/poll" && req.method === "POST") {
        if (!qzoneComments || typeof qzoneComments.pollNow !== "function") {
          throw new RequestError(503, "空间评论模块不可用", "QZONE_COMMENTS_UNAVAILABLE");
        }
        const result = await qzoneComments.pollNow({ manual: true });
        sendJson(res, 200, {
          ok: result?.ok !== false,
          result,
          status: qzoneComments.status(),
        });
        return;
      }

      if (route === "/api/qzone/login" && req.method === "POST") {
        if (!qzone || typeof qzone.login !== "function") {
          throw new RequestError(503, "QQ 空间模块不可用", "QZONE_UNAVAILABLE");
        }
        sendJson(res, 200, await qzone.login());
        return;
      }

      if (route === "/api/qzone/publish" && req.method === "POST") {
        if (!qzone || typeof qzone.publish !== "function") {
          throw new RequestError(503, "QQ 空间模块不可用", "QZONE_UNAVAILABLE");
        }
        const body = await readJsonBody(req);
        if (!plainObject(body)) {
          throw new RequestError(400, "空间发布请求格式错误", "VALIDATION_ERROR");
        }
        const text = requiredText(body.text, "空间正文", 5000);
        const images = normalizeHttpsImages(body.images);
        const ugcRight = Number(body.ugcRight ?? body.ugc_right ?? 4);
        if (![1, 4, 16, 64, 128].includes(ugcRight)) {
          throw new RequestError(400, "可见范围无效", "VALIDATION_ERROR");
        }
        const result = await qzone.publish(text, {
          images,
          ugc_right: ugcRight,
          target_uins: normalizeTargetUins(body.targetUins ?? body.target_uins),
        });
        sendJson(res, 200, result);
        return;
      }

      if (route === "/api/reconnect" && req.method === "POST") {
        if (typeof reconnect !== "function") {
          throw new RequestError(503, "重连服务不可用", "RECONNECT_UNAVAILABLE");
        }
        sendJson(res, 200, { ok: true, ...(await reconnect()) });
        return;
      }

      if (route === "/api/pause" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!plainObject(body) || typeof body.paused !== "boolean") {
          throw new RequestError(400, "paused 必须是布尔值", "VALIDATION_ERROR");
        }
        if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 1) {
          throw new RequestError(
            400,
            "expectedVersion 必须是正整数",
            "VALIDATION_ERROR",
          );
        }
        let saved;
        try {
          saved = await saveConfig(
            stateRoot,
            { policy: { paused: body.paused } },
            { expectedVersion: body.expectedVersion },
          );
        } catch (error) {
          if (error instanceof ConfigVersionConflictError) {
            throw new RequestError(409, error.message, "VERSION_CONFLICT");
          }
          throw error;
        }
        await configChanged?.(saved, { policyOnly: true });
        sendJson(res, 200, { ok: true, paused: saved.policy.paused });
        return;
      }

      throw new RequestError(404, "接口不存在", "NOT_FOUND");
    } catch (error) {
      const safe = asSafeError(error);
      if (safe.status >= 500) {
        try {
          logger?.error?.("HTTP request failed", redactSecrets(String(error?.message ?? error)));
        } catch {
          // Logging must not affect the response.
        }
      }
      sendJson(res, safe.status, safe.payload);
    }
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  Object.defineProperty(server, "consoleToken", {
    configurable: false,
    enumerable: false,
    value: token,
    writable: false,
  });
  return server;
}

function normalizeTargetUins(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 100) {
    throw new RequestError(400, "targetUins 必须是数组", "VALIDATION_ERROR");
  }
  return value.map((item) => {
    const text = String(item ?? "").trim();
    if (!text || text.length > 64) {
      throw new RequestError(400, "targetUins 包含无效值", "VALIDATION_ERROR");
    }
    return text;
  });
}

export async function listenLocal(server, port = 3210) {
  await new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
  return server.address();
}
