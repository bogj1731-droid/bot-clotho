/**
 * 表达计划（阶段 5 A1 的可信侧封装）。
 *
 * 模型只能提供语义单元（文字 / 基本 QQ 表情）；route、bot、access、来源、
 * 有效期、plan/unit ID 与媒体资源引用全部由本模块根据宿主传入的可信上下文
 * 生成。模型输出里出现这些字段一律视为非法计划，整轮明确失败，不做静默降级。
 *
 * 本模块不写 ledger、不发送、不新增任何事实库；plan 只是后续 gateway/发送器
 * 消费的内存对象。旧的 reply.text / reply.faces / reply.images 仍由 legacy 提供。
 */
import { createHash, randomUUID } from "node:crypto";
import { formatText } from "../chat/format-text.js";
import { routeKey } from "../core/keys.js";
import { applyTypo, TYPO_MAX_PROBABILITY } from "./typo.js";

export const EXPRESSION_PLAN_VERSION = 1;
export const DEFAULT_MAX_UNITS = 4;
export const MIN_MAX_UNITS = 1;
export const MAX_MAX_UNITS = 8;
export const DEFAULT_PLAN_TTL_MS = 5 * 60_000;
export const MIN_PLAN_TTL_MS = 1_000;
export const MAX_PLAN_TTL_MS = 60 * 60_000;
export const EXPRESSION_ENVELOPE_PREFIX = "[[alice-units]]";
export const UNIT_KINDS = Object.freeze(["text", "face", "image", "audio"]);

const MAX_FACE_ID = 5000;
const TEXT_MERGE_UNSAFE_BOUNDARY = /[A-Za-z0-9]/;
const CJK_OR_FULLWIDTH = /[\u3000-\u303F\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF00-\uFFEF]/;

export class ExpressionPlanError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ExpressionPlanError";
    this.code = code;
    Object.assign(this, details);
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepFreeze(value) {
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    return Object.freeze(value);
  }
  if (isPlainObject(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    return Object.freeze(value);
  }
  return value;
}

function stableHash(parts) {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function stringArray(value) {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => (typeof item === "string" ? item.trim() : ""))
    .filter(Boolean);
}

function isDataImageUrl(value) {
  return typeof value === "string" && /^data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+$/i.test(value);
}

function isHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * 读取配置里的单轮最大语义单元数；非法值回落到默认 4，配置校验仍是第一道门。
 * @param {{gateway?:{maxUnits?:number}}} [config]
 * @returns {number}
 */
export function maxUnitsFor(config) {
  const value = config?.gateway?.maxUnits;
  return Number.isInteger(value) && value >= MIN_MAX_UNITS && value <= MAX_MAX_UNITS
    ? value
    : DEFAULT_MAX_UNITS;
}

function invalidEnvelope(reason, detail = "") {
  return { status: "invalid", reason, detail };
}

function parseUnit(raw, index) {
  if (!isPlainObject(raw)) {
    return { ok: false, result: invalidEnvelope("INVALID_UNIT", `units[${index}]`) };
  }
  const allowed = new Set(["type", "text", "faceId"]);
  const extra = Object.keys(raw).filter((key) => !allowed.has(key));
  if (extra.length) {
    return {
      ok: false,
      result: invalidEnvelope("UNTRUSTED_FIELDS", `units[${index}].${extra.join(",")}`),
    };
  }
  if (raw.type === "text") {
    if (typeof raw.text !== "string") {
      return { ok: false, result: invalidEnvelope("INVALID_UNIT", `units[${index}].text`) };
    }
    if (Object.hasOwn(raw, "faceId")) {
      return { ok: false, result: invalidEnvelope("INVALID_UNIT", `units[${index}].faceId`) };
    }
    return { ok: true, unit: { kind: "text", payload: { text: raw.text }, provenance: "model" } };
  }
  if (raw.type === "face") {
    if (
      !Number.isInteger(raw.faceId) ||
      raw.faceId < 0 ||
      raw.faceId > MAX_FACE_ID
    ) {
      return { ok: false, result: invalidEnvelope("INVALID_UNIT", `units[${index}].faceId`) };
    }
    if (Object.hasOwn(raw, "text")) {
      return { ok: false, result: invalidEnvelope("INVALID_UNIT", `units[${index}].text`) };
    }
    return {
      ok: true,
      unit: { kind: "face", payload: { faceId: raw.faceId }, provenance: "model" },
    };
  }
  return {
    ok: false,
    result: invalidEnvelope("UNSUPPORTED_UNIT", `units[${index}].type`),
  };
}

