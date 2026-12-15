/**
 * 09-Autonomy 统一候选目录、信封与校验。
 *
 * 候选只是“建议做什么”的不可变描述：不得携带正文、秘密或授权事实。
 * 校验只接受登记过的能力与安全字段；来源/名单/关系/预算/版本由统一门复核。
 */
import { createHash } from "node:crypto";
import { routeKey } from "../../core/keys.js";

export const CANDIDATE_ENVELOPE_VERSION = 1;

export const CANDIDATE_STATUSES = Object.freeze([
  "proposed",
  "admitted",
  "claimed",
  "generating",
  "sending",
  "sent",
  "partial",
  "unknown",
  "failed",
  "suppressed",
  "expired",
  "cancelled",
]);

/**
 * 能力目录是候选信封的白名单：生产者只能为已登记能力生产候选。
 * mode=template 的能力在门后只做本地模板准备，绝不调用模型。
 */
export const CANDIDATE_CAPABILITIES = Object.freeze({
  first_contact: Object.freeze({
    id: "first_contact",
    producer: "first-contact",
    mode: "template",
    target: "chat",
    workType: "first_contact",
    requiresModel: false,
    requiresBudget: false,
    requiresRhythm: false,
    requiresRelationship: false,
  }),
  group_participation: Object.freeze({
    id: "group_participation",
    producer: "group-participation",
    mode: "template",
    target: "chat",
    workType: "group_participation",
    requiresModel: false,
    requiresBudget: false,
    requiresRhythm: false,
    requiresRelationship: false,
  }),
  followup: Object.freeze({
    id: "followup",
    producer: "follow-up",
    mode: "generated",
    target: "chat",
    workType: "followup",
    requiresModel: true,
    requiresBudget: true,
    requiresRhythm: true,
    requiresRelationship: false,
  }),
  goodnight: Object.freeze({
    id: "goodnight",
    producer: "goodnight",
    mode: "template",
    target: "chat",
    workType: "goodnight",
    requiresModel: false,
    requiresBudget: false,
    requiresRhythm: false,
    requiresRelationship: false,
  }),
  space_publish: Object.freeze({
    id: "space_publish",
    producer: "qzone-scenario",
    mode: "generated",
    target: "space",
    workType: "qzone_publish",
    requiresModel: true,
    requiresBudget: true,
    requiresRhythm: true,
    requiresRelationship: false,
  }),
  space_comment: Object.freeze({
    id: "space_comment",
    producer: "qzone-scenario",
    mode: "generated",
    target: "space",
    workType: "qzone_comment",
    requiresModel: true,
    requiresBudget: true,
    requiresRhythm: true,
    requiresRelationship: false,
  }),
  space_like: Object.freeze({
    id: "space_like",
    producer: "qzone-scenario",
    mode: "template",
    target: "space",
    workType: "qzone_like",
    requiresModel: false,
    requiresBudget: false,
    requiresRhythm: true,
    requiresRelationship: false,
  }),
  space_browse: Object.freeze({
    id: "space_browse",
    producer: "qzone-scenario",
    mode: "observe",
    target: "space",
    workType: null,
    requiresModel: false,
    requiresBudget: false,
    requiresRhythm: true,
    requiresRelationship: false,
  }),
});

export const CANDIDATE_GATE_STAGES = Object.freeze([
  "source",
  "rhythm",
  "budget",
  "idempotency",
  "persona",
  "capability",
  "template",
]);

const SECRET_KEY =
  /^(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|cookie|cookies|password|passwd|secret|credentials?|authorization|auth|debug[_-]?token|session)$/i;
const AUTHORITY_KEY =
  /^(?:access|permissions?|permission[_-]?version|access[_-]?version|grant|granted|authorized|trusted|allowed|isadmin|role|policy)$/i;
const CONTENT_KEY =
  /^(?:text|content|body|message|messages|prompt|reply|html|raw|attachments?|images?|media|payload)$/i;
