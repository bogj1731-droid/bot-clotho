// 03 的上下文交接：给宿主的版本快照 / 给模型的受限短视图。
// 模型视图不携带真实 ID、版本、路径、分数、证据组、受众或来源快照；
// 宿主保存完整结果，并在生成前/发送前用快照复查来源、版本与绑定。

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textSlice(value, maxChars) {
  const chars = Array.from(String(value ?? ""));
  return chars.length > maxChars ? chars.slice(0, maxChars).join("") : chars.join("");
}

function normalizeSourceList(input) {
  const value = Array.isArray(input) ? input : input ? [input] : [];
  const result = [];
  for (const source of value) {
    if (!isRecord(source)) continue;
    const key = source.key ?? source.sourceKey ?? source.source_key;
    const version = source.version ?? source.sourceVersion ?? source.source_version;
    if (typeof key !== "string" || !key) continue;
    result.push({
      key,
      version: Number.isSafeInteger(version) && version > 0 ? version : 0,
    });
  }
  return result;
}

export function extractSnapshotSources(snapshot) {
  if (!snapshot) return [];
  if (Array.isArray(snapshot)) return normalizeSourceList(snapshot);
  if (!isRecord(snapshot)) return [];
  if (Array.isArray(snapshot.sources)) return normalizeSourceList(snapshot.sources);
  if (Array.isArray(snapshot.keys)) {
    return snapshot.keys
      .filter((key) => typeof key === "string" && key)
      .map((key) => ({ key, version: 1 }));
  }
  return [];
}

/**
 * 合并多份 {sources:[{key,version}]}；同一来源取最小版本，和 ReadGate
 * 的保守比较一致。排序后返回稳定结果。
 */
export function mergeSourceVersions(...snapshots) {
  const used = new Map();
  for (const snapshot of snapshots) {
    for (const source of extractSnapshotSources(snapshot)) {
      if (!used.has(source.key)) used.set(source.key, source.version);
      else used.set(source.key, Math.min(used.get(source.key), source.version));
    }
  }
  return [...used.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, version]) => Object.freeze({ key, version }));
}

function snapshotItems(items) {
  if (!Array.isArray(items)) return [];
  return items.map((item) => {
    const ownSources = extractSnapshotSources(item?.sourceSnapshot).map((source) =>
      Object.freeze({ ...source }),
    );
    return Object.freeze({
      id: item?.id ?? null,
      rev: item?.rev ?? null,
      anchorId: item?.anchorId ?? null,
      kind: item?.kind ?? "memory",
      predicate: item?.predicate ?? "direct",
      supportSet: Object.freeze([...(item?.supportSet ?? [])]),
      sources: Object.freeze(ownSources),
    });
  });
}

/**
 * 生成宿主快照。gateSnapshot 来自 ReadGate.captureSnapshot（若有）；
 * items 中携带的 sourceSnapshot/证据组也会并入。快照只描述本次采用的
 * 对象、版本、证据组和来源版本，不写回数据。
 */
export function buildRecallSnapshot({
  items = [],
  gateSnapshot = null,
  access = null,
  asOf = null,
  nowMs = Date.now(),
} = {}) {
  const itemList = Array.isArray(items) ? items : [];
  const ownSnapshots = itemList
    .map((item) => item?.sourceSnapshot)
    .filter(Boolean);
  const sources = mergeSourceVersions(gateSnapshot, ...ownSnapshots);
  const supportSets = new Set();
  for (const item of itemList) {
    for (const id of item?.supportSet ?? []) supportSets.add(id);
  }
  const takenAt = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : null;
  return Object.freeze({
    takenAt,
    asOf: asOf ?? null,
    access: access
      ? Object.freeze({
          purpose: access.purpose,
          routeId: access.routeId,
          identityVersion: access.identityVersion,
          permissionVersion: access.permissionVersion,
        })
      : null,
    items: Object.freeze(snapshotItems(itemList)),
    supportSets: Object.freeze(
      [...supportSets].sort((left, right) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    ),
    sources,
    keys: Object.freeze(sources.map((source) => source.key)),
  });
}

function shortRef(result, item, index) {
  if (typeof item?.ref === "string" && item.ref.trim()) return item.ref.trim();
  if (typeof result?.ref === "string" && result.ref.trim() && index === 0) {
    return result.ref.trim();
  }
  return `R${index + 1}`;
}

/**
 * 只渲染当前场景可用的简短内容、角色、时态、本轮短编号；有关联解释时
 * 给出一句来自授权边的原因。禁止把快照、内部路径、分数、ID 或证据组
 * 写进工具回包。
 */
export function toModelRecallView(result, { maxChars = 500 } = {}) {
  if (!isRecord(result)) {
    return Object.freeze({ found: false, source: "none", partial: false, results: [] });
  }
  const rawResults = Array.isArray(result.results) ? result.results : [];
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 500;
  const results = rawResults.map((item, index) => {
    const view = {
      ref: shortRef(result, item, index),
      text: textSlice(item?.text ?? "", limit),
      role: String(item?.role ?? item?.speaker ?? "关联"),
      tense: String(item?.tense ?? "current"),
    };
    const explanation = item?.explain ?? item?.why;
    if (typeof explanation === "string" && explanation.trim()) {
      view.why = textSlice(explanation.trim(), 200);
    }
    return Object.freeze(view);
  });
  const view = {
    found: result.found === true && results.length > 0,
    source: String(result.source ?? "none"),
    partial: result.partial === true,
    results: Object.freeze(results),
  };
  if (typeof result.hint === "string" && result.hint.trim()) {
    view.hint = textSlice(result.hint.trim(), 300);
  }
  return Object.freeze(view);
}

export function withModelRecallView(result) {
  const view = toModelRecallView(result);
  Object.defineProperty(result, "__recallView", {
    value: view,
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return result;
}
