/**
 * 标准能力声明与组合判定（纯函数）。
 *
 * 两层状态分开：
 * - declared: 模块是否声明实现该能力（supported/unsupported/unknown）。
 * - available: 当前实例/账号此刻是否可用（available/unavailable/unknown）。
 *
 * 缺失能力只能是 unknown/unsupported/unavailable，任何 helper 都不会把未声明或
 * 不可用的能力伪装成 available。
 */

import {
  CAPABILITY_AVAILABLE_STATUSES,
  CAPABILITY_DECLARED_STATUSES,
  CAPABILITY_FAILURE_ORDER,
  CAPABILITY_NAMES,
  MAX_REASON_LENGTH,
  SCOPES,
} from "./constants.js";
import {
  BridgeContractError,
  assertNonEmptyString,
  freezeDeep,
  isPlainObject,
  normalizeActualValue,
  optionalNonEmptyString,
  requirePlainObject,
} from "./util.js";

const CAPABILITY_NAME_SET = new Set(CAPABILITY_NAMES);
const DECLARED_SET = new Set(CAPABILITY_DECLARED_STATUSES);
const AVAILABLE_SET = new Set(CAPABILITY_AVAILABLE_STATUSES);
const SCOPE_SET = new Set(SCOPES);

function defaultScopesFor(name) {
  if (name.startsWith("space.")) return ["space"];
  if (name === "group.info" || name === "group.member.info") return ["group"];
  return ["private", "group"];
}

function normalizeScopes(input, name) {
  if (input === undefined || input === null) {
    return Object.freeze([...defaultScopesFor(name)]);
  }
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError("capability.scopes 必须是非空数组");
  }
  const result = [];
  for (const scope of input) {
    if (!SCOPE_SET.has(scope)) {
      throw new TypeError(`capability.scopes 含未知范围 ${String(scope)}`);
    }
    if (!result.includes(scope)) result.push(scope);
  }
  return Object.freeze(result);
}

function normalizeAccountIds(input) {
  if (input === undefined || input === null) return null;
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError("capability.accountIds 必须是非空数组或 null");
  }
  const result = [];
  for (const accountId of input) {
    const value = assertNonEmptyString(accountId, "capability.accountIds[]");
    if (!result.includes(value)) result.push(value);
  }
  return Object.freeze(result);
}

function normalizeReason(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== "string") {
    throw new TypeError("capability.reason 必须是字符串或 null");
  }
  const text = input.trim();
  if (text === "") return null;
  if (text.length > MAX_REASON_LENGTH) {
    throw new TypeError(`capability.reason 超过 ${MAX_REASON_LENGTH} 字符`);
  }
  return text;
}

function normalizeConstraints(input) {
  if (input === undefined || input === null) return null;
  return normalizeActualValue(input, "capability.constraints");
}

export function createCapability(input) {
  requirePlainObject(input, "capability");
  const name = input.name;
  if (!CAPABILITY_NAME_SET.has(name)) {
    throw new TypeError("capability.name 不在标准能力名中");
  }
  const declared = input.declared;
  if (!DECLARED_SET.has(declared)) {
    throw new TypeError(
      "capability.declared 必须是 supported/unsupported/unknown",
    );
  }
  let implementation = optionalNonEmptyString(
    input.implementation,
    "capability.implementation",
  );
  if (declared === "supported" && implementation === null) {
    throw new TypeError("declared=supported 必须声明 implementation");
  }
  if (declared !== "supported" && implementation !== null) {
    throw new TypeError("非 supported 能力不得声明 implementation");
  }

  const requestedAvailable = input.available;
  if (
    requestedAvailable !== undefined &&
    requestedAvailable !== null &&
    !AVAILABLE_SET.has(requestedAvailable)
  ) {
    throw new TypeError(
      "capability.available 必须是 available/unavailable/unknown",
    );
  }
  let available;
  if (declared === "unsupported") {
    if (requestedAvailable === "available") {
      throw new TypeError("unsupported 能力不能标记 available");
    }
    available = "unavailable";
  } else if (declared === "unknown") {
    if (requestedAvailable === "available") {
      throw new TypeError("unknown 能力不能标记 available");
    }
    available = "unknown";
  } else {
    available = requestedAvailable ?? "unknown";
  }

  let reason = normalizeReason(input.reason);
  if (available === "available") {
    if (reason !== null) {
      throw new TypeError("available 能力不应携带失败原因");
    }
  } else if (reason === null) {
    throw new TypeError("非 available 能力必须说明 reason");
  }

  return Object.freeze({
    name,
    declared,
    available,
    scopes: normalizeScopes(input.scopes, name),
    reason,
    implementation,
    accountIds: normalizeAccountIds(input.accountIds),
    constraints: normalizeConstraints(input.constraints),
  });
}

