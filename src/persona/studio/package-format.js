// 05-PersonaStudio 的纯数据规范：v2 人格包、逐字段草稿模型、编译与差异。
// 这里只处理可审阅的文本与行为倾向。工具权限、预算、账号、执行脚本和密钥
// 不属于人格包，出现即拒绝；未知项保持未知（unspecified/缺失），不猜填默认值。
import { createHash } from "node:crypto";

import {
  MAX_FIRST_CONTACT_TEMPLATES,
  MAX_FIRST_CONTACT_TEMPLATE_CHARS,
  MAX_GOODNIGHT_TEMPLATES,
  MAX_GOODNIGHT_TEMPLATE_CHARS,
  MAX_PERSONA_LIST_ITEMS,
  MAX_PERSONA_LIST_ITEM_CHARS,
  MAX_PERSONA_NAME_CHARS,
  MAX_PERSONA_PROMPT_CHARS,
  validatePersonaFields,
} from "../loader.js";

export const STUDIO_SCHEMA_VERSION = 2;
export const MAX_LANGUAGE_CHARS = 32;
export const MAX_PACKAGE_ID_CHARS = 80;
export const MAX_MATERIAL_CHARS = 200_000;
export const MAX_UNCERTAINTY_REASON_CHARS = 500;

export const V2_SECTION_KEYS = Object.freeze([
  "identity",
  "character",
  "voice",
  "interaction",
]);
export const V2_SECTION_FIELDS = Object.freeze([
  ...V2_SECTION_KEYS,
  "examples",
]);
export const V2_BEHAVIOR_FIELDS = Object.freeze([
  "initiative",
  "interestParticipation",
  "smallGroupParticipation",
  "largeGroupParticipation",
  "humor",
  "expressiveness",
  "likeAffinity",
]);
export const BEHAVIOR_VALUES = Object.freeze([
  "low",
  "medium",
  "high",
  "unspecified",
]);
export const V2_LEGACY_FIELDS = Object.freeze([
  "preferences",
  "opinions",
  "firstContactTemplates",
  "goodnightTemplates",
]);
export const V2_TOP_LEVEL_FIELDS = Object.freeze([
  "schemaVersion",
  "packageId",
  "revision",
  "language",
  "displayName",
  "sections",
  "behavior",
  ...V2_LEGACY_FIELDS,
]);
const V2_TOP_LEVEL_SET = new Set(V2_TOP_LEVEL_FIELDS);

export const DRAFT_FIELD_PATHS = Object.freeze([
  "displayName",
  "language",
  "sections.identity",
  "sections.character",
  "sections.voice",
  "sections.interaction",
  "sections.examples",
  "preferences",
  "opinions",
  "firstContactTemplates",
  "goodnightTemplates",
  ...V2_BEHAVIOR_FIELDS.map((key) => `behavior.${key}`),
]);
export const DRAFT_FIELD_PATH_SET = new Set(DRAFT_FIELD_PATHS);

export const DRAFT_DECISIONS = Object.freeze([
  "pending",
  "accepted",
  "rejected",
  "unknown",
]);
export const DRAFT_ORIGINS = Object.freeze([
  "explicit",
  "inferred",
  "missing",
  "conflict",
  "user",
]);
export const UNCERTAINTY_LEVELS = Object.freeze(["low", "medium", "high"]);

/** manager override 只允许覆盖行为倾向，不能改身份、权限或包正文。 */
export const MANAGER_OVERRIDE_PATHS = Object.freeze(
  V2_BEHAVIOR_FIELDS.map((key) => `behavior.${key}`),
);
const MANAGER_OVERRIDE_SET = new Set(MANAGER_OVERRIDE_PATHS);

const PROHIBITED_FIELD_NAMES = new Set([
  "permission",
  "permissions",
  "tool",
  "tools",
  "toolpermission",
  "toolpermissions",
  "budget",
  "budgets",
  "script",
  "scripts",
  "code",
  "exec",
  "execute",
  "execution",
  "account",
  "accounts",
  "accountid",
  "binding",
  "bindings",
  "credential",
  "credentials",
  "apikey",
  "secret",
  "secrets",
  "token",
  "tokens",
  "memory",
  "memories",
  "history",
  "runtime",
  "debug",
  "evolution",
  "model",
  "provider",
  "endpoint",
  "network",
]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function normalizeKey(key) {
  return String(key)
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "");
}

