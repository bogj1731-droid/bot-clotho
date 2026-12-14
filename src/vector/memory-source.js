// 09-Vector：从现有 MemoryStore / ReadGate 读取可索引文本的适配器。
//
// 只读取调用方已通过授权的 access；不扩权、不接触真实 data/napcat/凭据。
// 主库没有 content_hash 列（不在 T09 写范围），因此哈希在当前修订上按 canonical
// JSON 现算，仅用于派生向量与主库修订的逐次校验，不反写主库。

import { stableDigest } from "../memory-store/keys.js";

/**
 * 默认只索引 claim 的谓词与标量值；不索引 freeform/消息正文/其他私有背景字段。
 * 需要其他类型时由调用方显式注入 extractText，不要静默扩大发送范围。
 */
export function defaultIndexableText(meta, value) {
  if (!meta || meta.kind !== "claim") return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const predicate =
    typeof value.predicate === "string" ? value.predicate.trim() : "";
  const typed = value.typedValue;
  let rendered;
  if (typeof typed === "string") rendered = typed.trim();
  else if (typeof typed === "number" && Number.isFinite(typed)) rendered = String(typed);
  else if (typeof typed === "boolean") rendered = typed ? "true" : "false";
  else return null;
  if (!predicate || !rendered) return null;
  return `${predicate}: ${rendered}`;
}

function requireMemory(memory) {
  if (
    !memory ||
    typeof memory.eligible !== "function" ||
    typeof memory.read !== "function"
  ) {
    throw new TypeError("createMemoryVectorSource 需要 MemoryStore（eligible/read）");
  }
}

export function createMemoryVectorSource({
  memory,
  extractText = defaultIndexableText,
} = {}) {
  requireMemory(memory);
  if (typeof extractText !== "function") {
    throw new TypeError("extractText 必须是函数");
  }

  return {
    /**
     * 枚举当前 access 合法且可索引的当前修订。逐条 read 复查 ReadGate；
     * 读取期间修订变化则跳过，由下一次按差集补漏。
     */
    async listIndexable(access, { limit = 1000 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new TypeError("limit 必须是正整数");
      }
      const metas = await memory.eligible(access);
      const list = Array.isArray(metas) ? metas : [];
      const out = [];
      for (const meta of list) {
        if (out.length >= limit) break;
        if (!meta || typeof meta.id !== "string") continue;
        const current = await memory.read(access, { id: meta.id });
        if (!current || current.rev !== meta.rev) continue;
        let text;
        try {
          text = extractText(current, current.value);
        } catch {
          continue;
        }
        if (typeof text !== "string" || text.trim().length === 0) continue;
        let contentHash;
        try {
          contentHash = stableDigest(current.value);
        } catch {
          continue;
        }
        out.push({
          objectId: current.id,
          rev: current.rev,
          contentHash,
          text,
        });
      }
      return out;
    },

    /**
     * 按 ID 取当前授权后的修订；不匹配的旧版本不会出现。
     * includeText=false 时仍按当前值计算 contentHash，但不构造可发送文本。
     */
    async readCurrent(access, { ids = [], includeText = false } = {}) {
      if (!Array.isArray(ids)) throw new TypeError("ids 必须是数组");
      const seen = new Set();
      const out = [];
      for (const id of ids) {
        if (typeof id !== "string" || !id || seen.has(id)) continue;
        seen.add(id);
        const current = await memory.read(access, { id });
        if (!current || typeof current.id !== "string") continue;
        const contentHash = stableDigest(current.value);
        const entry = {
          objectId: current.id,
          rev: current.rev,
          contentHash,
        };
        if (includeText) {
          let text = null;
          try {
            const extracted = extractText(current, current.value);
            if (typeof extracted === "string" && extracted.trim().length > 0) {
              text = extracted;
            }
          } catch {
            text = null;
          }
          entry.text = text;
        }
        out.push(entry);
      }
      return out;
    },
  };
}
