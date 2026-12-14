/**
 * 12-Cutover 管理面路由（transport-agnostic router + 可选 HTTP 适配器）。
 *
 * 与 bridge-routes 相同：本模块不自行实现认证，HTTP 适配器必须由调用方注入
 * 现有服务器 authorize（Bearer + Host/Origin 校验）；未注入时拒绝挂载。
 * 服务返回值只会暴露控制面事实、计数与稳定错误码，不暴露正文、路径或秘密。
 */
const CUTOVER_API_PREFIX = "/api/cutover";
const DEFAULT_MAX_BODY_BYTES = 131072;
const BODY_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

class CutoverRouteError extends Error {
  constructor(code, message, status = 400, retryable = false) {
    super(message);
    this.name = "CutoverRouteError";
    this.code = code;
    this.status = status;
    this.retryable = retryable;
  }
}

function routeError(code, message, status = 400) {
  return new CutoverRouteError(code, message, status);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function requireObject(body) {
  if (!isPlainObject(body)) {
    throw routeError("VALIDATION_ERROR", "请求体必须是 JSON 对象", 400);
  }
  return body;
}

function assertService(service) {
  if (
    !service ||
    typeof service.status !== "function" ||
    typeof service.cutover !== "function" ||
    typeof service.rollback !== "function" ||
    typeof service.backupNow !== "function" ||
    typeof service.restoreToNewTarget !== "function"
  ) {
    throw new TypeError("cutover routes 需要 CutoverService 实例");
  }
}

const STATUS_BY_CODE = new Map([
  ["CUTOVER_CONFLICT", 409],
  ["CUTOVER_OPERATION_CONFLICT", 409],
  ["ROLLBACK_UNAVAILABLE", 409],
  ["CUTOVER_ROLLBACK_DIRTY", 409],
  ["RESTORE_GOVERNANCE_PENDING", 409],
  ["TARGET_EXISTS", 409],
  ["FORBIDDEN", 403],
  ["RESTORE_HTTP_DISABLED", 403],
  ["UNAUTHORIZED", 401],
  ["MIGRATION_PREVIEW_UNAVAILABLE", 503],
  ["BACKUP_UNAVAILABLE", 503],
  ["BACKUP_VALIDATION_FAILED", 503],
  ["BACKUP_REQUEST_FAILED", 503],
  ["STATUS_FAILED", 500],
]);

function statusForCode(code) {
  if (STATUS_BY_CODE.has(code)) return STATUS_BY_CODE.get(code);
  if (typeof code === "string" && code.startsWith("INVALID_")) return 400;
  if (typeof code === "string" && code.startsWith("VALIDATION_")) return 400;
  if (typeof code === "string" && code.endsWith("_UNAVAILABLE")) return 503;
  if (typeof code === "string" && code.startsWith("CONTROL_")) return 500;
  if (typeof code === "string" && code.startsWith("BACKUP_")) return 400;
  if (typeof code === "string" && code.startsWith("GOVERNANCE_")) return 409;
  return 400;
}

function serviceResponse(result) {
  if (!isPlainObject(result)) {
    return {
      status: 500,
      body: {
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "服务结果不合法", retryable: false },
      },
    };
  }
  if (result.ok === true) {
    const value = result.value;
    return {
      status: 200,
      body: isPlainObject(value) ? { ok: true, ...value } : { ok: true, value },
    };
  }
  return {
    status: statusForCode(result.code),
    body: {
      ok: false,
      error: {
        code: String(result.code ?? "UNKNOWN"),
        message: String(result.message ?? ""),
        retryable: result.retryable === true,
      },
    },
  };
}

/**
 * 纯路由：无 HTTP/认证副作用，供 HTTP 适配器与隔离测试共用。
 */
