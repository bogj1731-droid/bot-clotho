// 03 的授权关系展开。调用方只传入已经按当前 access 过滤后的对象与边；
// 本模块不自行猜测可见性，也不写任何关系/好感/权限状态。正反向共用同一
// 份授权边集合，边的方向、谓词和角色保持原样；已访对象+版本去环。

import { mergeSourceVersions } from "./handoff.js";

export const RECALL_PREDICATES = Object.freeze([
  "mentions",
  "plans_to_join",
  "participated",
  "subject_of",
  "follows_up",
]);

const PREDICATE_SET = new Set(RECALL_PREDICATES);

export const DEFAULT_EDGE_WEIGHTS = Object.freeze({
  mentions: 0.75,
  plans_to_join: 0.9,
  participated: 0.9,
  subject_of: 0.75,
  follows_up: 0.9,
});

const DEFAULT_ROLES = Object.freeze({
  mentions: Object.freeze({ from: "提及者", to: "被提及对象" }),
  plans_to_join: Object.freeze({ from: "答应参加", to: "约定的活动" }),
  participated: Object.freeze({ from: "参与者", to: "已发生的活动" }),
  subject_of: Object.freeze({ from: "主题或地点", to: "相关活动" }),
  follows_up: Object.freeze({ from: "后续事项", to: "原事项" }),
});

const PREDICATE_LABELS = Object.freeze({
  mentions: "提及",
  plans_to_join: "明确答应参加",
  participated: "实际参与",
  subject_of: "主题或地点联系",
  follows_up: "后续引用",
});

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeSupportSet(value) {
  const raw = Array.isArray(value) ? value : [value];
  const result = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      result.push(item.trim());
    } else if (isRecord(item) && typeof item.id === "string" && item.id.trim()) {
      result.push(item.id.trim());
    }
  }
  return [...new Set(result)];
}

function nodeKey(id, rev) {
  return `${String(id)}@${String(rev)}`;
}

function resolveWeight(edge) {
  if (edge.weight === undefined) return DEFAULT_EDGE_WEIGHTS[edge.predicate] ?? null;
  if (
    typeof edge.weight !== "number" ||
    !Number.isFinite(edge.weight) ||
    edge.weight < 0 ||
    edge.weight > 1
  ) {
    return null;
  }
  return edge.weight;
}

function resolveRole(edge, neighborId) {
  const side = edge.fromId === neighborId ? "from" : "to";
  const roles = isRecord(edge.roles) ? edge.roles : null;
  if (roles && typeof roles[side] === "string" && roles[side].trim()) {
    return roles[side].trim();
  }
  if (typeof edge.role === "string" && edge.role.trim()) return edge.role.trim();
  return DEFAULT_ROLES[edge.predicate]?.[side] ?? "关联";
}