const FORBIDDEN_KEYS = new Set([
  "access",
  "authorization",
  "permissionVersion",
  "accessVersion",
  "debugToken",
  "apiKey",
  "api_key",
  "cookie",
  "cookies",
  "password",
  "secret",
  "credentials",
  "grant",
  "authorized",
  "trusted",
  "allowed",
  "text",
  "content",
  "body",
  "message",
  "messages",
  "prompt",
  "reply",
  "html",
  "raw",
  "attachments",
  "images",
  "media",
  "payload",
]);

export class CandidateError extends Error {
  constructor(code, message, { field = null } = {}) {
    super(message);
    this.name = "CandidateError";
    this.code = String(code);
    this.field = field;
    this.retryable = false;
  }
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

function isNonEmptyString(value, max = 512) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= max &&
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function invalid(field, message, code = "CANDIDATE_INVALID") {
  return { ok: false, code, message, field };
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function assertSafeKey(key, field) {
  if (typeof key !== "string" || !key || key.length > 64) {
    throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选字段名不合法：${field}`, {
      field,
    });
  }
  if (
    FORBIDDEN_KEYS.has(key) ||
    SECRET_KEY.test(key) ||
    AUTHORITY_KEY.test(key) ||
    CONTENT_KEY.test(key)
  ) {
    throw new CandidateError(
      "CANDIDATE_UNSAFE_FIELD",
      `候选不得携带正文、秘密或授权字段：${field}`,
      { field },
    );
  }
}

function cloneSafe(value, field, depth = 0) {
  if (depth > 4) {
    throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选嵌套过深：${field}`, {
      field,
    });
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    if (typeof value === "string" && value.length > 512) {
      throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选字符串过长：${field}`, {
        field,
      });
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选数值非法：${field}`, {
        field,
      });
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (value.length > 32) {
      throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选数组过长：${field}`, {
        field,
      });
    }
    return value.map((item, index) => cloneSafe(item, `${field}[${index}]`, depth + 1));
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 32) {
      throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选对象过大：${field}`, {
        field,
      });
    }
    const out = {};
    for (const key of keys) {
      assertSafeKey(key, `${field}.${key}`);
      out[key] = cloneSafe(value[key], `${field}.${key}`, depth + 1);
    }
    return out;
  }
  throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `候选字段类型不合法：${field}`, {
    field,
  });
}

function normalizedKeyList(value, field, { required = true, max = 32 } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new CandidateError("CANDIDATE_INVALID", `缺少 ${field}`, { field });
    return Object.freeze([]);
  }
  if (!Array.isArray(value) || value.length > max) {
    throw new CandidateError("CANDIDATE_INVALID", `${field} 必须是有界字符串数组`, {
      field,
    });
  }
  const out = [];
  for (const item of value) {
    if (!isNonEmptyString(item, 512)) {
      throw new CandidateError("CANDIDATE_INVALID", `${field} 含非法引用`, { field });
    }
    if (!out.includes(item)) out.push(item);
  }
  if (required && out.length === 0) {
    throw new CandidateError("CANDIDATE_INVALID", `${field} 不能为空`, { field });
  }
  return Object.freeze(out);
}

function normalizeRoute(route, field = "route") {
  if (!isPlainObject(route)) {
    throw new CandidateError("CANDIDATE_INVALID", `${field} 必须是普通对象`, {
      field,
    });
  }
  const allowed = new Set([
    "platform",
    "namespace",
    "botAccountId",
    "conversationType",
    "conversationId",
  ]);
  const out = {};
  for (const [key, value] of Object.entries(route)) {
    if (!allowed.has(key)) {
      throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `route 含未登记字段：${key}`, {
        field: `${field}.${key}`,
      });
    }
    if (value === null || value === undefined) continue;
    if (!isNonEmptyString(String(value), 256)) {
      throw new CandidateError("CANDIDATE_INVALID", `route.${key} 不合法`, {
        field: `${field}.${key}`,
      });
    }
    out[key] = String(value);
  }
  for (const required of ["platform", "namespace", "botAccountId"]) {
    if (!isNonEmptyString(out[required], 256)) {
      throw new CandidateError("CANDIDATE_INVALID", `route.${required} 缺失`, {
        field: `${field}.${required}`,
      });
    }
  }
  return Object.freeze(out);
}

