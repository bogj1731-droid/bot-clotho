// 写入/读取请求的规范化与校验。规范化结果可直接 canonicalJson 作为幂等输入摘要。
import { normalizeAudience, parseSourceKey } from "../sources/keys.js";
import {
  BASIS_KINDS,
  FACT_STATES,
  INVALIDATION_MODES,
  LEGACY_SOURCE,
  MEMORY_ACTIONS,
  MEMORY_KINDS,
  MEMORY_LIMITS,
  PROFILE_FIELD_CATEGORIES,
  PROFILE_KINDS,
  SUPERSEDE_DISPOSITIONS,
} from "./constants.js";
import { MemoryStoreError } from "./errors.js";
import { canonicalJson, isPlainObject, normalizeOwnerKey, sha256Hex } from "./keys.js";

function invalid(message) {
  return new MemoryStoreError("INVALID_REQUEST", message);
}

function requireNonEmpty(value, path, max = 4096) {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw invalid(`${path} 必须是 1–${max} 字符的非空字符串`);
  }
  return value;
}

function optionalString(value, path, max = 4096) {
  if (value === undefined || value === null) return null;
  return requireNonEmpty(value, path, max);
}

function optionalTimestamp(value, path) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value)) throw invalid(`${path} 必须是毫秒时间戳整数或 null`);
  return value;
}

function positiveInt(value, path) {
  if (!Number.isSafeInteger(value) || value < 1) throw invalid(`${path} 必须是 >=1 的整数`);
  return value;
}

function nonNegativeInt(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalid(`${path} 必须是 >=0 的整数`);
  return value;
}

function parseAudienceField(value, path) {
  try {
    return normalizeAudience(value);
  } catch (error) {
    throw invalid(`${path} 受众无效: ${error.message}`);
  }
}

export function normalizeSourceSnapshot(snapshot) {
  if (snapshot === undefined || snapshot === null) return null;
  if (!isPlainObject(snapshot) || !Array.isArray(snapshot.sources)) {
    throw invalid("sourceSnapshot 必须是 {sources:[{key,version}]}");
  }
  const map = new Map();
  for (const [index, entry] of snapshot.sources.entries()) {
    if (!isPlainObject(entry)) throw invalid(`sourceSnapshot.sources[${index}] 必须是对象`);
    if (typeof entry.key !== "string" || entry.key.length === 0) {
      throw invalid(`sourceSnapshot.sources[${index}].key 必须是非空字符串`);
    }
    try {
      parseSourceKey(entry.key);
    } catch (error) {
      throw invalid(`sourceSnapshot.sources[${index}].key 无效: ${error.message}`);
    }
    const version = nonNegativeInt(entry.version, `sourceSnapshot.sources[${index}].version`);
    const existing = map.get(entry.key);
    if (existing !== undefined && existing !== version) {
      throw invalid(`sourceSnapshot 同一 key 出现不同版本: ${entry.key}`);
    }
    map.set(entry.key, version);
  }
  const sources = [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, version]) => ({ key, version }));
  return { sources };
}

export function normalizeExpectedEpochs(value) {
  if (value === undefined || value === null) return [];
  const entries = [];
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      if (!isPlainObject(item)) throw invalid(`expectedEpochs[${index}] 必须是 {scopeKey,epoch}`);
      entries.push({
        scopeKey: requireNonEmpty(item.scopeKey, `expectedEpochs[${index}].scopeKey`, 320),
        epoch: nonNegativeInt(item.epoch, `expectedEpochs[${index}].epoch`),
      });
    }
  } else if (isPlainObject(value)) {
    for (const [scopeKey, epoch] of Object.entries(value)) {
      entries.push({
        scopeKey: requireNonEmpty(scopeKey, "expectedEpochs 的 scopeKey", 320),
        epoch: nonNegativeInt(epoch, `expectedEpochs.${scopeKey}`),
      });
    }
  } else {
    throw invalid("expectedEpochs 必须是数组或 {scopeKey: epoch} 对象");
  }
  entries.sort((a, b) => (a.scopeKey < b.scopeKey ? -1 : a.scopeKey > b.scopeKey ? 1 : 0));
  for (let index = 1; index < entries.length; index += 1) {
    if (entries[index].scopeKey === entries[index - 1].scopeKey) {
      throw invalid(`expectedEpochs 重复 scopeKey: ${entries[index].scopeKey}`);
    }
  }
  return entries;
}

