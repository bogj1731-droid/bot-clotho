/**
 * 04-Profiles：按需画像选择和提示渲染（纯函数，无 IO）。
 *
 * 选择顺序遵循设计：场景匹配、有效更正/本人确认优先、独立证据数量、时间；
 * 当前问题只作为加权匹配，不改变可见性。输出不含未确认/矛盾字段，不输出
 * 未校准概率；标签只用“本人确认 / 观察 / 印象 / 待确认”。
 */
export const PROFILE_KINDS = Object.freeze(["personal", "member", "group", "impression"]);
export const PROFILE_CATEGORIES = Object.freeze(["self_report", "observation", "impression"]);
export const PROFILE_BLOCK_HEADER = "场景画像（按需，仅当前可见）：";

function cleanText(value, max = 300) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function categoryLabel(category) {
  if (category === "self_report") return "本人确认";
  if (category === "impression") return "印象";
  return "观察";
}

export function basisLabel(field) {
  const base = categoryLabel(field.category);
  if (field.category === "observation") {
    const count = Number.isInteger(field.independentCount)
      ? field.independentCount
      : 0;
    return count > 1 ? `${base}，${count} 条独立证据` : base;
  }
  return base;
}

export function profileLine(field) {
  const label = cleanText(field.label || field.fieldKey || "画像", 60);
  const value = cleanText(field.value, 240);
  if (!value) return "";
  const past = field.validity === "past" ? "（过去）" : "";
  return `- ${label}${past}（${basisLabel(field)}）：${value}`;
}

function queryTerms(query) {
  const text = String(query ?? "").toLowerCase();
  const segments = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set();
  for (const segment of segments) {
    if (segment.length <= 4) terms.add(segment);
    if (/^[\u3400-\u9fff]+$/u.test(segment) && segment.length > 1) {
      for (let index = 0; index + 1 < segment.length; index += 1) {
        terms.add(segment.slice(index, index + 2));
      }
    } else if (segment.length > 4) {
      terms.add(segment.slice(0, 4));
    }
  }
  return [...terms];
}

function queryScore(field, terms) {
  if (terms.length === 0) return 0;
  const haystack = `${field.label ?? ""} ${field.fieldKey ?? ""} ${field.value ?? ""}`.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (term && haystack.includes(term)) score += 1;
  }
  return Math.min(score, 4);
}

/**
 * 给候选字段打分；score 越大越优先。
 * @param {object} field
 * @param {{scenario?: string, query?: string}} options
 */
export function scoreProfileField(field, { scenario = "", query = "" } = {}) {
  const scenarioMatch =
    scenario && field.contextKey === scenario
      ? 3
      : field.contextKey === ""
        ? 1
        : 0;
  const selfRevision =
    field.category === "self_report" || field.origin === "correction" ? 3 : 0;
  const independent = Math.min(3, Number(field.independentCount ?? 0));
  const queryMatch = queryScore(field, queryTerms(query));
  const time = Number.isFinite(field.updatedAt) ? field.updatedAt : 0;
  return {
    score: scenarioMatch * 10 + selfRevision * 5 + independent * 2 + queryMatch * 3,
    scenarioMatch,
    selfRevision,
    independent,
    queryMatch,
    time,
  };
}

/**
 * 过滤并选择要注入的画像字段。visibility/来源有效性检查由调用方先完成。
 * 返回已按预算截断的字段列表。
 */
export function selectProfileFields(
  candidates,
  { scenario = "", query = "", limit = 4, charBudget = 800 } = {},
) {
  const maxFields = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 8) : 4;
  const budget = Number.isInteger(charBudget) && charBudget > 0 ? charBudget : 800;
  const eligible = (candidates ?? []).filter((field) => {
    if (!field || field.status !== "active" || !field.value) return false;
    if (field.contextKey && field.contextKey !== scenario) return false;
    return true;
  });
  const ranked = eligible
    .map((field, index) => {
      const scored = scoreProfileField(field, { scenario, query });
      return { field, index, scored };
    })
    .sort((left, right) => {
      if (right.scored.score !== left.scored.score) {
        return right.scored.score - left.scored.score;
      }
      if (right.scored.time !== left.scored.time) {
        return right.scored.time - left.scored.time;
      }
      if (right.scored.independent !== left.scored.independent) {
        return right.scored.independent - left.scored.independent;
      }
      return left.index - right.index;
    });
  const chosen = [];
  const used = new Map();
  let chars = 0;
  for (const item of ranked) {
    if (chosen.length >= maxFields) break;
    const key = `${item.field.kind}:${item.field.subjectKey}:${item.field.contextKey}:${item.field.fieldKey}`;
    if (used.has(key)) continue;
    const line = profileLine(item.field);
    if (!line) continue;
    const cost = line.length + 1;
    if (chars + cost > budget) {
      if (chosen.length > 0) continue;
      const available = Math.max(0, budget - chars - 1);
      if (available >= 16) {
        chosen.push({ ...item.field, line: line.slice(0, available) });
        chars += available;
      }
      break;
    }
    used.set(key, true);
    chosen.push({ ...item.field, line });
    chars += cost;
  }
  return chosen;
}

/**
 * 渲染画像块；空列表返回 ""。
 * @param {object[]} fields selectProfileFields 的结果
 * @param {{header?: string}} [options]
 */
export function renderProfileBlock(fields, { header = PROFILE_BLOCK_HEADER } = {}) {
  if (!Array.isArray(fields) || fields.length === 0) return "";
  const lines = fields.map((field) => field.line || profileLine(field)).filter(Boolean);
  if (lines.length === 0) return "";
  return `${header}\n${lines.join("\n")}`;
}