export function routeIdFor(route) {
  if (!isPlainObject(route)) return null;
  try {
    // 统一复用 core/keys 的权威 routeKey（JSON 五元组），不能自定义另一种格式。
    return routeKey(route);
  } catch {
    return null;
  }
}

function normalizePersona(persona) {
  if (!isPlainObject(persona)) {
    throw new CandidateError("CANDIDATE_INVALID", "缺少 persona 版本描述", {
      field: "persona",
    });
  }
  const allowed = new Set([
    "personaId",
    "bindingRev",
    "packageRev",
    "bindingActive",
    "personaSource",
  ]);
  for (const key of Object.keys(persona)) {
    if (!allowed.has(key)) {
      throw new CandidateError("CANDIDATE_UNSAFE_FIELD", `persona 含未登记字段：${key}`, {
        field: `persona.${key}`,
      });
    }
  }
  const personaId =
    persona.personaId === null || persona.personaId === undefined
      ? null
      : isNonEmptyString(persona.personaId, 128)
        ? persona.personaId
        : (() => {
            throw new CandidateError("CANDIDATE_INVALID", "persona.personaId 不合法", {
              field: "persona.personaId",
            });
          })();
  const bindingRev =
    persona.bindingRev === null || persona.bindingRev === undefined
      ? null
      : isPositiveSafeInteger(persona.bindingRev)
        ? persona.bindingRev
        : (() => {
            throw new CandidateError("CANDIDATE_INVALID", "persona.bindingRev 不合法", {
              field: "persona.bindingRev",
            });
          })();
  const packageRev =
    persona.packageRev === null || persona.packageRev === undefined
      ? null
      : isPositiveSafeInteger(persona.packageRev)
        ? persona.packageRev
        : (() => {
            throw new CandidateError("CANDIDATE_INVALID", "persona.packageRev 不合法", {
              field: "persona.packageRev",
            });
          })();
  const bindingActive =
    persona.bindingActive === null || persona.bindingActive === undefined
      ? null
      : typeof persona.bindingActive === "boolean"
        ? persona.bindingActive
        : (() => {
            throw new CandidateError(
              "CANDIDATE_INVALID",
              "persona.bindingActive 不合法",
              { field: "persona.bindingActive" },
            );
          })();
  const personaSource =
    persona.personaSource === null || persona.personaSource === undefined
      ? null
      : isNonEmptyString(persona.personaSource, 128)
        ? persona.personaSource
        : (() => {
            throw new CandidateError("CANDIDATE_INVALID", "persona.personaSource 不合法", {
              field: "persona.personaSource",
            });
          })();
  return Object.freeze({
    personaId,
    bindingRev,
    packageRev,
    bindingActive,
    personaSource,
  });
}

/** 从现有 runtime/loader 快照提取候选所需版本字段；缺失字段保持 null，不臆造。 */
export function personaDescriptor(snapshot) {
  if (!isPlainObject(snapshot)) return null;
  const personaId =
    typeof snapshot.personaId === "string" && snapshot.personaId.trim()
      ? snapshot.personaId.trim().slice(0, 128)
      : typeof snapshot.id === "string" && snapshot.id.trim()
        ? snapshot.id.trim().slice(0, 128)
        : null;
  return {
    personaId,
    bindingRev: isPositiveSafeInteger(snapshot.bindingRev) ? snapshot.bindingRev : null,
    packageRev: isPositiveSafeInteger(snapshot.packageRev) ? snapshot.packageRev : null,
    bindingActive:
      typeof snapshot.bindingActive === "boolean" ? snapshot.bindingActive : null,
    personaSource:
      typeof snapshot.personaSource === "string" && snapshot.personaSource.trim()
        ? snapshot.personaSource.trim().slice(0, 128)
        : null,
  };
}

export function candidateIdFor({ producer, capability, dedupeKey }) {
  const digest = createHash("sha256")
    .update(`${String(producer)}|${String(capability)}|${String(dedupeKey)}`)
    .digest("hex")
    .slice(0, 24);
  return `cand_${digest}`;
}

function isoTimestamp(value, field, fallback = null) {
  if (value === null || value === undefined) return fallback;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    throw new CandidateError("CANDIDATE_INVALID", `${field} 不是合法时间`, { field });
  }
  return new Date(ms).toISOString();
}

