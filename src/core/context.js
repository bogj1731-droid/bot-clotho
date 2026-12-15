/**
 * Clotho v2 ContextSnapshot 纯契约（schema v1）。
 *
 * 只做组装与一致性校验：不做异步解析、不读写存储，也不改变 Route /
 * AccessContext / RuntimeContext 的既有规则。身份、账号、绑定、人格与群映射
 * 必须由调用方先经现有 AccountService / IdentityContextService 等权威服务
 * 解析后传入，这里不建立第二个解析权威。
 */
import { createHash } from "node:crypto";
import { assertRoute, fail, ok } from "./contracts.js";
import { routeKey } from "./keys.js";

export const CONTEXT_SCHEMA_VERSION = 1;

const PURPOSES = Object.freeze([
  "chat",
  "recall",
  "memory",
  "media_prompt",
  "admin_audit",
]);
const PERSONA_SOURCES = Object.freeze(["account-binding", "legacy-global"]);
const MAX_ID_LENGTH = 512;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isId(value) {
  return isNonEmptyString(value) && value.length <= MAX_ID_LENGTH;
}

function isNonNegativeSafeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isNullableString(value) {
  return value === null || value === undefined || isNonEmptyString(value);
}

function copyRoute(route) {
  return {
    platform: route.platform,
    namespace: route.namespace,
    botAccountId: route.botAccountId,
    conversationType: route.conversationType,
    conversationId: route.conversationId,
  };
}

function normalizeRefs(refs, label) {
  if (!Array.isArray(refs)) {
    throw new TypeError(`${label} 必须是数组`);
  }
  return Object.freeze(
    refs.map((ref) => {
      if (
        !isRecord(ref) ||
        !isNonEmptyString(ref.platform) ||
        !isNonEmptyString(ref.namespace) ||
        !isNonEmptyString(ref.externalId)
      ) {
        throw new TypeError(`${label} 元素必须包含 platform/namespace/externalId`);
      }
      return Object.freeze({
        platform: ref.platform,
        namespace: ref.namespace,
        externalId: ref.externalId,
      });
    }),
  );
}

function validateAccessContext(access) {
  if (!isRecord(access)) {
    return { ok: false, code: "INVALID_CONTEXT", message: "accessContext 必须是普通对象" };
  }
  const actor = access.actor;
  if (!isRecord(actor)) {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.actor 必须是普通对象" };
  }
  const actorIdentityId = actor.identityId ?? null;
  if (!(actorIdentityId === null || isNonEmptyString(actorIdentityId))) {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.actor.identityId 无效" };
  }
  const actorLinkId = actor.linkId ?? null;
  if (!(actorLinkId === null || isNonEmptyString(actorLinkId))) {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.actor.linkId 无效" };
  }
  let refs;
  try {
    refs = normalizeRefs(actor.refs ?? [], "access.actor.refs");
  } catch (error) {
    return { ok: false, code: "INVALID_CONTEXT", message: error.message };
  }
  if (!isNonEmptyString(access.routeId)) {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.routeId 必须是非空字符串" };
  }
  if (!isRecord(access.route)) {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.route 必须是普通对象" };
  }
  let accessRouteId;
  try {
    accessRouteId = routeKey(access.route);
  } catch {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.route 无效" };
  }
  if (accessRouteId !== access.routeId) {
    return {
      ok: false,
      code: "CONTEXT_INCONSISTENT",
      message: "access.routeId 与 access.route 不一致",
    };
  }
  if (!PURPOSES.includes(access.purpose)) {
    return {
      ok: false,
      code: "INVALID_PURPOSE",
      message: "purpose 必须是现有 5 值之一",
    };
  }
  if (
    !isNonNegativeSafeInteger(access.identityVersion) ||
    !isNonNegativeSafeInteger(access.permissionVersion)
  ) {
    return {
      ok: false,
      code: "INVALID_CONTEXT",
      message: "access.identityVersion / permissionVersion 必须是非负安全整数",
    };
  }
  const sharedRouteIds = access.sharedRouteIds ?? [];
  if (
    !Array.isArray(sharedRouteIds) ||
    sharedRouteIds.some((routeId) => !isNonEmptyString(routeId))
  ) {
    return {
      ok: false,
      code: "INVALID_CONTEXT",
      message: "access.sharedRouteIds 必须是 routeId 字符串数组",
    };
  }
  const postKey = access.postKey ?? null;
  if (!(postKey === null || isNonEmptyString(postKey))) {
    return { ok: false, code: "INVALID_CONTEXT", message: "access.postKey 无效" };
  }
  return {
    ok: true,
    actor: { identityId: actorIdentityId, linkId: actorLinkId, refs },
    routeId: access.routeId,
    purpose: access.purpose,
    identityVersion: access.identityVersion,
    permissionVersion: access.permissionVersion,
  };
}

