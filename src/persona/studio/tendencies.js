// 行为倾向到机会权重的纯计算。框架能力门默认关闭；只有调用方显式传
// gates[key] === true 时权重才非零。未知（unspecified/缺失）保持未知且权重为 0，
// 不猜测默认档位，也不触发任何外部行为。
import { V2_BEHAVIOR_FIELDS } from "./package-format.js";

export const BEHAVIOR_BASE_VALUES = Object.freeze({
  low: 0.25,
  medium: 0.5,
  high: 0.75,
});

const BEHAVIOR_KEY_SET = new Set(V2_BEHAVIOR_FIELDS);

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round4(value) {
  return Math.round(value * 10_000) / 10_000;
}

export function behaviorBase(value) {
  return Object.hasOwn(BEHAVIOR_BASE_VALUES, value)
    ? BEHAVIOR_BASE_VALUES[value]
    : null;
}

/**
 * 计算每个行为维度的生效倾向。managerOverrides 是已校验的
 * `behavior.<key>` -> 档位 映射（只覆盖倾向，不改包正文）。
 * 返回字段：source(package|manager|unspecified)、value、base、weight、gateOpen。
 */
export function computeBehaviorTendencies(
  behavior,
  { managerOverrides = {}, gates = {} } = {},
) {
  const raw = behavior && typeof behavior === "object" ? behavior : {};
  const overrides =
    managerOverrides && typeof managerOverrides === "object"
      ? managerOverrides
      : {};
  const gateMap = gates && typeof gates === "object" ? gates : {};
  const result = {};
  for (const key of V2_BEHAVIOR_FIELDS) {
    const overrideKey = `behavior.${key}`;
    let value = Object.hasOwn(overrides, overrideKey)
      ? overrides[overrideKey]
      : raw[key];
    let source = "package";
    if (Object.hasOwn(overrides, overrideKey)) {
      source = "manager";
    }
    if (!Object.hasOwn(BEHAVIOR_BASE_VALUES, value)) {
      value = "unspecified";
      if (source !== "manager") source = "unspecified";
    }
    const base = behaviorBase(value);
    const gateOpen = gateMap[key] === true && BEHAVIOR_KEY_SET.has(key);
    const weight = gateOpen && base !== null ? round4(clamp01(base)) : 0;
    result[key] = {
      source,
      value,
      base,
      weight,
      gateOpen,
    };
  }
  return result;
}
