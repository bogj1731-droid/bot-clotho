import test from "node:test";
import assert from "node:assert/strict";

import {
  RecallService,
  createRecallService,
  resolveRecallConfig,
  parseRecallIntent,
  computeDecay,
  classifyHalfLife,
  decorateCandidateScore,
  compareRecallCandidates,
  rankRecallCandidates,
  RECALL_PREDICATES,
  normalizeSupportSet,
  expandAssociations,
  extractSnapshotSources,
  mergeSourceVersions,
  buildRecallSnapshot,
  toModelRecallView,
  withModelRecallView,
} from "../src/recall/index.js";
import { searchMatchQuality, parseSearchReference } from "../src/search.js";
import { makeAccessContext, canRead } from "../src/security/access.js";
import { createToolRuntime, validateToolArguments } from "../src/chat/tools.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const GROUP_ROUTE = Object.freeze({
  platform: "qq",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "group",
  conversationId: "g1",
});
const OTHER_GROUP_ROUTE = Object.freeze({
  ...GROUP_ROUTE,
  conversationId: "g2",
});
const PRIVATE_ROUTE = Object.freeze({
  ...GROUP_ROUTE,
  conversationType: "private",
  conversationId: "u2",
});

function accessFor(route) {
  return makeAccessContext({
    actor: { identityId: "person-1", refs: [] },
    route,
    purpose: "recall",
    identityVersion: 1,
    permissionVersion: 1,
  });
}

const G1 = accessFor(GROUP_ROUTE);
const G2 = accessFor(OTHER_GROUP_ROUTE);
const PV = accessFor(PRIVATE_ROUTE);

function fact(access, overrides = {}) {
  return {
    id: "mem_default",
    rev: 1,
    kind: "claim",
    status: "confirmed",
    source: { status: "active", kind: "platform" },
    audience: { kind: "group", routeId: access.routeId },
    text: "默认记忆文本",
    anchorId: "anchor_default",
    speaker: "person-1",
    factState: "occurred",
    importance: 5,
    temporalClass: "event",
    learnedAt: NOW - 30 * DAY_MS,
    lastConfirmedAt: NOW - 30 * DAY_MS,
    occurredAt: NOW - 30 * DAY_MS,
    supportSet: ["set-default"],
    sourceSnapshot: { sources: [{ key: "src-default", version: 1 }] },
    ...overrides,
  };
}

function edge(access, overrides = {}) {
  return {
    id: "edge_1",
    rev: 1,
    predicate: "plans_to_join",
    fromId: "mem_b",
    toId: "mem_a",
    weight: 0.9,
    audience: { kind: "group", routeId: access.routeId },
    source: { status: "active", kind: "platform" },
    supportSet: ["set-edge-1"],
    sourceSnapshot: { sources: [{ key: "src-edge-1", version: 7 }] },
    ...overrides,
  };
}

function serviceWith({ objects = [], edges = [], ...options } = {}) {
  return new RecallService({
    now: () => NOW,
    factsProvider: () => ({ objects, edges }),
    ...options,
  });
}

function approx(actual, expected, epsilon = 1e-9) {
  assert.ok(
    Math.abs(actual - expected) <= epsilon,
    `expected ${actual} ≈ ${expected}`,
  );
}

test("配置归一：默认关闭联想，非法配置降级且不产生未授权直读", async () => {
  const defaults = resolveRecallConfig();
  assert.equal(defaults.memoryEnabled, true);
  assert.equal(defaults.maxInjected, 10);
  assert.equal(defaults.maxPerKey, 50);
  assert.equal(defaults.associationValid, true);
  assert.deepEqual(defaults.association, {
    enabled: false,
    extraItems: 2,
    minEdgeScore: 0.55,
    halfLifeDays: { temporary: 7, event: 45, stable: 180 },
  });

  const invalid = resolveRecallConfig({
    memory: {
      maxInjected: 100,
      maxPerKey: 0,
      association: {
        enabled: true,
        extraItems: 9,
        minEdgeScore: 2,
        halfLifeDays: { temporary: 0, event: 5000, stable: 3 },
      },
    },
  });
  assert.equal(invalid.maxInjected, 10);
  assert.equal(invalid.maxPerKey, 50);
  assert.equal(invalid.associationValid, false);
  assert.equal(invalid.association.enabled, false);
  assert.equal(invalid.association.extraItems, 2);
  assert.equal(invalid.association.minEdgeScore, 0.55);
  assert.deepEqual(invalid.association.halfLifeDays, {
    temporary: 7,
    event: 45,
    stable: 3,
  });

  const objects = [
    fact(G1, {
      id: "mem_a",
      text: "周六去紫金山看日出",
      anchorId: "anchor_a",
      importance: 7,
      factState: "planned",
      supportSet: ["set-a"],
    }),
    fact(G1, {
      id: "mem_b",
      text: "阿远明确答应参加",
      anchorId: "anchor_a",
      importance: 7,
      factState: "planned",
      supportSet: ["set-b"],
    }),
  ];
  const edges = [
    edge(G1, {
      id: "edge_ba",
      fromId: "mem_b",
      toId: "mem_a",
      supportSet: ["set-edge-ba"],
    }),
  ];
  const service = serviceWith({
    objects,
    edges,
    config: {
      memory: {
        association: { enabled: true, extraItems: 9 },
      },
    },
  });
  const result = await service.recall(G1, { query: "紫金山看日出" });
  assert.equal(result.partial, true);
  assert.deepEqual(
    result.results.map((item) => item.id),
    ["mem_a"],
    "关联配置非法时必须退化为仅直查",
  );
  assert.equal(result.__recallView.results.some((item) => item.why), false);
});

