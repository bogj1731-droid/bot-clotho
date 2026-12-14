// 人格包加载：只读取 personas/ 下的 JSON 纯数据，不执行脚本、模块或模板表达式。
// 无论文件是否可用，都必须返回一个本轮可用的不可变快照；坏包回退默认内置人格。
import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_PERSONA } from "./default-persona.js";

export const DEFAULT_PERSONAS_DIR = fileURLToPath(
  new URL("../../personas/", import.meta.url),
);
export const MAX_PERSONA_PACKAGE_BYTES = 256 * 1024;
export const MAX_PERSONA_PROMPT_CHARS = 20_000;
export const MAX_PERSONA_NAME_CHARS = 80;
export const MAX_PERSONA_LIST_ITEMS = 8;
export const MAX_PERSONA_LIST_ITEM_CHARS = 120;
export const MAX_FIRST_CONTACT_TEMPLATES = 6;
export const MAX_FIRST_CONTACT_TEMPLATE_CHARS = 80;
export const MAX_GOODNIGHT_TEMPLATES = 8;
export const MAX_GOODNIGHT_TEMPLATE_CHARS = 80;
export const MAX_PERSONA_PACKAGE_PATH_CHARS = 240;

const PACKAGE_FIELDS = Object.freeze([
  "name",
  "systemPrompt",
  "preferences",
  "opinions",
  "firstContactTemplates",
  "goodnightTemplates",
]);
const PACKAGE_FIELD_SET = new Set(PACKAGE_FIELDS);
const BUILTIN_ID = "alice-builtin";
const BUILTIN_PROMPT = DEFAULT_PERSONA.systemPrompt;

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function trimmedString(value) {
  return typeof value === "string" ? value.trim() : "";
}

function stringList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => typeof item === "string" && item.trim())
    .slice(0, MAX_PERSONA_LIST_ITEMS)
    .map((item) => item.trim().slice(0, MAX_PERSONA_LIST_ITEM_CHARS));
}

function reportWarning(warn, message) {
  if (typeof warn !== "function") return;
  try {
    warn(message);
  } catch {
    // 日志失败不能影响本轮回复。
  }
}

function freezeSnapshot(snapshot) {
  Object.freeze(snapshot.preferences);
  Object.freeze(snapshot.opinions);
  if (snapshot.firstContactTemplates) {
    Object.freeze(snapshot.firstContactTemplates.friend);
    Object.freeze(snapshot.firstContactTemplates.group);
    Object.freeze(snapshot.firstContactTemplates);
  }
  if (snapshot.goodnightTemplates) {
    Object.freeze(snapshot.goodnightTemplates);
  }
  if (snapshot.studio) {
    const studio = snapshot.studio;
    if (studio.sections) {
      if (Array.isArray(studio.sections.examples)) {
        Object.freeze(studio.sections.examples);
      }
      Object.freeze(studio.sections);
    }
    if (studio.behavior) Object.freeze(studio.behavior);
    if (Array.isArray(studio.warnings)) Object.freeze(studio.warnings);
    Object.freeze(studio);
  }
  return Object.freeze(snapshot);
}

/** 路径必须是 personas/ 内的相对 .json 文件，不允许绝对路径、反斜杠或 .. 段。 */
export function isPersonaPackagePath(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!text || text.length > MAX_PERSONA_PACKAGE_PATH_CHARS) return false;
  if (text.includes("\0") || text.includes("\\")) return false;
  if (path.isAbsolute(text) || /^[A-Za-z]:/u.test(text)) return false;
  if (!text.endsWith(".json")) return false;
  return text
    .split("/")
    .every((segment) => segment && segment !== "." && segment !== "..");
}

function invalid(label, message) {
  return { ok: false, error: `${label}${message}` };
}

function validateList(label, key, value) {
  if (
    !Array.isArray(value) ||
    value.length > MAX_PERSONA_LIST_ITEMS ||
    value.some(
      (item) =>
        typeof item !== "string" ||
        !item.trim() ||
        item.trim().length > MAX_PERSONA_LIST_ITEM_CHARS,
    )
  ) {
    return invalid(
      label,
      `.${key} 必须是最多 ${MAX_PERSONA_LIST_ITEMS} 条、每条 1..${MAX_PERSONA_LIST_ITEM_CHARS} 字符的字符串数组`,
    );
  }
  return { ok: true };
}

