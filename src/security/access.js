// 统一授权读取纯规则：AccessContext、受众交集、来源失效/版本与 route 范围检查。
//
// 边界（PRD A2）：
// - 读顺序固定为：来源未删除/撤回 → 用途允许 → 当前 route 在范围内 → 版本有效
//   → 调用方再排序/截断。本文件只实现前四步，不做 rank、截断或缓存。
// - 同 identity 不是跨场景授权；private 只认当前 route 或显式 sharedRouteIds，
//   group 只认同一个 route，source_post 只认同一个 postKey，public 仍检查源失效。
// - 复合派生物逐项检查来源：每项都必须有效且当前读取方在其各自受众内；交集
//   不扩大范围，未知旧来源只有可信 legacyAllowedRouteIds 精确命中才允许。
// - 不导入 identity/sources 新模块；只消费调用方传入的可信事实，purpose 由调用
//   边界决定，不从模型输入读取。
import { identityKey, routeKey } from "../core/keys.js";

const PURPOSES = Object.freeze([
  "chat",
  "recall",
  "memory",
  "media_prompt",
  "admin_audit",
]);

const SOURCE_KINDS = Object.freeze(["platform", "bot_derived", "legacy_unknown"]);

// 删除/撤回类状态在任何用途下都拒绝；待确认/候选只在管理员审计用途下可见。
const USABLE_STATUSES = Object.freeze(["active", "confirmed"]);
const DEAD_STATUSES = Object.freeze(["deleted", "recalled", "revoked"]);
const RETRACTION_STATUSES = Object.freeze(["retracted_pending", "candidate"]);
const BLOCKED_STATUSES = Object.freeze([
  ...DEAD_STATUSES,
  ...RETRACTION_STATUSES,
]);