test("搜索入口：泛称不命中、引用解析与精确/短语/词项质量", () => {
  assert.equal(searchMatchQuality("随便一段聊天记录", "那次群里"), null);
  assert.equal(searchMatchQuality("随便一段聊天记录", "我你谁"), null);

  const parsed = parseSearchReference("“西湖旧事”");
  assert.ok(parsed, "带引号的查询必须解析成精确引用");
  assert.equal(
    searchMatchQuality("去年在西湖旧事里提过", "“西湖旧事”").quality,
    1,
  );

  const phrase = searchMatchQuality("周六去紫金山看日出", "紫金山看日出");
  assert.equal(phrase.quality, 0.9);
  assert.equal(phrase.tier, "phrase");

  const term = searchMatchQuality("那天大家又说起紫金山", "紫金山看日出");
  assert.equal(term.quality, 0.75);
  assert.equal(term.tier, "term");

  const intent = parseRecallIntent("上次谁答应去紫金山");
  assert.equal(intent.preferHistorical, true);
  assert.deepEqual(intent.predicateFilter, ["plans_to_join"]);
  assert.ok(Array.isArray(intent.preferredPredicates));
});

test("关系图：正反方向各自取角色，同边不重复，低于阈值与环路丢弃", () => {
  const nodes = new Map([
    [
      "a",
      {
        id: "a",
        rev: 1,
        object: {
          id: "a",
          supportSet: ["sa"],
          sourceSnapshot: { sources: [{ key: "src-a", version: 1 }] },
        },
      },
    ],
    [
      "b",
      {
        id: "b",
        rev: 1,
        object: {
          id: "b",
          supportSet: ["sb"],
          sourceSnapshot: { sources: [{ key: "src-b", version: 2 }] },
        },
      },
    ],
    [
      "c",
      {
        id: "c",
        rev: 1,
        object: { id: "c", supportSet: ["sc"] },
      },
    ],
    [
      "d",
      {
        id: "d",
        rev: 1,
        object: { id: "d", supportSet: ["sd"] },
      },
    ],
  ]);
  const mainEdge = {
    id: "e1",
    rev: 3,
    predicate: "plans_to_join",
    fromId: "b",
    toId: "a",
    fromRev: 1,
    toRev: 1,
    weight: 0.9,
    supportSet: ["se1"],
    sourceSnapshot: { sources: [{ key: "src-e1", version: 4 }] },
  };

  const fromA = expandAssociations({
    seeds: [{ id: "a", rev: 1, q: 0.9 }],
    nodes,
    edges: [mainEdge],
  });
  assert.equal(fromA.expansions.length, 1);
  const b = fromA.expansions[0];
  assert.equal(b.id, "b");
  assert.equal(b.role, "答应参加");
  assert.equal(b.q, 0.81);
  assert.equal(b.path[0].direction, "reverse");
  assert.equal(b.path[0].fromId, "b");
  assert.equal(b.path[0].toId, "a");
  assert.equal(b.path[0].predicate, "plans_to_join");
  assert.deepEqual(b.supportSet, ["sb", "se1"]);
  assert.deepEqual(
    b.sourceSnapshot.map((item) => item.key),
    ["src-b", "src-e1"],
    "关联项来源快照必须带被关联对象与所用边",
  );

  const fromB = expandAssociations({
    seeds: [{ id: "b", rev: 1, q: 0.9 }],
    nodes,
    edges: [mainEdge],
  });
  assert.equal(fromB.expansions.length, 1);
  assert.equal(fromB.expansions[0].id, "a");
  assert.equal(fromB.expansions[0].role, "约定的活动");
  assert.equal(fromB.expansions[0].path[0].direction, "forward");

  const both = expandAssociations({
    seeds: [
      { id: "a", rev: 1, q: 0.9 },
      { id: "b", rev: 1, q: 0.9 },
    ],
    nodes,
    edges: [mainEdge],
  });
  assert.equal(both.expansions.length, 0, "两端都已直达时同一条边不能重复计数");

  const low = expandAssociations({
    seeds: [{ id: "a", rev: 1, q: 0.9 }],
    nodes,
    edges: [
      {
        id: "e-low",
        predicate: "subject_of",
        fromId: "a",
        toId: "c",
        weight: 0.6,
        supportSet: ["se-low"],
      },
    ],
  });
  assert.equal(low.expansions.length, 0, "0.9×0.6=0.54 低于 0.55 阈值");

  const mentionEdge = {
    id: "e-mention",
    predicate: "mentions",
    fromId: "a",
    toId: "c",
    weight: 0.9,
    supportSet: ["se-m"],
  };
  const filtered = expandAssociations({
    seeds: [{ id: "a", rev: 1, q: 0.9 }],
    nodes,
    edges: [mainEdge, mentionEdge],
    predicateFilter: ["plans_to_join"],
  });
  assert.deepEqual(
    filtered.expansions.map((item) => item.id),
    ["b"],
  );

  // 多路径到同一对象只取最大 Q，不叠加。
  const multi = expandAssociations({
    seeds: [{ id: "a", rev: 1, q: 0.9 }],
    nodes,
    edges: [
      { id: "m1", predicate: "mentions", fromId: "a", toId: "b", weight: 0.9, supportSet: ["m1"] },
      { id: "m2", predicate: "mentions", fromId: "a", toId: "c", weight: 0.7, supportSet: ["m2"] },
      { id: "m3", predicate: "mentions", fromId: "b", toId: "d", weight: 0.9, supportSet: ["m3"] },
      { id: "m4", predicate: "mentions", fromId: "c", toId: "d", weight: 0.9, supportSet: ["m4"] },
    ],
    maxExpansions: 2,
  });
  const ds = multi.expansions.filter((item) => item.id === "d");
  assert.equal(ds.length, 1);
  approx(ds[0].q, 0.9 * 0.9 * 0.9, 1e-12);
  assert.equal(ds[0].path.length, 2);

  // 环路不会回到已直达的种子。
  const cycle = expandAssociations({
    seeds: [{ id: "a", rev: 1, q: 0.9 }],
    nodes,
    edges: [
      { id: "c1", predicate: "mentions", fromId: "a", toId: "b", weight: 0.9, supportSet: ["c1"] },
      { id: "c2", predicate: "mentions", fromId: "b", toId: "c", weight: 0.9, supportSet: ["c2"] },
      { id: "c3", predicate: "mentions", fromId: "c", toId: "a", weight: 0.9, supportSet: ["c3"] },
    ],
    maxExpansions: 3,
  });
  assert.deepEqual(
    cycle.expansions.map((item) => item.id).sort(),
    ["b", "c"],
  );
  assert.equal(normalizeSupportSet({ setId: "set-1" }).length, 0);
  assert.deepEqual(normalizeSupportSet(["s1", { id: "s2" }, "s1", ""]), ["s1", "s2"]);
  assert.ok(RECALL_PREDICATES.includes("plans_to_join"));
});