function normalizeLocator(raw, path) {
  if (!isPlainObject(raw)) throw invalid(`${path} 必须是定位对象`);
  if (typeof raw.sourceKey !== "string" || raw.sourceKey.length === 0) {
    throw invalid(`${path}.sourceKey 必须是非空字符串`);
  }
  let parsed;
  try {
    parsed = parseSourceKey(raw.sourceKey);
  } catch (error) {
    throw invalid(`${path}.sourceKey 无效: ${error.message}`);
  }
  let sourceVersion = null;
  if (raw.sourceVersion !== undefined && raw.sourceVersion !== null) {
    sourceVersion = positiveInt(raw.sourceVersion, `${path}.sourceVersion`);
  }
  if (raw.routeId !== undefined && raw.routeId !== null && raw.routeId !== parsed.routeId) {
    throw invalid(`${path}.routeId 与 sourceKey 中的路由不一致`);
  }
  const speakerRef = optionalString(raw.speakerRef, `${path}.speakerRef`, 1024);
  const eventRef =
    raw.eventRef !== undefined && raw.eventRef !== null
      ? requireNonEmpty(raw.eventRef, `${path}.eventRef`, 1024)
      : (parsed.eventId ?? null);
  const unitRef = optionalString(raw.unitRef, `${path}.unitRef`, 1024);
  let segmentIndex = null;
  if (raw.segmentIndex !== undefined && raw.segmentIndex !== null) {
    segmentIndex = nonNegativeInt(raw.segmentIndex, `${path}.segmentIndex`);
  }
  let quoteRange = null;
  if (raw.quoteRange !== undefined && raw.quoteRange !== null) {
    if (!isPlainObject(raw.quoteRange)) throw invalid(`${path}.quoteRange 必须是 {start,end}`);
    const start = nonNegativeInt(raw.quoteRange.start, `${path}.quoteRange.start`);
    const end = nonNegativeInt(raw.quoteRange.end, `${path}.quoteRange.end`);
    if (end < start) throw invalid(`${path}.quoteRange.end 不能小于 start`);
    quoteRange = { start, end };
  }
  return {
    sourceKey: raw.sourceKey,
    sourceVersion,
    routeId: parsed.routeId,
    speakerRef,
    eventRef,
    unitRef,
    segmentIndex,
    quoteRange,
  };
}

function normalizeSupportSet(raw, path) {
  if (!isPlainObject(raw)) throw invalid(`${path} 必须是对象`);
  const setId = requireNonEmpty(raw.setId, `${path}.setId`, 160);
  const evidenceKind = requireNonEmpty(raw.evidenceKind, `${path}.evidenceKind`, 160);
  const audience =
    raw.audience === undefined || raw.audience === null
      ? null
      : parseAudienceField(raw.audience, `${path}.audience`);
  if (!Array.isArray(raw.locators) || raw.locators.length === 0) {
    throw invalid(`${path}.locators 必须至少包含一个来源定位`);
  }
  if (raw.locators.length > MEMORY_LIMITS.maxLocatorsPerSet) {
    throw invalid(`${path}.locators 超过上限 ${MEMORY_LIMITS.maxLocatorsPerSet}`);
  }
  const locators = raw.locators.map((locator, index) =>
    normalizeLocator(locator, `${path}.locators[${index}]`),
  );
  const parents = [];
  if (raw.parents !== undefined && raw.parents !== null) {
    if (!Array.isArray(raw.parents)) throw invalid(`${path}.parents 必须是数组`);
    if (raw.parents.length > MEMORY_LIMITS.maxParentsPerSet) {
      throw invalid(`${path}.parents 超过上限 ${MEMORY_LIMITS.maxParentsPerSet}`);
    }
    const seen = new Set();
    for (const [index, parent] of raw.parents.entries()) {
      if (!isPlainObject(parent)) throw invalid(`${path}.parents[${index}] 必须是 {parentId,parentRev}`);
      const parentId = requireNonEmpty(parent.parentId, `${path}.parents[${index}].parentId`);
      const parentRev = positiveInt(parent.parentRev, `${path}.parents[${index}].parentRev`);
      const key = `${parentId}:${parentRev}`;
      if (seen.has(key)) throw invalid(`${path}.parents 重复父引用: ${parentId}@${parentRev}`);
      seen.add(key);
      parents.push({ parentId, parentRev });
    }
    parents.sort((a, b) =>
      a.parentId < b.parentId ? -1 : a.parentId > b.parentId ? 1 : a.parentRev - b.parentRev,
    );
  }
  return { setId, audience, evidenceKind, locators, parents };
}