/**
 * 初见纯文本模板池：只允许 friend/group 两组有限短句，拒绝换行与占位符，
 * 避免把模板当表达式执行，也避免模型/脚本体进入人格包。
 */
function validateFirstContactTemplates(label, value) {
  if (!isPlainObject(value)) {
    return invalid(label, ".firstContactTemplates 必须是 JSON 对象");
  }
  const unknown = Object.keys(value).filter(
    (key) => key !== "friend" && key !== "group",
  );
  if (unknown.length) {
    return invalid(
      label,
      `.firstContactTemplates 包含不允许的字段：${unknown.join(", ")}`,
    );
  }
  const result = {};
  for (const key of ["friend", "group"]) {
    if (value[key] === undefined) continue;
    const list = value[key];
    if (!Array.isArray(list) || list.length > MAX_FIRST_CONTACT_TEMPLATES) {
      return invalid(
        label,
        `.firstContactTemplates.${key} 必须是最多 ${MAX_FIRST_CONTACT_TEMPLATES} 条的字符串数组`,
      );
    }
    const templates = [];
    for (const item of list) {
      if (typeof item !== "string") {
        return invalid(
          label,
          `.firstContactTemplates.${key} 每条必须是字符串`,
        );
      }
      const text = item.trim();
      if (
        !text ||
        text.length > MAX_FIRST_CONTACT_TEMPLATE_CHARS ||
        text.includes("{") ||
        text.includes("}") ||
        /[\r\n]/.test(text)
      ) {
        return invalid(
          label,
          `.firstContactTemplates.${key} 每条必须是 1..${MAX_FIRST_CONTACT_TEMPLATE_CHARS} 字符、无换行/占位符的纯文本`,
        );
      }
      templates.push(text);
    }
    result[key] = templates;
  }
  return { ok: true, value: result };
}

/**
 * 晚安纯文本模板池：本地人格数据，只允许有限短句，拒绝换行与占位符。
 * 生产发送不调用模型，也不从模板生成用户事实。
 */
function validateGoodnightTemplates(label, value) {
  if (!Array.isArray(value) || value.length > MAX_GOODNIGHT_TEMPLATES) {
    return invalid(
      label,
      `.goodnightTemplates 必须是最多 ${MAX_GOODNIGHT_TEMPLATES} 条的字符串数组`,
    );
  }
  const templates = [];
  for (const item of value) {
    if (typeof item !== "string") {
      return invalid(label, ".goodnightTemplates 每条必须是字符串");
    }
    const text = item.trim();
    if (
      !text ||
      text.length > MAX_GOODNIGHT_TEMPLATE_CHARS ||
      text.includes("{") ||
      text.includes("}") ||
      /[\r\n]/.test(text)
    ) {
      return invalid(
        label,
        `.goodnightTemplates 每条必须是 1..${MAX_GOODNIGHT_TEMPLATE_CHARS} 字符、无换行/占位符的纯文本`,
      );
    }
    templates.push(text);
  }
  return { ok: true, value: templates };
}

/**
 * 校验包/覆盖允许的字段。字段缺失时按调用方要求决定是否报错。
 * 返回值只包含传入对象里出现过的字段，避免默认值覆盖下层设定。
 */
export function validatePersonaFields(
  value,
  { label = "人格数据", requireName = true, requirePrompt = true } = {},
) {
  if (!isPlainObject(value)) return invalid(label, "必须是 JSON 对象");
  const unknown = Object.keys(value).filter((key) => !PACKAGE_FIELD_SET.has(key));
  if (unknown.length) {
    return invalid(label, `包含不允许的字段：${unknown.join(", ")}`);
  }
  const result = {};
  if (value.name !== undefined) {
    if (
      typeof value.name !== "string" ||
      !value.name.trim() ||
      value.name.trim().length > MAX_PERSONA_NAME_CHARS
    ) {
      return invalid(
        label,
        `.name 必须是 1..${MAX_PERSONA_NAME_CHARS} 字符的非空字符串`,
      );
    }
    result.name = value.name.trim();
  } else if (requireName) {
    return invalid(label, ".name 必须是非空字符串");
  }
  if (value.systemPrompt !== undefined) {
    if (
      typeof value.systemPrompt !== "string" ||
      !value.systemPrompt.trim() ||
      value.systemPrompt.trim().length > MAX_PERSONA_PROMPT_CHARS
    ) {
      return invalid(
        label,
        `.systemPrompt 必须是 1..${MAX_PERSONA_PROMPT_CHARS} 字符的非空字符串`,
      );
    }
    result.systemPrompt = value.systemPrompt.trim();
  } else if (requirePrompt) {
    return invalid(label, ".systemPrompt 必须是非空字符串");
  }
  for (const key of ["preferences", "opinions"]) {
    if (value[key] === undefined) continue;
    const checked = validateList(label, key, value[key]);
    if (!checked.ok) return checked;
    result[key] = stringList(value[key]);
  }
  if (value.firstContactTemplates !== undefined) {
    const checked = validateFirstContactTemplates(
      label,
      value.firstContactTemplates,
    );
    if (!checked.ok) return checked;
    result.firstContactTemplates = checked.value;
  }
  if (value.goodnightTemplates !== undefined) {
    const checked = validateGoodnightTemplates(
      label,
      value.goodnightTemplates,
    );
    if (!checked.ok) return checked;
    result.goodnightTemplates = checked.value;
  }
  return { ok: true, value: result };
}