test("时间衰减与排序：半衰期、确认时间、未来时钟与稳定并列规则", () => {
  assert.equal(classifyHalfLife({ temporalClass: "temporary" }), "temporary");
  assert.equal(classifyHalfLife({ temporalClass: "preference" }), "stable");
  assert.equal(classifyHalfLife({ temporalClass: "event" }), "event");

  const halfLives = { temporary: 7, event: 45, stable: 180 };
  assert.equal(
    computeDecay(
      { temporalClass: "temporary", lastConfirmedAt: NOW - 7 * DAY_MS },
      { nowMs: NOW, halfLifeDays: halfLives },
    ).decay,
    0.5,
  );
  assert.equal(
    computeDecay(
      { temporalClass: "event", lastConfirmedAt: NOW - 45 * DAY_MS },
      { nowMs: NOW, halfLifeDays: halfLives },
    ).decay,
    0.5,
  );
  assert.equal(
    computeDecay(
      { temporalClass: "preference", lastConfirmedAt: NOW - 180 * DAY_MS },
      { nowMs: NOW, halfLifeDays: halfLives },
    ).decay,
    0.5,
  );

  // 时间线以事项发生时间为准，但衰减锚点是没有重复确认时的 learn 时间。
  const learnedMarch = Date.UTC(2026, 2, 1);
  const occurredJanuary = Date.UTC(2026, 0, 1);
  const decay = computeDecay(
    {
      temporalClass: "event",
      learnedAt: learnedMarch,
      occurredAt: occurredJanuary,
    },
    { nowMs: NOW, halfLifeDays: halfLives },
  );
  assert.equal(decay.basis, "learned");
  assert.equal(decay.referenceAtMs, learnedMarch);
  approx(decay.ageDays, (NOW - learnedMarch) / DAY_MS, 1e-9);

  const future = computeDecay(
    { temporalClass: "event", lastConfirmedAt: NOW + DAY_MS },
    { nowMs: NOW, halfLifeDays: halfLives },
  );
  assert.equal(future.ageDays, 0);
  assert.equal(future.decay, 1);
  assert.equal(future.basis, "confirmed");

  const decorated = decorateCandidateScore(
    {
      id: "mem_b",
      q: 0.81,
      direct: false,
      importance: 7,
      temporalClass: "event",
      lastConfirmedAt: NOW - 45 * DAY_MS,
      order: 1,
    },
    { nowMs: NOW, halfLifeDays: halfLives },
  );
  approx(decorated.importanceTerm, 6 / 9);
  approx(decorated.decay, 0.5);
  approx(decorated.score, 0.7 * 0.81 + 0.15 * (6 / 9) + 0.15 * 0.5);

  const ranked = rankRecallCandidates([
    { id: "z", score: 0.8, direct: true, exactReference: false, recencyAtMs: NOW, order: 1 },
    { id: "a", score: 0.8, direct: true, exactReference: false, recencyAtMs: NOW, order: 2 },
    { id: "new", score: 0.9, direct: true, exactReference: false, recencyAtMs: NOW - 5, order: 0 },
    { id: "assoc", score: 0.95, direct: false, exactReference: false, recencyAtMs: NOW, order: 0 },
    { id: "exact", score: 0.1, direct: false, exactReference: true, recencyAtMs: 0, order: 9 },
    { id: "assoc-tie", score: 0.8, direct: false, exactReference: false, recencyAtMs: NOW, order: 0 },
  ]);
  assert.deepEqual(
    ranked.map((item) => item.id),
    ["exact", "assoc", "new", "a", "z", "assoc-tie"],
  );
  assert.ok(compareRecallCandidates(ranked[1], ranked[2]) < 0);
});

