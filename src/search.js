const MAX_SEARCH_TERMS = 40;

export function normalizeSearchText(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLocaleLowerCase("zh-CN")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

export function searchTerms(query) {
  const normalized = normalizeSearchText(query);
  if (!normalized) return [];
  const terms = new Set();
  const add = (value) => {
    const term = normalizeSearchText(value);
    if (!term) return;
    if (!/[\u3400-\u9fff]/u.test(term) && Array.from(term).length < 2) return;
    terms.add(term);
  };

  add(normalized);
  for (const token of normalized.split(" ")) {
    add(token);
    if (!/[\u3400-\u9fff]/u.test(token) || Array.from(token).length < 2) continue;
    const chars = Array.from(token);
    for (let index = 0; index < chars.length - 1; index += 1) {
      add(chars[index] + chars[index + 1]);
    }
  }
  return [...terms].slice(0, MAX_SEARCH_TERMS);
}

export function searchScore(text, terms) {
  const normalized = normalizeSearchText(text);
  if (!normalized) return 0;
  let score = 0;
  for (const term of terms) {
    if (!normalized.includes(term)) continue;
    score += Math.min(8, Math.max(1, Array.from(term).length));
  }
  return score;
}

// 回忆服务共用的泛称过滤。泛称不能独立构成“上次/我说过”这类种子；
// 具体词仍先用 searchTerms 分词并匹配。列表按“较长短语优先”排列，
// 避免“我们/他们说”只被拆成单字后误伤其他词。
const RECALL_GENERIC_WORDS = Object.freeze([
  "什么时候",
  "那件事",
  "这件事",
  "我那次",
  "那会儿",
  "那时候",
  "怎么样",
  "为什么",
  "那次",
  "这次",
  "上次",
  "以前",
  "之前",
  "当时",
  "现在",
  "目前",
  "后来",
  "群里",
  "群聊",
  "那个",
  "这个",
  "那件",
  "这件",
  "什么",
  "怎么",
  "怎样",
  "说过",
  "说的",
  "提到",
  "聊过",
  "记得",
  "知道",
  "发生",
  "我们",
  "你们",
  "他们",
  "她们",
  "咱们",
  "大家",
  "那里",
  "这里",
  "哪些",
  "哪里",
  "哪儿",
  "为何",
  "其他",
  "别的",
  "我",
  "你",
  "他",
  "她",
  "它",
  "谁",
  "的",
  "了",
  "过",
  "是",
  "在",
  "吗",
  "呢",
  "啊",
]);

function stripGenericRecallWords(normalized) {
  if (!normalized) return "";
  let value = ` ${normalized} `;
  for (const word of RECALL_GENERIC_WORDS) {
    if (!value.includes(word)) continue;
    value = value.split(word).join(" ");
  }
  return value.replace(/\s+/gu, " ").trim();
}

/**
 * 识别明确原文引用或约定/对象 ID：引号内容，或 `#id` / `id:xx` /
 * `ref:xx` / `anchor:xx`。返回 null 表示普通关键词查询。
 */
export function parseSearchReference(query) {
  const raw = String(query ?? "").trim();
  if (!raw) return null;
  const idMatch = raw.match(
    /^(?:#|(?:id|ref|anchor)\s*[:：]\s*)([\p{L}\p{N}_.:@/-]+)$/iu,
  );
  if (idMatch) {
    return Object.freeze({
      kind: "id",
      value: idMatch[1],
      normalized: normalizeSearchText(idMatch[1]),
      raw,
    });
  }
  const pairs = [
    ["“", "”"],
    ["‘", "’"],
    ["「", "」"],
    ["『", "』"],
    ['"', '"'],
    ["'", "'"],
  ];
  for (const [open, close] of pairs) {
    const start = raw.indexOf(open);
    if (start === -1) continue;
    const end = raw.indexOf(close, start + open.length);
    if (end === -1) continue;
    const value = raw.slice(start + open.length, end).trim();
    if (!value) continue;
    return Object.freeze({
      kind: "quote",
      value,
      normalized: normalizeSearchText(value),
      raw,
    });
  }
  return null;
}

/**
 * 回忆直接匹配的初始相关度：精确引用 1.00、完整名称/短语 0.90、
 * 至少一个有效实词 0.75；只命中泛称时不生成种子。
 */
export function searchMatchQuality(
  text,
  query,
  { id = null, anchorId = null, reference = null } = {},
) {
  const raw = String(query ?? "");
  const normalizedQuery = normalizeSearchText(raw);
  if (!normalizedQuery) return null;
  const normalizedText = normalizeSearchText(text);
  if (!normalizedText) return null;
  const ref = reference ?? parseSearchReference(raw);
  const meaningful = stripGenericRecallWords(normalizedQuery);
  const effectiveTerms = searchTerms(meaningful);
  const terms = searchTerms(raw);
  const lexical = searchScore(text, terms);

  if (ref) {
    const refValue = ref.normalized || normalizeSearchText(ref.value);
    if (ref.kind === "id") {
      const ids = [id, anchorId].filter((value) => typeof value === "string");
      if (
        ids.some(
          (value) =>
            value === ref.value || normalizeSearchText(value) === refValue,
        )
      ) {
        return {
          quality: 1,
          tier: "exact_reference",
          exactReference: true,
          lexical: Math.max(lexical, 1),
          reference: ref,
        };
      }
    } else if (refValue && normalizedText.includes(refValue)) {
      return {
        quality: 1,
        tier: "exact_reference",
        exactReference: true,
        lexical: Math.max(lexical, 1),
        reference: ref,
      };
    }
  }

  if (!effectiveTerms.length) return null;
  if (normalizedQuery && normalizedText.includes(normalizedQuery)) {
    return {
      quality: 0.9,
      tier: "phrase",
      exactReference: false,
      lexical,
      reference: ref,
    };
  }
  if (effectiveTerms.some((term) => normalizedText.includes(term))) {
    return {
      quality: 0.75,
      tier: "term",
      exactReference: false,
      lexical,
      reference: ref,
    };
  }
  return null;
}

export function rankMatches(
  records,
  query,
  { limit = 10, textOf = (record) => record?.text, compare = null } = {},
) {
  const terms = searchTerms(query);
  const boundedLimit = Number.isInteger(limit) && limit > 0 ? limit : 10;
  if (!terms.length || !Array.isArray(records)) return [];

  const matches = [];
  records.forEach((record, index) => {
    const score = searchScore(textOf(record), terms);
    if (score > 0) matches.push({ record, score, index });
  });

  matches.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (typeof compare === "function") {
      const order = compare(left.record, right.record);
      if (order) return order;
    }
    return right.index - left.index;
  });

  return matches.slice(0, boundedLimit).map((match) => match.record);
}