function builtinSnapshot(config) {
  const persona = isPlainObject(config?.persona) ? config.persona : {};
  const name = trimmedString(persona.name) || DEFAULT_PERSONA.name;
  const systemPrompt =
    trimmedString(config?.ai?.systemPrompt) || BUILTIN_PROMPT;
  return freezeSnapshot({
    id: BUILTIN_ID,
    name,
    systemPrompt,
    preferences: stringList(persona.preferences),
    opinions: stringList(persona.opinions),
    firstContactTemplates: null,
    goodnightTemplates: null,
    source: "builtin",
    packagePath: null,
    warning: null,
    fallback: false,
    studio: null,
  });
}

function applyOverrides(base, overrides, overrideError, warn) {
  if (overrideError) {
    reportWarning(
      warn,
      `persona.overrides 不可用：${overrideError}；已忽略覆盖并沿用${base.source === "package" ? "人格包" : "内置人格"}`,
    );
    return base;
  }
  const merged = {
    ...base,
    preferences: [...base.preferences],
    opinions: [...base.opinions],
    firstContactTemplates: base.firstContactTemplates ?? null,
    goodnightTemplates: base.goodnightTemplates ?? null,
  };
  if (overrides.name !== undefined) merged.name = overrides.name;
  if (overrides.systemPrompt !== undefined) {
    merged.systemPrompt = overrides.systemPrompt;
  }
  if (overrides.preferences !== undefined) {
    merged.preferences = overrides.preferences;
  }
  if (overrides.opinions !== undefined) merged.opinions = overrides.opinions;
  if (overrides.firstContactTemplates !== undefined) {
    merged.firstContactTemplates = overrides.firstContactTemplates;
  }
  if (overrides.goodnightTemplates !== undefined) {
    merged.goodnightTemplates = overrides.goodnightTemplates;
  }
  return freezeSnapshot(merged);
}

function isInside(root, target) {
  const relative = path.relative(root, target);
  return Boolean(relative) && !relative.startsWith("..") && !path.isAbsolute(relative);
}