function resolveExplain(edge, role) {
  for (const value of [edge.explain, edge.reason]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return `${role}（${PREDICATE_LABELS[edge.predicate] ?? "关联"}）`;
}

function buildIncidence(nodes, edges) {
  const incidence = new Map();
  const seenEdgeIds = new Set();
  for (const edge of edges) {
    if (!isRecord(edge)) continue;
    if (typeof edge.id !== "string" || !edge.id.trim()) continue;
    if (seenEdgeIds.has(edge.id)) continue;
    if (!PREDICATE_SET.has(edge.predicate)) continue;
    if (
      typeof edge.fromId !== "string" ||
      typeof edge.toId !== "string" ||
      !edge.fromId ||
      !edge.toId ||
      edge.fromId === edge.toId
    ) {
      continue;
    }
    const fromNode = nodes.get(edge.fromId);
    const toNode = nodes.get(edge.toId);
    if (!fromNode || !toNode) continue;
    if (
      edge.fromRev !== undefined &&
      String(edge.fromRev) !== String(fromNode.rev)
    ) {
      continue;
    }
    if (edge.toRev !== undefined && String(edge.toRev) !== String(toNode.rev)) {
      continue;
    }
    const weight = resolveWeight(edge);
    if (weight === null) continue;
    const supportSet = normalizeSupportSet(edge.supportSet);
    // 完整证据组缺失的边不能用于扩展。
    if (!supportSet.length) continue;
    seenEdgeIds.add(edge.id);
    const normalized = { ...edge, weight, supportSet };
    const fromList = incidence.get(edge.fromId) ?? [];
    fromList.push({ edge: normalized, forward: true });
    incidence.set(edge.fromId, fromList);
    const toList = incidence.get(edge.toId) ?? [];
    toList.push({ edge: normalized, forward: false });
    incidence.set(edge.toId, toList);
  }
  return incidence;
}

function dedupeLayer(candidates) {
  const best = new Map();
  for (const candidate of candidates) {
    const key = candidate.nodeKey;
    const existing = best.get(key);
    if (!existing || candidate.q > existing.q) best.set(key, candidate);
  }
  return [...best.values()];
}

/**
 * @param {{
 *   seeds: Array<{id:string, rev:number, q:number, order?:number}>,
 *   nodes: Map<string, {id:string, rev:number, object:object}>,
 *   edges: object[],
 *   minEdgeScore: number,
 *   extraItems: number,
 *   maxExpansions: number,
 *   predicateFilter?: string[]|null,
 *   preferredPredicates?: string[]
 * }} input
 * @returns {{expansions: object[], visitedEdgeIds: string[]}}
 */
export function expandAssociations({
  seeds = [],
  nodes = new Map(),
  edges = [],
  minEdgeScore = 0.55,
  extraItems = 2,
  maxExpansions = 1,
  predicateFilter = null,
  preferredPredicates = [],
} = {}) {
  if (
    !(extraItems > 0) ||
    !(maxExpansions > 0) ||
    !Array.isArray(edges) ||
    !edges.length ||
    !(nodes instanceof Map) ||
    !nodes.size
  ) {
    return { expansions: [], visitedEdgeIds: [] };
  }
  const incidence = buildIncidence(nodes, edges);
  if (!incidence.size) return { expansions: [], visitedEdgeIds: [] };

  const allowedPredicates = Array.isArray(predicateFilter)
    ? new Set(predicateFilter)
    : null;
  const preferredOrder = Array.isArray(preferredPredicates)
    ? new Map(preferredPredicates.map((predicate, index) => [predicate, index]))
    : new Map();

  const orderedIncidence = new Map();
  for (const [id, list] of incidence) {
    const sorted = list.slice().sort((left, right) => {
      const leftRank = preferredOrder.get(left.edge.predicate) ?? Number.MAX_SAFE_INTEGER;
      const rightRank =
        preferredOrder.get(right.edge.predicate) ?? Number.MAX_SAFE_INTEGER;
      if (leftRank !== rightRank) return leftRank - rightRank;
      return 0;
    });
    orderedIncidence.set(id, sorted);
  }

  const directKeys = new Set();
  const seedsById = new Map();
  for (const seed of seeds) {
    if (!seed || typeof seed.id !== "string") continue;
    const node = nodes.get(seed.id);
    if (!node || typeof seed.q !== "number" || !Number.isFinite(seed.q)) continue;
    const key = nodeKey(seed.id, seed.rev);
    directKeys.add(key);
    const existing = seedsById.get(seed.id);
    if (!existing || seed.q > existing.q) seedsById.set(seed.id, seed);
  }

  const best = new Map();
  const visitedEdgeIds = new Set();
  let frontier = [...seedsById.values()].map((seed) => ({
    id: seed.id,
    rev: seed.rev,
    q: seed.q,
    depth: 0,
    path: [],
    nodeKeys: [nodeKey(seed.id, seed.rev)],
  }));

  for (let depth = 1; depth <= maxExpansions; depth += 1) {
    const newlyBest = [];
    for (const parent of frontier) {
      const incident = orderedIncidence.get(parent.id) ?? [];
      for (const { edge, forward } of incident) {
        if (allowedPredicates && !allowedPredicates.has(edge.predicate)) continue;
        const neighborId = forward ? edge.toId : edge.fromId;
        const node = nodes.get(neighborId);
        if (!node) continue;
        const neighborKey = nodeKey(node.id, node.rev);
        if (directKeys.has(neighborKey)) continue;
        if (parent.nodeKeys.includes(neighborKey)) continue;
        const q = parent.q * edge.weight;
        if (q < minEdgeScore) continue;
        const existingBest = best.get(neighborKey);
        if (existingBest && existingBest.q >= q) continue;
        const role = resolveRole(edge, neighborId);
        const step = Object.freeze({
          edgeId: edge.id,
          edgeRev: edge.rev ?? 0,
          predicate: edge.predicate,
          fromId: edge.fromId,
          toId: edge.toId,
          direction: forward ? "forward" : "reverse",
          weight: edge.weight,
          supportSet: Object.freeze([...edge.supportSet]),
          sourceSnapshot: edge.sourceSnapshot ?? null,
        });
        const path = [...parent.path, step];
        const pathSupport = new Set(path.flatMap((part) => part.supportSet));
        const nodeSupport = normalizeSupportSet(node.object?.supportSet);
        const supportSet = [...new Set([...nodeSupport, ...pathSupport])];
        const depthPath = [...parent.nodeKeys, neighborKey];
        // 被关联对象的来源快照之外，还要带上每一跳所用边的来源快照，
        // 否则宿主在发送前无法复查关联依据是否已经失效。
        const mergedSources = mergeSourceVersions(
          node.object?.sourceSnapshot ?? null,
          ...path.map((part) => part.sourceSnapshot ?? null),
        );
        const candidate = {
          id: node.id,
          rev: node.rev,
          nodeKey: neighborKey,
          q,
          quality: q,
          depth,
          predicate: edge.predicate,
          role,
          explain: resolveExplain(edge, role),
          path,
          supportSet,
          sourceSnapshot: mergedSources.length ? mergedSources : null,
          nodeKeys: depthPath,
          parentId: parent.id,
        };
        best.set(neighborKey, candidate);
        visitedEdgeIds.add(edge.id);
        newlyBest.push(candidate);
      }
    }
    if (!newlyBest.length) break;
    frontier = dedupeLayer(newlyBest);
  }

  // 服务层会按 score 排序后只取 extraItems 项；这里不按发现顺序截断，
  // 否则高关联的边可能被先发现的弱边占掉名额。
  return {
    expansions: [...best.values()],
    visitedEdgeIds: [...visitedEdgeIds],
  };
}
