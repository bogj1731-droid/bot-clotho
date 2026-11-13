/**
 * 普通闲聊的本地轻微错字（阶段 5 A3）。
 *
 * 只复制句末一个语气助词，制造一处可逆的小错字；不调用模型、不改写正文
 * 语义、不碰保护格式。任何不确定的情况都返回 null，由调用方保持原文。
 *
 * 计划里只记录“插入位置 + 字符”，不保存完整正确原文；真正的可见正文仍是
 * 带错字的文本，唯一正文权威不变。
 */
import { detectProtectedRanges } from "../chat/format-text.js";

export const TYPO_MAX_PROBABILITY = 0.1;
export const TYPO_PARTICLES = Object.freeze([
  "吧",
  "呢",
  "啊",
  "呀",
  "嘛",
  "哦",
  "啦",
]);

// 只允许纯中文短句与中文标点；ASCII、数字、换行一律跳过。
const SAFE_VISIBLE = /^[\u4E00-\u9FFF，。！？、；：…—～“”‘’（）《》「」『』【】\s]+$/u;
const CJK = /[\u4E00-\u9FFF]/u;
const CLAUSE_END = /[，。！？、；：…～\s]/u;
// 支持、危险、控制、时间、金额、地址、否定等语境不制造错字。
const SENSITIVE =
  /(?:点|點|分|秒|年|月|日|号|號|周|週|天|楼|樓|街|路|市|省|县|縣|镇|鎮|村|室|栋|棟|元|块|塊|钱|錢|百|千|万|萬|亿|億|不|没|沒|无|無|别|別|莫|未|否|非|死|杀|殺|血|痛|疼|病|药|藥|医|醫|救|危|伤|傷|哭|难|難|抑|郁|鬱|电|電|话|話|密|码|碼|控|制|命|令|权|權|黑|代码|代碼|程序|脚本|腳本|系统|系統)/u;

const MIN_LENGTH = 4;
const MAX_LENGTH = 60;

function candidatePositions(text) {
  const ranges = detectProtectedRanges(text);
  const inProtected = (index) =>
    ranges.some((range) => index >= range.start && index < range.end);
  const positions = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (!TYPO_PARTICLES.includes(char)) continue;
    if (inProtected(index)) continue;
    const previous = text[index - 1];
    const next = text[index + 1] ?? "";
    if (!previous || !CJK.test(previous)) continue;
    if (TYPO_PARTICLES.includes(previous)) continue;
    if (next && !CLAUSE_END.test(next)) continue;
    positions.push(index);
  }
  return positions;
}

/**
 * 在普通短句的句末语气词后复制一个相同字符。
 *
 * @param {string} text 已按保护格式处理后的可见文本
 * @param {{random?: () => number}} [options]
 * @returns {{text: string, correction: {position: number, char: string}} | null}
 */
export function applyTypo(text, { random = Math.random } = {}) {
  if (typeof text !== "string" || typeof random !== "function") return null;
  const chars = Array.from(text);
  if (chars.length < MIN_LENGTH || chars.length > MAX_LENGTH) return null;
  if (!SAFE_VISIBLE.test(text)) return null;
  if (SENSITIVE.test(text)) return null;
  const positions = candidatePositions(text);
  if (positions.length === 0) return null;
  const pick = Math.min(
    positions.length - 1,
    Math.max(0, Math.floor(random() * positions.length)),
  );
  const index = positions[pick];
  const position = index + 1;
  return {
    text: `${text.slice(0, position)}${text[index]}${text.slice(position)}`,
    correction: { position, char: text[index] },
  };
}

/**
 * 从可见错字文本还原正确文本；只删除计划记录的那一个字符。
 * 位置或字符不匹配时返回 null，绝不猜测。
 *
 * @param {string} visible
 * @param {{position?: number, char?: string}} correction
 * @returns {string | null}
 */
export function revertTypo(visible, correction) {
  if (typeof visible !== "string") return null;
  const position = correction?.position;
  const char = correction?.char;
  if (!Number.isInteger(position) || position < 1 || position > visible.length) {
    return null;
  }
  if (typeof char !== "string" || char.length === 0) return null;
  if (visible[position - 1] !== char || visible[position] !== char) return null;
  return `${visible.slice(0, position)}${visible.slice(position + 1)}`;
}
