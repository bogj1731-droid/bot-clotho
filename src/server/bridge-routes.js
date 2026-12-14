import { redactSecrets } from "../adapters/shared.js";
import { BridgeModuleError, errorInfo } from "../bridges/module-manager/errors.js";
import { isPlainObject } from "../bridges/module-manager/schema.js";

/**
 * Minimal, transport-agnostic management routes for the Clotho bridge module
 * manager. This module deliberately does not implement authentication: the
 * HTTP adapter requires the caller to provide the existing server `authorize`
 * (Bearer token + Host/Origin checks) so mounting these routes can never bypass
 * the console's access boundary.
 */
export const BRIDGE_API_PREFIX = "/api/bridges";
export const DEFAULT_MAX_BODY_BYTES = 131072;

const BODY_METHODS = new Set(["POST", "PATCH", "PUT", "DELETE"]);

function routeError(code, message, status = 400, details = null) {
  return new BridgeModuleError(code, message, { status, details });
}

function decodeSegment(segment, label) {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw routeError("INVALID_PATH", `${label}路径编码无效`, 400);
  }
}

function requireObject(body) {
  if (!isPlainObject(body)) throw routeError("VALIDATION_ERROR", "请求体必须是 JSON 对象", 400);
  return body;
}

function assertManager(manager) {
  if (!manager || typeof manager.listModules !== "function" || typeof manager.listAccounts !== "function") {
    throw new TypeError("bridge routes 需要 BridgeModuleManager 实例");
  }
}

/**
 * Pure request router: maps a method/pathname/body to a manager call. It has no
 * HTTP or auth side effects and is shared by the HTTP adapter and the console
 * bridge adapter. Every manager snapshot returned here is already free of
 * secret values; this router only adds `{ok:true}` envelopes.
 */