export function isProhibitedFieldName(key) {
  return PROHIBITED_FIELD_NAMES.has(normalizeKey(key));
}

function invalid(label, message) {
  return { ok: false, error: `${label}${message}` };
}

function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isSafePackageId(value) {
  return (
    typeof value === "string" &&
    value.length <= MAX_PACKAGE_ID_CHARS &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)
  );
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isNonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function validateStringList(label, key, value, { maxItems, maxChars } = {}) {
  const items = maxItems ?? MAX_PERSONA_LIST_ITEMS;
  const chars = maxChars ?? MAX_PERSONA_LIST_ITEM_CHARS;
  if (
    !Array.isArray(value) ||
    value.length > items ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        !item.trim() ||
        item.trim().length > chars,
    )
  ) {
    return invalid(
      label,
      ` ${key} 必须是最多 ${items} 条、每条 1..${chars} 字符的字符串数组`,
    );
  }
  return { ok: true, value: value.map((item) => item.trim()) };
}

function validateShortTemplateList(label, key, value, maxItems, maxChars) {
  if (!Array.isArray(value) || value.length > maxItems) {
    return invalid(
      label,
      ` ${key} 必须是最多 ${maxItems} 条的字符串数组`,
    );
  }
  const result = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return invalid(label, ` ${key} 每条必须是字符串`);
    }
    const text = item.trim();
    if (
      !text ||
      text.length > maxChars ||
      text.includes("{") ||
      text.includes("}") ||
      /[\r\n]/u.test(text)
    ) {
      return invalid(
        label,
        ` ${key} 每条必须是 1..${maxChars} 字符、无换行/占位符的纯文本`,
      );
    }
    result.push(text);
  }
  return { ok: true, value: result };
}

function validateFirstContactTemplates(label, key, value) {
  if (!isPlainObject(value)) {
    return invalid(label, ` ${key} 必须是 JSON 对象`);
  }
  const unknown = Object.keys(value).filter(
    (item) => item !== "friend" && item !== "group",
  );
  if (unknown.length) {
    return invalid(label, ` ${key} 包含不允许的字段：${unknown.join(", ")}`);
  }
  const result = {};
  for (const group of ["friend", "group"]) {
    if (!Object.hasOwn(value, group)) continue;
    const checked = validateShortTemplateList(
      label,
      `${key}.${group}`,
      value[group],
      MAX_FIRST_CONTACT_TEMPLATES,
      MAX_FIRST_CONTACT_TEMPLATE_CHARS,
    );
    if (!checked.ok) return checked;
    result[group] = checked.value;
  }
  return { ok: true, value: result };
}

/**
 * 由 sections 合成旧消费者可直接使用的 systemPrompt。
 * 不补写缺失分段；examples 仅作为语气参考附在末尾。
 */
export function assembleSystemPrompt(sections) {
  const source = isPlainObject(sections) ? sections : {};
  const parts = [];
  for (const key of V2_SECTION_KEYS) {
    const text = trimmedString(source[key]);
    if (text) parts.push(text);
  }
  const examples = Array.isArray(source.examples)
    ? source.examples.map((item) => trimmedString(item)).filter(Boolean)
    : [];
  if (examples.length > 0) {
    parts.push(
      `语气参考示例（仅参考语感，不要照抄原句）：\n${examples
        .map((item) => `- ${item}`)
        .join("\n")}`,
    );
  }
  return parts.join("\n\n");
}

/**
 * 校验并规范化 v2 人格包。返回的包只包含白名单字段。
 * 未知字段在 strictUnknown 时拒绝，否则只提示并忽略；禁止字段始终拒绝。
 */
