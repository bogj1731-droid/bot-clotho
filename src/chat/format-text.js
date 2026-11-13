/**
 * 本地文本保护格式化（阶段 5 A1）。
 *
 * 只做一件事：清掉“中文与中文 / 中文与英文数字”边界上多余的横向空白。
 * 代码、URL、邮箱、本机路径、公式、表格、结构化 JSON 与逐字引文一律不动；
 * 英文词间空格、数字与单位之间的空格、换行全部保留。
 *
 * 这是一个保守的本地格式化器，不调用模型，也不改写用户原文或 ledger。
 * 无法确定是否安全时保留原样，不引入通用 Markdown 解析框架。
 */

const CJK_PATTERN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3005\u3007]/;
const ASCII_ALNUM_PATTERN = /[A-Za-z0-9]/;
const HORIZONTAL_SPACE_PATTERN = /[ \t\u00A0\u3000]/;
const STRUCTURED_JSON_START = new Set(["{", "["]);

function isHorizontalSpace(char) {
  return typeof char === "string" && HORIZONTAL_SPACE_PATTERN.test(char);
}

function isCjk(char) {
  return typeof char === "string" && CJK_PATTERN.test(char);
}

function isAsciiAlnum(char) {
  return typeof char === "string" && ASCII_ALNUM_PATTERN.test(char);
}

// 只有这些边界上的横向空白可以安全删除；其余（英文词间、数字与单位、
// 换行、行首行尾、标点旁）都原样保留。
function removableBoundary(before, after) {
  if (!before || !after) return false;
  if (isCjk(before) && isCjk(after)) return true;
  if (isCjk(before) && isAsciiAlnum(after)) return true;
  if (isAsciiAlnum(before) && isCjk(after)) return true;
  return false;
}

const DETECTORS = Object.freeze([
  { type: "fenced_code", pattern: /```[\s\S]*?```|~~~[\s\S]*?~~~/g },
  { type: "inline_code", pattern: /`[^`\n]+`/g },
  { type: "url", pattern: /https?:\/\/[^\s<>"'`]+/g },
  { type: "email", pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g },
  { type: "windows_path", pattern: /\b[A-Za-z]:[\\/][^\s<>"|?*\n]+/g },
  { type: "unc_path", pattern: /\\\\[^\s<>"|?*\n]+/g },
  {
    type: "posix_path",
    pattern: /(?:^|[\s(（])(~?\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g,
    group: 1,
  },
  {
    type: "formula",
    pattern: /\$\$[\s\S]*?\$\$|\$[^$\n]+\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g,
  },
  {
    type: "quoted_text",
    pattern: /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"/g,
  },
]);

function wholeTextJsonRange(text) {
  let start = 0;
  while (start < text.length && /\s/.test(text[start])) start += 1;
  if (start >= text.length || !STRUCTURED_JSON_START.has(text[start])) return null;
  let end = text.length;
  while (end > start && /\s/.test(text[end - 1])) end -= 1;
  const body = text.slice(start, end);
  try {
    const parsed = JSON.parse(body);
    if (parsed !== null && typeof parsed === "object") {
      return { start, end, type: "structured_json" };
    }
  } catch {
    // 不是合法 JSON 就按普通文本处理。
  }
  return null;
}

function tableRanges(text) {
  const ranges = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const pipes = (line.match(/\|/g) ?? []).length;
    if (pipes >= 2) {
      ranges.push({ start: offset, end: offset + line.length, type: "table" });
    }
    offset += line.length + 1;
  }
  return ranges;
}

/**
 * 标记不应被格式化的区间。返回按 start 排序、互不重叠的 JS 字符串偏移。
 * @param {string} text
 * @returns {{start:number,end:number,type:string}[]}
 */
export function detectProtectedRanges(text) {
  if (typeof text !== "string") throw new TypeError("detectProtectedRanges 需要字符串");
  const ranges = [];
  const json = wholeTextJsonRange(text);
  if (json) ranges.push(json);
  for (const detector of DETECTORS) {
    detector.pattern.lastIndex = 0;
    let match;
    while ((match = detector.pattern.exec(text)) !== null) {
      const start = match.index + (detector.group ? match[0].indexOf(match[detector.group]) : 0);
      const value = detector.group ? match[detector.group] : match[0];
      if (!value) continue;
      ranges.push({ start, end: start + value.length, type: detector.type });
      if (match[0].length === 0) detector.pattern.lastIndex += 1;
    }
  }
  ranges.push(...tableRanges(text));
  ranges.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function collapseBoundarySpaces(span) {
  if (!span) return span;
  return span.replace(/[ \t\u00A0\u3000]+/g, (match, offset, whole) => {
    const before = whole[offset - 1];
    const after = whole[offset + match.length];
    return removableBoundary(before, after) ? "" : match;
  });
}

/**
 * 格式化一段回复文本。返回格式化后的文本，以及按输出重新计算的保护区间。
 * @param {string} text
 * @returns {{text:string,ranges:{start:number,end:number,type:string}[],changed:boolean}}
 */
export function formatText(text) {
  if (typeof text !== "string") throw new TypeError("formatText 需要字符串");
  const protectedRanges = detectProtectedRanges(text);
  let output = "";
  let cursor = 0;
  for (const range of protectedRanges) {
    output += collapseBoundarySpaces(text.slice(cursor, range.start));
    output += text.slice(range.start, range.end);
    cursor = range.end;
  }
  output += collapseBoundarySpaces(text.slice(cursor));
  const ranges = detectProtectedRanges(output);
  return { text: output, ranges, changed: output !== text };
}

export const PROTECTED_TYPES = Object.freeze(DETECTORS.map((item) => item.type).concat("table", "structured_json"));