function normalizeEdge(raw, path) {
  if (!isPlainObject(raw)) throw invalid(`${path} 必须是 {fromId,predicate,toId,weight?}`);
  const fromId = requireNonEmpty(raw.fromId, `${path}.fromId`);
  const predicate = requireNonEmpty(raw.predicate, `${path}.predicate`, 160);
  const toId = requireNonEmpty(raw.toId, `${path}.toId`);
  let weight = 1;
  if (raw.weight !== undefined && raw.weight !== null) {
    if (typeof raw.weight !== "number" || !Number.isFinite(raw.weight) || raw.weight < 0 || raw.weight > 1) {
      throw invalid(`${path}.weight 必须是 0–1 的有限数字`);
    }
    weight = raw.weight;
  }
  return { fromId, predicate, toId, weight };
}

function normalizeProfile(raw, path) {
  if (!isPlainObject(raw)) {
    throw invalid(`${path} 必须是 {profileKind,subjectKey,contextKey,fieldKey,fieldCategory?}`);
  }
  if (!PROFILE_KINDS.includes(raw.profileKind)) {
    throw invalid(`${path}.profileKind 必须是 ${PROFILE_KINDS.join("/")}`);
  }
  const subjectKey = requireNonEmpty(raw.subjectKey, `${path}.subjectKey`, 320);
  const contextRaw = raw.contextKey ?? raw.context;
  const contextKey = requireNonEmpty(contextRaw, `${path}.contextKey（通用上下文请显式写 common）`, 320);
  const fieldKey = requireNonEmpty(raw.fieldKey, `${path}.fieldKey`, 160);
  const fieldCategory = raw.fieldCategory ?? "self_report";
  if (!PROFILE_FIELD_CATEGORIES.includes(fieldCategory)) {
    throw invalid(`${path}.fieldCategory 必须是 ${PROFILE_FIELD_CATEGORIES.join("/")}`);
  }
  return { profileKind: raw.profileKind, subjectKey, contextKey, fieldKey, fieldCategory };
}

export function validateClaimValue(value, path = "proposal.value") {
  if (!isPlainObject(value)) {
    throw invalid(`${path} 必须是对象（claim 至少含 subjectRef、predicate、typedValue、speakerRef）`);
  }
  requireNonEmpty(value.subjectRef, `${path}.subjectRef`, 1024);
  requireNonEmpty(value.predicate, `${path}.predicate`, 160);
  if (!Object.hasOwn(value, "typedValue")) throw invalid(`${path}.typedValue 为必需字段`);
  if (!Object.hasOwn(value, "speakerRef")) throw invalid(`${path}.speakerRef 为必需字段`);
  if (value.speakerRef !== null && (typeof value.speakerRef !== "string" || value.speakerRef.trim().length === 0)) {
    throw invalid(`${path}.speakerRef 必须是非空字符串或 null`);
  }
  if (
    value.eventRef !== undefined &&
    value.eventRef !== null &&
    (typeof value.eventRef !== "string" || value.eventRef.trim().length === 0)
  ) {
    throw invalid(`${path}.eventRef 必须是非空字符串或 null`);
  }
  try {
    canonicalJson(value);
  } catch (error) {
    throw invalid(`${path} 不能规范序列化: ${error.message}`);
  }
  return value;
}

