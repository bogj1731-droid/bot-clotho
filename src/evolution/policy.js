/**
 * 06-Evolution 纯策略：允许的维度、默认配置与单周公式。
 *
 * 这里不访问存储、不读真实账号数据，也不调用模型。所有数值结果以 1e-6
 * 精度收敛，避免 0.66 - 0.012 之类的浮点尾差污染账本与测试。
 */

export const POLICY_DEFAULTS = Object.freeze({
  enabled: false,
  speed: "slow",
  slowStep: 0.02,
  normalStep: 0.04,
  deadband: 0.10,
  minEvidence: 3,
  minDistinctDates: 2,
  stabilizeWeeks: 4,
  stabilizeMinOffset: 0.05,
  pullFactors: Object.freeze({
    interest: 0.10,
    initiative: 0.20,
    group_participation: 0.20,
  }),
});

export const SPEEDS = Object.freeze(["paused", "slow", "normal"]);
export const TRAIT_TYPES = Object.freeze(["interest", "initiative", "group_participation"]);

const TRAIT_ALIASES = Object.freeze({
  small_group_participation: "group_participation",
});
const SIMPLE_TRAITS = Object.freeze({
  initiative: "initiative",
  group_participation: "group_participation",
});
const FORBIDDEN_TRAIT_PATTERN =
  /(name|identity|value|privacy|secret|budget|tool|permission|system|prompt|boundary|core|人格|身份|姓名|名字|隐私|秘密|预算|工具|权限|系统|提示词|边界|价值观)/i;

export function round6(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("round6 value must be a finite number");
  }
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clamp01(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError("value must be a finite number");
  }
  const clamped = Math.min(1, Math.max(0, value));
  return round6(clamped);
}

export function isUnitValue(value) {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1
  );
}

/**
 * 解析并规范化维度键。
 * 已审核兴趣使用 `interest:<topicId>`；禁止姓名/身份/核心价值/隐私/预算/工具权限
 * 等维度进入自动数值演化。
 * @param {unknown} raw
 */
export function parseTraitKey(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, code: "INVALID_TRAIT_KEY", message: "traitKey 必须是非空字符串" };
  }
  const trimmed = raw.trim();
  if (FORBIDDEN_TRAIT_PATTERN.test(trimmed)) {
    return {
      ok: false,
      code: "TRAIT_NOT_AUTO",
      message: `维度 ${trimmed} 属于身份/核心价值/隐私/预算/工具权限，不进入自动数值演化`,
    };
  }
  const lower = trimmed.toLowerCase();
  const alias = TRAIT_ALIASES[lower] ?? lower;
  if (Object.hasOwn(SIMPLE_TRAITS, alias)) {
    return {
      ok: true,
      key: alias,
      type: SIMPLE_TRAITS[alias],
      requiresReview: false,
    };
  }
  if (trimmed.toLowerCase().startsWith("interest:")) {
    const topic = trimmed.slice("interest:".length);
    if (!/^[^\s:]{1,64}$/.test(topic)) {
      return {
        ok: false,
        code: "INVALID_TRAIT_KEY",
        message: "interest 维度必须形如 interest:<topicId>，topicId 为 1-64 个非空白字符",
      };
    }
    return {
      ok: true,
      key: `interest:${topic}`,
      type: "interest",
      requiresReview: true,
    };
  }
  return {
    ok: false,
    code: "UNKNOWN_TRAIT_NO_BASELINE",
    message: `未知维度 ${trimmed} 没有数值起点；v1 只支持已审核兴趣、initiative、group_participation`,
  };
}

function assertFiniteRange(value, name, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new TypeError(`${name} must be a finite number in [${min}, ${max}]`);
  }
}

/**
 * 合并并校验策略配置。抛 TypeError 表示配置非法，不静默回退。
 * @param {object} [raw]
 */