export function supportedStandardCapability(nameOrInput, options = {}) {
  const input =
    typeof nameOrInput === "string"
      ? { name: nameOrInput, ...options, declared: "supported" }
      : { ...nameOrInput, declared: "supported" };
  return createCapability(input);
}

export function unsupportedStandardCapability(nameOrInput, reason, options = {}) {
  const input =
    typeof nameOrInput === "string"
      ? { name: nameOrInput, ...options, declared: "unsupported", reason }
      : { ...nameOrInput, declared: "unsupported" };
  return createCapability(input);
}

export function unknownStandardCapability(nameOrInput, reason, options = {}) {
  const input =
    typeof nameOrInput === "string"
      ? { name: nameOrInput, ...options, declared: "unknown", reason }
      : { ...nameOrInput, declared: "unknown" };
  return createCapability(input);
}

/**
 * 补全全部标准能力名（缺省为 unknown/unknown，绝不默认 supported）。
 * 返回按 CAPABILITY_NAMES 顺序冻结的普通对象，便于 JSON 序列化。
 */
export function createCapabilitySet(input = {}) {
  const entries = new Map();
  if (Array.isArray(input)) {
    for (let index = 0; index < input.length; index += 1) {
      const capability = createCapability(input[index]);
      if (entries.has(capability.name)) {
        throw new TypeError(`capability ${capability.name} 重复声明`);
      }
      entries.set(capability.name, capability);
    }
  } else {
    requirePlainObject(input, "capabilities");
    for (const key of Object.keys(input)) {
      if (!CAPABILITY_NAME_SET.has(key)) {
        throw new TypeError(`capabilities 含未知能力名 ${key}`);
      }
      const raw = input[key];
      requirePlainObject(raw, `capabilities.${key}`);
      if (raw.name !== undefined && raw.name !== key) {
        throw new TypeError(`capabilities.${key}.name 与键名不一致`);
      }
      const capability = createCapability({ ...raw, name: key });
      if (entries.has(capability.name)) {
        throw new TypeError(`capability ${capability.name} 重复声明`);
      }
      entries.set(capability.name, capability);
    }
  }
  for (const name of CAPABILITY_NAMES) {
    if (entries.has(name)) continue;
    entries.set(
      name,
      createCapability({
        name,
        declared: "unknown",
        available: "unknown",
        reason: `${name}_not_declared`,
      }),
    );
  }
  const result = {};
  for (const name of CAPABILITY_NAMES) {
    result[name] = entries.get(name);
  }
  return freezeDeep(result);
}

export function capabilityFromSet(set, name) {
  if (Array.isArray(set)) {
    return set.find((capability) => capability?.name === name) ?? null;
  }
  if (isPlainObject(set) && Object.hasOwn(set, name)) {
    const capability = set[name];
    return capability ?? null;
  }
  return null;
}

function missingCapability(name) {
  return Object.freeze({
    name,
    declared: "unknown",
    available: "unknown",
    scopes: Object.freeze(defaultScopesFor(name)),
    reason: `${name}_not_declared`,
    implementation: null,
    accountIds: null,
    constraints: null,
  });
}

/**
 * 将能力声明与本次调用的 scope/account 求值。
 * 返回值 status 为 available/unsupported/unknown/unavailable 之一。
 */
export function evaluateCapability(capability, options = {}) {
  const cap = createCapability(capability);
  requirePlainObject(options, "capabilityOptions");
  const { scope, accountId } = options;
  if (scope !== undefined && scope !== null && !SCOPE_SET.has(scope)) {
    throw new TypeError(`scope 必须是 ${SCOPES.join("/")}`);
  }
  const make = (status, reason) =>
    Object.freeze({ name: cap.name, status, reason });

  if (cap.declared === "unsupported") {
    return make("unsupported", cap.reason);
  }
  if (cap.declared === "unknown") {
    return make("unknown", cap.reason);
  }
  if (cap.available === "unknown") {
    return make("unknown", cap.reason);
  }
  if (cap.available === "unavailable") {
    return make("unavailable", cap.reason);
  }
  if (scope !== undefined && scope !== null && !cap.scopes.includes(scope)) {
    return make("unavailable", `scope_${scope}_not_declared`);
  }
  if (cap.accountIds !== null) {
    if (accountId === undefined || accountId === null) {
      return make("unavailable", "account_required");
    }
    if (!cap.accountIds.includes(accountId)) {
      return make("unavailable", "account_not_allowed");
    }
  }
  return make("available", null);
}

