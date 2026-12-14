// 03 的可复算排序初值：score = .70×Q + .15×I + .15×D。
// 只读取时间字段，不写 lastAccessedAt/lastConfirmedAt，也不改变原对象。

export const DAY_MS = 24 * 60 * 60 * 1000;

const TEMPORARY_KINDS = new Set([
  "temporary",
  "current",
  "state",
  "emotion",
  "mood",
  "situation",
  "relationship",
]);
const STABLE_KINDS = new Set([
  "stable",
  "preference",
  "fact",
  "personal",
  "profile",
  "identity",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function toTimestampMs(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    // 平台历史常以秒返回；当前内部字段均为毫秒。仅对明显的秒级数值换算。
    return value > 0 && value < 1e11 ? value * 1000 : value;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : null;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function classifyHalfLife(item = {}) {
  const raw = String(
    item.temporalClass ??
      item.halfLifeClass ??
      item.stability ??
      item.category ??
      item.type ??
      "",
  ).toLowerCase();
  if (TEMPORARY_KINDS.has(raw)) return "temporary";
  if (STABLE_KINDS.has(raw)) return "stable";
  return "event";
}

export function importanceTerm(importance) {
  const numeric = Number(importance);
  if (!Number.isFinite(numeric)) return 0;
  return clamp((numeric - 1) / 9, 0, 1);
}

function timeField(item, name) {
  return item?.[name] ?? (isRecord(item?.time) ? item.time[name] : undefined);
}

/**
 * D = 2^(−ageDays/H)。age 优先取最后一次有效外部确认，其次获知/创建时间；
 * 未来时钟误差下限为 0。读取本身不会更新这些字段。
 */
export function computeDecay(item, { nowMs, halfLifeDays }) {
  const kind = classifyHalfLife(item);
  const configured = halfLifeDays?.[kind];
  const halfLife = Number.isFinite(configured) && configured > 0 ? configured : 45;
  const confirmed = toTimestampMs(timeField(item, "lastConfirmedAt"));
  const learned = toTimestampMs(
    timeField(item, "learnedAt") ??
      timeField(item, "createdAt") ??
      timeField(item, "updatedAt"),
  );
  const occurred = toTimestampMs(timeField(item, "occurredAt"));
  let basis = "unknown";
  let reference = nowMs;
  if (confirmed !== null) {
    basis = "confirmed";
    reference = confirmed;
  } else if (learned !== null) {
    basis = "learned";
    reference = learned;
  } else if (occurred !== null) {
    basis = "occurred";
    reference = occurred;
  }
  const ageMs = Math.max(0, nowMs - reference);
  const ageDays = ageMs / DAY_MS;
  return {
    decay: 2 ** (-ageDays / halfLife),
    ageDays,
    halfLifeDays: halfLife,
    halfLifeClass: kind,
    basis,
    referenceAtMs: reference,
  };
}

/**
 * 给候选添加 I、D、score 与并列时的最近确认时间。候选只读，返回新对象。
 */
export function decorateCandidateScore(candidate, { nowMs, halfLifeDays }) {
  const decayInfo = computeDecay(candidate, { nowMs, halfLifeDays });
  const i = importanceTerm(candidate.importance);
  const score = 0.7 * candidate.q + 0.15 * i + 0.15 * decayInfo.decay;
  return {
    ...candidate,
    importanceTerm: i,
    decay: decayInfo.decay,
    ageDays: decayInfo.ageDays,
    halfLifeDays: decayInfo.halfLifeDays,
    halfLifeClass: decayInfo.halfLifeClass,
    decayBasis: decayInfo.basis,
    recencyAtMs: decayInfo.referenceAtMs,
    score,
  };
}

export function compareRecallCandidates(left, right) {
  const leftExact = left.exactReference === true ? 1 : 0;
  const rightExact = right.exactReference === true ? 1 : 0;
  if (leftExact !== rightExact) return rightExact - leftExact;
  if (left.score !== right.score) return right.score - left.score;
  const leftDirect = left.direct === true ? 1 : 0;
  const rightDirect = right.direct === true ? 1 : 0;
  if (leftDirect !== rightDirect) return rightDirect - leftDirect;
  const leftRecent = left.recencyAtMs ?? -Infinity;
  const rightRecent = right.recencyAtMs ?? -Infinity;
  if (leftRecent !== rightRecent) return rightRecent - leftRecent;
  const leftId = String(left.id ?? "");
  const rightId = String(right.id ?? "");
  if (leftId !== rightId) return leftId < rightId ? -1 : 1;
  return (left.order ?? 0) - (right.order ?? 0);
}

export function rankRecallCandidates(candidates) {
  if (!Array.isArray(candidates)) return [];
  return candidates.slice().sort(compareRecallCandidates);
}