/**
 * 解析模型输出里的可选表达信封。
 *
 * 只有文本 trim 后以 [[alice-units]] 开头才进入解析；普通 JSON、普通回复一律
 * 当作纯文本。信封内出现路由、路径、URL、plan/unit ID、状态等字段即 invalid。
 *
 * @param {string} text
 * @returns {{status:"plain",text:string}|{status:"units",units:object[]}|{status:"invalid",reason:string,detail:string}}
 */
export function parseExpressionEnvelope(text) {
  if (typeof text !== "string") throw new TypeError("parseExpressionEnvelope 需要字符串");
  const trimmed = text.trim();
  if (!trimmed.startsWith(EXPRESSION_ENVELOPE_PREFIX)) {
    return { status: "plain", text };
  }
  let body = trimmed.slice(EXPRESSION_ENVELOPE_PREFIX.length).trim();
  const fence = /^```[A-Za-z0-9_-]*\s*\n?([\s\S]*?)\n?```$/.exec(body);
  if (fence) body = fence[1].trim();
  if (!body) return invalidEnvelope("EMPTY_ENVELOPE");
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return invalidEnvelope("MALFORMED_JSON");
  }
  if (!isPlainObject(parsed)) return invalidEnvelope("MALFORMED_JSON");
  const extraTop = Object.keys(parsed).filter((key) => key !== "units");
  if (extraTop.length) return invalidEnvelope("UNTRUSTED_FIELDS", extraTop.join(","));
  if (!Array.isArray(parsed.units)) return invalidEnvelope("MISSING_UNITS");
  if (parsed.units.length === 0) return invalidEnvelope("EMPTY_UNITS");
  const units = [];
  for (let index = 0; index < parsed.units.length; index += 1) {
    const parsedUnit = parseUnit(parsed.units[index], index);
    if (!parsedUnit.ok) return parsedUnit.result;
    units.push(parsedUnit.unit);
  }
  return { status: "units", units };
}

function accessSnapshot(access) {
  if (!access || typeof access !== "object") return null;
  return {
    identityId: access.actor?.identityId ?? null,
    linkId: access.actor?.linkId ?? null,
    purpose: access.purpose ?? null,
    identityVersion: Number.isSafeInteger(access.identityVersion) ? access.identityVersion : 0,
    permissionVersion: Number.isSafeInteger(access.permissionVersion)
      ? access.permissionVersion
      : 0,
    routeId: access.routeId ?? null,
    postKey: access.postKey ?? null,
    sharedRouteIds: stringArray(access.sharedRouteIds),
  };
}

function routeSnapshot(route) {
  if (!isPlainObject(route)) return null;
  for (const field of [
    "platform",
    "namespace",
    "botAccountId",
    "conversationType",
    "conversationId",
  ]) {
    if (typeof route[field] !== "string" || route[field].trim() === "") return null;
  }
  return {
    platform: route.platform,
    namespace: route.namespace,
    botAccountId: route.botAccountId,
    conversationType: route.conversationType,
    conversationId: route.conversationId,
  };
}

function resolveRouteId(route, access) {
  if (typeof access?.routeId === "string" && access.routeId) return access.routeId;
  const snapshot = routeSnapshot(route);
  if (!snapshot) return null;
  try {
    return routeKey(snapshot);
  } catch {
    return null;
  }
}