test("授权回忆：直查 A 后一跳关联 B，方向/角色/解释/来源快照完整，噪声不进", async () => {
  const objects = [
    fact(G1, {
      id: "mem_a",
      text: "周六去紫金山看日出",
      anchorId: "anchor_a",
      importance: 7,
      factState: "planned",
      supportSet: ["set-a"],
      sourceSnapshot: { sources: [{ key: "evt-a", version: 3 }] },
    }),
    fact(G1, {
      id: "mem_b",
      text: "阿远明确答应参加",
      anchorId: "anchor_a",
      importance: 7,
      factState: "planned",
      lastConfirmedAt: NOW - 45 * DAY_MS,
      supportSet: ["set-b"],
      sourceSnapshot: { sources: [{ key: "evt-b", version: 2 }] },
    }),
    fact(G1, { id: "mem_c", text: "同群同发送者的闲聊", importance: 9 }),
    fact(G1, { id: "mem_d", text: "下月再去同一地点", importance: 9 }),
    fact(G1, {
      id: "mem_private",
      audience: { kind: "private", routeIds: [PV.routeId] },
      text: "红伞17 紫金山看日出",
      importance: 10,
    }),
    fact(G1, {
      id: "mem_withdrawn",
      source: { status: "withdrawn", kind: "platform" },
      text: "紫金山看日出已撤回",
    }),
    fact(G1, {
      id: "mem_legacy",
      source: { status: "active", kind: "legacy_unknown" },
      text: "紫金山看日出旧来源",
    }),
  ];
  const edges = [
    edge(G1, {
      id: "edge_ba",
      predicate: "plans_to_join",
      fromId: "mem_b",
      toId: "mem_a",
      fromRev: 1,
      toRev: 1,
      explain: "阿远明确回复约定并答应参加",
      supportSet: ["set-edge-ba"],
      sourceSnapshot: { sources: [{ key: "evt-edge", version: 7 }] },
    }),
  ];
  const service = serviceWith({
    objects,
    edges,
    config: { memory: { association: { enabled: true } } },
  });

  const result = await service.recall(G1, {
    query: "紫金山看日出",
    memoryKey: "m:g1",
    conversationKey: "c:g1",
  });
  assert.equal(result.found, true);
  assert.equal(result.source, "memory");
  assert.equal(result.partial, false);
  assert.deepEqual(
    result.results.map((item) => item.id),
    ["mem_a", "mem_b"],
  );

  const a = result.results[0];
  assert.equal(a.direct, true);
  assert.equal(a.tier, "phrase");
  assert.equal(a.q, 0.9);
  assert.equal(a.role, "直接命中");
  assert.equal(a.temporalState, "current");
  assert.equal(a.tense, "planned");

  const b = result.results[1];
  assert.equal(b.direct, false);
  assert.equal(b.tier, "association");
  assert.equal(b.predicate, "plans_to_join");
  assert.equal(b.role, "答应参加");
  assert.equal(b.explain, "阿远明确回复约定并答应参加");
  assert.equal(b.q, 0.81);
  assert.equal(b.path.length, 1);
  assert.equal(b.path[0].direction, "reverse");
  assert.equal(b.path[0].edgeId, "edge_ba");
  assert.equal(b.path[0].fromId, "mem_b");
  assert.equal(b.path[0].toId, "mem_a");
  assert.equal("sourceSnapshot" in b.path[0], false, "公开结果路径不暴露内部来源快照字段");
  assert.deepEqual(b.supportSet, ["set-b", "set-edge-ba"]);
  approx(b.score, 0.742, 1e-9);
  assert.equal(b.decay, 0.5);
  assert.equal(b.halfLifeDays, 45);

  const snapshot = result.snapshot;
  assert.deepEqual(
    snapshot.items.map((item) => item.id),
    ["mem_a", "mem_b"],
  );
  assert.ok(snapshot.supportSets.includes("set-edge-ba"));
  assert.ok(snapshot.sources.some((s) => s.key === "evt-a" && s.version === 3));
  assert.ok(snapshot.sources.some((s) => s.key === "evt-b" && s.version === 2));
  assert.ok(snapshot.sources.some((s) => s.key === "evt-edge" && s.version === 7));
  assert.equal(result.__sourceSnapshot, snapshot);

  const view = result.__recallView;
  assert.equal(view.results.length, 2);
  assert.equal(view.results[0].ref, "R1");
  assert.equal(view.results[1].ref, "R2");
  assert.equal(view.results[1].role, "答应参加");
  assert.equal(view.results[1].tense, "planned");
  assert.equal(view.results[1].why, "阿远明确回复约定并答应参加");
  assert.deepEqual(Object.keys(view.results[1]).sort(), [
    "ref",
    "role",
    "tense",
    "text",
    "why",
  ]);

  const serialized = JSON.stringify(result);
  for (const secret of ["红伞17", "mem_private", "mem_withdrawn", "mem_legacy"]) {
    assert.equal(serialized.includes(secret), false, `结果不得包含 ${secret}`);
  }

  const reverse = await service.recall(G1, { query: "答应参加" });
  assert.deepEqual(
    reverse.results.map((item) => item.id),
    ["mem_b", "mem_a"],
  );
  assert.equal(reverse.results[1].role, "约定的活动");
  assert.equal(reverse.results[1].path[0].direction, "forward");
});

test("权限与受众：另一群/私聊过滤各自可见事实，关联不越权", async () => {
  const objects = [
    fact(G1, {
      id: "mem_a",
      text: "周六去紫金山看日出",
      supportSet: ["set-a"],
    }),
    fact(G1, {
      id: "mem_b",
      text: "阿远明确答应参加",
      supportSet: ["set-b"],
    }),
    fact(G1, {
      id: "mem_private",
      audience: { kind: "private", routeIds: [PV.routeId] },
      text: "红伞17 紫金山看日出",
      supportSet: ["set-p"],
    }),
    fact(G1, {
      id: "mem_public",
      audience: { kind: "public" },
      text: "公开通知：紫金山看日出集合",
      supportSet: ["set-pub"],
    }),
  ];
  const edges = [
    edge(G1, {
      id: "edge_ba",
      fromId: "mem_b",
      toId: "mem_a",
      supportSet: ["set-edge-ba"],
      explain: "阿远明确答应参加",
    }),
  ];
  const service = serviceWith({
    objects,
    edges,
    config: { memory: { association: { enabled: true } } },
  });

  const g2 = await service.recall(G2, { query: "紫金山看日出" });
  assert.deepEqual(
    g2.results.map((item) => item.id),
    ["mem_public"],
    "另一群只应看到公开事实",
  );
  assert.equal(JSON.stringify(g2).includes("红伞17"), false);
  assert.equal(JSON.stringify(g2).includes("阿远明确答应参加"), false);

  const priv = await service.recall(PV, { query: "紫金山看日出" });
  assert.deepEqual(
    priv.results.map((item) => item.id).sort(),
    ["mem_private", "mem_public"].sort(),
  );

  const g1 = await service.recall(G1, { query: "紫金山看日出" });
  assert.deepEqual(
    g1.results.map((item) => item.id).sort(),
    ["mem_a", "mem_b", "mem_public"].sort(),
  );
  assert.equal(g1.results.some((item) => item.id === "mem_private"), false);
  assert.equal(JSON.stringify(g1).includes("红伞17"), false);
  // 已授权给本群的关联边理由可以出现，但只能来自本群可读的边。
  const bItem = g1.results.find((item) => item.id === "mem_b");
  assert.equal(bItem.explain, "阿远明确答应参加");

  // 关联边本身若无权访问，不能把对象带进来。
  const edgePrivate = edge(G1, {
    id: "edge_ba",
    fromId: "mem_b",
    toId: "mem_a",
    audience: { kind: "private", routeIds: [PV.routeId] },
    supportSet: ["set-edge-ba"],
  });
  const blocked = serviceWith({
    objects,
    edges: [edgePrivate],
    config: { memory: { association: { enabled: true } } },
  });
  const onlyDirect = await blocked.recall(G1, { query: "紫金山看日出" });
  assert.equal(onlyDirect.results.some((item) => item.id === "mem_b"), false);

  assert.equal(canRead(G1, objects[0]), true);
  assert.equal(canRead(G2, objects[0]), false);
});