function validateRuntime(runtime) {
  if (!isRecord(runtime)) {
    return { ok: false, code: "INVALID_CONTEXT", message: "runtime 必须是普通对象" };
  }
  if (!isNonEmptyString(runtime.bucket) || !isNonEmptyString(runtime.source)) {
    return {
      ok: false,
      code: "INVALID_CONTEXT",
      message: "runtime.bucket / runtime.source 必须是非空字符串",
    };
  }
  for (const field of ["actionId", "turnId"]) {
    if (!isNullableString(runtime[field])) {
      return {
        ok: false,
        code: "INVALID_CONTEXT",
        message: `runtime.${field} 必须是字符串或 null`,
      };
    }
  }
  let debugToken = null;
  if (runtime.debugToken !== null && runtime.debugToken !== undefined) {
    const token = runtime.debugToken;
    if (
      !isRecord(token) ||
      !isNonEmptyString(token.sessionId) ||
      !Number.isInteger(token.version)
    ) {
      return {
        ok: false,
        code: "INVALID_CONTEXT",
        message: "runtime.debugToken 必须是 {sessionId, version} 或 null",
      };
    }
    debugToken = Object.freeze({
      sessionId: token.sessionId,
      version: token.version,
    });
  }
  if (typeof runtime.ignoreCost !== "boolean") {
    return {
      ok: false,
      code: "INVALID_CONTEXT",
      message: "runtime.ignoreCost 必须是布尔值",
    };
  }
  if (
    !isNonNegativeSafeInteger(runtime.inputVersion) ||
    !isNonNegativeSafeInteger(runtime.accessVersion)
  ) {
    return {
      ok: false,
      code: "INVALID_CONTEXT",
      message: "runtime.inputVersion / accessVersion 必须是非负安全整数",
    };
  }
  return {
    ok: true,
    value: Object.freeze({
      bucket: runtime.bucket,
      source: runtime.source,
      actionId: runtime.actionId ?? null,
      turnId: runtime.turnId ?? null,
      debugToken,
      ignoreCost: runtime.ignoreCost,
      inputVersion: runtime.inputVersion,
      accessVersion: runtime.accessVersion,
    }),
  };
}

function contextIdFor(routeId, accountId, identityId, purpose, versions) {
  // 开放项选择：由受信上下文与版本元组确定性生成，保证重复组装幂等；
  // 不从模型输入或正文取任何字段。
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        CONTEXT_SCHEMA_VERSION,
        routeId,
        accountId,
        identityId,
        purpose,
        versions,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
  return `ctx_${digest}`;
}

