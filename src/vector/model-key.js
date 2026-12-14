// 向量模型命名空间：提供方、模型、修订、维度与归一化方式共同决定 namespace。
// 任何一项变化都必须产生新的 key，禁止把不同空间的向量混在一起比较。

const MAX_FIELD_CHARS = 160;
const MAX_DIMENSION = 65536;

function requireField(value, field) {
  if (typeof value !== "string") {
    throw new TypeError(`${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (!trimmed) throw new TypeError(`${field} 不能为空字符串`);
  if (trimmed.length > MAX_FIELD_CHARS) {
    throw new TypeError(`${field} 过长`);
  }
  return trimmed;
}

function requireDimension(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_DIMENSION) {
    throw new TypeError(`dimension 必须是 1..${MAX_DIMENSION} 的整数`);
  }
  return value;
}

/**
 * 生成稳定的 modelKey 字符串。采用 URI 编码，避免字段内部的 `|`/`%` 造成歧义。
 */
export function buildModelKey({
  provider,
  model,
  revision,
  dimension,
  normalization = "l2",
} = {}) {
  const parts = [
    "v1",
    encodeURIComponent(requireField(provider, "provider")),
    encodeURIComponent(requireField(model, "model")),
    encodeURIComponent(requireField(revision, "revision")),
    String(requireDimension(dimension)),
    encodeURIComponent(requireField(normalization, "normalization")),
  ];
  const key = parts.join("|");
  if (key.length > 1024) throw new TypeError("modelKey 过长");
  return key;
}

/**
 * 解析 modelKey；格式不合法或字段为空时返回 null，不抛出。
 */
export function parseModelKey(value) {
  if (typeof value !== "string") return null;
  if (!value || value.length > 1024) return null;
  const parts = value.split("|");
  if (parts.length !== 6) return null;
  if (parts[0] !== "v1") return null;
  if (!/^\d+$/.test(parts[4])) return null;
  const dimension = Number(parts[4]);
  if (!Number.isSafeInteger(dimension) || dimension < 1 || dimension > MAX_DIMENSION) {
    return null;
  }
  let provider;
  let model;
  let revision;
  let normalization;
  try {
    provider = decodeURIComponent(parts[1]);
    model = decodeURIComponent(parts[2]);
    revision = decodeURIComponent(parts[3]);
    normalization = decodeURIComponent(parts[5]);
  } catch {
    return null;
  }
  try {
    return {
      version: 1,
      provider: requireField(provider, "provider"),
      model: requireField(model, "model"),
      revision: requireField(revision, "revision"),
      dimension,
      normalization: requireField(normalization, "normalization"),
    };
  } catch {
    return null;
  }
}

export { MAX_DIMENSION };