function sourceSnapshot(snapshot, inputVersion) {
  const sources = Array.isArray(snapshot?.sources)
    ? snapshot.sources
        .filter((item) => isPlainObject(item) && typeof item.key === "string")
        .map((item) => ({
          key: item.key,
          version: Number.isSafeInteger(item.version) ? item.version : 0,
        }))
    : [];
  const keys = Array.isArray(snapshot?.keys)
    ? stringArray(snapshot.keys)
    : sources.map((item) => item.key);
  const derived = sources.reduce((max, item) => Math.max(max, item.version), 0);
  return {
    keys,
    sources,
    inputVersion: Number.isSafeInteger(inputVersion) ? Math.max(0, inputVersion) : derived,
  };
}

const TRUSTED_MEDIA_KINDS = new Set(["sticker", "image", "audio"]);
const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

function normalizeMediaResource(resource, access) {
  const id = typeof resource.id === "string" ? resource.id.trim() : "";
  if (!id) throw new ExpressionPlanError("UNTRUSTED_MEDIA", "媒体资源缺少可信 ID");
  // 对象域由可信 resource.kind 决定：旧表情走 StickerLibrary，新生成/下载
  // 媒体走 ResourceRepository；其余/缺失类型一律拒绝，避免模型自选字段提权。
  if (!TRUSTED_MEDIA_KINDS.has(resource.kind)) {
    throw new ExpressionPlanError("UNTRUSTED_MEDIA", "媒体资源类型不受信", {
      resourceId: id,
    });
  }
  const visibility =
    resource.visibility === "public"
      ? "public"
      : resource.visibility === "route"
        ? "route"
        : "unknown";
  const routeId = typeof resource.routeId === "string" ? resource.routeId : null;
  const sourceKeys = stringArray(resource.sourceKeys);
  if (visibility === "public") {
    return {
      kind: resource.kind,
      id,
      visibility,
      routeId: null,
      sourceKeys,
      verified: true,
    };
  }
  if (visibility === "route") {
    if (!access?.routeId || routeId !== access.routeId) {
      throw new ExpressionPlanError(
        "UNTRUSTED_MEDIA",
        "媒体资源的来源会话与当前 access 不一致",
        { resourceId: id },
      );
    }
    return {
      kind: resource.kind,
      id,
      visibility,
      routeId,
      sourceKeys,
      verified: true,
    };
  }
  throw new ExpressionPlanError("UNTRUSTED_MEDIA", "媒体资源缺少可见性", {
    resourceId: id,
  });
}

function normalizeMediaUnit({ dataUrl, resource }, access, warnings) {
  if (!isDataImageUrl(dataUrl)) {
    throw new ExpressionPlanError("UNTRUSTED_MEDIA", "图片必须是已登记的 data:image 资源");
  }
  if (isPlainObject(resource)) {
    return {
      kind: "image",
      payload: { dataUrl },
      resource: normalizeMediaResource(resource, access),
      provenance: "tool",
    };
  }
  warnings.push("inline_image_without_resource");
  return {
    kind: "image",
    payload: { dataUrl },
    resource: {
      kind: "inline_compat",
      id: null,
      visibility: null,
      routeId: null,
      sourceKeys: [],
      verified: false,
    },
    provenance: "legacy",
  };
}

function normalizeLegacyImage(image, access, warnings) {
  if (isDataImageUrl(image)) {
    return normalizeMediaUnit({ dataUrl: image, resource: null }, access, warnings);
  }
  if (isHttpsUrl(image)) {
    throw new ExpressionPlanError(
      "UNTRUSTED_MEDIA",
      "不能把未经授权登记的图片链接放进回复",
    );
  }
  throw new ExpressionPlanError("UNTRUSTED_MEDIA", "无法识别的回复图片");
}