export async function routeCutoverApi(
  service,
  { method = "GET", pathname = CUTOVER_API_PREFIX, body = {} } = {},
) {
  assertService(service);
  const verb = String(method).toUpperCase();
  const rawPath = String(pathname);
  const cleanPath = rawPath.length > 1 ? rawPath.replace(/\/+$/, "") : rawPath;
  if (
    cleanPath !== CUTOVER_API_PREFIX &&
    !cleanPath.startsWith(`${CUTOVER_API_PREFIX}/`)
  ) {
    throw routeError("ROUTE_NOT_FOUND", "未知切换管理路由", 404);
  }
  const segments = cleanPath
    .split("/")
    .filter(Boolean)
    .slice(2);
  if (segments.some((segment) => segment.includes(".."))) {
    throw routeError("ROUTE_NOT_FOUND", "未知切换管理路由", 404);
  }
  const requestBody =
    body === undefined || body === null ? {} : requireObject(body);

  if (segments.length === 1 && segments[0] === "status") {
    if (verb !== "GET") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    return serviceResponse(await service.status());
  }

  if (segments.length === 1 && segments[0] === "backup") {
    if (verb === "GET") {
      const status = await service.status();
      if (!isPlainObject(status) || status.ok !== true) return serviceResponse(status);
      return {
        status: 200,
        body: { ok: true, backup: status.value?.backup ?? null },
      };
    }
    if (verb === "POST") {
      return serviceResponse(
        await service.backupNow({
          operationId: requestBody.operationId,
          confirm: requestBody.confirm,
        }),
      );
    }
    throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
  }

  if (segments.length === 1 && segments[0] === "preview-migration") {
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    const result = await service.previewMigration(requestBody);
    if (!isPlainObject(result) || result.ok !== true) return serviceResponse(result);
    return {
      status: 200,
      body: { ok: true, preview: result.value?.preview ?? null },
    };
  }

  if (segments.length === 1 && segments[0] === "switch") {
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    return serviceResponse(
      await service.cutover({
        targetRoot: requestBody.targetRoot,
        expectedRevision: requestBody.expectedRevision,
        operationId: requestBody.operationId,
        maintenance: requestBody.maintenance,
        migration: requestBody.migration,
      }),
    );
  }

  if (segments.length === 1 && segments[0] === "rollback") {
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    return serviceResponse(
      await service.rollback({
        expectedRevision: requestBody.expectedRevision,
        operationId: requestBody.operationId,
        maintenance: requestBody.maintenance,
        confirmOldRootGoverned: requestBody.confirmOldRootGoverned,
      }),
    );
  }

  if (segments.length === 2 && segments[0] === "backup" && segments[1] === "validate") {
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    const result = await service.validateRestoreUpload({
      resourceId: requestBody.resourceId,
    });
    if (!isPlainObject(result) || result.ok !== true) return serviceResponse(result);
    return {
      status: 200,
      body: { ok: true, validation: result.value },
    };
  }

  if (segments.length === 1 && segments[0] === "restore") {
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    if (!service.httpRestoreEnabled) {
      return {
        status: 403,
        body: {
          ok: false,
          error: {
            code: "RESTORE_HTTP_DISABLED",
            message: "HTTP 恢复入口默认关闭，需显式启用",
            retryable: false,
          },
        },
      };
    }
    return serviceResponse(
      await service.restoreToNewTarget({
        backupDir: requestBody.backupDir,
        targetRoot: requestBody.targetRoot,
        revocationsPath: requestBody.revocationsPath,
        operationId: requestBody.operationId,
        maintenance: requestBody.maintenance,
      }),
    );
  }

  throw routeError("ROUTE_NOT_FOUND", "未知切换管理路由", 404);
}

async function defaultReadJsonBody(req, maxBodyBytes = DEFAULT_MAX_BODY_BYTES) {
  const contentType = String(req.headers?.["content-type"] ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (contentType !== "application/json") {
    throw routeError("UNSUPPORTED_MEDIA_TYPE", "请求必须使用 application/json", 415);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBodyBytes) {
      throw routeError("PAYLOAD_TOO_LARGE", "请求体过大", 413);
    }
    chunks.push(buffer);
  }
  if (size === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw routeError("INVALID_JSON", "请求体不是有效 JSON", 400);
  }
  if (!isPlainObject(parsed)) {
    throw routeError("VALIDATION_ERROR", "请求体必须是 JSON 对象", 400);
  }
  return parsed;
}

function defaultSendJson(res, status, payload) {
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(text);
}

function sendRouteError(sendJson, res, error, fallbackCode = "CUTOVER_API_ERROR") {
  if (!res || res.writableEnded) return;
  const code = typeof error?.code === "string" && error.code ? error.code : fallbackCode;
  const status = Number.isInteger(error?.status) ? error.status : 500;
  sendJson(res, status, {
    ok: false,
    error: {
      code: status >= 500 && !error?.status ? "INTERNAL_ERROR" : code,
      message: String(error?.message ?? "内部错误").slice(0, 240),
      retryable: error?.retryable === true,
    },
  });
}

/**
 * HTTP 适配器。authorize(req) 必须复用服务器现有校验（Bearer + Host/Origin）。
 */
export function createCutoverRoutes({
  service,
  authorize,
  readJsonBody = defaultReadJsonBody,
  sendJson = defaultSendJson,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
} = {}) {
  assertService(service);
  if (typeof authorize !== "function") {
    throw new TypeError(
      "createCutoverRoutes 需要现有服务器的 authorize(req)（Bearer + Host/Origin 校验），不能跳过",
    );
  }
  if (typeof readJsonBody !== "function" || typeof sendJson !== "function") {
    throw new TypeError("readJsonBody/sendJson 必须是函数");
  }
  return async function handleCutoverRoutes(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, "http://127.0.0.1").pathname;
    } catch {
      return false;
    }
    if (
      pathname !== CUTOVER_API_PREFIX &&
      !pathname.startsWith(`${CUTOVER_API_PREFIX}/`)
    ) {
      return false;
    }
    let allowed;
    try {
      allowed = await authorize(req);
    } catch (error) {
      sendRouteError(sendJson, res, {
        code: "UNAUTHORIZED",
        status: Number.isInteger(error?.status) ? error.status : 401,
        message: "未授权",
      });
      return true;
    }
    if (allowed === false) {
      sendRouteError(sendJson, res, {
        code: "UNAUTHORIZED",
        status: 401,
        message: "未授权",
      });
      return true;
    }
    const method = String(req.method ?? "GET").toUpperCase();
    try {
      let body = {};
      if (BODY_METHODS.has(method)) {
        const length = req.headers?.["content-length"];
        const hasBody = length !== undefined && String(length) !== "0";
        if (hasBody || method !== "DELETE" || req.headers?.["transfer-encoding"]) {
          body = await readJsonBody(req, maxBodyBytes);
        }
      }
      const result = await routeCutoverApi(service, { method, pathname, body });
      sendJson(res, result.status, result.body);
    } catch (error) {
      sendRouteError(sendJson, res, error);
    }
    return true;
  };
}

export { CUTOVER_API_PREFIX, DEFAULT_MAX_BODY_BYTES, CutoverRouteError };
export default createCutoverRoutes;
