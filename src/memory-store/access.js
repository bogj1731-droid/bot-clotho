// 可信访问上下文解析：MemoryStore 每次读写都重新解析 persona/route/purpose 等授权事实。
// 兼容 T00 可能提供的 persona 字段命名，但要求调用方显式给出可信人格；不默认归到某个默认人格。
import { routeKey } from "../core/keys.js";
import { MemoryStoreError } from "./errors.js";
import { isPlainObject, normalizeOwnerKey } from "./keys.js";

export const ACCESS_PURPOSES = Object.freeze([
  "chat",
  "recall",
  "memory",
  "media_prompt",
  "admin_audit",
]);

function pickPersonaId(value) {
  const candidates = [
    value.personaId,
    isPlainObject(value.persona) ? value.persona.id : undefined,
    isPlainObject(value.persona) ? value.persona.personaId : undefined,
    isPlainObject(value.identity) ? value.identity.personaId : undefined,
    isPlainObject(value.binding) ? value.binding.personaId : undefined,
    isPlainObject(value.access) ? value.access.personaId : undefined,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate;
  }
  return null;
}

function normalizeRouteId(value) {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (!isPlainObject(value)) return null;
  if (typeof value.routeId === "string" && value.routeId.trim().length > 0) {
    return value.routeId;
  }
  if (isPlainObject(value.route)) {
    try {
      return routeKey(value.route);
    } catch {
      return null;
    }
  }
  return null;
}

function normalizeIdList(raw, path, formatter) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new MemoryStoreError("ACCESS_INVALID", `${path} 必须是字符串数组`);
  const seen = new Set();
  const values = [];
  for (const item of raw) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new MemoryStoreError("ACCESS_INVALID", `${path} 只能包含非空字符串`);
    }
    const normalized = formatter(item);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    values.push(normalized);
  }
  return Object.freeze(values);
}

export function resolveAccess(raw) {
  if (!isPlainObject(raw)) {
    throw new MemoryStoreError("ACCESS_INVALID", "需要可信访问上下文对象（含 personaId、routeId/route、purpose）");
  }
  const personaId = pickPersonaId(raw);
  if (!personaId) {
    throw new MemoryStoreError("ACCESS_INVALID", "可信访问上下文缺少 personaId（不接受默认归到 Alice）");
  }
  const routeId = normalizeRouteId(raw);
  if (!routeId) {
    throw new MemoryStoreError("ACCESS_INVALID", "可信访问上下文缺少 routeId 或可解析的 route");
  }
  const purpose = raw.purpose ?? "chat";
  if (!ACCESS_PURPOSES.includes(purpose)) {
    throw new MemoryStoreError("ACCESS_INVALID", `未知 purpose: ${String(purpose)}`);
  }
  const sharedRouteIds = (() => {
    if (raw.sharedRouteIds === undefined || raw.sharedRouteIds === null) return Object.freeze([]);
    if (!Array.isArray(raw.sharedRouteIds)) {
      throw new MemoryStoreError("ACCESS_INVALID", "sharedRouteIds 必须是字符串数组");
    }
    const seen = new Set();
    const values = [];
    for (const item of raw.sharedRouteIds) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new MemoryStoreError("ACCESS_INVALID", "sharedRouteIds 只能包含非空字符串");
      }
      if (seen.has(item)) continue;
      seen.add(item);
      values.push(item);
    }
    return Object.freeze(values);
  })();
  const postKey =
    typeof raw.postKey === "string" && raw.postKey.length > 0 ? raw.postKey : null;
  const allowedOwnerKeys = normalizeIdList(raw.allowedOwnerKeys, "allowedOwnerKeys", normalizeOwnerKey);
  const allowedScopeKeys = normalizeIdList(raw.allowedScopeKeys, "allowedScopeKeys", (item) => item);
  const writeAllowed = raw.writeAllowed !== false && raw.readOnly !== true;
  return Object.freeze({
    personaId,
    routeId,
    route: isPlainObject(raw.route) ? raw.route : null,
    purpose,
    sharedRouteIds,
    postKey,
    allowedOwnerKeys,
    allowedScopeKeys,
    writeAllowed,
    identityVersion: Number.isSafeInteger(raw.identityVersion) ? raw.identityVersion : null,
    permissionVersion: Number.isSafeInteger(raw.permissionVersion) ? raw.permissionVersion : null,
    source: raw,
  });
}

export function assertWritableAccess(access) {
  if (!access || access.writeAllowed !== true) {
    throw new MemoryStoreError("ACCESS_DENIED", "当前访问上下文为只读/无写入授权，不能写长期记忆");
  }
}