/**
 * 多个必需能力的交集判定：全部 available 才 ok；否则按
 * unsupported > unknown > unavailable 给出最高优先级失败。
 */
export function combineCapabilities(set, requiredNames, options = {}) {
  if (!Array.isArray(requiredNames)) {
    throw new TypeError("requiredNames 必须是数组");
  }
  requirePlainObject(options, "capabilityOptions");
  const names = [];
  for (const name of requiredNames) {
    if (!CAPABILITY_NAME_SET.has(name)) {
      throw new TypeError(`未知标准能力名 ${String(name)}`);
    }
    if (!names.includes(name)) names.push(name);
  }
  const results = names.map((name) => {
    const capability = capabilityFromSet(set, name);
    return evaluateCapability(capability ?? missingCapability(name), options);
  });
  const missing = results
    .filter((result) => result.status !== "available")
    .map((result) => result.name);
  if (missing.length === 0) {
    return freezeDeep({
      ok: true,
      status: "available",
      reason: null,
      missing: [],
      results,
    });
  }
  const status = CAPABILITY_FAILURE_ORDER.find((candidate) =>
    results.some((result) => result.status === candidate),
  );
  const winner = results.find((result) => result.status === status);
  return freezeDeep({
    ok: false,
    status,
    reason: winner.reason,
    missing,
    results,
  });
}

const LEGACY_CAPABILITY_MAP = Object.freeze({
  text: "message.send",
  image: "media.image.send",
  history: "message.history",
  typing: "typing.set",
  recall: "message.recall",
  poke: "poke.send",
  reaction: "reaction.send",
  friendRequests: "friend.respond",
});

function availabilityEntry(availability, name) {
  if (!isPlainObject(availability)) return undefined;
  if (!Object.hasOwn(availability, name)) return undefined;
  return availability[name];
}

function normalizeAvailabilityEntry(entry, name) {
  if (entry === undefined) {
    return { available: "unknown", reason: "instance_availability_not_reported" };
  }
  if (typeof entry === "string") {
    if (!AVAILABLE_SET.has(entry)) {
      throw new TypeError(`availability.${name} 非法`);
    }
    if (entry === "available") return { available: entry, reason: null };
    return {
      available: entry,
      reason:
        entry === "unavailable"
          ? "instance_unavailable"
          : "instance_availability_unknown",
    };
  }
  requirePlainObject(entry, `availability.${name}`);
  const available = entry.available ?? "unknown";
  if (!AVAILABLE_SET.has(available)) {
    throw new TypeError(`availability.${name}.available 非法`);
  }
  const reason =
    available === "available"
      ? null
      : normalizeReason(entry.reason) ??
        (available === "unavailable"
          ? "instance_unavailable"
          : "instance_availability_unknown");
  return { available, reason };
}

function resolveAccountIds(accountIds, name) {
  if (accountIds === undefined || accountIds === null) return null;
  if (Array.isArray(accountIds)) return accountIds;
  requirePlainObject(accountIds, "options.accountIds");
  if (!Object.hasOwn(accountIds, name)) return null;
  return accountIds[name];
}

function legacyDeclared(cap) {
  if (!isPlainObject(cap)) return "unknown";
  if (DECLARED_SET.has(cap.support)) return cap.support;
  return "unknown";
}

function legacyScopes(cap, name) {
  if (isPlainObject(cap) && Array.isArray(cap.scopes)) {
    const scopes = cap.scopes.filter((scope) => SCOPE_SET.has(scope));
    if (scopes.length > 0) return scopes;
  }
  return defaultScopesFor(name);
}

/**
 * 从现有 legacy 能力表/桥接 profile 投影出标准能力集合。
 * - legacy supported 只表示 declared supported；实例可用性必须由 availability 报告或
 *   保持 unknown，缺省绝不会变成 available。
 * - legacy unsupported 不会被 extra 升级为 supported。
 */