export function normalizeProposal(raw) {
  if (!isPlainObject(raw)) throw invalid("proposal 必须是对象");
  const kind = raw.kind === undefined || raw.kind === null ? null : raw.kind;
  if (kind !== null && !MEMORY_KINDS.includes(kind)) {
    throw invalid(`proposal.kind 必须是 ${MEMORY_KINDS.join("/")}`);
  }
  let ownerKey = null;
  if (raw.ownerKey !== undefined && raw.ownerKey !== null) {
    try {
      ownerKey = normalizeOwnerKey(raw.ownerKey);
    } catch (error) {
      throw invalid(`proposal.ownerKey 无效: ${error.message}`);
    }
  }
  const audience =
    raw.audience === undefined || raw.audience === null
      ? null
      : parseAudienceField(raw.audience, "proposal.audience");
  const hasValue = Object.hasOwn(raw, "value") && raw.value !== undefined;
  const value = hasValue ? raw.value : null;
  if (hasValue) {
    try {
      canonicalJson(value);
    } catch (error) {
      throw invalid(`proposal.value 不能规范序列化: ${error.message}`);
    }
  }
  if (!FACT_STATES.includes(raw.factState)) {
    throw invalid(`proposal.factState 必须是 ${FACT_STATES.join("/")}`);
  }
  if (!BASIS_KINDS.includes(raw.basisKind)) {
    throw invalid(`proposal.basisKind 必须是 ${BASIS_KINDS.join("/")}`);
  }
  let importance = MEMORY_LIMITS.defaultImportance;
  if (raw.importance !== undefined && raw.importance !== null) {
    if (!Number.isSafeInteger(raw.importance) || raw.importance < 1 || raw.importance > 10) {
      throw invalid("proposal.importance 必须是 1–10 的整数");
    }
    importance = raw.importance;
  }
  const occurredFrom = optionalTimestamp(raw.occurredFrom, "proposal.occurredFrom");
  const occurredTo = optionalTimestamp(raw.occurredTo, "proposal.occurredTo");
  if (occurredFrom !== null && occurredTo !== null && occurredTo < occurredFrom) {
    throw invalid("proposal.occurredTo 不能早于 occurredFrom");
  }
  const validFrom = optionalTimestamp(raw.validFrom, "proposal.validFrom");
  const validTo = optionalTimestamp(raw.validTo, "proposal.validTo");
  if (validFrom !== null && validTo !== null && validTo < validFrom) {
    throw invalid("proposal.validTo 不能早于 validFrom");
  }
  const learnedAt = optionalTimestamp(raw.learnedAt, "proposal.learnedAt");
  const lastConfirmedAt = optionalTimestamp(raw.lastConfirmedAt, "proposal.lastConfirmedAt");
  if (raw.protected !== undefined && typeof raw.protected !== "boolean") {
    throw invalid("proposal.protected 必须是布尔值");
  }
  const protectedFlag = raw.protected === true;
  const protectionReason = optionalString(raw.protectionReason, "proposal.protectionReason", 512);
  if (protectionReason !== null && !protectedFlag) {
    throw invalid("proposal.protectionReason 需要 proposal.protected=true");
  }
  const supportSets = [];
  if (raw.supportSets !== undefined && raw.supportSets !== null) {
    if (!Array.isArray(raw.supportSets)) throw invalid("proposal.supportSets 必须是数组");
    if (raw.supportSets.length > MEMORY_LIMITS.maxSupportSets) {
      throw invalid(`proposal.supportSets 超过上限 ${MEMORY_LIMITS.maxSupportSets}`);
    }
    const seen = new Set();
    for (const [index, item] of raw.supportSets.entries()) {
      const set = normalizeSupportSet(item, `proposal.supportSets[${index}]`);
      if (seen.has(set.setId)) throw invalid(`proposal.supportSets 重复 setId: ${set.setId}`);
      seen.add(set.setId);
      supportSets.push(set);
    }
    supportSets.sort((a, b) => (a.setId < b.setId ? -1 : a.setId > b.setId ? 1 : 0));
  }
  const edge =
    raw.edge === undefined || raw.edge === null ? null : normalizeEdge(raw.edge, "proposal.edge");
  const profile =
    raw.profile === undefined || raw.profile === null
      ? null
      : normalizeProfile(raw.profile, "proposal.profile");
  if (kind !== "edge" && edge !== null) throw invalid("只有 kind=edge 才能携带 proposal.edge");
  if (kind !== "profile" && profile !== null) throw invalid("只有 kind=profile 才能携带 proposal.profile");
  const dispositionOfOld = raw.dispositionOfOld ?? "changed";
  if (!SUPERSEDE_DISPOSITIONS.includes(dispositionOfOld)) {
    throw invalid(`proposal.dispositionOfOld 必须是 ${SUPERSEDE_DISPOSITIONS.join("/")}`);
  }
  return {
    kind,
    ownerKey,
    audience,
    hasValue,
    value,
    factState: raw.factState,
    basisKind: raw.basisKind,
    importance,
    occurredFrom,
    occurredTo,
    validFrom,
    validTo,
    learnedAt,
    lastConfirmedAt,
    protected: protectedFlag,
    protectionReason,
    supportSets,
    edge,
    profile,
    dispositionOfOld,
  };
}

