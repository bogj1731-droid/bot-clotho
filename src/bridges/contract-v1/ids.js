/**
 * ID 与域规则。
 *
 * 约定：
 * - 原生平台 ID（platformEventId / platformAccountId / senderId / conversation.id /
 *   platformId）一律是字符串，数值不做隐式转换，避免精度丢失或静默改写。
 * - 内部域 ID（eventId / accountId / routeId / requestId / unitId）是宿主域内的字符串。
 *   两者分字段存放，不互相混用。
 */

import { CONVERSATION_TYPES, SCOPES } from "./constants.js";
import {
  assertNonEmptyString,
  optionalNonEmptyString,
  requirePlainObject,
} from "./util.js";

export const INTERNAL_ID_DOMAIN_TAG = "bridge-id";

export function assertPlatformId(value, path = "platformId") {
  if (typeof value === "number" || typeof value === "bigint") {
    throw new TypeError(`${path} 必须是字符串 ID，数值不做隐式转换`);
  }
  return assertNonEmptyString(value, path);
}

export function optionalPlatformId(value, path) {
  if (value === undefined || value === null) return null;
  return assertPlatformId(value, path);
}

export function assertInternalId(value, path) {
  return assertNonEmptyString(value, path);
}

export function normalizeConversationTarget(
  value,
  path = "conversation",
  { allowNull = true } = {},
) {
  if (value === undefined || value === null) {
    if (allowNull) return null;
    throw new TypeError(`${path} 必填`);
  }
  requirePlainObject(value, path);
  const type = value.type;
  if (!CONVERSATION_TYPES.includes(type)) {
    throw new TypeError(`${path}.type 必须是 private 或 group`);
  }
  const id = assertPlatformId(value.id, `${path}.id`);
  return Object.freeze({ type, id });
}

/**
 * 把原生 ID 与内部域组合成宿主内部 ID；原生 ID 单独保留在原字段。
 * 使用 JSON 元组避免分隔符碰撞，同一原生 ID 在不同账号/命名空间下内部 ID 不同。
 */
export function qualifyNativeId(domain, nativeId) {
  requirePlainObject(domain, "domain");
  const platform = assertNonEmptyString(domain.platform, "domain.platform");
  const namespace = assertNonEmptyString(domain.namespace, "domain.namespace");
  const platformAccountId = assertPlatformId(
    domain.platformAccountId,
    "domain.platformAccountId",
  );
  const native = assertPlatformId(nativeId, "nativeId");
  return JSON.stringify([
    INTERNAL_ID_DOMAIN_TAG,
    platform,
    namespace,
    platformAccountId,
    native,
  ]);
}

export function splitQualifiedId(value) {
  if (typeof value !== "string" || !value.startsWith("[")) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 5 ||
    parsed[0] !== INTERNAL_ID_DOMAIN_TAG
  ) {
    return null;
  }
  const [, platform, namespace, platformAccountId, nativeId] = parsed;
  if (
    typeof platform !== "string" ||
    typeof namespace !== "string" ||
    typeof platformAccountId !== "string" ||
    typeof nativeId !== "string"
  ) {
    return null;
  }
  return Object.freeze({
    platform,
    namespace,
    platformAccountId,
    nativeId,
  });
}

export function scopeForTargetType(targetType) {
  return SCOPES.includes(targetType) ? targetType : null;
}

/** 账号绑定键：原生账号标识落在哪个平台/命名空间。 */
export function nativeAccountBindingKey(platform, namespace, platformAccountId) {
  return JSON.stringify([
    "bridge-account",
    assertNonEmptyString(platform, "platform"),
    assertNonEmptyString(namespace, "namespace"),
    assertPlatformId(platformAccountId, "platformAccountId"),
  ]);
}

export function optionalInternalId(value, path) {
  return optionalNonEmptyString(value, path);
}