export function composeContextSnapshot(input) {
  if (!isRecord(input)) {
    return fail("INVALID_CONTEXT", "composeContextSnapshot 参数必须是普通对象");
  }
  const identityContext = input.identityContext;
  if (!isRecord(identityContext)) {
    return fail("INVALID_CONTEXT", "identityContext 必须是普通对象");
  }
  const route = input.route;
  try {
    assertRoute(route);
  } catch (error) {
    return fail("INVALID_ROUTE", error.message);
  }
  const routeCopy = Object.freeze(copyRoute(route));
  const routeId = routeKey(routeCopy);

  // 开放项选择：契约输入形状不含 account 时，用受信 route 与
  // identityContext.accountId 收窄投影出账号形状（不查询、不建立第二个账号
  // 权威，未知连接信息留 null）。调用方若经 AccountService 解析了完整账号，
  // 仍应显式传入 input.account 以执行 ROUTE_ACCOUNT_MISMATCH 核对。
  const hasAccountInput =
    Object.prototype.hasOwnProperty.call(input, "account") ||
    Object.prototype.hasOwnProperty.call(identityContext, "account");
  const suppliedAccount = hasAccountInput
    ? (input.account ?? identityContext.account ?? null)
    : undefined;
  let accountCopy;
  if (hasAccountInput) {
    if (suppliedAccount === null) {
      return fail("ACCOUNT_NOT_FOUND", "未提供经 AccountService 解析的 bot 账号");
    }
    if (!isRecord(suppliedAccount)) {
      return fail("INVALID_CONTEXT", "account 必须是普通对象");
    }
    if (!isId(suppliedAccount.accountId)) {
      return fail("INVALID_CONTEXT", "account.accountId 必须是非空字符串");
    }
    if (
      !isNonEmptyString(suppliedAccount.platform) ||
      !isNonEmptyString(suppliedAccount.namespace) ||
      !isNonEmptyString(suppliedAccount.nativeId)
    ) {
      return fail("INVALID_CONTEXT", "account 缺少 platform / namespace / nativeId");
    }
    if (
      !isNullableString(suppliedAccount.displayName) ||
      !isNullableString(suppliedAccount.connectionInstanceId)
    ) {
      return fail(
        "INVALID_CONTEXT",
        "account 的 displayName / connectionInstanceId 无效",
      );
    }
    if (
      suppliedAccount.platform !== route.platform ||
      suppliedAccount.namespace !== route.namespace ||
      suppliedAccount.nativeId !== route.botAccountId
    ) {
      return fail(
        "ROUTE_ACCOUNT_MISMATCH",
        "route 与 account 的平台 / 命名空间 / 账号不一致",
      );
    }
    accountCopy = Object.freeze({
      accountId: suppliedAccount.accountId,
      platform: suppliedAccount.platform,
      namespace: suppliedAccount.namespace,
      nativeId: suppliedAccount.nativeId,
      displayName: suppliedAccount.displayName ?? null,
      connectionInstanceId: suppliedAccount.connectionInstanceId ?? null,
      createdAt: suppliedAccount.createdAt ?? null,
      updatedAt: suppliedAccount.updatedAt ?? null,
    });
  } else {
    if (!isNonEmptyString(identityContext.accountId)) {
      return fail("ACCOUNT_NOT_FOUND", "未提供已解析的 bot 账号");
    }
    if (!isId(identityContext.accountId)) {
      return fail("INVALID_CONTEXT", "identityContext.accountId 必须是非空字符串");
    }
    accountCopy = Object.freeze({
      accountId: identityContext.accountId,
      platform: route.platform,
      namespace: route.namespace,
      nativeId: route.botAccountId,
      displayName: null,
      connectionInstanceId: null,
      createdAt: null,
      updatedAt: null,
    });
  }

  if (!isNonEmptyString(identityContext.accountId)) {
    return fail("INVALID_CONTEXT", "identityContext.accountId 必须是非空字符串");
  }
  if (identityContext.accountId !== accountCopy.accountId) {
    return fail("CONTEXT_INCONSISTENT", "identityContext.accountId 与 account 不一致");
  }
  if (!isNonEmptyString(identityContext.routeId)) {
    return fail("INVALID_CONTEXT", "identityContext.routeId 必须是非空字符串");
  }
  if (identityContext.routeId !== routeId) {
    return fail("CONTEXT_INCONSISTENT", "identityContext.routeId 与 route 不一致");
  }
  const purpose = identityContext.purpose;
  if (!PURPOSES.includes(purpose)) {
    return fail("INVALID_PURPOSE", "purpose 必须是现有 5 值之一");
  }
  if (!isNonEmptyString(identityContext.personaId)) {
    return fail("INVALID_CONTEXT", "identityContext.personaId 必须是非空字符串");
  }
  if (!isPositiveSafeInteger(identityContext.packageRev)) {
    return fail("INVALID_CONTEXT", "identityContext.packageRev 必须是正整数");
  }
  if (typeof identityContext.bindingActive !== "boolean") {
    return fail("INVALID_CONTEXT", "identityContext.bindingActive 必须是布尔值");
  }
  if (!isRecord(identityContext.snapshot)) {
    return fail("INVALID_CONTEXT", "identityContext.snapshot 必须是普通对象");
  }
  const bindingRev = identityContext.bindingRev ?? null;
  if (!(bindingRev === null || isPositiveSafeInteger(bindingRev))) {
    return fail("INVALID_CONTEXT", "identityContext.bindingRev 必须是正整数或 null");
  }

  const identityId = identityContext.identityId ?? null;
  const linkId = identityContext.actorLinkId ?? null;
  const identityRev = identityContext.identityRev ?? null;
  if (identityId === null) {
    if (linkId !== null || identityRev !== null) {
      return fail(
        "INVALID_CONTEXT",
        "actor:null 分支必须同时清空 linkId 与 identityRev",
      );
    }
  } else {
    if (!isNonEmptyString(identityId)) {
      return fail("INVALID_CONTEXT", "identityContext.identityId 无效");
    }
    if (!(linkId === null || isNonEmptyString(linkId))) {
      return fail("INVALID_CONTEXT", "identityContext.actorLinkId 无效");
    }
    if (!isNonNegativeSafeInteger(identityRev)) {
      return fail("INVALID_CONTEXT", "identityContext.identityRev 必须是非负安全整数");
    }
  }

  let group = null;
  if (route.conversationType === "group") {
    const groupId = identityContext.groupId ?? null;
    const groupKey = identityContext.groupKey ?? null;
    const groupMapped = identityContext.groupMapped ?? false;
    const groupMappingRev = identityContext.groupMappingRev ?? null;
    if (typeof groupMapped !== "boolean") {
      return fail("INVALID_CONTEXT", "identityContext.groupMapped 必须是布尔值");
    }
    if (!isNonEmptyString(groupKey)) {
      return fail("INVALID_CONTEXT", "群路由缺少 groupKey");
    }
    if (!(groupId === null || isNonEmptyString(groupId))) {
      return fail("INVALID_CONTEXT", "identityContext.groupId 无效");
    }
    if (groupMapped) {
      if (!isNonEmptyString(groupId)) {
        return fail("CONTEXT_INCONSISTENT", "已映射群缺少 groupId");
      }
      if (!isNonNegativeSafeInteger(groupMappingRev)) {
        return fail("CONTEXT_INCONSISTENT", "已映射群缺少 groupMappingRev");
      }
    } else if (groupId !== null || groupMappingRev !== null) {
      return fail(
        "CONTEXT_INCONSISTENT",
        "未映射群不得携带 groupId 或 groupMappingRev",
      );
    }
    group = Object.freeze({ groupId, groupKey, groupMapped, groupMappingRev });
  } else if (
    (identityContext.groupId ?? null) !== null ||
    (identityContext.groupKey ?? null) !== null ||
    (identityContext.groupMapped ?? false) !== false ||
    (identityContext.groupMappingRev ?? null) !== null
  ) {
    return fail("CONTEXT_INCONSISTENT", "非群路由不得携带群字段");
  }

  const audienceRev = identityContext.audienceRev ?? 0;
  if (!isNonNegativeSafeInteger(audienceRev)) {
    return fail("INVALID_CONTEXT", "identityContext.audienceRev 必须是非负安全整数");
  }
  const rawSourceRefs = identityContext.sourceRefs ?? [];
  if (!Array.isArray(rawSourceRefs)) {
    return fail("INVALID_CONTEXT", "sourceRefs 必须是数组");
  }
  const sourceRefs = [];
  for (const ref of rawSourceRefs) {
    if (
      !isRecord(ref) ||
      !isNonEmptyString(ref.key) ||
      !isNonNegativeSafeInteger(ref.version)
    ) {
      return fail(
        "INVALID_CONTEXT",
        "sourceRefs 元素必须是 {key, version} 且版本为非负安全整数",
      );
    }
    sourceRefs.push(Object.freeze({ key: ref.key, version: ref.version }));
  }
  const frozenSourceRefs = Object.freeze(sourceRefs);

  const accessCheck = validateAccessContext(input.accessContext);
  if (!accessCheck.ok) {
    return fail(accessCheck.code, accessCheck.message);
  }
  const accessContext = input.accessContext;
  if (accessContext.routeId !== routeId) {
    return fail("CONTEXT_INCONSISTENT", "access.routeId 与 route 不一致");
  }
  if (accessContext.purpose !== purpose) {
    return fail("CONTEXT_INCONSISTENT", "access.purpose 与 identityContext.purpose 不一致");
  }
  if (accessCheck.actor.identityId !== identityId) {
    return fail("CONTEXT_INCONSISTENT", "access.actor.identityId 与 identity 不一致");
  }
  if (accessCheck.actor.linkId !== linkId) {
    return fail("CONTEXT_INCONSISTENT", "access.actor.linkId 与 identity 不一致");
  }

  const compatInput = input.compat;
  if (compatInput !== undefined && !isRecord(compatInput)) {
    return fail("INVALID_CONTEXT", "compat 必须是普通对象");
  }
  if (
    compatInput?.legacy !== undefined &&
    typeof compatInput.legacy !== "boolean"
  ) {
    return fail("INVALID_CONTEXT", "compat.legacy 必须是布尔值");
  }
  const requestedSource = compatInput?.personaSource;
  if (
    requestedSource !== undefined &&
    !PERSONA_SOURCES.includes(requestedSource)
  ) {
    return fail("INVALID_CONTEXT", "compat.personaSource 取值无效");
  }
  const hasBinding = bindingRev !== null;
  const personaSource =
    requestedSource ?? (hasBinding ? "account-binding" : "legacy-global");
  if (personaSource === "legacy-global") {
    if (hasBinding) {
      return fail("CONTEXT_INCONSISTENT", "legacy-global 人格不得携带 bindingRev");
    }
    if (compatInput?.legacy === false) {
      return fail("CONTEXT_INCONSISTENT", "legacy-global 人格必须标记 legacy");
    }
  } else {
    if (!hasBinding) {
      return fail("BINDING_REQUIRED", "账号没有有效的人格绑定");
    }
    if (compatInput?.legacy === true) {
      return fail("CONTEXT_INCONSISTENT", "真实账号绑定不得标记 legacy");
    }
  }
  const compat = Object.freeze({
    legacy: personaSource === "legacy-global",
    personaSource,
  });
  const persona = Object.freeze({
    personaId: identityContext.personaId,
    packageRev: identityContext.packageRev,
    bindingRev,
    bindingActive: identityContext.bindingActive,
    snapshot: identityContext.snapshot,
    personaSource,
  });
  if (
    accessContext.persona !== undefined &&
    accessContext.persona !== identityContext.snapshot &&
    accessContext.persona !== persona
  ) {
    return fail(
      "CONTEXT_INCONSISTENT",
      "access.persona 必须与人格快照为同一冻结对象",
    );
  }

  const runtimeCheck = validateRuntime(input.runtime);
  if (!runtimeCheck.ok) {
    return fail(runtimeCheck.code, runtimeCheck.message);
  }
  const runtime = input.runtime;
  if (
    runtime.routeId !== undefined &&
    runtime.routeId !== null &&
    runtime.routeId !== routeId
  ) {
    return fail("CONTEXT_INCONSISTENT", "runtime.routeId 与 route 不一致");
  }
  if (runtime.route !== undefined && runtime.route !== null) {
    if (!isRecord(runtime.route)) {
      return fail("INVALID_CONTEXT", "runtime.route 无效");
    }
    let runtimeRouteId;
    try {
      runtimeRouteId = routeKey(runtime.route);
    } catch {
      return fail("INVALID_CONTEXT", "runtime.route 无效");
    }
    if (runtimeRouteId !== routeId) {
      return fail("CONTEXT_INCONSISTENT", "runtime.route 与 route 不一致");
    }
  }

  const identity = Object.freeze({
    identityId,
    linkId,
    identityRev,
    refs: accessCheck.actor.refs,
  });
  const versions = Object.freeze({
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    inputVersion: runtimeCheck.value.inputVersion,
    accessVersion: runtimeCheck.value.accessVersion,
    identityVersion: accessCheck.identityVersion,
    permissionVersion: accessCheck.permissionVersion,
    bindingRev: persona.bindingRev,
    packageRev: persona.packageRev,
    audienceRev,
    groupMappingRev: group ? group.groupMappingRev : null,
    identityRev: identity.identityRev,
  });

  const snapshot = Object.freeze({
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    contextId: contextIdFor(
      routeId,
      accountCopy.accountId,
      identityId,
      purpose,
      versions,
    ),
    route: routeCopy,
    routeId,
    account: accountCopy,
    identity,
    group,
    persona,
    access: accessContext,
    purpose,
    audienceRev,
    sourceRefs: frozenSourceRefs,
    versions,
    runtime: runtimeCheck.value,
    compat,
  });
  assertContextSnapshot(snapshot);
  return ok(snapshot);
}