function normalizeResourceOnlyUnit(resource, access) {
  const trusted = normalizeMediaResource(resource, access);
  if (trusted.kind === "sticker") {
    throw new ExpressionPlanError(
      "UNTRUSTED_MEDIA",
      "表情资源必须通过表情库 claim 携带本地数据",
      { resourceId: trusted.id },
    );
  }
  if (!RESOURCE_ID_PATTERN.test(trusted.id)) {
    throw new ExpressionPlanError("UNTRUSTED_MEDIA", "媒体资源 ID 格式非法", {
      resourceId: trusted.id,
    });
  }
  if (trusted.kind === "audio") {
    return {
      kind: "audio",
      payload: { resourceId: trusted.id },
      resource: trusted,
      provenance: "tool",
    };
  }
  return {
    kind: "image",
    payload: { resourceId: trusted.id },
    resource: trusted,
    provenance: "tool",
  };
}

function collectMedia({ media, images }, access, warnings) {
  const entries = [];
  const seen = new Set();
  if (Array.isArray(media)) {
    for (const item of media) {
      if (!isPlainObject(item)) {
        throw new ExpressionPlanError("UNTRUSTED_MEDIA", "媒体条目格式不正确");
      }
      if (typeof item.dataUrl === "string") {
        if (seen.has(item.dataUrl)) continue;
        seen.add(item.dataUrl);
        entries.push(normalizeMediaUnit(item, access, warnings));
        continue;
      }
      if (!isPlainObject(item.resource)) {
        throw new ExpressionPlanError("UNTRUSTED_MEDIA", "媒体条目缺少资源引用");
      }
      const key = `res:${item.resource.id ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(normalizeResourceOnlyUnit(item.resource, access));
    }
  }
  if (Array.isArray(images)) {
    for (const image of images) {
      if (typeof image === "string" && seen.has(image)) continue;
      if (typeof image === "string") seen.add(image);
      entries.push(normalizeLegacyImage(image, access, warnings));
    }
  }
  return entries;
}

function mergeSafe(leftText, rightText) {
  if (!leftText || !rightText) return true;
  const before = leftText.at(-1);
  const after = rightText[0];
  if (/\s/.test(before) || /\s/.test(after)) return true;
  if (CJK_OR_FULLWIDTH.test(before) || CJK_OR_FULLWIDTH.test(after)) return true;
  if (!TEXT_MERGE_UNSAFE_BOUNDARY.test(before) || !TEXT_MERGE_UNSAFE_BOUNDARY.test(after)) {
    return true;
  }
  return false;
}

function enforceMaxUnits(units, maxUnits, warnings) {
  while (units.length > maxUnits) {
    let merged = false;
    for (let index = 0; index < units.length - 1; index += 1) {
      const left = units[index];
      const right = units[index + 1];
      if (left.kind !== "text" || right.kind !== "text") continue;
      if (!mergeSafe(left.payload.text, right.payload.text)) continue;
      units.splice(index, 2, {
        kind: "text",
        payload: { text: left.payload.text + right.payload.text },
        provenance: left.provenance === "model" && right.provenance === "model"
          ? "model"
          : "merged",
      });
      warnings.push("merged_text_units");
      merged = true;
      break;
    }
    if (!merged) {
      throw new ExpressionPlanError(
        "MAX_UNITS_EXCEEDED",
        `回复包含 ${units.length} 个无法安全合并的单元，超过上限 ${maxUnits}`,
        { unitCount: units.length, maxUnits },
      );
    }
  }
}

function formatUnitText(unit, { verbatim = false } = {}) {
  if (unit.kind !== "text" || verbatim) return unit;
  return { ...unit, payload: { text: formatText(unit.payload.text).text } };
}

function normalizeTypoOption(typo) {
  if (typo === undefined || typo === null) return null;
  if (typeof typo !== "object" || Array.isArray(typo)) {
    throw new ExpressionPlanError("INVALID_TYPO", "typo 必须是对象或 null");
  }
  if (typo.allowed === false) return null;
  const probability = typo.probability ?? 0;
  if (
    typeof probability !== "number" ||
    !Number.isFinite(probability) ||
    probability < 0 ||
    probability > TYPO_MAX_PROBABILITY
  ) {
    throw new ExpressionPlanError(
      "INVALID_TYPO",
      `typo.probability 必须在 0..${TYPO_MAX_PROBABILITY} 之间`,
    );
  }
  if (probability === 0) return null;
  return {
    probability,
    random: typeof typo.random === "function" ? typo.random : Math.random,
  };
}

/**
 * 生成可信表达计划。
 *
 * @param {object} input
 * @param {string} input.text 模型最终文本（可含可选信封）
 * @param {number[]} [input.faces] 已通过工具加入的基本表情编号
 * @param {string[]} [input.images] 旧版回复图片（只允许 data:image）
 * @param {{dataUrl?:string,resource?:object}[]} [input.media] 工具登记过的媒体：
 *   dataUrl 只用于旧表情；新生成/下载资源只带 resource 引用，发送时再 hydrate
 * @param {string|null} [input.conversationKey]
 * @param {object|null} [input.route]
 * @param {object|null} [input.access] 当前 AccessContext
 * @param {object|null} [input.sourceSnapshot]
 * @param {string[]} [input.sourceEventIds]
 * @param {number} [input.maxUnits]
 * @param {number} [input.now]
 * @param {number} [input.ttlMs]
 * @returns {Readonly<object>}
 */
export function buildExpressionPlan({
  text,
  faces = [],
  images = [],
  media = [],
  conversationKey = null,
  route = null,
  access = null,
  sourceSnapshot: snapshot = null,
  sourceEventIds = [],
  maxUnits = DEFAULT_MAX_UNITS,
  now = Date.now(),
  ttlMs = DEFAULT_PLAN_TTL_MS,
  inputVersion = null,
  verbatimText = false,
  typo = null,
} = {}) {
  if (typeof text !== "string") {
    throw new ExpressionPlanError("INVALID_TEXT", "表达计划需要字符串正文");
  }
  if (
    !Number.isInteger(maxUnits) ||
    maxUnits < MIN_MAX_UNITS ||
    maxUnits > MAX_MAX_UNITS
  ) {
    throw new ExpressionPlanError(
      "INVALID_MAX_UNITS",
      `maxUnits 必须是 ${MIN_MAX_UNITS}..${MAX_MAX_UNITS} 的整数`,
    );
  }
  if (!Number.isFinite(now) || now < 0) {
    throw new ExpressionPlanError("INVALID_TIME", "now 必须是有效时间戳");
  }
  if (!Number.isFinite(ttlMs) || ttlMs < MIN_PLAN_TTL_MS || ttlMs > MAX_PLAN_TTL_MS) {
    throw new ExpressionPlanError(
      "INVALID_TTL",
      `ttlMs 必须在 ${MIN_PLAN_TTL_MS}..${MAX_PLAN_TTL_MS} 之间`,
    );
  }
  if (!Array.isArray(faces)) {
    throw new ExpressionPlanError("INVALID_FACE", "faces 必须是数组");
  }
  for (const faceId of faces) {
    if (!Number.isInteger(faceId) || faceId < 0 || faceId > MAX_FACE_ID) {
      throw new ExpressionPlanError("INVALID_FACE", `表情编号非法：${faceId}`);
    }
  }

  const warnings = [];
  const envelope = parseExpressionEnvelope(text);
  if (envelope.status === "invalid") {
    throw new ExpressionPlanError("INVALID_ENVELOPE", "表达信封格式非法", {
      reason: envelope.reason,
      detail: envelope.detail,
    });
  }
  let units;
  if (envelope.status === "units") {
    units = envelope.units;
  } else {
    units = text ? [{ kind: "text", payload: { text }, provenance: "model" }] : [];
  }
  for (const faceId of faces) {
    units.push({ kind: "face", payload: { faceId }, provenance: "tool" });
  }
  units.push(...collectMedia({ media, images }, access, warnings));
  enforceMaxUnits(units, maxUnits, warnings);
  const typoOption = normalizeTypoOption(typo);
  let typoCorrection = null;
  units = units.map((unit, ordinal) => {
    const formatted = formatUnitText(unit, { verbatim: verbatimText });
    if (!typoCorrection && typoOption && formatted.kind === "text") {
      const changed = applyTypo(formatted.payload.text, {
        random: typoOption.random,
      });
      if (changed) {
        typoCorrection = { ...changed.correction, unitOrdinal: ordinal };
        return { ...formatted, payload: { text: changed.text } };
      }
    }
    return formatted;
  });

  const routeInfo = routeSnapshot(route) ?? routeSnapshot(access?.route) ?? null;
  const routeId = resolveRouteId(routeInfo, access);
  const botAccountId = routeInfo?.botAccountId ?? access?.route?.botAccountId ?? null;
  const audienceKind =
    routeInfo?.conversationType === "group"
      ? "group"
      : routeInfo
        ? "private"
        : "unknown";
  const accessInfo = accessSnapshot(access);
  const source = sourceSnapshot(snapshot, inputVersion);
  const accessVersion = accessInfo?.permissionVersion ?? 0;
  const createdAt = Math.trunc(now);
  const expiresAt = createdAt + Math.trunc(ttlMs);
  const planId = `plan_${randomUUID().replaceAll("-", "")}`;
  const eventIds = stringArray(sourceEventIds);

  const planUnits = units.map((unit, ordinal) => {
    const unitId = `unit_${stableHash([planId, String(ordinal), unit.kind]).slice(0, 16)}`;
    return {
      unitId,
      ordinal,
      kind: unit.kind,
      payload: unit.payload,
      resource: unit.resource ?? null,
      provenance: unit.provenance,
      refs: {
        planId,
        unitId,
        ordinal,
        routeId,
        botAccountId,
        sourceEventIds: eventIds,
        sourceKeys: source.keys,
        inputVersion: source.inputVersion,
        accessVersion,
        expiresAt,
      },
    };
  });

  const typoInfo = typoCorrection
    ? {
        unitOrdinal: typoCorrection.unitOrdinal,
        unitId: planUnits[typoCorrection.unitOrdinal]?.unitId ?? null,
        position: typoCorrection.position,
        char: typoCorrection.char,
      }
    : null;
  const textUnits = planUnits.filter((unit) => unit.kind === "text");
  const legacyText =
    textUnits.length === 0
      ? ""
      : textUnits.length === 1
        ? textUnits[0].payload.text
        : textUnits.map((unit) => unit.payload.text).join("\n");
  const legacyFaces = planUnits
    .filter((unit) => unit.kind === "face")
    .map((unit) => unit.payload.faceId);
  const legacyImages = planUnits
    .filter((unit) => unit.kind === "image" && typeof unit.payload.dataUrl === "string")
    .map((unit) => unit.payload.dataUrl);

  return deepFreeze({
    version: EXPRESSION_PLAN_VERSION,
    planId,
    routeId,
    botAccountId,
    conversationKey: typeof conversationKey === "string" ? conversationKey : null,
    route: routeInfo,
    audience: {
      kind: audienceKind,
      routeId,
      sharedRouteIds: accessInfo?.sharedRouteIds ?? [],
      postKey: accessInfo?.postKey ?? null,
    },
    access: accessInfo,
    source,
    versions: {
      plan: EXPRESSION_PLAN_VERSION,
      input: source.inputVersion,
      access: accessVersion,
    },
    createdAt,
    expiresAt,
    maxUnits,
    units: planUnits,
    typo: typoInfo,
    legacy: {
      text: legacyText,
      faces: legacyFaces,
      images: legacyImages,
    },
    warnings: [...new Set(warnings)],
  });
}

/**
 * 兼容旧发送器：只暴露 text/faces/images，不把结构和路由交给旧链路。
 * @param {Readonly<object>} plan
 */
export function planLegacyReply(plan) {
  if (!isPlainObject(plan?.legacy)) {
    throw new ExpressionPlanError("INVALID_PLAN", "表达计划缺少 legacy 字段");
  }
  return {
    text: plan.legacy.text,
    faces: [...plan.legacy.faces],
    images: [...plan.legacy.images],
  };
}