test("时间衰减与只读：近期优先、精确引用越过衰减、多次读取不改字段", async () => {
  const objects = [
    fact(G1, {
      id: "mem_old",
      text: "西湖旧事",
      importance: 5,
      learnedAt: NOW - 200 * DAY_MS,
      lastConfirmedAt: NOW - 180 * DAY_MS,
      occurredAt: NOW - 200 * DAY_MS,
      sourceSnapshot: { sources: [{ key: "old-src", version: 1 }] },
    }),
    fact(G1, {
      id: "mem_new",
      text: "西湖新事",
      importance: 5,
      learnedAt: NOW - 2 * DAY_MS,
      lastConfirmedAt: NOW - 2 * DAY_MS,
      occurredAt: NOW - 2 * DAY_MS,
      sourceSnapshot: { sources: [{ key: "new-src", version: 1 }] },
    }),
  ];
  const before = structuredClone(objects);
  const service = serviceWith({ objects });

  const first = await service.recall(G1, { query: "西湖" });
  assert.deepEqual(
    first.results.map((item) => item.id),
    ["mem_new", "mem_old"],
  );
  assert.ok(first.results[1].ageDays > 179);
  assert.ok(first.results[0].score > first.results[1].score);

  for (let i = 0; i < 10; i += 1) {
    await service.recall(G1, { query: "西湖", mode: "prefetch" });
  }
  assert.deepEqual(objects, before, "读取/预取不得 touch 或改写记忆字段");

  const exact = await service.recall(G1, { query: "“西湖旧事”" });
  assert.equal(exact.results[0].id, "mem_old");
  assert.equal(exact.results[0].exactReference, true);
  assert.equal(exact.results[0].quality, 1);
  assert.deepEqual(objects, before);
});

test("版本与 asOf：当前/历史选版，撤回后 asOf 也不能回读", async () => {
  const objects = [
    fact(G1, {
      id: "mem_event",
      rev: 1,
      text: "周六去紫金山看日出",
      anchorId: "anchor_event",
      supportSet: ["set-v1"],
      validFrom: NOW - 100 * DAY_MS,
      validTo: NOW - 10 * DAY_MS,
      learnedAt: NOW - 100 * DAY_MS,
      lastConfirmedAt: NOW - 100 * DAY_MS,
      occurredAt: NOW - 100 * DAY_MS,
      sourceSnapshot: { sources: [{ key: "evt", version: 1 }] },
    }),
    fact(G1, {
      id: "mem_event",
      rev: 2,
      text: "改期到下周六去紫金山看日出",
      anchorId: "anchor_event",
      supportSet: ["set-v2"],
      validFrom: NOW - 10 * DAY_MS,
      validTo: null,
      learnedAt: NOW - 10 * DAY_MS,
      lastConfirmedAt: NOW - 10 * DAY_MS,
      occurredAt: NOW - 10 * DAY_MS,
      sourceSnapshot: { sources: [{ key: "evt", version: 2 }] },
    }),
  ];
  const service = serviceWith({ objects });

  const current = await service.recall(G1, { query: "紫金山看日出" });
  assert.equal(current.results.length, 1);
  assert.equal(current.results[0].rev, 2);
  assert.equal(current.results[0].temporalState, "current");

  const historical = await service.recall(G1, {
    query: "紫金山看日出",
    asOf: NOW - 20 * DAY_MS,
  });
  assert.equal(historical.results[0].rev, 1);
  assert.equal(historical.results[0].temporalState, "past");
  assert.equal(historical.results[0].tense, "past");
  assert.equal(historical.snapshot.sources[0].version, 1);

  const pastIntent = await service.recall(G1, { query: "上次去紫金山看日出" });
  assert.equal(pastIntent.results[0].rev, 1);
  assert.equal(pastIntent.results[0].temporalState, "past");

  const tooEarly = await service.recall(G1, {
    query: "紫金山看日出",
    asOf: NOW - 200 * DAY_MS,
  });
  assert.equal(tooEarly.found, false);

  const withdrawn = serviceWith({
    objects: [
      fact(G1, {
        id: "mem_w",
        text: "紫金山看日出",
        validFrom: NOW - 100 * DAY_MS,
        source: { status: "withdrawn", kind: "platform" },
      }),
    ],
  });
  const after = await withdrawn.recall(G1, {
    query: "紫金山看日出",
    asOf: NOW - 20 * DAY_MS,
  });
  assert.equal(after.found, false, "来源撤回删除发生在选版之前，asOf 不能穿越撤权");
});