export function validateV2PersonaPackage(
  value,
  { label = "人格包", strictUnknown = false } = {},
) {
  if (!isPlainObject(value)) return invalid(label, "必须是 JSON 对象");
  const unknown = Object.keys(value).filter(
    (key) => !V2_TOP_LEVEL_SET.has(key),
  );
  const prohibited = unknown.filter((key) => isProhibitedFieldName(key));
  if (prohibited.length) {
    return invalid(
      label,
      `包含由框架控制、禁止写入人格包的字段：${prohibited.join(", ")}`,
    );
  }
  if (unknown.length > 0 && strictUnknown) {
    return invalid(label, `包含未识别字段：${unknown.join(", ")}`);
  }
  const warnings = [];
  if (unknown.length > 0) {
    warnings.push(`包含未识别字段（已忽略）：${unknown.join(", ")}`);
  }

  if (value.schemaVersion !== STUDIO_SCHEMA_VERSION) {
    return invalid(label, ".schemaVersion 必须为 2");
  }
  if (!isSafePackageId(value.packageId)) {
    return invalid(
      label,
      `.packageId 必须是 1..${MAX_PACKAGE_ID_CHARS} 字符的安全标识（字母开头，仅字母数字._-）`,
    );
  }
  if (!Number.isSafeInteger(value.revision) || value.revision < 1) {
    return invalid(label, ".revision 必须是正整数");
  }

  let language = null;
  if (value.language !== undefined && value.language !== null) {
    if (
      typeof value.language !== "string" ||
      !value.language.trim() ||
      value.language.trim().length > MAX_LANGUAGE_CHARS ||
      /[\u0000-\u001f\u007f]/u.test(value.language)
    ) {
      return invalid(
        label,
        `.language 必须是 1..${MAX_LANGUAGE_CHARS} 字符的语言代码或 null（未知）`,
      );
    }
    language = value.language.trim();
  }

  if (
    typeof value.displayName !== "string" ||
    !value.displayName.trim() ||
    value.displayName.trim().length > MAX_PERSONA_NAME_CHARS
  ) {
    return invalid(
      label,
      `.displayName 必须是 1..${MAX_PERSONA_NAME_CHARS} 字符的非空字符串`,
    );
  }
  const displayName = value.displayName.trim();

  if (!isPlainObject(value.sections)) {
    return invalid(label, ".sections 必须是 JSON 对象");
  }
  const sectionUnknown = Object.keys(value.sections).filter(
    (key) => !V2_SECTION_FIELDS.includes(key),
  );
  const sectionProhibited = sectionUnknown.filter((key) =>
    isProhibitedFieldName(key),
  );
  if (sectionProhibited.length) {
    return invalid(
      label,
      `.sections 包含禁止字段：${sectionProhibited.join(", ")}`,
    );
  }
  if (sectionUnknown.length > 0) {
    warnings.push(`.sections 包含未识别字段（已忽略）：${sectionUnknown.join(", ")}`);
  }
  const sections = {};
  for (const key of V2_SECTION_KEYS) {
    if (!Object.hasOwn(value.sections, key)) continue;
    const raw = value.sections[key];
    if (typeof raw !== "string") {
      return invalid(label, `.sections.${key} 必须是字符串`);
    }
    const text = raw.trim();
    if (!text) {
      return invalid(label, `.sections.${key} 必须是非空字符串（未知请省略该字段）`);
    }
    if (text.length > MAX_PERSONA_PROMPT_CHARS) {
      return invalid(
        label,
        `.sections.${key} 超过 ${MAX_PERSONA_PROMPT_CHARS} 字符上限`,
      );
    }
    sections[key] = text;
  }
  if (Object.hasOwn(value.sections, "examples")) {
    if (!Array.isArray(value.sections.examples)) {
      return invalid(label, ".sections.examples 必须是字符串数组");
    }
    const examples = validateStringList(
      label,
      ".sections.examples",
      value.sections.examples,
    );
    if (!examples.ok) return examples;
    sections.examples = examples.value;
  }
  if (!V2_SECTION_KEYS.some((key) => isNonEmptyString(sections[key]))) {
    return invalid(
      label,
      ".sections 至少需要一个非空描述分段（identity/character/voice/interaction）；未知不补全",
    );
  }
  const systemPrompt = assembleSystemPrompt(sections);
  if (systemPrompt.length > MAX_PERSONA_PROMPT_CHARS) {
    return invalid(
      label,
      `.sections 合成的提示词超过 ${MAX_PERSONA_PROMPT_CHARS} 字符上限`,
    );
  }

  let rawBehavior = {};
  if (value.behavior !== undefined) {
    if (!isPlainObject(value.behavior)) {
      return invalid(label, ".behavior 必须是 JSON 对象");
    }
    rawBehavior = value.behavior;
  }
  const behaviorUnknown = Object.keys(rawBehavior).filter(
    (key) => !V2_BEHAVIOR_FIELDS.includes(key),
  );
  const behaviorProhibited = behaviorUnknown.filter((key) =>
    isProhibitedFieldName(key),
  );
  if (behaviorProhibited.length) {
    return invalid(
      label,
      `.behavior 包含禁止字段：${behaviorProhibited.join(", ")}`,
    );
  }
  if (behaviorUnknown.length > 0) {
    warnings.push(
      `.behavior 包含未识别字段（已忽略）：${behaviorUnknown.join(", ")}`,
    );
  }
  const behavior = {};
  for (const key of V2_BEHAVIOR_FIELDS) {
    const raw = Object.hasOwn(rawBehavior, key) ? rawBehavior[key] : "unspecified";
    if (!BEHAVIOR_VALUES.includes(raw)) {
      return invalid(
        label,
        `.behavior.${key} 必须是 ${BEHAVIOR_VALUES.join("/")} 之一`,
      );
    }
    behavior[key] = raw;
  }

  const legacyCandidate = { name: displayName, systemPrompt };
  for (const key of V2_LEGACY_FIELDS) {
    if (Object.hasOwn(value, key)) legacyCandidate[key] = value[key];
  }
  const legacyChecked = validatePersonaFields(legacyCandidate, {
    label: "",
    requireName: true,
    requirePrompt: true,
  });
  if (!legacyChecked.ok) {
    return invalid(label, legacyChecked.error);
  }
  const result = {
    schemaVersion: STUDIO_SCHEMA_VERSION,
    packageId: value.packageId,
    revision: value.revision,
    language,
    displayName,
    sections,
    behavior,
  };
  for (const key of V2_LEGACY_FIELDS) {
    if (Object.hasOwn(legacyChecked.value, key)) {
      result[key] = legacyChecked.value[key];
    }
  }
  return { ok: true, value: result, warnings };
}