export function validateCandidate(input, options = {}) {
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now();
  try {
    if (!isPlainObject(input)) {
      return invalid(null, "候选必须是普通对象");
    }
    for (const key of Object.keys(input)) {
      if (FORBIDDEN_KEYS.has(key) || SECRET_KEY.test(key) || AUTHORITY_KEY.test(key)) {
        return invalid(
          key,
          `候选不得携带正文、秘密或授权字段：${key}`,
          "CANDIDATE_UNSAFE_FIELD",
        );
      }
    }
    const capabilityKey = input.capability ?? input.kind;
    if (typeof capabilityKey !== "string" || !CANDIDATE_CAPABILITIES[capabilityKey]) {
      return invalid("kind", `未登记的候选能力：${String(capabilityKey)}`);
    }
    if (input.capability !== undefined && input.kind !== undefined && input.capability !== input.kind) {
      return invalid("kind", "kind 与 capability 不一致");
    }
    const capability = CANDIDATE_CAPABILITIES[capabilityKey];
    const producer = input.producer;
    if (!isNonEmptyString(producer, 64)) {
      return invalid("producer", "缺少 producer");
    }
    if (producer !== capability.producer) {
      return invalid("producer", "producer 与能力登记不匹配");
    }
    const subtype =
      input.subtype === null || input.subtype === undefined
        ? null
        : isNonEmptyString(input.subtype, 64)
          ? input.subtype
          : null;
    if (input.subtype !== undefined && input.subtype !== null && subtype === null) {
      return invalid("subtype", "subtype 不合法");
    }
    const status = input.status ?? "proposed";
    if (!CANDIDATE_STATUSES.includes(status)) {
      return invalid("status", "status 不合法");
    }
    const dedupeKey = input.dedupeKey;
    if (!isNonEmptyString(dedupeKey, 256)) {
      return invalid("dedupeKey", "缺少稳定 dedupeKey");
    }
    const candidateId = candidateIdFor({
      producer,
      capability: capability.id,
      dedupeKey,
    });
    if (input.candidateId !== undefined && input.candidateId !== candidateId) {
      return invalid("candidateId", "candidateId 与 producer/capability/dedupeKey 不一致");
    }
    let route = null;
    if (input.route !== undefined && input.route !== null) {
      route = normalizeRoute(input.route);
    }
    const routeId =
      isNonEmptyString(input.routeId, 256)
        ? input.routeId
        : route
          ? routeIdFor(route)
          : null;
    if (capability.target === "chat" && !route) {
      return invalid("route", "聊天候选缺少 route");
    }
    if (route && !routeId) {
      return invalid("route", "route 不完整");
    }
    if (!routeId) {
      return invalid("routeId", "缺少隔离用 routeId");
    }
    const accountId = isNonEmptyString(input.accountId, 128)
      ? input.accountId
      : route?.botAccountId ?? null;
    if (!accountId) {
      return invalid("accountId", "缺少账号/目标隔离标识");
    }
    if (route && route.botAccountId !== accountId) {
      return invalid("accountId", "账号与 route 不一致");
    }
    const persona = normalizePersona(input.persona);
    const target = cloneSafe(input.target, "target");
    if (!isPlainObject(target) || !isNonEmptyString(target.kind, 64)) {
      return invalid("target", "缺少 target.kind");
    }
    if (capability.target === "chat" && target.kind !== "chat") {
      return invalid("target", "聊天候选 target.kind 必须为 chat");
    }
    if (capability.target === "space" && target.kind !== "space") {
      return invalid("target", "空间候选 target.kind 必须为 space");
    }
    const intent = cloneSafe(input.intent, "intent");
    if (!isPlainObject(intent) || !isNonEmptyString(intent.kind, 64)) {
      return invalid("intent", "缺少 intent.kind");
    }
    const evidenceRefs = normalizedKeyList(input.evidenceRefs, "evidenceRefs");
    const sourceKeys = normalizedKeyList(input.sourceKeys, "sourceKeys", {
      required: false,
    });
    const templateRef =
      input.templateRef === null || input.templateRef === undefined
        ? null
        : isNonEmptyString(input.templateRef, 128)
          ? input.templateRef
          : null;
    if (input.templateRef !== undefined && input.templateRef !== null && templateRef === null) {
      return invalid("templateRef", "templateRef 不合法");
    }
    const createdAt = isoTimestamp(input.createdAt, "createdAt", new Date(nowMs).toISOString());
    const dueAt = isoTimestamp(input.dueAt, "dueAt", null);
    const expiresAt = isoTimestamp(input.expiresAt, "expiresAt", null);
    if (dueAt && expiresAt && Date.parse(dueAt) > Date.parse(expiresAt)) {
      return invalid("expiresAt", "expiresAt 早于 dueAt");
    }
    const metadata =
      input.metadata === undefined || input.metadata === null
        ? {}
        : cloneSafe(input.metadata, "metadata");
    if (!isPlainObject(metadata)) {
      return invalid("metadata", "metadata 必须是普通对象");
    }
    const candidate = {
      version: CANDIDATE_ENVELOPE_VERSION,
      candidateId,
      kind: capability.id,
      capability: capability.id,
      subtype,
      producer,
      status,
      accountId,
      routeId,
      route,
      persona,
      target,
      intent,
      evidenceRefs,
      sourceKeys,
      dedupeKey,
      templateRef,
      createdAt,
      dueAt,
      expiresAt,
      metadata,
    };
    const serialized = JSON.stringify(candidate);
    if (serialized.length > 8192) {
      return invalid(null, "候选信封过大");
    }
    return { ok: true, candidate: deepFreeze(candidate) };
  } catch (error) {
    if (error instanceof CandidateError) {
      return { ok: false, code: error.code, message: error.message, field: error.field };
    }
    return {
      ok: false,
      code: "CANDIDATE_INVALID",
      message: String(error?.message ?? error).slice(0, 200),
      field: null,
    };
  }
}