const AUDIENCE_KINDS = Object.freeze([
  "private",
  "group",
  "source_post",
  "public",
  "none",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function assertPurpose(purpose) {
  if (!PURPOSES.includes(purpose)) {
    throw new TypeError(
      `purpose 必须是 ${PURPOSES.join("/")} 之一，收到 ${String(purpose)}`,
    );
  }
  return purpose;
}

function assertVersion(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${field} 必须是非负整数`);
  }
  return value;
}

// 只复制 Route 的五个冻结字段，避免外部对象后续被改写影响权限判断。
function copyRoute(route) {
  if (!isRecord(route)) {
    throw new TypeError("route 必须是普通对象");
  }
  let key;
  try {
    key = routeKey(route);
  } catch (error) {
    throw new TypeError(`route: ${error.message}`);
  }
  return {
    route: Object.freeze({
      platform: route.platform,
      namespace: route.namespace,
      botAccountId: route.botAccountId,
      conversationType: route.conversationType,
      conversationId: route.conversationId,
    }),
    routeId: key,
  };
}

function normalizeActor(actor) {
  if (!isRecord(actor)) {
    throw new TypeError("actor 必须是普通对象");
  }
  if (!isNonEmptyString(actor.identityId)) {
    throw new TypeError("actor.identityId 必须是非空字符串");
  }
  const linkId = actor.linkId ?? null;
  if (linkId !== null && !isNonEmptyString(linkId)) {
    throw new TypeError("actor.linkId 必须是非空字符串或 null");
  }
  const refs = actor.refs ?? [];
  if (!Array.isArray(refs)) {
    throw new TypeError("actor.refs 必须是 PlatformRef 数组");
  }
  const normalizedRefs = refs.map((ref, index) => {
    if (!isRecord(ref)) {
      throw new TypeError(`actor.refs[${index}] 必须是普通对象`);
    }
    try {
      identityKey(ref);
    } catch (error) {
      throw new TypeError(`actor.refs[${index}]: ${error.message}`);
    }
    return Object.freeze({
      platform: ref.platform,
      namespace: ref.namespace,
      externalId: ref.externalId,
    });
  });
  return Object.freeze({
    identityId: actor.identityId,
    linkId,
    refs: Object.freeze(normalizedRefs),
  });
}

// 人格只是 AccessContext 上的版本元数据，不能改变 canRead/canWrite 的
// 权限判断；这里只做形状校验并保留原冻结快照引用，方便与 IdentityContext
// 的 snapshot.persona 做同一对象核对。
function freezeInPlace(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) {
    return value;
  }
  for (const key of Object.keys(value)) {
    const child = value[key];
    if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
      freezeInPlace(child);
    }
  }
  return Object.freeze(value);
}

function normalizePersona(persona) {
  if (persona === null || persona === undefined) return null;
  if (!isRecord(persona)) {
    throw new TypeError("persona 必须是普通对象或 null");
  }
  // 01 ContextSnapshot 的既有契约是 access.persona 直接引用
  // identityContext.snapshot（原始冻结人格快照）。兼容该形状时保留原
  // 对象引用，才能在 composeContextSnapshot 中通过“同一冻结对象”核对。
  const isWrapper =
    Object.hasOwn(persona, "personaSource") ||
    Object.hasOwn(persona, "bindingActive") ||
    Object.hasOwn(persona, "snapshot");
  if (!isWrapper) {
    return freezeInPlace(persona);
  }
  if (!isNonEmptyString(persona.personaId)) {
    throw new TypeError("persona.personaId 必须是非空字符串");
  }
  const personaSource = persona.personaSource;
  if (personaSource !== "account-binding" && personaSource !== "legacy-global") {
    throw new TypeError(
      "persona.personaSource 必须是 account-binding 或 legacy-global",
    );
  }
  const bindingRev = persona.bindingRev ?? null;
  if (personaSource === "account-binding") {
    if (!Number.isSafeInteger(bindingRev) || bindingRev < 1) {
      throw new TypeError("persona.bindingRev 在 account-binding 下必须是正整数");
    }
  } else if (bindingRev !== null) {
    throw new TypeError("legacy-global 人格不得携带 bindingRev");
  }
  const packageRev = persona.packageRev ?? null;
  if (
    packageRev !== null &&
    (!Number.isSafeInteger(packageRev) || packageRev < 1)
  ) {
    throw new TypeError("persona.packageRev 必须是正整数或 null");
  }
  if (personaSource === "account-binding" && packageRev === null) {
    throw new TypeError("persona.packageRev 在 account-binding 下必须是正整数");
  }
  if (typeof persona.bindingActive !== "boolean") {
    throw new TypeError("persona.bindingActive 必须是布尔值");
  }
  if (!isRecord(persona.snapshot)) {
    throw new TypeError("persona.snapshot 必须是冻结的人格快照对象");
  }
  return freezeInPlace(persona);
}

function normalizeSharedRouteIds(sharedRouteIds) {
  if (!Array.isArray(sharedRouteIds)) {
    throw new TypeError("sharedRouteIds 必须是字符串数组");
  }
  const result = [];
  for (const [index, routeId] of sharedRouteIds.entries()) {
    if (!isNonEmptyString(routeId)) {
      throw new TypeError(`sharedRouteIds[${index}] 必须是非空字符串`);
    }
    if (!result.includes(routeId)) result.push(routeId);
  }
  return Object.freeze(result);
}

/**
 * 构造不可由模型任意指定身份/用途的 AccessContext。
 *
 * @param {{
 *   actor: {identityId: string, linkId?: string|null, refs?: object[]},
 *   route: object,
 *   purpose?: string,
 *   identityVersion: number,
 *   permissionVersion: number,
 *   sharedRouteIds?: string[],
 *   postKey?: string|null
 * }} input
 * @returns {Readonly<object>}
 */
export function makeAccessContext({
  actor,
  route,
  purpose = "chat",
  identityVersion,
  permissionVersion,
  sharedRouteIds = [],
  postKey = null,
  persona = null,
}) {
  assertPurpose(purpose);
  assertVersion(identityVersion, "identityVersion");
  assertVersion(permissionVersion, "permissionVersion");
  if (postKey !== null && !isNonEmptyString(postKey)) {
    throw new TypeError("postKey 必须是非空字符串或 null");
  }
  const copied = copyRoute(route);
  const normalizedPersona = normalizePersona(persona);
  const context = {
    actor: normalizeActor(actor),
    route: copied.route,
    routeId: copied.routeId,
    purpose,
    identityVersion,
    permissionVersion,
    sharedRouteIds: normalizeSharedRouteIds(sharedRouteIds),
    postKey: postKey ?? null,
  };
  if (normalizedPersona) context.persona = normalizedPersona;
  return Object.freeze(context);
}

// canRead 只要求最小可信形状；字段错误属于调用方契约错误，明确抛 TypeError。
function readAccessFacts(access) {
  if (!isRecord(access)) {
    throw new TypeError("access 必须是 AccessContext 对象");
  }
  assertPurpose(access.purpose);
  if (!isNonEmptyString(access.routeId)) {
    throw new TypeError("access.routeId 必须是非空字符串");
  }
  assertVersion(access.identityVersion, "access.identityVersion");
  assertVersion(access.permissionVersion, "access.permissionVersion");
  const sharedRouteIds = access.sharedRouteIds ?? [];
  if (!Array.isArray(sharedRouteIds)) {
    throw new TypeError("access.sharedRouteIds 必须是字符串数组");
  }
  for (const routeId of sharedRouteIds) {
    if (!isNonEmptyString(routeId)) {
      throw new TypeError("access.sharedRouteIds 必须是非空字符串数组");
    }
  }
  const postKey = access.postKey ?? null;
  if (postKey !== null && !isNonEmptyString(postKey)) {
    throw new TypeError("access.postKey 必须是非空字符串或 null");
  }
  return {
    purpose: access.purpose,
    routeId: access.routeId,
    sharedRouteIds,
    postKey,
    identityVersion: access.identityVersion,
    permissionVersion: access.permissionVersion,
  };
}

function isWithinAudience(access, audience) {
  if (!isRecord(audience)) return false;
  switch (audience.kind) {
    case "private": {
      const routeIds = audience.routeIds;
      if (!Array.isArray(routeIds) || routeIds.length === 0) return false;
      return routeIds.some(
        (routeId) =>
          routeId === access.routeId || access.sharedRouteIds.includes(routeId),
      );
    }
    case "group":
      return audience.routeId === access.routeId;
    case "source_post":
      return (
        isNonEmptyString(audience.postKey) &&
        audience.postKey === access.postKey
      );
    case "public":
      return true;
    case "none":
      return false;
    default:
      return false;
  }
}

// 兼容两种记法：{status, kind, retraction} 对象、直接的状态字符串，或旧字段。
// 没有显式来源状态视为来源不足，不允许默认放行。
function sourceFacts(record) {
  const source = record.source;
  let status;
  let kind = "platform";
  let retraction = "none";
  let hasStatus = false;
  if (typeof source === "string") {
    status = source;
    hasStatus = true;
  } else if (isRecord(source)) {
    if (source.status !== undefined) {
      status = source.status;
      hasStatus = true;
    }
    if (source.kind !== undefined) kind = source.kind;
    if (source.retraction !== undefined) retraction = source.retraction;
  }
  if (!hasStatus && record.status !== undefined) {
    status = record.status;
    hasStatus = true;
  }
  if (record.sourceKind !== undefined) kind = record.sourceKind;
  if (record.retraction !== undefined) retraction = record.retraction;
  return { status, kind, retraction, hasStatus };
}

function sourceIsUsable(facts, purpose, record, access) {
  if (!SOURCE_KINDS.includes(facts.kind)) return false;
  if (!facts.hasStatus) return false;
  if (!USABLE_STATUSES.includes(facts.status)) {
    if (DEAD_STATUSES.includes(facts.status)) return false;
    if (RETRACTION_STATUSES.includes(facts.status)) {
      if (purpose !== "admin_audit") return false;
    } else {
      // 任何未识别的显式状态都按不可读处理，不默认放行。
      return false;
    }
  }
  if (facts.retraction !== "none") {
    if (!RETRACTION_STATUSES.includes(facts.retraction)) return false;
    if (purpose !== "admin_audit") return false;
  }
  if (facts.kind === "legacy_unknown") {
    // 未知旧来源只保留可证明的原 route 范围，不默认 public。
    const legacy = record.legacyAllowedRouteIds;
    if (!Array.isArray(legacy) || !legacy.includes(access.routeId)) return false;
  }
  return true;
}

function recordIsReadable(access, record) {
  const facts = sourceFacts(record);
  if (!sourceIsUsable(facts, access.purpose, record, access)) {
    return false;
  }
  if (!isWithinAudience(access, record.audience)) return false;
  if (
    record.identityVersion !== undefined &&
    record.identityVersion !== access.identityVersion
  ) {
    return false;
  }
  if (
    record.permissionVersion !== undefined &&
    record.permissionVersion !== access.permissionVersion
  ) {
    return false;
  }
  return true;
}

/**
 * 判断一条记录当前是否可读（来源有效 + route 在范围内 + 版本匹配）。
 * 不排序、不截断，也不回写任何状态。
 *
 * @param {Readonly<object>} access
 * @param {object} record
 * @returns {boolean}
 */
export function canRead(access, record) {
  const facts = readAccessFacts(access);
  if (!isRecord(record)) {
    throw new TypeError("record 必须是普通对象");
  }
  if (!recordIsReadable(facts, record)) return false;

  const sources = record.sources;
  if (sources === undefined) return true;
  if (!Array.isArray(sources) || sources.length === 0) return false;
  return sources.every((source) => {
    if (!isRecord(source)) return false;
    const sourceRecord = {
      ...source,
      legacyAllowedRouteIds:
        source.legacyAllowedRouteIds ?? record.legacyAllowedRouteIds,
    };
    return recordIsReadable(facts, sourceRecord);
  });
}

function assertAudience(audience, field = "audience") {
  if (!isRecord(audience)) {
    throw new TypeError(`${field} 必须是受众对象`);
  }
  if (!AUDIENCE_KINDS.includes(audience.kind)) {
    throw new TypeError(`${field}.kind 不受支持: ${String(audience.kind)}`);
  }
  switch (audience.kind) {
    case "private": {
      if (!Array.isArray(audience.routeIds) || audience.routeIds.length === 0) {
        throw new TypeError(`${field}.routeIds 必须是非空字符串数组`);
      }
      for (const routeId of audience.routeIds) {
        if (!isNonEmptyString(routeId)) {
          throw new TypeError(`${field}.routeIds 必须是非空字符串数组`);
        }
      }
      return { kind: "private", routeIds: [...new Set(audience.routeIds)] };
    }
    case "group":
      if (!isNonEmptyString(audience.routeId)) {
        throw new TypeError(`${field}.routeId 必须是非空字符串`);
      }
      return { kind: "group", routeId: audience.routeId };
    case "source_post":
      if (!isNonEmptyString(audience.postKey)) {
        throw new TypeError(`${field}.postKey 必须是非空字符串`);
      }
      return { kind: "source_post", postKey: audience.postKey };
    case "public":
      return { kind: "public" };
    case "none":
      return { kind: "none" };
    default:
      throw new TypeError(`${field}.kind 不受支持`);
  }
}

function none() {
  return { kind: "none" };
}

function intersectPair(left, right) {
  if (left.kind === "none" || right.kind === "none") return none();
  if (left.kind === "public") return right;
  if (right.kind === "public") return left;
  if (left.kind === "private" && right.kind === "private") {
    const routeIds = left.routeIds.filter((routeId) =>
      right.routeIds.includes(routeId),
    );
    return routeIds.length > 0 ? { kind: "private", routeIds } : none();
  }
  if (left.kind === "private" && right.kind === "group") {
    return left.routeIds.includes(right.routeId)
      ? { kind: "group", routeId: right.routeId }
      : none();
  }
  if (left.kind === "group" && right.kind === "private") {
    return intersectPair(right, left);
  }
  if (left.kind === "group" && right.kind === "group") {
    return left.routeId === right.routeId
      ? { kind: "group", routeId: left.routeId }
      : none();
  }
  if (left.kind === "source_post" && right.kind === "source_post") {
    return left.postKey === right.postKey
      ? { kind: "source_post", postKey: left.postKey }
      : none();
  }
  // route 范围与单独 post 范围之间没有可信归属事实，按无交集处理，不猜测扩大。
  return none();
}

/**
 * 取多个受众的交集；public 是交集单位，互斥/无共同范围返回 none。
 * 不生成共享产物的策略由调用方决定，本函数只计算范围。
 *
 * @param {object[]} audiences
 * @returns {object}
 */
export function intersectAudiences(audiences) {
  if (!Array.isArray(audiences)) {
    throw new TypeError("audiences 必须是数组");
  }
  let result = { kind: "public" };
  for (const [index, audience] of audiences.entries()) {
    result = intersectPair(
      result,
      assertAudience(audience, `audiences[${index}]`),
    );
  }
  return result;
}

/**
 * 按原顺序过滤记录，不做相关性排序或截断；调用方必须先调用本函数再排序/limit。
 *
 * @param {Readonly<object>} access
 * @param {object[]} records
 * @returns {object[]}
 */
export function filterVisible(access, records) {
  if (!Array.isArray(records)) {
    throw new TypeError("records 必须是数组");
  }
  // 先校验 access 一次，避免空数组时跳过契约错误。
  readAccessFacts(access);
  return records.filter((record) => canRead(access, record));
}