export async function routeBridgeApi(manager, { method = "GET", pathname = BRIDGE_API_PREFIX, body = {} } = {}) {
  assertManager(manager);
  const verb = String(method).toUpperCase();
  const cleanPath = String(pathname).length > 1 ? String(pathname).replace(/\/+$/, "") : String(pathname);
  if (cleanPath !== BRIDGE_API_PREFIX && !cleanPath.startsWith(`${BRIDGE_API_PREFIX}/`)) {
    throw routeError("ROUTE_NOT_FOUND", "未知桥接管理路由", 404);
  }
  const segments = cleanPath
    .split("/")
    .filter(Boolean)
    .slice(2)
    .map((segment) => decodeSegment(segment, "路由"));
  const requestBody = body === undefined || body === null ? {} : body;

  // Collection-level routes first so reserved action names cannot be mistaken
  // for module identifiers.
  if (segments.length === 0) {
    if (verb === "GET") {
      const [modules, accounts] = await Promise.all([manager.listModules(), manager.listAccounts()]);
      return {
        status: 200,
        body: { ok: true, modules, accounts, managerVersion: manager.managerVersion ?? null },
      };
    }
    throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
  }

  if (segments.length === 1 && segments[0] === "legacy-import") {
    if (verb !== "GET") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    const result = await manager.previewLegacyImport();
    return { status: 200, body: { ok: true, ...result } };
  }

  if (segments.length === 2 && segments[0] === "legacy-import") {
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    const payload = requireObject(requestBody);
    const result = await manager.importLegacy(segments[1], {
      expectedRev: payload.expectedRev,
      confirm: payload.confirm === true,
      instanceId: payload.instanceId,
    });
    return { status: result?.imported ? 200 : 200, body: { ok: true, ...result } };
  }

  if (segments.length === 1 && (segments[0] === "transfer-account" || segments[0] === "accounts")) {
    if (segments[0] === "accounts") {
      if (verb !== "GET") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
      return { status: 200, body: { ok: true, accounts: await manager.listAccounts() } };
    }
    if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    const payload = requireObject(requestBody);
    if (typeof payload.accountKey !== "string" || payload.accountKey.length === 0) {
      throw routeError("VALIDATION_ERROR", "需要 accountKey", 400);
    }
    const result = await manager.transferAccount(payload.accountKey, { toInstanceId: payload.toInstanceId });
    return { status: 200, body: { ok: true, ...result } };
  }

  const moduleId = segments[0];
  if (segments.length === 1) {
    if (verb === "GET") {
      const module = await manager.getModule(moduleId);
      if (!module) throw routeError("MODULE_NOT_FOUND", `未找到模块 ${moduleId}`, 404);
      return { status: 200, body: { ok: true, module } };
    }
    if (verb === "PATCH") {
      const result = await manager.updateModule(moduleId, requireObject(requestBody));
      return { status: 200, body: result };
    }
    if (verb === "DELETE") {
      const payload = requireObject(requestBody);
      const result = await manager.uninstallModule(moduleId, {
        expectedRev: payload.expectedRev,
        confirm: payload.confirm === true,
        keepConfig: payload.keepConfig !== false,
        purgeConfig: payload.purgeConfig === true,
      });
      return { status: 200, body: result };
    }
    throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
  }

  if (segments.length === 2) {
    const action = segments[1];
    if (action === "enable" || action === "disable") {
      if (verb !== "POST") throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
      const payload = requireObject(requestBody);
      const result =
        action === "enable"
          ? await manager.enableModule(moduleId, { expectedRev: payload.expectedRev })
          : await manager.disableModule(moduleId, { expectedRev: payload.expectedRev });
      return { status: result?.ok === false ? 409 : 200, body: result };
    }
    if (action === "instances") {
      if (verb === "GET") {
        return { status: 200, body: { ok: true, instances: await manager.listInstances(moduleId) } };
      }
      if (verb === "POST") {
        const payload = requireObject(requestBody);
        const result = await manager.createInstance(moduleId, payload, { expectedRev: payload.expectedRev });
        return { status: 201, body: result };
      }
      throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
    }
    throw routeError("ROUTE_NOT_FOUND", "未知桥接管理路由", 404);
  }

  if (segments.length === 3 && segments[1] === "instances") {
    const instanceId = segments[2];
    if (verb === "GET") {
      const instance = await manager.getInstance(moduleId, instanceId);
      if (!instance) throw routeError("INSTANCE_NOT_FOUND", `未找到实例 ${instanceId}`, 404);
      return { status: 200, body: { ok: true, instance } };
    }
    if (verb === "PATCH") {
      const payload = requireObject(requestBody);
      const result = await manager.updateInstance(moduleId, instanceId, payload, { expectedRev: payload.expectedRev });
      return { status: 200, body: result };
    }
    if (verb === "DELETE") {
      const payload = requireObject(requestBody);
      const result = await manager.deleteInstance(moduleId, instanceId, { expectedRev: payload.expectedRev });
      return { status: 200, body: result };
    }
    throw routeError("METHOD_NOT_ALLOWED", "该路由不支持此方法", 405);
  }

  throw routeError("ROUTE_NOT_FOUND", "未知桥接管理路由", 404);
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
  if (!isPlainObject(parsed)) throw routeError("VALIDATION_ERROR", "请求体必须是 JSON 对象", 400);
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

/**
 * HTTP adapter. `authorize(req)` MUST be the existing server guard that checks
 * Bearer token plus Host/Origin. It may throw an error (mapped by the caller's
 * existing error responder) or return false after handling the response.
 */
export function createBridgeRoutes({
  manager,
  authorize,
  readJsonBody = defaultReadJsonBody,
  sendJson = defaultSendJson,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
} = {}) {
  assertManager(manager);
  if (typeof authorize !== "function") {
    throw new TypeError("createBridgeRoutes 需要现有服务器的 authorize(req)（Bearer + Host/Origin 校验），不能跳过");
  }
  if (typeof readJsonBody !== "function" || typeof sendJson !== "function") {
    throw new TypeError("readJsonBody/sendJson 必须是函数");
  }

  return async function handleBridgeRoutes(req, res) {
    let pathname;
    try {
      pathname = new URL(req.url, "http://127.0.0.1").pathname;
    } catch {
      return false;
    }
    if (pathname !== BRIDGE_API_PREFIX && !pathname.startsWith(`${BRIDGE_API_PREFIX}/`)) return false;

    let allowed;
    try {
      allowed = await authorize(req);
    } catch (error) {
      if (res && !res.writableEnded) {
        const status = Number.isInteger(error?.status) ? error.status : 401;
        const info = errorInfo(error, "UNAUTHORIZED");
        sendJson(res, status, { ok: false, error: info });
        return true;
      }
      throw error;
    }
    if (allowed === false) {
      if (res && !res.writableEnded) {
        sendJson(res, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "未授权" } });
      }
      return true;
    }

    const method = String(req.method ?? "GET").toUpperCase();
    try {
      let body = {};
      if (BODY_METHODS.has(method)) {
        const length = req.headers?.["content-length"];
        const hasBody = length !== undefined && String(length) !== "0";
        if (hasBody || method !== "DELETE") {
          body = await readJsonBody(req, maxBodyBytes);
        } else if (req.headers?.["transfer-encoding"]) {
          body = await readJsonBody(req, maxBodyBytes);
        }
      }
      const result = await routeBridgeApi(manager, { method, pathname, body });
      sendJson(res, result.status, result.body);
    } catch (error) {
      const info = errorInfo(error, "BRIDGE_API_ERROR");
      const status = Number.isInteger(error?.status) ? error.status : 500;
      const payload = {
        ok: false,
        error: status >= 500 && !info.code.startsWith("BRIDGE") && !(error instanceof BridgeModuleError)
          ? { code: "INTERNAL_ERROR", message: redactSecrets(String(error?.message ?? "内部错误")) }
          : info,
      };
      if (error?.details !== undefined && error?.details !== null) payload.error.details = error.details;
      if (res && !res.writableEnded) sendJson(res, status, payload);
    }
    return true;
  };
}

export default createBridgeRoutes;
