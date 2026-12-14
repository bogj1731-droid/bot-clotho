// 03 回忆服务的配置归一。配置只在“新的一轮”读取；这里不缓存、不回写，
// 也不修改正文、来源或时间戳。字段非法时关闭联想（保留授权直查），不把
// 坏配置变成更宽的回忆范围。

export const DEFAULT_ASSOCIATION = Object.freeze({
  enabled: false,
  extraItems: 2,
  minEdgeScore: 0.55,
  halfLifeDays: Object.freeze({
    temporary: 7,
    event: 45,
    stable: 180,
  }),
});

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function integerInRange(value, min, max, fallback) {
  return Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback;
}

function numberInRange(value, min, max, fallback) {
  return typeof value === "number" &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
    ? value
    : fallback;
}

function readHalfLifeDays(input) {
  if (input === undefined) {
    return { value: { ...DEFAULT_ASSOCIATION.halfLifeDays }, valid: true };
  }
  if (!isRecord(input)) {
    return { value: { ...DEFAULT_ASSOCIATION.halfLifeDays }, valid: false };
  }
  const temporaryInput = input.temporary ?? input.current;
  const stableInput = input.stable ?? input.preference;
  const fields = [
    ["temporary", temporaryInput],
    ["event", input.event],
    ["stable", stableInput],
  ];
  const value = {};
  let valid = true;
  for (const [name, field] of fields) {
    if (field === undefined) {
      value[name] = DEFAULT_ASSOCIATION.halfLifeDays[name];
      continue;
    }
    if (!Number.isInteger(field) || field < 1 || field > 3650) {
      valid = false;
      value[name] = DEFAULT_ASSOCIATION.halfLifeDays[name];
    } else {
      value[name] = field;
    }
  }
  return { value, valid };
}

/**
 * 从现有配置对象读取回忆相关设置。memory.association 未配置时沿用升级
 * 默认值（关闭联想）；显式配置后按上限校验。任何非法字段都会关闭联想，
 * 但保留 memory.enabled / maxInjected / maxPerKey 的授权直查行为。
 */
export function resolveRecallConfig(config = {}) {
  const memory = isRecord(config?.memory) ? config.memory : {};
  const memoryEnabled = memory.enabled !== false;
  const maxInjected = integerInRange(memory.maxInjected, 0, 50, 10);
  const maxPerKey = integerInRange(memory.maxPerKey, 1, 500, 50);
  const raw = memory.association;
  let valid = true;
  let association;

  if (raw === undefined) {
    association = {
      ...DEFAULT_ASSOCIATION,
      halfLifeDays: { ...DEFAULT_ASSOCIATION.halfLifeDays },
    };
  } else if (!isRecord(raw)) {
    valid = false;
    association = {
      ...DEFAULT_ASSOCIATION,
      halfLifeDays: { ...DEFAULT_ASSOCIATION.halfLifeDays },
    };
  } else {
    const enabledInput = raw.enabled;
    const enabledValid =
      enabledInput === undefined || typeof enabledInput === "boolean";
    const extraItems = integerInRange(
      raw.extraItems,
      0,
      4,
      DEFAULT_ASSOCIATION.extraItems,
    );
    const minEdgeScore = numberInRange(
      raw.minEdgeScore,
      0,
      1,
      DEFAULT_ASSOCIATION.minEdgeScore,
    );
    const halfLife = readHalfLifeDays(raw.halfLifeDays);
    valid =
      enabledValid &&
      (raw.extraItems === undefined ||
        extraItems === raw.extraItems) &&
      (raw.minEdgeScore === undefined ||
        minEdgeScore === raw.minEdgeScore) &&
      halfLife.valid;
    association = {
      enabled: valid && enabledInput === true,
      extraItems,
      minEdgeScore,
      halfLifeDays: halfLife.value,
    };
  }

  return Object.freeze({
    memoryEnabled,
    maxInjected,
    maxPerKey,
    association: Object.freeze({
      ...association,
      halfLifeDays: Object.freeze({ ...association.halfLifeDays }),
    }),
    associationValid: valid,
  });
}