function assertVersions(snapshot) {
  const versions = snapshot.versions;
  if (!isRecord(versions) || !Object.isFrozen(versions)) {
    throw new TypeError("versions 必须是冻结的普通对象");
  }
  if (versions.schemaVersion !== CONTEXT_SCHEMA_VERSION) {
    throw new TypeError("versions.schemaVersion 与当前契约不一致");
  }
  if (
    !isNonNegativeSafeInteger(versions.inputVersion) ||
    !isNonNegativeSafeInteger(versions.accessVersion) ||
    !isNonNegativeSafeInteger(versions.identityVersion) ||
    !isNonNegativeSafeInteger(versions.permissionVersion) ||
    !isNonNegativeSafeInteger(versions.audienceRev)
  ) {
    throw new TypeError("versions 中的非负计数版本无效");
  }
  if (!isPositiveSafeInteger(versions.packageRev)) {
    throw new TypeError("versions.packageRev 必须是正整数");
  }
  if (
    !(versions.bindingRev === null || isPositiveSafeInteger(versions.bindingRev))
  ) {
    throw new TypeError("versions.bindingRev 必须是正整数或 null");
  }
  if (
    !(
      versions.groupMappingRev === null ||
      isNonNegativeSafeInteger(versions.groupMappingRev)
    )
  ) {
    throw new TypeError("versions.groupMappingRev 必须是非负安全整数或 null");
  }
  if (
    !(versions.identityRev === null || isNonNegativeSafeInteger(versions.identityRev))
  ) {
    throw new TypeError("versions.identityRev 必须是非负安全整数或 null");
  }
  return versions;
}