export function normalizePolicy(raw = {}) {
  if (raw === null || raw === undefined) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("evolution policy must be an object");
  }
  const policy = {
    ...POLICY_DEFAULTS,
    ...raw,
    pullFactors: {
      ...POLICY_DEFAULTS.pullFactors,
      ...(raw.pullFactors && typeof raw.pullFactors === "object" ? raw.pullFactors : {}),
    },
  };
  if (typeof policy.enabled !== "boolean") {
    throw new TypeError("policy.enabled must be a boolean");
  }
  if (!SPEEDS.includes(policy.speed)) {
    throw new TypeError("policy.speed must be paused, slow or normal");
  }
  assertFiniteRange(policy.slowStep, "policy.slowStep", 0, 1);
  assertFiniteRange(policy.normalStep, "policy.normalStep", 0, 1);
  assertFiniteRange(policy.deadband, "policy.deadband", 0, 1);
  assertFiniteRange(policy.stabilizeMinOffset, "policy.stabilizeMinOffset", 0, 1);
  if (!Number.isSafeInteger(policy.minEvidence) || policy.minEvidence < 1) {
    throw new TypeError("policy.minEvidence must be a positive integer");
  }
  if (!Number.isSafeInteger(policy.minDistinctDates) || policy.minDistinctDates < 1) {
    throw new TypeError("policy.minDistinctDates must be a positive integer");
  }
  if (!Number.isSafeInteger(policy.stabilizeWeeks) || policy.stabilizeWeeks < 2) {
    throw new TypeError("policy.stabilizeWeeks must be an integer >= 2");
  }
  for (const type of TRAIT_TYPES) {
    assertFiniteRange(policy.pullFactors[type], `policy.pullFactors.${type}`, 0, 1);
  }
  if (typeof policy.timezone !== "undefined") {
    throw new TypeError("timezone must be provided as service option, not inside policy");
  }
  return Object.freeze({
    ...policy,
    pullFactors: Object.freeze({ ...policy.pullFactors }),
  });
}

export function stepForSpeed(policy, speed) {
  if (speed === "slow") return policy.slowStep;
  if (speed === "normal") return policy.normalStep;
  return 0;
}

/**
 * 单周证据方向性增量。
 * 至少 minEvidence 条已通过证据且覆盖至少 minDistinctDates 个本地日期，
 * 才产生 d = step * (p - n) / (p + n)；否则 d = 0。
 */
export function computeWeekDelta({
  p,
  n,
  distinctDateCount,
  speed,
  policy,
}) {
  if (!Number.isSafeInteger(p) || p < 0) throw new TypeError("p must be a non-negative integer");
  if (!Number.isSafeInteger(n) || n < 0) throw new TypeError("n must be a non-negative integer");
  if (!Number.isSafeInteger(distinctDateCount) || distinctDateCount < 0) {
    throw new TypeError("distinctDateCount must be a non-negative integer");
  }
  const total = p + n;
  const qualifying =
    total >= policy.minEvidence && distinctDateCount >= policy.minDistinctDates;
  const step = round6(stepForSpeed(policy, speed));
  const direction = Math.sign(p - n);
  const d = qualifying && total > 0 ? round6(step * ((p - n) / total)) : 0;
  return {
    p,
    n,
    total,
    distinctDates: distinctDateCount,
    qualifying,
    direction,
    step,
    d,
  };
}

/**
 * 给定当前值 x、稳定基准 b、本周 d 与方向，得到证据后值 y 与回拉后的 next。
 * 只有“方向非零且 y 相对 stable 的偏移与证据方向一致”才算同向持续支持；
 * 否则在偏离 deadband 之外按 k 线性回拉。
 */
export function computeWindowResult({
  x,
  stable,
  d,
  direction,
  qualifying = true,
  pullFactor,
  deadband,
}) {
  const y = clamp01(round6(x + d));
  const diff = round6(y - stable);
  // 未达到证据门槛的周不算“同向持续支持”：即使有零散同向样本，
  // 也应按 deadband 之外向稳定基准回拉，避免少量噪声阻止回归。
  const support =
    qualifying === true &&
    direction !== 0 &&
    diff !== 0 &&
    Math.sign(diff) === direction;
  const excess = Math.max(0, Math.abs(diff) - deadband);
  const pull = support || excess === 0
    ? 0
    : round6(Math.sign(diff) * pullFactor * excess);
  const next = clamp01(round6(y - pull));
  return {
    y,
    pull,
    next,
    sameDirectionSupport: support,
  };
}

export function meanRounded(values) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new TypeError("values must be a non-empty array");
  }
  let sum = 0;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError("values must be finite numbers");
    }
    sum += value;
  }
  return round6(sum / values.length);
}

/**
 * 仅凭“实际发出的那句话”并不能证明现实里做过某事。
 * 该检查用于拦截 sent_message 证据中明确宣称线下/现实行动的自述。
 */
const UNVERIFIED_REAL_WORLD_CLAIM =
  /(?:我|本人)[^。！？\n]{0,8}(?:去过|去了|到过|参加过|见过面|见过他|见过她|线下见过|当面见过|现实(?:中|里)?(?:去|做过|见过|参加)|亲自(?:去|做|见|参加))|(?:线下|当面|现实(?:中|里))[^。！？\n]{0,8}(?:见面|见过|一起|做过|去过|参加)/;

export function containsUnverifiedRealWorldClaim(text) {
  return typeof text === "string" && UNVERIFIED_REAL_WORLD_CLAIM.test(text);
}