test("limit、扩展补项与预取上限：直查不受补项名额限制，超限先丢关联", async () => {
  const objects = [
    fact(G1, { id: "d1", text: "紫金山看日出 一", supportSet: ["s-d1"] }),
    fact(G1, { id: "d2", text: "紫金山看日出 二", supportSet: ["s-d2"] }),
    fact(G1, { id: "d3", text: "紫金山看日出 三", supportSet: ["s-d3"] }),
  ];
  const edges = [];
  for (let i = 1; i <= 5; i += 1) {
    objects.push(
      fact(G1, {
        id: `a${i}`,
        text: `小林答应参加 ${i}`,
        anchorId: "anchor_a",
        supportSet: [`s-a${i}`],
      }),
    );
    edges.push(
      edge(G1, {
        id: `edge-a${i}`,
        fromId: `a${i}`,
        toId: "d1",
        predicate: "plans_to_join",
        weight: 0.9,
        supportSet: [`s-edge-a${i}`],
      }),
    );
  }
  const service = serviceWith({
    objects,
    edges,
    config: { memory: { association: { enabled: true } } },
  });

  const defaulted = await service.recall(G1, { query: "紫金山看日出" });
  assert.deepEqual(
    defaulted.results.map((item) => item.id),
    ["d1", "d2", "d3", "a1", "a2"],
    "默认补项上限 2，直查 3 项不受补项名额限制",
  );

  const limited = await service.recall(G1, {
    query: "紫金山看日出",
    limit: 2,
  });
  assert.deepEqual(
    limited.results.map((item) => item.id),
    ["d1", "d2"],
  );

  const prefetchService = serviceWith({
    objects,
    edges,
    config: {
      memory: {
        maxInjected: 4,
        association: { enabled: true, extraItems: 2 },
      },
    },
  });
  const prefetched = await prefetchService.recall(G1, {
    query: "紫金山看日出",
    mode: "prefetch",
  });
  assert.equal(prefetched.results.length, 4);
  assert.deepEqual(
    prefetched.results.map((item) => item.id),
    ["d1", "d2", "d3", "a1"],
  );
  const prefetchClamped = await prefetchService.recall(G1, {
    query: "紫金山看日出",
    mode: "prefetch",
    limit: 50,
  });
  assert.equal(prefetchClamped.results.length, 4);

  const disabled = serviceWith({
    objects,
    edges,
    config: { memory: { maxInjected: 0 } },
  });
  const off = await disabled.recall(G1, {
    query: "紫金山看日出",
    mode: "prefetch",
  });
  assert.equal(off.found, false);
  assert.equal(off.results.length, 0);
  assert.match(off.hint, /自动预取已关闭/);
  assert.equal(off.partial, false);
  const explicitStillWorks = await disabled.recall(G1, {
    query: "紫金山看日出",
  });
  assert.equal(explicitStillWorks.results.length, 3);
});

test("字符预算：优先保留直接证据，再留必要关联", async () => {
  const directText = `紫金山看日出${"啊".repeat(20)}`;
  const objects = [
    fact(G1, {
      id: "d-budget",
      text: directText,
      anchorId: "anchor_b",
      supportSet: ["s-d"],
    }),
    fact(G1, {
      id: "a1",
      text: "小林答应参加",
      anchorId: "anchor_b",
      supportSet: ["s-a1"],
    }),
    fact(G1, {
      id: "a2",
      text: "小周答应参加",
      anchorId: "anchor_b",
      supportSet: ["s-a2"],
    }),
  ];
  const edges = [
    edge(G1, { id: "e-a1", fromId: "a1", toId: "d-budget", supportSet: ["s-e1"] }),
    edge(G1, { id: "e-a2", fromId: "a2", toId: "d-budget", supportSet: ["s-e2"] }),
  ];
  const service = serviceWith({
    objects,
    edges,
    config: { memory: { association: { enabled: true } } },
  });
  const result = await service.recall(G1, {
    query: "紫金山看日出",
    charBudget: 35,
  });
  assert.deepEqual(
    result.results.map((item) => item.id),
    ["d-budget", "a1"],
    "27+6+6>35 时先丢最弱关联",
  );
  const tight = await service.recall(G1, {
    query: "紫金山看日出",
    charBudget: 20,
  });
  assert.equal(tight.results.length, 0, "放不下任何结果时宁可为空");
});

test("来源回退：memory-only 不读历史，auto 本地历史→平台历史，缺过滤不可用", async () => {
  let historyCalls = 0;
  let platformCalls = 0;
  const memoryOnly = serviceWith({
    historyProvider: async () => {
      historyCalls += 1;
      return [];
    },
    platformHistory: async () => {
      platformCalls += 1;
      return [];
    },
  });
  const miss = await memoryOnly.recall(G1, {
    query: "紫金山看日出",
    source: "memory",
  });
  assert.equal(miss.found, false);
  assert.equal(miss.source, "memory");
  assert.match(miss.hint, /没有找到相关长期记忆/);
  assert.equal(historyCalls, 0);
  assert.equal(platformCalls, 0);

  let localOptions = null;
  const local = serviceWith({
    historyProvider: async (access, options) => {
      localOptions = options;
      return [
        {
          id: "h1",
          role: "user",
          content: "紫金山看日出真不错",
          at: NOW - 5 * DAY_MS,
          supportSet: ["set-h1"],
          sourceSnapshot: { sources: [{ key: "hist-1", version: 4 }] },
        },
      ];
    },
  });
  const localResult = await local.recall(G1, {
    query: "紫金山看日出",
    conversationKey: "c:g1",
  });
  assert.equal(localResult.source, "history");
  assert.equal(localResult.origin, "local");
  assert.equal(localOptions.limit, 50);
  assert.equal(localOptions.conversationKey, "c:g1");
  assert.equal(localResult.results[0].id, "history:h1");
  assert.equal(localResult.results[0].rev, 0);
  assert.equal(localResult.results[0].kind, "history");
  assert.equal(localResult.results[0].supportSet[0], "set-h1");
  assert.ok(
    localResult.snapshot.sources.some(
      (s) => s.key === "hist-1" && s.version === 4,
    ),
  );

  const platformGate = {
    filterHistoryRows: async () => [],
    filterRemoteHistory: async (access, rows) =>
      rows.filter((row) => row.allowed === true),
    captureSnapshot: async () => ({
      sources: [{ key: "gate-history", version: 2 }],
    }),
  };
  const platform = serviceWith({
    gate: platformGate,
    historyProvider: async () => [],
    platformHistory: async () => [
      {
        id: "p1",
        role: "assistant",
        content: "紫金山看日出平台记录",
        at: NOW - 3 * DAY_MS,
        allowed: true,
        supportSet: ["set-p1"],
        sourceSnapshot: { sources: [{ key: "src-p1", version: 2 }] },
      },
      {
        id: "p2",
        role: "user",
        content: "紫金山看日出未确认",
        at: NOW - 4 * DAY_MS,
        allowed: false,
      },
    ],
  });
  const platformResult = await platform.recall(G1, {
    query: "紫金山看日出",
  });
  assert.equal(platformResult.source, "history");
  assert.equal(platformResult.origin, "platform");
  assert.deepEqual(
    platformResult.results.map((item) => item.id),
    ["platform:p1"],
  );
  assert.equal(platformResult.partial, false);
  assert.ok(
    platformResult.snapshot.sources.some(
      (s) => s.key === "gate-history" && s.version === 2,
    ),
  );
  assert.ok(
    platformResult.snapshot.sources.some(
      (s) => s.key === "src-p1" && s.version === 2,
    ),
  );

  const noFilterGate = {
    filterHistoryRows: async () => [],
    captureSnapshot: async () => ({ sources: [] }),
  };
  const noFilter = serviceWith({
    gate: noFilterGate,
    historyProvider: async () => [],
    platformHistory: async () => [
      { id: "p1", role: "user", content: "紫金山看日出", allowed: true },
    ],
  });
  const unavailable = await noFilter.recall(G1, { query: "紫金山看日出" });
  assert.equal(unavailable.found, false);
  assert.equal(unavailable.partial, true, "无法确认平台来源时不能采用结果");
});

