// 默认人格：汐。内容唯一来源是 personas/fallback/xi.json；
// 默认配置与 loader 内置兜底都从这里读取，避免在多处复制长提示词。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** 显式选择默认人格时可用的人格包路径（相对 personas/）。 */
export const DEFAULT_PERSONA_PACKAGE = "fallback/xi.json";

const DEFAULT_PERSONA_FILE = fileURLToPath(
  new URL(`../../personas/${DEFAULT_PERSONA_PACKAGE}`, import.meta.url),
);

function fail(message) {
  throw new Error(`默认人格包不可用：${message}（${DEFAULT_PERSONA_FILE}）`);
}

function readDefaultPersona() {
  let text;
  try {
    text = readFileSync(DEFAULT_PERSONA_FILE, "utf8");
  } catch (error) {
    fail(`读取失败：${error?.code ?? error?.message ?? "unknown"}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail("JSON 解析失败");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("根节点必须是 JSON 对象");
  }
  const name = typeof parsed.name === "string" ? parsed.name.trim() : "";
  if (!name) fail("name 必须是非空字符串");
  if (name.length > 80) fail("name 超过 80 字符");
  const systemPrompt =
    typeof parsed.systemPrompt === "string" ? parsed.systemPrompt.trim() : "";
  if (!systemPrompt) fail("systemPrompt 必须是非空字符串");
  if (systemPrompt.length > 20_000) fail("systemPrompt 超过 20000 字符");
  const readList = (key) => {
    const value = parsed[key];
    if (value === undefined) return Object.freeze([]);
    if (!Array.isArray(value) || value.length > 8) {
      fail(`${key} 必须是最多 8 条的字符串数组`);
    }
    return Object.freeze(
      value.map((item) => {
        if (typeof item !== "string" || !item.trim() || item.length > 120) {
          fail(`${key} 每条必须是 1..120 字符的字符串`);
        }
        return item.trim();
      }),
    );
  };
  return Object.freeze({
    package: DEFAULT_PERSONA_PACKAGE,
    name,
    systemPrompt,
    preferences: readList("preferences"),
    opinions: readList("opinions"),
  });
}

export const DEFAULT_PERSONA = readDefaultPersona();