export function normalizeMemoryRequest(raw) {
  if (!isPlainObject(raw)) throw invalid("写入请求必须是对象");
  const opId = requireNonEmpty(raw.opId, "opId", 320);
  const action = raw.action;
  if (!MEMORY_ACTIONS.includes(action)) throw invalid("action 必须是 create 或 revise");
  const targetId =
    raw.targetId === undefined || raw.targetId === null
      ? null
      : requireNonEmpty(raw.targetId, "targetId", 320);
  let expectedRev = null;
  if (action === "revise") {
    if (targetId === null) throw invalid("revise 需要 targetId");
    if (!Number.isSafeInteger(raw.expectedRev) || raw.expectedRev < 1) {
      throw invalid("revise 需要 expectedRev（>=1 的整数）");
    }
    expectedRev = raw.expectedRev;
  } else if (raw.expectedRev !== undefined && raw.expectedRev !== null) {
    throw invalid("create 不接受 expectedRev");
  }
  const sourceSnapshot = normalizeSourceSnapshot(raw.sourceSnapshot);
  const expectedEpochs = normalizeExpectedEpochs(raw.expectedEpochs);
  const proposal = normalizeProposal(raw.proposal);
  if (action === "create") {
    if (proposal.kind === null) throw invalid("create 需要 proposal.kind");
    if (proposal.ownerKey === null) throw invalid("create 需要 proposal.ownerKey");
    if (proposal.audience === null) throw invalid("create 需要 proposal.audience");
    if (proposal.kind === "claim") {
      if (!proposal.hasValue) throw invalid("claim 需要 proposal.value");
      validateClaimValue(proposal.value);
    }
    if ((proposal.kind === "entity" || proposal.kind === "anchor") && !proposal.hasValue) {
      throw invalid(`${proposal.kind} 需要 proposal.value`);
    }
    if (proposal.kind === "edge" && proposal.edge === null) {
      throw invalid("kind=edge 的 create 需要 proposal.edge");
    }
    if (proposal.kind === "profile" && proposal.profile === null) {
      throw invalid("kind=profile 的 create 需要 proposal.profile");
    }
  }
  let maxPerScope = null;
  if (raw.maxPerScope !== undefined && raw.maxPerScope !== null) {
    if (!Number.isSafeInteger(raw.maxPerScope) || raw.maxPerScope < 1) {
      throw invalid("maxPerScope 必须是正整数或 null");
    }
    maxPerScope = raw.maxPerScope;
  }
  return { opId, action, targetId, expectedRev, sourceSnapshot, expectedEpochs, proposal, maxPerScope };
}

export function memoryRequestDigest(personaId, request) {
  return sha256Hex(canonicalJson({ personaId, request }));
}

export function normalizeEligibleOptions(raw = {}) {
  const options = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(options)) throw invalid("eligible 选项必须是对象");
  let ownerKeys = null;
  if (options.ownerKeys !== undefined && options.ownerKeys !== null) {
    if (!Array.isArray(options.ownerKeys)) throw invalid("ownerKeys 必须是字符串数组");
    const seen = new Set();
    const list = [];
    for (const key of options.ownerKeys) {
      if (typeof key !== "string") throw invalid("ownerKeys 只能包含字符串");
      let normalized;
      try {
        normalized = normalizeOwnerKey(key);
      } catch (error) {
        throw invalid(`ownerKeys 含无效 ownerKey: ${error.message}`);
      }
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      list.push(normalized);
    }
    ownerKeys = list.sort();
  }
  let kind = null;
  if (options.kind !== undefined && options.kind !== null) {
    if (!MEMORY_KINDS.includes(options.kind)) throw invalid(`kind 必须是 ${MEMORY_KINDS.join("/")}`);
    kind = options.kind;
  }
  let asOf = null;
  if (options.asOf !== undefined && options.asOf !== null) {
    asOf = optionalTimestamp(options.asOf, "asOf");
  }
  return { ownerKeys, kind, asOf };
}

export function normalizeReadOptions(raw = {}) {
  if (!isPlainObject(raw)) throw invalid("read 选项必须是对象");
  const id = requireNonEmpty(raw.id, "read.id", 320);
  let asOf = null;
  if (raw.asOf !== undefined && raw.asOf !== null) {
    asOf = optionalTimestamp(raw.asOf, "read.asOf");
  }
  return { id, asOf };
}

export function normalizeInvalidationRequest(raw) {
  if (!isPlainObject(raw)) throw invalid("失效投影请求必须是对象");
  const operationId = requireNonEmpty(raw.operationId, "operationId", 320);
  const objectId = requireNonEmpty(raw.objectId, "objectId", 320);
  const throughRev = positiveInt(raw.throughRev, "throughRev");
  if (!INVALIDATION_MODES.includes(raw.mode)) {
    throw invalid(`mode 必须是 ${INVALIDATION_MODES.join("/")}`);
  }
  const reason = optionalString(raw.reason, "reason", 512);
  return { operationId, objectId, throughRev, mode: raw.mode, reason };
}

export function normalizeLegacyLookup(raw, defaultSource = LEGACY_SOURCE) {
  if (!isPlainObject(raw)) throw invalid("旧 ID 查询必须是对象");
  const oldSource =
    raw.oldSource === undefined || raw.oldSource === null
      ? defaultSource
      : requireNonEmpty(raw.oldSource, "oldSource", 160);
  const oldScope = requireNonEmpty(raw.oldScope, "oldScope");
  const oldId = requireNonEmpty(raw.oldId, "oldId", 320);
  return { oldSource, oldScope, oldId };
}