test("失败降级：provider 异常、证据组缺失、缺授权门与错误参数", async () => {
  const throwing = new RecallService({
    now: () => NOW,
    factsProvider: () => {
      throw new Error("facts down");
    },
  });
  const thrown = await throwing.recall(G1, { query: "紫金山看日出" });
  assert.equal(thrown.found, false);
  assert.equal(thrown.partial, true);
  assert.ok(thrown.hint);

  const mixed = serviceWith({
    objects: [
      fact(G1, { id: "bad", supportSet: [], text: "紫金山看日出无证据" }),
      fact(G1, { id: "good", text: "紫金山看日出" }),
    ],
  });
  const mixedResult = await mixed.recall(G1, { query: "紫金山看日出" });
  assert.deepEqual(
    mixedResult.results.map((item) => item.id),
    ["good"],
  );
  assert.equal(mixedResult.partial, true, "无证据组的对象必须退出并标记降级");

  let storeReads = 0;
  const noGate = new RecallService({
    now: () => NOW,
    store: {
      memories: async () => {
        storeReads += 1;
        return [{ id: "m1", text: "紫金山看日出" }];
      },
    },
  });
  const noGateResult = await noGate.recall(G1, {
    query: "紫金山看日出",
    memoryKey: "m:g1",
  });
  assert.equal(noGateResult.partial, true);
  assert.equal(storeReads, 0, "缺少授权门时绝不直读仓储");
  assert.equal(noGateResult.found, false);

  const historyThrow = serviceWith({
    historyProvider: async () => {
      throw new Error("history down");
    },
  });
  const historyResult = await historyThrow.recall(G1, {
    query: "紫金山看日出",
  });
  assert.equal(historyResult.found, false);
  assert.equal(historyResult.partial, true);

  const blank = serviceWith();
  await assert.rejects(() => blank.recall(G1, { query: "   " }), TypeError);
  await assert.rejects(
    () => blank.recall(G1, { query: "紫金山", source: "web" }),
    TypeError,
  );
  await assert.rejects(
    () => blank.recall(G1, { query: "紫金山", limit: 0 }),
    TypeError,
  );
  await assert.rejects(
    () => blank.recall(G1, { query: "紫金山", mode: "write" }),
    TypeError,
  );
  await assert.rejects(
    () => blank.recall({}, { query: "紫金山" }),
    TypeError,
  );
});

test("快照、模型视图与旧仓储：只读调用、来源版本合并、无内部字段泄漏", async () => {
  assert.deepEqual(extractSnapshotSources({ keys: ["a", "b"] }), [
    { key: "a", version: 1 },
    { key: "b", version: 1 },
  ]);
  assert.deepEqual(
    mergeSourceVersions(
      { sources: [{ key: "k", version: 5 }, { key: "x", version: 2 }] },
      { sources: [{ key: "k", version: 3 }] },
    ),
    [{ key: "k", version: 3 }, { key: "x", version: 2 }],
  );

  const snapshot = buildRecallSnapshot({
    items: [
      {
        id: "a",
        rev: 2,
        anchorId: "an",
        kind: "fact",
        predicate: "direct",
        supportSet: ["s2"],
        sourceSnapshot: { sources: [{ key: "b", version: 2 }] },
      },
    ],
    gateSnapshot: {
      sources: [{ key: "a", version: 1 }, { key: "b", version: 3 }],
    },
    access: G1,
    asOf: 123,
    nowMs: NOW,
  });
  assert.deepEqual(snapshot.sources, [
    { key: "a", version: 1 },
    { key: "b", version: 2 },
  ]);
  assert.deepEqual(snapshot.supportSets, ["s2"]);
  assert.equal(snapshot.access.purpose, "recall");
  assert.equal(snapshot.access.routeId, G1.routeId);
  assert.equal(snapshot.takenAt, new Date(NOW).toISOString());

  const fakeResult = {
    found: true,
    source: "memory",
    partial: true,
    hint: "提示信息",
    results: [
      {
        id: "secret-id",
        rev: 3,
        text: "很长的文本".repeat(10),
        role: "答应参加",
        tense: "past",
        explain: "为什么关联",
        score: 0.9,
        path: [{ edgeId: "edge-secret" }],
        supportSet: ["set-secret"],
      },
      {
        id: "secret-2",
        text: "只有文本",
        role: null,
        tense: "occurred",
      },
    ],
  };
  const view = toModelRecallView(fakeResult, { maxChars: 5 });
  assert.equal(view.results[0].ref, "R1");
  assert.equal(view.results[0].text.length, 5);
  assert.equal(view.results[0].why, "为什么关联");
  assert.equal(view.results[1].ref, "R2");
  assert.deepEqual(Object.keys(view.results[0]).sort(), [
    "ref",
    "role",
    "tense",
    "text",
    "why",
  ]);
  const viewText = JSON.stringify(view);
  for (const secret of ["secret-id", "edge-secret", "set-secret", "score"]) {
    assert.equal(viewText.includes(secret), false);
  }
  const wrapped = withModelRecallView({ ...fakeResult });
  assert.equal(wrapped.__recallView.found, true);
  assert.equal(Object.keys(wrapped).includes("__recallView"), false);

  // T03：记忆只经 MemoryService 授权读取（只读、带 gate 快照、按衰减排序），不回落旧 Store。
  let capturedArgs = null;
  let snapshotInput = null;
  const gate = {
    filterMemoryRows: async () => [],
    filterHistoryRows: async () => [],
    captureSnapshot: async (input) => {
      snapshotInput = input;
      return { sources: [{ key: "gate-mem", version: 9 }] };
    },
  };
  const rows = [
    {
      id: "m-old",
      version: 2,
      text: "西湖旧事",
      importance: 5,
      lastConfirmedAt: NOW - 180 * DAY_MS,
      occurredAt: NOW - 180 * DAY_MS,
      supportSet: ["set-old"],
      sourceSnapshot: { sources: [{ key: "old-src", version: 1 }] },
    },
    {
      id: "m-new",
      version: 1,
      text: "西湖新事",
      importance: 5,
      lastConfirmedAt: NOW - 2 * DAY_MS,
      occurredAt: NOW - 2 * DAY_MS,
      supportSet: ["set-new"],
      sourceSnapshot: { sources: [{ key: "new-src", version: 1 }] },
    },
  ];
  const rowClone = structuredClone(rows);
  const memoryService = {
    read: async (access, options) => {
      capturedArgs = { access, options };
      return { items: rows, partial: false };
    },
  };
  const service = new RecallService({
    memoryService,
    gate,
    now: () => NOW,
  });
  const result = await service.recall(G1, {
    query: "西湖",
    memoryKey: "m:g1",
  });
  assert.deepEqual(
    result.results.map((item) => item.id),
    ["m-new", "m-old"],
  );
  assert.deepEqual(capturedArgs.options.keys, ["m:g1"]);
  assert.equal(capturedArgs.access, G1);
  assert.equal(capturedArgs.options.limit, 50);
  assert.equal("touch" in capturedArgs.options, false);
  assert.deepEqual(rows, rowClone);
  assert.equal(snapshotInput.memoryRows.length, 2);
  assert.ok(
    result.snapshot.sources.some(
      (s) => s.key === "gate-mem" && s.version === 9,
    ),
  );
  assert.ok(
    result.snapshot.sources.some(
      (s) => s.key === "old-src" && s.version === 1,
    ),
  );
  assert.equal(result.__sourceSnapshot, result.snapshot);
});