/** v2 包转成旧消费者使用的人格字段（不改内容，不补未知段）。 */
export function v2ToLegacyFields(pkg) {
  return {
    name: pkg.displayName,
    systemPrompt: assembleSystemPrompt(pkg.sections),
    preferences: pkg.preferences ?? [],
    opinions: pkg.opinions ?? [],
    firstContactTemplates: pkg.firstContactTemplates ?? null,
    goodnightTemplates: pkg.goodnightTemplates ?? null,
  };
}

/** 校验单个草稿字段值；value === null 表示未知/缺失。 */
export function validateDraftValue(path, value) {
  if (!DRAFT_FIELD_PATH_SET.has(path)) {
    return { ok: false, error: `未知字段：${path}` };
  }
  if (value === null) return { ok: true, value: null };
  if (path === "displayName") {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.trim().length > MAX_PERSONA_NAME_CHARS
    ) {
      return {
        ok: false,
        error: `displayName 必须是 1..${MAX_PERSONA_NAME_CHARS} 字符的非空字符串或 null`,
      };
    }
    return { ok: true, value: value.trim() };
  }
  if (path === "language") {
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.trim().length > MAX_LANGUAGE_CHARS ||
      /[\u0000-\u001f\u007f]/u.test(value)
    ) {
      return {
        ok: false,
        error: `language 必须是 1..${MAX_LANGUAGE_CHARS} 字符的语言代码或 null`,
      };
    }
    return { ok: true, value: value.trim() };
  }
  if (path.startsWith("sections.")) {
    const section = path.slice("sections.".length);
    if (section === "examples") {
      if (!Array.isArray(value)) {
        return { ok: false, error: "sections.examples 必须是字符串数组或 null" };
      }
      return validateStringList("sections.examples", "", value);
    }
    if (
      typeof value !== "string" ||
      !value.trim() ||
      value.trim().length > MAX_PERSONA_PROMPT_CHARS
    ) {
      return {
        ok: false,
        error: `${path} 必须是 1..${MAX_PERSONA_PROMPT_CHARS} 字符的非空字符串或 null`,
      };
    }
    return { ok: true, value: value.trim() };
  }
  if (path === "preferences" || path === "opinions") {
    if (!Array.isArray(value)) {
      return { ok: false, error: `${path} 必须是字符串数组或 null` };
    }
    return validateStringList(path, "", value);
  }
  if (path === "firstContactTemplates") {
    if (!isPlainObject(value)) {
      return { ok: false, error: "firstContactTemplates 必须是对象或 null" };
    }
    return validateFirstContactTemplates("", "firstContactTemplates", value);
  }
  if (path === "goodnightTemplates") {
    if (!Array.isArray(value)) {
      return { ok: false, error: "goodnightTemplates 必须是字符串数组或 null" };
    }
    return validateShortTemplateList(
      "",
      "goodnightTemplates",
      value,
      MAX_GOODNIGHT_TEMPLATES,
      MAX_GOODNIGHT_TEMPLATE_CHARS,
    );
  }
  if (path.startsWith("behavior.")) {
    if (typeof value !== "string" || !BEHAVIOR_VALUES.includes(value.trim())) {
      return {
        ok: false,
        error: `${path} 必须是 ${BEHAVIOR_VALUES.join("/")} 之一或 null`,
      };
    }
    return { ok: true, value: value.trim() };
  }
  return { ok: false, error: `未处理的字段：${path}` };
}