async function readPackage({
  selected,
  personasDir,
  readFileImpl,
  statImpl,
  realpathImpl,
}) {
  if (!isPersonaPackagePath(selected)) {
    return { ok: false, error: "路径必须是 personas/ 内相对 .json 文件" };
  }
  const root = path.resolve(personasDir);
  const file = path.resolve(root, selected);
  if (!isInside(root, file)) {
    return { ok: false, error: "路径超出 personas/ 目录" };
  }
  let realRoot;
  let realFile;
  try {
    realRoot = await realpathImpl(root);
    realFile = await realpathImpl(file);
  } catch {
    return { ok: false, error: "文件不存在或不可读" };
  }
  if (!isInside(realRoot, realFile)) {
    return { ok: false, error: "路径经符号链接超出 personas/ 目录" };
  }
  let info;
  try {
    info = await statImpl(realFile);
  } catch {
    return { ok: false, error: "文件不存在或不可读" };
  }
  if (!info.isFile()) return { ok: false, error: "目标不是普通文件" };
  if (info.size > MAX_PERSONA_PACKAGE_BYTES) {
    return {
      ok: false,
      error: `文件超过 ${Math.floor(MAX_PERSONA_PACKAGE_BYTES / 1024)} KiB 上限`,
    };
  }
  let text;
  try {
    text = await readFileImpl(realFile, "utf8");
  } catch {
    return { ok: false, error: "文件不存在或不可读" };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "JSON 解析失败" };
  }
  let checked;
  let studio = null;
  if (
    isPlainObject(parsed) &&
    (Object.hasOwn(parsed, "schemaVersion") ||
      Object.hasOwn(parsed, "sections") ||
      Object.hasOwn(parsed, "behavior"))
  ) {
    // v2 人格包由 studio/package-format.js 统一校验；动态导入避免与
    // package-format.js 对 loader 常量的依赖形成初始化环。
    const format = await import("./studio/package-format.js");
    const detected = format.detectPackageVersion(parsed);
    if (!detected.ok) return { ok: false, error: detected.error };
    if (detected.version === 2) {
      const valid = format.validateV2PersonaPackage(parsed, {
        label: "人格包",
        strictUnknown: false,
      });
      if (!valid.ok) return { ok: false, error: valid.error };
      const pkg = valid.value;
      checked = { ok: true, value: format.v2ToLegacyFields(pkg) };
      studio = {
        schemaVersion: pkg.schemaVersion,
        packageId: pkg.packageId,
        revision: pkg.revision,
        language: pkg.language,
        sections: pkg.sections,
        behavior: pkg.behavior,
        warnings: valid.warnings ?? [],
      };
    }
  }
  if (!checked) {
    checked = validatePersonaFields(parsed, {
      label: "人格包",
      requireName: true,
      requirePrompt: true,
    });
  }
  if (!checked.ok) return { ok: false, error: checked.error };
  return {
    ok: true,
    value: {
      id: path.basename(selected, ".json"),
      name: checked.value.name,
      systemPrompt: checked.value.systemPrompt,
      preferences: checked.value.preferences ?? [],
      opinions: checked.value.opinions ?? [],
      firstContactTemplates: checked.value.firstContactTemplates ?? null,
      goodnightTemplates: checked.value.goodnightTemplates ?? null,
      studio,
    },
  };
}

/**
 * 每轮生成开始时调用一次。返回冻结快照；保存配置只影响下一轮。
 * warn 只接收路径/原因等简短信息，绝不接收人格包正文。
 */
export async function loadPersonaSnapshot({
  config = {},
  personasDir = DEFAULT_PERSONAS_DIR,
  warn = null,
  readFileImpl = readFile,
  statImpl = stat,
  realpathImpl = realpath,
} = {}) {
  const rawPackage = config?.persona?.package;
  const selected = typeof rawPackage === "string" ? rawPackage.trim() : "";
  const overrideCheck = validatePersonaFields(config?.persona?.overrides ?? {}, {
    label: "persona.overrides",
    requireName: false,
    requirePrompt: false,
  });
  const overrides = overrideCheck.ok ? overrideCheck.value : {};
  const overrideError = overrideCheck.ok ? null : overrideCheck.error;

  if (!selected) {
    return applyOverrides(builtinSnapshot(config), overrides, overrideError, warn);
  }

  const loaded = await readPackage({
    selected,
    personasDir,
    readFileImpl,
    statImpl,
    realpathImpl,
  });
  if (!loaded.ok) {
    const warning = `人格包 ${selected} 不可用：${loaded.error}；已回退内置人格（默认汐；若配置了自定义名称或提示词，以当前配置为准）`;
    reportWarning(warn, warning);
    const fallback = builtinSnapshot(config);
    const applied = applyOverrides(fallback, overrides, overrideError, warn);
    return freezeSnapshot({
      ...applied,
      warning,
      fallback: true,
      packagePath: selected,
    });
  }

  for (const studioWarning of loaded.value.studio?.warnings ?? []) {
    reportWarning(warn, `人格包 ${selected}：${studioWarning}`);
  }

  const base = freezeSnapshot({
    id: loaded.value.id,
    name: loaded.value.name,
    systemPrompt: loaded.value.systemPrompt,
    preferences: loaded.value.preferences,
    opinions: loaded.value.opinions,
    firstContactTemplates: loaded.value.firstContactTemplates ?? null,
    goodnightTemplates: loaded.value.goodnightTemplates ?? null,
    source: "package",
    packagePath: selected,
    warning: null,
    fallback: false,
    studio: loaded.value.studio ?? null,
  });
  return applyOverrides(base, overrides, overrideError, warn);
}