test("工具运行时：recall 结果只透传受限模型视图，来源快照交还宿主合并", async () => {
  const objects = [
    fact(G1, {
      id: "mem_a",
      text: "周六去紫金山看日出",
      anchorId: "anchor_a",
      importance: 7,
      factState: "planned",
      supportSet: ["set-a"],
      sourceSnapshot: { sources: [{ key: "evt-a", version: 3 }] },
    }),
  ];
  const service = serviceWith({ objects });
  let recallArgs = null;
  let mergedSnapshot = null;

  const runtime = createToolRuntime({
    event: { channel: "local", scope: "private" },
    config: {},
    conversationKey: "conv-1",
    sourceSnapshot: { sources: [{ key: "existing", version: 2 }] },
    hooks: {
      recall: async (args) => {
        recallArgs = args;
        return service.recall(G1, {
          query: args.query,
          source: args.source,
          limit: args.limit,
        });
      },
      mergeEvidence: (base, snapshot) => {
        mergedSnapshot = snapshot;
        return {
          merged: true,
          base,
          snapshot,
        };
      },
    },
  });

  const view = await runtime.run({
    name: "recall",
    arguments: { query: " 紫金山看日出 ", source: "memory", limit: 3 },
  });
  assert.deepEqual(recallArgs, {
    query: "紫金山看日出",
    source: "memory",
    limit: 3,
  });
  assert.equal(runtime.state.recallUsed, true);
  assert.equal(runtime.state.sourceSnapshot.merged, true);
  assert.equal(runtime.state.sourceSnapshot.snapshot.items[0].id, "mem_a");
  assert.equal(mergedSnapshot, runtime.state.sourceSnapshot.snapshot);
  assert.equal(view.found, true);
  assert.equal(view.results[0].ref, "R1");
  assert.equal("id" in view.results[0], false);
  assert.equal(JSON.stringify(view).includes("mem_a"), false);
  assert.equal(
    JSON.stringify(view).includes("sources"),
    false,
    "模型视图不能暴露内部来源快照",
  );
  assert.equal(
    JSON.stringify(view).includes("evt-a"),
    false,
  );

  const validated = validateToolArguments("recall", {
    query: " 西湖 ",
  });
  assert.deepEqual(validated, {
    query: "西湖",
    source: "auto",
    limit: 10,
  });
  assert.throws(
    () => validateToolArguments("recall", { query: "   " }),
    TypeError,
  );
  assert.throws(
    () => validateToolArguments("recall", { query: "西湖", source: "web" }),
    TypeError,
  );
  assert.throws(
    () => validateToolArguments("recall", { query: "西湖", limit: 0 }),
    TypeError,
  );
  assert.throws(
    () => validateToolArguments("recall", { query: "西湖", limit: 21 }),
    TypeError,
  );
});

test("接口面：回忆服务只读，不含发送/改好感/授予权限入口", () => {
  const methods = Object.getOwnPropertyNames(RecallService.prototype)
    .filter((name) => name !== "constructor")
    .sort();
  assert.deepEqual(methods, [
    "_config",
    "_emptyResult",
    "_loadFacts",
    "_loadLocalHistory",
    "_loadPlatformHistory",
    "_nowMs",
    "prefetch",
    "recall",
    "snapshotIsCurrent",
  ]);
  for (const forbidden of [
    "send",
    "like",
    "grant",
    "touch",
    "remember",
    "write",
    "update",
    "apply",
    "reward",
    "affinity",
    "permission",
  ]) {
    assert.equal(
      methods.some((name) => name.toLowerCase().includes(forbidden)),
      false,
      `接口面不得出现 ${forbidden}`,
    );
  }
  assert.equal(typeof createRecallService, "function");
  assert.equal(typeof rankRecallCandidates, "function");
});
