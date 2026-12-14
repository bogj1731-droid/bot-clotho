// 稳定 ID、owner/scope 编码、受众包含与可读判断、请求规范化 JSON 摘要。
// 约束：稳定 ID 只做不透明定位，不携带 persona/owner/audience 等授权信息；
// 授权每次由可信 access 上下文与数据库中的受众列重新判定。
import { createHash, randomUUID } from "node:crypto";
import { normalizeAudience } from "../sources/keys.js";

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

// 确定性 JSON：对象键排序、拒绝 undefined/function/symbol/bigint/非有限数。
// 用于落库值、请求摘要与派生产物键，避免同一语义产生不同文本。
export function canonicalJson(value, path = "$") {
  if (value === null) return "null";
  const type = typeof value;
  if (type === "string" || type === "boolean") return JSON.stringify(value);
  if (type === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`canonicalJson: ${path} 不是有限数字`);
    return JSON.stringify(value);
  }
  if (type === "bigint" || type === "undefined" || type === "function" || type === "symbol") {
    throw new TypeError(`canonicalJson: ${path} 类型 ${type} 不可序列化`);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, index) => canonicalJson(item, `${path}[${index}]`)).join(",")}]`;
  }
  if (!isPlainObject(value)) {
    throw new TypeError(`canonicalJson: ${path} 不是普通对象`);
  }
  const keys = Object.keys(value).sort();
  const parts = [];
  for (const key of keys) {
    if (value[key] === undefined) {
      throw new TypeError(`canonicalJson: ${path}.${key} 为 undefined`);
    }
    parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key], `${path}.${key}`)}`);
  }
  return `{${parts.join(",")}}`;
}

export function sha256Hex(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

export function stableDigest(value) {
  return sha256Hex(canonicalJson(value));
}

// 不透明稳定 ID。前缀只是表内类型提示，不编码授权信息。
export function opaqueId(prefix = "mem") {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

export function memoryArtifactId(objectId, rev, setId) {
  return `mem:${objectId}:${rev}:${setId}`;
}

const OWNER_SEGMENT = /^[^:\s]+$/;

function assertOwnerSegment(value, label) {
  if (typeof value !== "string" || !OWNER_SEGMENT.test(value)) {
    throw new TypeError(`${label} 必须是非空且不含冒号/空白的稳定 ID 字符串`);
  }
  return value;
}

// ownerKey 编码：self / user:<id> / group:<id> / groupMember:<group>:<member>
export function normalizeOwnerKey(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 320) {
    throw new TypeError("ownerKey 必须是 1–320 字符的字符串");
  }
  if (value === "self") return "self";
  const simple = /^(user|group):(.+)$/.exec(value);
  if (simple) {
    const kind = simple[1];
    const id = simple[2];
    if (id.includes(":")) {
      throw new TypeError("ownerKey 的 ID 段不能含冒号；含冒号请使用 encodeURIComponent 或 groupMember 形式");
    }
    assertOwnerSegment(id, "ownerKey ID");
    return `${kind}:${id}`;
  }
  const member = /^groupMember:([^:]+):([^:]+)$/.exec(value);
  if (member) {
    assertOwnerSegment(member[1], "groupMember groupId");
    assertOwnerSegment(member[2], "groupMember memberId");
    return `groupMember:${member[1]}:${member[2]}`;
  }
  throw new TypeError("ownerKey 必须是 self、user:<id>、group:<id> 或 groupMember:<group>:<member>");
}

export function ownerKey({ kind, id = null, groupId = null, memberId = null } = {}) {
  if (kind === "self") return "self";
  if (kind === "user") return normalizeOwnerKey(`user:${assertOwnerSegment(id, "user id")}`);
  if (kind === "group") return normalizeOwnerKey(`group:${assertOwnerSegment(id, "group id")}`);
  if (kind === "groupMember") {
    return normalizeOwnerKey(
      `groupMember:${assertOwnerSegment(groupId, "groupId")}:${assertOwnerSegment(memberId, "memberId")}`,
    );
  }
  throw new TypeError("ownerKey kind 必须是 self/user/group/groupMember");
}

export function normalizeAudienceValue(value) {
  return normalizeAudience(value);
}

// scope_key 是受众上限的稳定规范编码，用于容量与范围分组；不是授权凭据本身。
export function scopeKeyForAudience(audience) {
  return `scope:${canonicalJson(normalizeAudience(audience))}`;
}

// 保守判断 candidate 是否完全落在 ceiling 内（写入时不允许依据组/来源受众超过对象上限）。
export function memoryAudienceContains(ceiling, candidate) {
  const outer = normalizeAudience(ceiling);
  const inner = normalizeAudience(candidate);
  if (inner.kind === "none") return true;
  if (outer.kind === "public") return true;
  if (outer.kind === "none") return false;
  if (inner.kind === "public") return false;
  if (outer.kind === inner.kind) {
    if (inner.kind === "private") {
      const outerSet = new Set(outer.routeIds);
      return inner.routeIds.every((routeId) => outerSet.has(routeId));
    }
    if (inner.kind === "group") return outer.routeId === inner.routeId;
    if (inner.kind === "source_post") return outer.postKey === inner.postKey;
    return false;
  }
  if (outer.kind === "private" && inner.kind === "group") {
    return outer.routeIds.includes(inner.routeId);
  }
  return false;
}

// 与 src/security/access.js 的受众语义保持一致：先看 route/post 可读性。
export function canReadAudience(access, audience) {
  const aud = normalizeAudience(audience);
  if (aud.kind === "none") return false;
  if (aud.kind === "public") return true;
  if (aud.kind === "private") {
    if (aud.routeIds.includes(access.routeId)) return true;
    return access.sharedRouteIds.some((routeId) => aud.routeIds.includes(routeId));
  }
  if (aud.kind === "group") return aud.routeId === access.routeId;
  if (aud.kind === "source_post") {
    return typeof access.postKey === "string" && access.postKey.length > 0 && access.postKey === aud.postKey;
  }
  return false;
}