const DEFAULT_AFFECTS = Object.freeze({
  displayName: Object.freeze(["persona.displayName"]),
  language: Object.freeze(["persona.language"]),
  "sections.identity": Object.freeze(["systemPrompt"]),
  "sections.character": Object.freeze(["systemPrompt"]),
  "sections.voice": Object.freeze(["systemPrompt"]),
  "sections.interaction": Object.freeze(["systemPrompt"]),
  "sections.examples": Object.freeze(["systemPrompt"]),
  preferences: Object.freeze(["persona.preferences"]),
  opinions: Object.freeze(["persona.opinions"]),
  firstContactTemplates: Object.freeze(["firstContactTemplates"]),
  goodnightTemplates: Object.freeze(["goodnightTemplates"]),
});

export function defaultAffects(path) {
  if (path.startsWith("behavior.")) {
    return [`opportunityWeight.${path.slice("behavior.".length)}`];
  }
  return [...(DEFAULT_AFFECTS[path] ?? [])];
}

function normalizeRefs(label, refs) {
  if (!Array.isArray(refs)) return invalid(label, ".refs 必须是数组");
  const result = [];
  for (const [index, ref] of refs.entries()) {
    if (!isPlainObject(ref)) {
      return invalid(label, `.refs[${index}] 必须是对象`);
    }
    if (typeof ref.materialId !== "string" || !ref.materialId.trim()) {
      return invalid(label, `.refs[${index}].materialId 必须是非空字符串`);
    }
    const item = { materialId: ref.materialId.trim() };
    if (ref.quote !== undefined) {
      if (
        typeof ref.quote !== "string" ||
        !ref.quote ||
        ref.quote.length > MAX_MATERIAL_CHARS
      ) {
        return invalid(label, `.refs[${index}].quote 必须是非空字符串`);
      }
      item.quote = ref.quote;
    }
    for (const key of ["start", "end"]) {
      if (ref[key] === undefined) continue;
      if (!isNonNegativeInteger(ref[key])) {
        return invalid(label, `.refs[${index}].${key} 必须是非负整数`);
      }
      item[key] = ref[key];
    }
    if (item.start !== undefined && item.end !== undefined) {
      if (item.end <= item.start) {
        return invalid(label, `.refs[${index}].end 必须大于 start`);
      }
    } else if (item.start !== undefined || item.end !== undefined) {
      return invalid(label, `.refs[${index}] 的 start 与 end 必须成对出现`);
    }
    if (item.quote === undefined && item.start === undefined) {
      return invalid(
        label,
        `.refs[${index}] 需要 quote 或成对的 start/end 才能定位真实输入`,
      );
    }
    result.push(item);
  }
  return { ok: true, value: result };
}

/**
 * 规范化字段记录。草稿字段统一为：
 * {path,value,origin,refs,uncertainty,missing,affects,decision,locked}
 */