/**
 * 归一/构造候选；校验失败抛 CandidateError。调用方不得把用户正文塞进信封。
 */
export function buildCandidate(fields, options = {}) {
  if (!isPlainObject(fields)) {
    throw new CandidateError("CANDIDATE_INVALID", "候选字段必须是普通对象");
  }
  const producer = fields.producer;
  const capabilityKey = fields.capability ?? fields.kind;
  const capability = CANDIDATE_CAPABILITIES[capabilityKey];
  if (!capability) {
    throw new CandidateError("CANDIDATE_INVALID", `未登记的候选能力：${String(capabilityKey)}`, {
      field: "kind",
    });
  }
  const nowMs = Number.isFinite(options.now) ? options.now : Date.now();
  const dedupeKey = fields.dedupeKey;
  if (!isNonEmptyString(dedupeKey, 256)) {
    throw new CandidateError("CANDIDATE_INVALID", "缺少稳定 dedupeKey", {
      field: "dedupeKey",
    });
  }
  const candidateId = candidateIdFor({
    producer,
    capability: capability.id,
    dedupeKey,
  });
  const draft = {
    ...fields,
    kind: capability.id,
    capability: capability.id,
    candidateId,
    createdAt: fields.createdAt ?? new Date(nowMs).toISOString(),
  };
  const result = validateCandidate(draft, { now: nowMs });
  if (!result.ok) {
    throw new CandidateError(result.code, result.message, { field: result.field });
  }
  return result.candidate;
}

/** 只读视图：不返回任何正文/授权载荷，只暴露审计所需的安全字段。 */
export function candidateView(candidate) {
  const validation = validateCandidate(candidate);
  if (!validation.ok) {
    return Object.freeze({
      valid: false,
      code: validation.code,
      reason: validation.message,
    });
  }
  const value = validation.candidate;
  return Object.freeze({
    valid: true,
    candidateId: value.candidateId,
    kind: value.kind,
    subtype: value.subtype,
    producer: value.producer,
    status: value.status,
    accountId: value.accountId,
    routeId: value.routeId,
    persona: value.persona,
    target: value.target,
    intent: value.intent,
    evidenceRefs: value.evidenceRefs,
    sourceKeys: value.sourceKeys,
    dedupeKey: value.dedupeKey,
    templateRef: value.templateRef,
    dueAt: value.dueAt,
    expiresAt: value.expiresAt,
  });
}