export function assertContextSnapshot(snapshot) {
  if (!isRecord(snapshot)) {
    throw new TypeError("ContextSnapshot 必须是普通对象");
  }
  if (!Object.isFrozen(snapshot)) {
    throw new TypeError("ContextSnapshot 必须冻结");
  }
  if (snapshot.schemaVersion !== CONTEXT_SCHEMA_VERSION) {
    throw new TypeError(
      `不支持的 ContextSnapshot schemaVersion: ${String(snapshot.schemaVersion)}`,
    );
  }
  if (!isNonEmptyString(snapshot.contextId)) {
    throw new TypeError("ContextSnapshot.contextId 必须是非空字符串");
  }
  try {
    assertRoute(snapshot.route);
  } catch (error) {
    throw new TypeError(`ContextSnapshot.route 无效: ${error.message}`);
  }
  if (!Object.isFrozen(snapshot.route)) {
    throw new TypeError("ContextSnapshot.route 必须冻结");
  }
  const route = snapshot.route;
  const routeId = routeKey(route);
  if (snapshot.routeId !== routeId) {
    throw new TypeError("ContextSnapshot.routeId 必须等于 routeKey(route)");
  }

  const account = snapshot.account;
  if (!isRecord(account) || !Object.isFrozen(account)) {
    throw new TypeError("ContextSnapshot.account 必须是冻结的普通对象");
  }
  if (
    !isId(account.accountId) ||
    !isNonEmptyString(account.platform) ||
    !isNonEmptyString(account.namespace) ||
    !isNonEmptyString(account.nativeId)
  ) {
    throw new TypeError("ContextSnapshot.account 缺少必要字段");
  }
  if (
    account.platform !== route.platform ||
    account.namespace !== route.namespace ||
    account.nativeId !== route.botAccountId
  ) {
    throw new TypeError("ContextSnapshot.route 与 account 不一致");
  }

  const identity = snapshot.identity;
  if (!isRecord(identity) || !Object.isFrozen(identity)) {
    throw new TypeError("ContextSnapshot.identity 必须是冻结的普通对象");
  }
  if (!(identity.identityId === null || isNonEmptyString(identity.identityId))) {
    throw new TypeError("ContextSnapshot.identity.identityId 无效");
  }
  if (!(identity.linkId === null || isNonEmptyString(identity.linkId))) {
    throw new TypeError("ContextSnapshot.identity.linkId 无效");
  }
  if (identity.identityId === null) {
    if (identity.linkId !== null || identity.identityRev !== null) {
      throw new TypeError("actor:null 分支必须同时清空 linkId 与 identityRev");
    }
  } else if (!isNonNegativeSafeInteger(identity.identityRev)) {
    throw new TypeError("ContextSnapshot.identity.identityRev 必须是非负安全整数");
  }
  const identityRefs = normalizeRefs(identity.refs, "ContextSnapshot.identity.refs");
  if (identity.identityId === null && identityRefs.length !== 0) {
    throw new TypeError("actor:null 分支不得携带 identity refs");
  }

  const group = snapshot.group;
  if (route.conversationType === "group") {
    if (!isRecord(group) || !Object.isFrozen(group)) {
      throw new TypeError("群路由必须携带冻结的 group");
    }
    if (!isNonEmptyString(group.groupKey)) {
      throw new TypeError("group.groupKey 必须是非空字符串");
    }
    if (typeof group.groupMapped !== "boolean") {
      throw new TypeError("group.groupMapped 必须是布尔值");
    }
    if (
      !(group.groupId === null || isNonEmptyString(group.groupId))
    ) {
      throw new TypeError("group.groupId 无效");
    }
    if (group.groupMapped) {
      if (!isNonEmptyString(group.groupId)) {
        throw new TypeError("已映射群缺少 groupId");
      }
      if (!isNonNegativeSafeInteger(group.groupMappingRev)) {
        throw new TypeError("已映射群缺少 groupMappingRev");
      }
    } else if (group.groupId !== null || group.groupMappingRev !== null) {
      throw new TypeError("未映射群不得携带 groupId 或 groupMappingRev");
    }
  } else if (group !== null) {
    throw new TypeError("非群路由的 group 必须为 null");
  }

  const persona = snapshot.persona;
  if (!isRecord(persona) || !Object.isFrozen(persona)) {
    throw new TypeError("ContextSnapshot.persona 必须是冻结的普通对象");
  }
  if (!isNonEmptyString(persona.personaId)) {
    throw new TypeError("persona.personaId 必须是非空字符串");
  }
  if (!isPositiveSafeInteger(persona.packageRev)) {
    throw new TypeError("persona.packageRev 必须是正整数");
  }
  if (
    !(persona.bindingRev === null || isPositiveSafeInteger(persona.bindingRev))
  ) {
    throw new TypeError("persona.bindingRev 必须是正整数或 null");
  }
  if (typeof persona.bindingActive !== "boolean") {
    throw new TypeError("persona.bindingActive 必须是布尔值");
  }
  if (!isRecord(persona.snapshot)) {
    throw new TypeError("persona.snapshot 必须是普通对象");
  }
  if (
    persona.personaSource !== "account-binding" &&
    persona.personaSource !== "legacy-global"
  ) {
    throw new TypeError("persona.personaSource 取值无效");
  }
  if (persona.personaSource === "legacy-global") {
    if (persona.bindingRev !== null) {
      throw new TypeError("legacy-global 人格不得携带 bindingRev");
    }
  } else if (!isPositiveSafeInteger(persona.bindingRev)) {
    throw new TypeError("account-binding 人格必须携带 bindingRev");
  }
  if (
    isNonEmptyString(persona.snapshot.personaId) &&
    persona.snapshot.personaId !== persona.personaId
  ) {
    throw new TypeError("persona.snapshot.personaId 与 persona.personaId 不一致");
  }
  if (
    typeof persona.snapshot.active === "boolean" &&
    persona.bindingActive !== persona.snapshot.active
  ) {
    throw new TypeError("persona.bindingActive 与 persona.snapshot.active 不一致");
  }

  if (!PURPOSES.includes(snapshot.purpose)) {
    throw new TypeError("purpose 必须是现有 5 值之一");
  }
  if (!isNonNegativeSafeInteger(snapshot.audienceRev)) {
    throw new TypeError("audienceRev 必须是非负安全整数");
  }
  if (!Array.isArray(snapshot.sourceRefs) || !Object.isFrozen(snapshot.sourceRefs)) {
    throw new TypeError("sourceRefs 必须是冻结的数组");
  }
  const sourceRefs = snapshot.sourceRefs.map((ref) => {
    if (
      !isRecord(ref) ||
      !isNonEmptyString(ref.key) ||
      !isNonNegativeSafeInteger(ref.version)
    ) {
      throw new TypeError("sourceRefs 元素必须是 {key, version}");
    }
    return { key: ref.key, version: ref.version };
  });
  if (sourceRefs.length !== snapshot.sourceRefs.length) {
    throw new TypeError("sourceRefs 无效");
  }

  const versions = assertVersions(snapshot);

  const runtime = snapshot.runtime;
  if (!isRecord(runtime) || !Object.isFrozen(runtime)) {
    throw new TypeError("ContextSnapshot.runtime 必须是冻结的普通对象");
  }
  if (!isNonEmptyString(runtime.bucket) || !isNonEmptyString(runtime.source)) {
    throw new TypeError("runtime.bucket / runtime.source 必须是非空字符串");
  }
  for (const field of ["actionId", "turnId"]) {
    if (!(runtime[field] === null || isNonEmptyString(runtime[field]))) {
      throw new TypeError(`runtime.${field} 无效`);
    }
  }
  if (runtime.debugToken !== null) {
    if (
      !isRecord(runtime.debugToken) ||
      !isNonEmptyString(runtime.debugToken.sessionId) ||
      !Number.isInteger(runtime.debugToken.version)
    ) {
      throw new TypeError("runtime.debugToken 无效");
    }
  }
  if (typeof runtime.ignoreCost !== "boolean") {
    throw new TypeError("runtime.ignoreCost 必须是布尔值");
  }
  if (
    !isNonNegativeSafeInteger(runtime.inputVersion) ||
    !isNonNegativeSafeInteger(runtime.accessVersion)
  ) {
    throw new TypeError("runtime 版本字段必须是非负安全整数");
  }

  if (!isRecord(snapshot.compat) || !Object.isFrozen(snapshot.compat)) {
    throw new TypeError("ContextSnapshot.compat 必须是冻结的普通对象");
  }
  if (typeof snapshot.compat.legacy !== "boolean") {
    throw new TypeError("compat.legacy 必须是布尔值");
  }
  if (snapshot.compat.personaSource !== persona.personaSource) {
    throw new TypeError("compat.personaSource 与 persona.personaSource 不一致");
  }
  if (
    snapshot.compat.legacy !== (persona.personaSource === "legacy-global")
  ) {
    throw new TypeError("compat.legacy 与 persona.personaSource 不一致");
  }

  if (!isRecord(snapshot.access)) {
    throw new TypeError("ContextSnapshot.access 必须是普通对象");
  }
  const accessCheck = validateAccessContext(snapshot.access);
  if (!accessCheck.ok) {
    throw new TypeError(accessCheck.message);
  }
  const access = snapshot.access;
  if (access.routeId !== routeId) {
    throw new TypeError("access.routeId 与 routeId 不一致");
  }
  if (access.purpose !== snapshot.purpose) {
    throw new TypeError("access.purpose 与 purpose 不一致");
  }
  if (accessCheck.actor.identityId !== identity.identityId) {
    throw new TypeError("access.actor.identityId 与 identity 不一致");
  }
  if (accessCheck.actor.linkId !== identity.linkId) {
    throw new TypeError("access.actor.linkId 与 identity 不一致");
  }
  if (
    accessCheck.actor.refs.length !== identityRefs.length ||
    accessCheck.actor.refs.some((ref, index) => {
      const other = identityRefs[index];
      return (
        other.platform !== ref.platform ||
        other.namespace !== ref.namespace ||
        other.externalId !== ref.externalId
      );
    })
  ) {
    throw new TypeError("identity.refs 与 access.actor.refs 不一致");
  }
  if (
    access.persona !== undefined &&
    access.persona !== persona.snapshot &&
    access.persona !== persona
  ) {
    throw new TypeError("access.persona 必须与人格快照为同一冻结对象");
  }

  const expected = {
    schemaVersion: CONTEXT_SCHEMA_VERSION,
    inputVersion: runtime.inputVersion,
    accessVersion: runtime.accessVersion,
    identityVersion: access.identityVersion,
    permissionVersion: access.permissionVersion,
    bindingRev: persona.bindingRev,
    packageRev: persona.packageRev,
    audienceRev: snapshot.audienceRev,
    groupMappingRev: group === null ? null : group.groupMappingRev,
    identityRev: identity.identityRev,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (versions[key] !== value) {
      throw new TypeError(`versions.${key} 与快照字段不一致`);
    }
  }
}

export function contextVersions(snapshot) {
  assertContextSnapshot(snapshot);
  const versions = snapshot.versions;
  return Object.freeze({
    schemaVersion: versions.schemaVersion,
    inputVersion: versions.inputVersion,
    accessVersion: versions.accessVersion,
    identityVersion: versions.identityVersion,
    permissionVersion: versions.permissionVersion,
    bindingRev: versions.bindingRev,
    packageRev: versions.packageRev,
    audienceRev: versions.audienceRev,
    groupMappingRev: versions.groupMappingRev,
    identityRev: versions.identityRev,
  });
}