export function normalizeFieldRecord(input) {
  const label = "草稿字段";
  if (!isPlainObject(input)) return invalid(label, "必须是 JSON 对象");
  if (!DRAFT_FIELD_PATH_SET.has(input.path)) {
    return invalid(label, `包含未知 path：${String(input.path)}`);
  }
  const path = input.path;
  if (!DRAFT_ORIGINS.includes(input.origin)) {
    return invalid(label, `.origin 必须是 ${DRAFT_ORIGINS.join("/")} 之一`);
  }
  if (!DRAFT_DECISIONS.includes(input.decision)) {
    return invalid(label, `.decision 必须是 ${DRAFT_DECISIONS.join("/")} 之一`);
  }
  if (typeof input.locked !== "boolean") {
    return invalid(label, ".locked 必须是布尔值");
  }
  const rawValue = input.value === undefined ? null : input.value;
  const checkedValue = validateDraftValue(path, rawValue);
  if (!checkedValue.ok) return invalid(label, `.${checkedValue.error}`);
  const value = checkedValue.value;
  const missing = value === null;
  if (input.origin === "missing" && !missing) {
    return invalid(label, ".origin=missing 时不能带值");
  }
  if (
    (input.origin === "explicit" || input.origin === "inferred") &&
    missing
  ) {
    return invalid(
      label,
      `.origin=${input.origin} 时必须提供字段值（缺失请用 origin=missing）`,
    );
  }
  if (input.origin === "conflict" && !missing) {
    return invalid(label, ".origin=conflict 时保留冲突引用，不能择一填值");
  }

  const refs = normalizeRefs(label, input.refs ?? []);
  if (!refs.ok) return refs;

  let uncertainty = null;
  if (input.uncertainty !== undefined && input.uncertainty !== null) {
    if (!isPlainObject(input.uncertainty)) {
      return invalid(label, ".uncertainty 必须是对象或 null");
    }
    if (!UNCERTAINTY_LEVELS.includes(input.uncertainty.level)) {
      return invalid(
        label,
        `.uncertainty.level 必须是 ${UNCERTAINTY_LEVELS.join("/")} 之一`,
      );
    }
    if (
      typeof input.uncertainty.reason !== "string" ||
      !input.uncertainty.reason.trim() ||
      input.uncertainty.reason.trim().length > MAX_UNCERTAINTY_REASON_CHARS
    ) {
      return invalid(
        label,
        `.uncertainty.reason 必须是 1..${MAX_UNCERTAINTY_REASON_CHARS} 字符的非空字符串`,
      );
    }
    uncertainty = {
      level: input.uncertainty.level,
      reason: input.uncertainty.reason.trim(),
    };
  }

  const rawAffects = input.affects ?? defaultAffects(path);
  if (!Array.isArray(rawAffects)) {
    return invalid(label, ".affects 必须是字符串数组");
  }
  const affects = [];
  for (const item of rawAffects) {
    if (typeof item !== "string" || !item.trim()) {
      return invalid(label, ".affects 每条必须是非空字符串");
    }
    if (!affects.includes(item.trim())) affects.push(item.trim());
  }

  return {
    ok: true,
    value: {
      path,
      value,
      origin: input.origin,
      refs: refs.value,
      uncertainty,
      missing,
      affects,
      decision: input.decision,
      locked: input.locked,
    },
  };
}

export function orderDraftFields(fields) {
  const order = new Map(DRAFT_FIELD_PATHS.map((path, index) => [path, index]));
  return [...fields].sort(
    (a, b) => (order.get(a.path) ?? 999) - (order.get(b.path) ?? 999),
  );
}

function missingField(path) {
  return {
    path,
    value: null,
    origin: "missing",
    refs: [],
    uncertainty: null,
    missing: true,
    affects: defaultAffects(path),
    decision: "unknown",
    locked: false,
  };
}

/** 空草稿字段：全部保持未知，不预填任何内容。 */
export function emptyDraftFields() {
  return DRAFT_FIELD_PATHS.map((path) => missingField(path));
}

/** 把已校验的 v1 人格包映射为 v2 草稿字段；未知项保持缺失。 */
export function draftFieldsFromLegacy(legacy) {
  const checked = validatePersonaFields(legacy, {
    label: "旧版人格包",
    requireName: true,
    requirePrompt: true,
  });
  if (!checked.ok) return checked;
  const value = checked.value;
  const present = (path, fieldValue) => {
    const record = {
      path,
      value: fieldValue,
      origin: "explicit",
      refs: [],
      uncertainty: null,
      missing: false,
      affects: defaultAffects(path),
      decision: "accepted",
      locked: true,
    };
    const normalized = normalizeFieldRecord(record);
    if (!normalized.ok) throw new TypeError(normalized.error);
    return normalized.value;
  };
  const fields = DRAFT_FIELD_PATHS.map((path) => {
    if (path === "displayName") return present(path, value.name);
    if (path === "sections.identity") return present(path, value.systemPrompt);
    if (path === "preferences" && Object.hasOwn(value, "preferences")) {
      return present(path, value.preferences);
    }
    if (path === "opinions" && Object.hasOwn(value, "opinions")) {
      return present(path, value.opinions);
    }
    if (
      path === "firstContactTemplates" &&
      Object.hasOwn(value, "firstContactTemplates")
    ) {
      return present(path, value.firstContactTemplates);
    }
    if (
      path === "goodnightTemplates" &&
      Object.hasOwn(value, "goodnightTemplates")
    ) {
      return present(path, value.goodnightTemplates);
    }
    return missingField(path);
  });
  return { ok: true, value: orderDraftFields(fields) };
}