export function capabilitiesFromLegacyProfile(profileOrTable, options = {}) {
  requirePlainObject(options, "options");
  requirePlainObject(profileOrTable, "profileOrTable");
  let table = profileOrTable;
  if (typeof profileOrTable.capabilities === "function") {
    table = profileOrTable.capabilities();
  }
  requirePlainObject(table, "legacy capabilities");
  const availability = options.availability ?? null;
  const extra = options.extra ?? null;
  if (availability !== null) requirePlainObject(availability, "options.availability");
  if (extra !== null) requirePlainObject(extra, "options.extra");

  const reverse = {};
  for (const [legacyKey, standardName] of Object.entries(LEGACY_CAPABILITY_MAP)) {
    reverse[standardName] = legacyKey;
  }

  const entries = {};
  for (const name of CAPABILITY_NAMES) {
    const legacyKey = reverse[name];
    let cap = null;
    if (legacyKey !== undefined && Object.hasOwn(table, legacyKey)) {
      cap = table[legacyKey];
    } else if (
      Object.hasOwn(table, name) &&
      isPlainObject(table[name]) &&
      Object.hasOwn(table[name], "support")
    ) {
      cap = table[name];
    }
    let declared = legacyDeclared(cap);
    const reasonText =
      isPlainObject(cap) && typeof cap.reason === "string" && cap.reason.trim() !== ""
        ? cap.reason.trim().slice(0, MAX_REASON_LENGTH)
        : null;

    let base;
    if (cap === null) {
      base = {
        name,
        declared: "unknown",
        available: "unknown",
        reason: `${name}_not_declared_by_legacy_profile`,
        implementation: null,
        scopes: defaultScopesFor(name),
      };
    } else if (declared === "supported") {
      const implementation =
        typeof cap.implementation === "string" && cap.implementation.trim() !== ""
          ? cap.implementation
          : typeof cap.action === "string" && cap.action.trim() !== ""
            ? cap.action
            : null;
      if (implementation === null) {
        base = {
          name,
          declared: "unknown",
          available: "unknown",
          reason: "legacy_capability_without_implementation",
          implementation: null,
          scopes: legacyScopes(cap, name),
        };
      } else {
        const avail = normalizeAvailabilityEntry(
          availabilityEntry(availability, name),
          name,
        );
        base = {
          name,
          declared: "supported",
          available: avail.available,
          reason: avail.reason,
          implementation,
          scopes: legacyScopes(cap, name),
          accountIds: resolveAccountIds(options.accountIds, name),
          constraints: cap.constraints ?? null,
        };
      }
    } else if (declared === "unsupported") {
      base = {
        name,
        declared: "unsupported",
        available: "unavailable",
        reason: reasonText ?? "legacy_unsupported",
        implementation: null,
        scopes: legacyScopes(cap, name),
      };
    } else {
      base = {
        name,
        declared: "unknown",
        available: "unknown",
        reason: reasonText ?? "legacy_unknown",
        implementation: null,
        scopes: legacyScopes(cap, name),
      };
    }

    if (extra !== null && Object.hasOwn(extra, name)) {
      const override = extra[name];
      requirePlainObject(override, `options.extra.${name}`);
      if (
        base.declared !== "supported" &&
        override.declared === "supported"
      ) {
        throw new BridgeContractError(
          "BRIDGE_CAPABILITY_UPGRADE_FORBIDDEN",
          `不得把 ${name} 从 ${base.declared} 改写为 supported`,
        );
      }
      const merged = { ...base, ...override, name };
      if (override.scopes !== undefined && Array.isArray(override.scopes)) {
        merged.scopes = override.scopes.filter((scope) => SCOPE_SET.has(scope));
      }
      base = merged;
    }

    try {
      entries[name] = createCapability(base);
    } catch (error) {
      if (
        base.declared === "supported" &&
        base.available !== "available" &&
        !base.reason
      ) {
        entries[name] = createCapability({
          ...base,
          reason: "capability_unavailable",
        });
      } else {
        throw error;
      }
    }
  }
  return createCapabilitySet(entries);
}

/**
 * 刷新实例能力快照：未在 availability 中报告的能力按 unknown 处理，
 * 避免旧实例的 available 快照在切换后残留。
 */
export function applyCapabilityAvailability(set, availability) {
  requirePlainObject(availability, "availability");
  const refreshed = {};
  for (const name of CAPABILITY_NAMES) {
    const existing = capabilityFromSet(set, name) ?? missingCapability(name);
    const cap = createCapability(existing);
    if (cap.declared !== "supported") {
      refreshed[name] = cap;
      continue;
    }
    const entry = normalizeAvailabilityEntry(
      availabilityEntry(availability, name),
      name,
    );
    refreshed[name] = createCapability({
      ...cap,
      available: entry.available,
      reason: entry.reason,
    });
  }
  return createCapabilitySet(refreshed);
}