/** 把已校验的 v2 包（含原始输入）映射为草稿字段；缺失键保持未知。 */
export function draftFieldsFromV2(original, normalized) {
  const present = (path, fieldValue) => {
    const record = {
      path,
      value: fieldValue,
      origin: "explicit",
      refs: [],
      uncertainty: null,
      missing: false,
      affects: defaultAffects(path),
      decision: "accepted",
      locked: true,
    };
    const checked = normalizeFieldRecord(record);
    if (!checked.ok) throw new TypeError(checked.error);
    return checked.value;
  };
  const fields = DRAFT_FIELD_PATHS.map((path) => {
    if (path === "displayName") return present(path, normalized.displayName);
    if (path === "language") {
      if (normalized.language === null) return missingField(path);
      return present(path, normalized.language);
    }
    if (path.startsWith("sections.")) {
      const key = path.slice("sections.".length);
      if (!Object.hasOwn(normalized.sections, key)) return missingField(path);
      return present(path, normalized.sections[key]);
    }
    if (V2_LEGACY_FIELDS.includes(path)) {
      if (!Object.hasOwn(normalized, path)) return missingField(path);
      return present(path, normalized[path]);
    }
    if (path.startsWith("behavior.")) {
      const key = path.slice("behavior.".length);
      if (!isPlainObject(original?.behavior) || !Object.hasOwn(original.behavior, key)) {
        return missingField(path);
      }
      return present(path, normalized.behavior[key]);
    }
    return missingField(path);
  });
  return { ok: true, value: orderDraftFields(fields) };
}

/** 判断导入 JSON 是 v1 还是 v2。 */
export function detectPackageVersion(value) {
  if (!isPlainObject(value)) return { ok: false, error: "人格包必须是 JSON 对象" };
  if (
    Object.hasOwn(value, "schemaVersion") ||
    Object.hasOwn(value, "sections") ||
    Object.hasOwn(value, "behavior")
  ) {
    if (value.schemaVersion !== STUDIO_SCHEMA_VERSION) {
      return {
        ok: false,
        error: "仅支持旧版 v1 人格字段或 schemaVersion=2 的人格包",
      };
    }
    return { ok: true, version: 2 };
  }
  return { ok: true, version: 1 };
}

/**
 * 校验可导入的人格包（v1 或 v2），输出规范包与初始草稿字段。
 * v2 的未识别字段会以 warnings 提示并从草稿中排除。
 */
export function prepareImportedPackage(value) {
  const detected = detectPackageVersion(value);
  if (!detected.ok) return detected;
  if (detected.version === 1) {
    const checked = validatePersonaFields(value, {
      label: "人格包",
      requireName: true,
      requirePrompt: true,
    });
    if (!checked.ok) return checked;
    const fields = draftFieldsFromLegacy(checked.value);
    if (!fields.ok) return fields;
    return {
      ok: true,
      version: 1,
      warnings: [],
      fields: fields.value,
      packageIdentity: {
        packageId: null,
        revision: null,
        language: null,
      },
    };
  }
  const checked = validateV2PersonaPackage(value, {
    label: "人格包",
    strictUnknown: false,
  });
  if (!checked.ok) return checked;
  const fields = draftFieldsFromV2(value, checked.value);
  if (!fields.ok) return fields;
  return {
    ok: true,
    version: 2,
    warnings: checked.warnings ?? [],
    fields: fields.value,
    packageIdentity: {
      packageId: checked.value.packageId,
      revision: checked.value.revision,
      language: checked.value.language,
    },
  };
}

export function fieldMap(fields) {
  return new Map(fields.map((field) => [field.path, field]));
}

/**
 * 把草稿字段编译成可发布 v2 包。
 * 只有 decision=accepted 的字段进入生效版本；未知/待审/拒绝一律不生效，
 * 行为倾向未确认时写 unspecified，文本分段缺失时保持缺失（不补默认值）。
 */
export function compileDraftFields(fields, { packageId, revision }) {
  if (!Array.isArray(fields)) {
    return { ok: false, error: "草稿字段必须是数组" };
  }
  const map = new Map();
  for (const field of fields) {
    const checked = normalizeFieldRecord(field);
    if (!checked.ok) return checked;
    map.set(checked.value.path, checked.value);
  }
  const effective = (path) => {
    const field = map.get(path);
    if (!field) return null;
    if (field.decision !== "accepted") return null;
    return field.value;
  };
  const sections = {};
  for (const key of V2_SECTION_KEYS) {
    const value = effective(`sections.${key}`);
    if (value !== null) sections[key] = value;
  }
  const examples = effective("sections.examples");
  if (examples !== null) sections.examples = examples;
  const behavior = {};
  for (const key of V2_BEHAVIOR_FIELDS) {
    const value = effective(`behavior.${key}`);
    behavior[key] = value === null ? "unspecified" : value;
  }
  const pkg = {
    schemaVersion: STUDIO_SCHEMA_VERSION,
    packageId,
    revision,
    language: effective("language"),
    displayName: effective("displayName"),
    sections,
    behavior,
  };
  for (const key of V2_LEGACY_FIELDS) {
    const value = effective(key);
    if (value !== null) pkg[key] = value;
  }
  const checked = validateV2PersonaPackage(pkg, {
    label: "人格包",
    strictUnknown: true,
  });
  if (!checked.ok) return checked;
  return { ok: true, value: checked.value };
}

/** 字段的有效展示值；未确认/空值按未知处理（行为字段显示 unspecified）。 */
export function effectiveFieldValue(field) {
  if (field && field.decision === "accepted" && field.value !== null) {
    return field.value;
  }
  if (field && field.path.startsWith("behavior.")) return "unspecified";
  return null;
}

/** 逐字段差异；包含原始记录、决定与有效值变化。 */
export function diffDraftFields(beforeFields, afterFields) {
  const before = fieldMap(beforeFields);
  const after = fieldMap(afterFields);
  const paths = new Set([...before.keys(), ...after.keys()]);
  const ordered = [
    ...DRAFT_FIELD_PATHS.filter((path) => paths.has(path)),
    ...[...paths].filter((path) => !DRAFT_FIELD_PATH_SET.has(path)).sort(),
  ];
  const entries = [];
  for (const path of ordered) {
    const beforeField = before.get(path) ?? null;
    const afterField = after.get(path) ?? null;
    const beforeValue = effectiveFieldValue(beforeField);
    const afterValue = effectiveFieldValue(afterField);
    const changed =
      canonicalJson(beforeField) !== canonicalJson(afterField) ||
      canonicalJson(beforeValue) !== canonicalJson(afterValue);
    entries.push({
      path,
      changed,
      before: beforeField,
      after: afterField,
      beforeValue,
      afterValue,
      beforeDecision: beforeField?.decision ?? null,
      afterDecision: afterField?.decision ?? null,
    });
  }
  return entries;
}

export function changedDraftFields(diff) {
  return diff.filter((entry) => entry.changed);
}

/** 稳定序列化（对象键排序），用于摘要和比较。 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(",")}}`;
}

export function contentDigest(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/**
 * 校验 manager override：只允许行为倾向路径，值必须符合字段规范。
 * 不改变包正文，只影响快照中的生效倾向。
 */
export function validateManagerOverrides(overrides) {
  if (overrides === undefined || overrides === null) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(overrides)) {
    return { ok: false, error: "managerOverrides 必须是对象" };
  }
  const result = {};
  for (const [path, raw] of Object.entries(overrides)) {
    if (!MANAGER_OVERRIDE_SET.has(path)) {
      return {
        ok: false,
        error: `manager override 只允许行为倾向字段，拒绝：${path}`,
      };
    }
    const checked = validateDraftValue(path, raw);
    if (!checked.ok || checked.value === null) {
      return {
        ok: false,
        error: `manager override ${path} 值非法：${checked.error ?? "不能为 null"}`,
      };
    }
    result[path] = checked.value;
  }
  return { ok: true, value: result };
}
