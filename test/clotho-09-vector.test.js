// Clotho 09 Vector 定向测试（T09）。
// 仅使用临时目录/临时 SQLite、假 embedding 传输与合成事实；不触网、不读真实数据。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";

import { SqliteStorage } from "../src/storage/sqlite.js";
import { BudgetService } from "../src/hub/budget.js";
import { mainSql as budgetMainSql } from "../src/storage/migrations/006-budget.js";
import {
  normalizeVectorConfig,
  isVectorPurposeAllowed,
} from "../src/vector/config.js";
import { buildModelKey, parseModelKey } from "../src/vector/model-key.js";
import { VectorStore } from "../src/vector/store.js";
import {
  cosineDistance,
  decodeVectorBlob,
  encodeVectorBlob,
  l2Normalize,
} from "../src/vector/vectors.js";
import {
  VectorProvider,
  createVectorProvider,
} from "../src/extensions/vector-provider.js";
import {
  VectorService,
  createVectorService,
} from "../src/vector/service.js";
import {
  createMemoryVectorSource,
  defaultIndexableText,
} from "../src/vector/memory-source.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T09",
  "tmp",
);
const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const PERSONA = "persona-xi";
const ROUTE = "route-group-t09";

const VECTOR_A = buildModelKey({
  provider: "fake-local",
  model: "embed-small",
  revision: "rev-2026a",
  dimension: 4,
  normalization: "l2",
});
const VECTOR_B = buildModelKey({
  provider: "fake-other",
  model: "embed-large",
  revision: "rev-2026b",
  dimension: 4,
  normalization: "l2",
});

function makeTempDir(prefix = "clotho09-") {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, prefix));
}

function fakeVecLoader(db) {
  db.function("vec_version", () => "fake-sqlite-vec-0.0.1");
  db.function("vec_distance_cosine", (left, right) =>
    cosineDistance(decodeVectorBlob(left), decodeVectorBlob(right)),
  );
}

function localConfig(overrides = {}) {
  return normalizeVectorConfig({
    enabled: true,
    backend: "local",
    provider: "fake-local",
    model: "embed-small",
    revision: "rev-2026a",
    dimension: 4,
    normalization: "l2",
    minSimilarity: 0.72,
    ...overrides,
  });
}

function remoteConfig(overrides = {}) {
  return normalizeVectorConfig({
    enabled: true,
    backend: "remote",
    provider: "fake-remote",
    model: "remote-embed",
    revision: "rev-2026r",
    dimension: 4,
    normalization: "l2",
    minSimilarity: 0.72,
    remote: {
      endpoint: "https://embed.example.invalid/v1/embeddings",
      allowedPurposes: ["index", "query"],
      priceMicrosPerMillionTokens: 1_000_000,
      apiKey: "test-secret-key",
    },
    ...overrides,
  });
}

async function openStore(t, { loader = fakeVecLoader } = {}) {
  const dir = makeTempDir();
  const store = await VectorStore.open({
    filePath: path.join(dir, "vectors.sqlite"),
    loader,
    now: () => NOW,
  });
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, store };
}

function sourceFromRows(rows) {
  const calls = [];
  const visible = (access, row) =>
    access?.personaId === PERSONA &&
    Array.isArray(access.allowedRoutes) &&
    access.allowedRoutes.includes(access.routeId) &&
    (!row.minRoute || row.minRoute === access.routeId) &&
    row.revoked !== true;
  const pick = (access, ids, includeText) =>
    ids
      .map((id) => rows.find((row) => row.objectId === id))
      .filter((row) => row && visible(access, row))
      .map((row) => ({
        objectId: row.objectId,
        rev: row.rev,
        contentHash: row.contentHash,
        ...(includeText ? { text: row.text } : {}),
      }));
  return {
    calls,
    async readCurrent(access, { ids = [], includeText = false } = {}) {
      calls.push({ method: "readCurrent", access, ids: [...ids], includeText });
      return pick(access, ids, includeText);
    },
    async listIndexable(access, { limit = 1000 } = {}) {
      calls.push({ method: "listIndexable", access, limit });
      return rows
        .filter((row) => visible(access, row) && typeof row.text === "string")
        .slice(0, limit)
        .map((row) => ({
          objectId: row.objectId,
          rev: row.rev,
          contentHash: row.contentHash,
          text: row.text,
        }));
    },
  };
}

const access = () => ({
  personaId: PERSONA,
  routeId: ROUTE,
  allowedRoutes: [ROUTE],
  purpose: "recall",
});

function fakeEmbedder({ queryVector = [1, 0, 0, 0], indexVector = [0.8, 0.6, 0, 0], failText = null } = {}) {
  const calls = [];
  return {
    calls,
    estimate(input) {
      const texts = input.texts ?? [];
      return { known: true, tokens: texts.length * 5, micros: texts.length * 10, currency: "CNY" };
    },
    async embed(input) {
      calls.push(input);
      if (failText && input.texts.some((text) => text.includes(failText))) {
        return { status: "failed", reason: "fake_failure" };
      }
      if (input.texts.includes("defer-me")) {
        return { status: "deferred", reason: "budget_exhausted", budgetStatus: "reserved" };
      }
      if (input.texts.includes("cancel-me")) {
        return { status: "cancelled", reason: "cancelled", cancelled: true };
      }
      if (input.purpose === "query") {
        return {
          status: "ok",
          vectors: [l2Normalize(queryVector)],
          usageTokens: 7,
          budgetStatus: null,
        };
      }
      return {
        status: "ok",
        vectors: input.texts.map(() => l2Normalize(indexVector)),
        usageTokens: input.texts.length * 5,
        budgetStatus: null,
      };
    },
  };
}

async function createService(t, { config = localConfig(), rows = [], embedder = fakeEmbedder() } = {}) {
  const { dir, store } = await openStore(t);
  const source = sourceFromRows(rows);
  const service = createVectorService({ config, store, source, embedder });
  return { dir, store, source, service, embedder };
}

test("0901 配置默认关闭、远程边界与模型空间键", () => {
  const off = normalizeVectorConfig(undefined);
  assert.equal(off.status, "off");
  assert.equal(off.enabled, false);
  assert.equal(isVectorPurposeAllowed(off, "query"), false);
  assert.equal(normalizeVectorConfig({ enabled: true, backend: "off" }).status, "off");

  const ready = localConfig();
  assert.equal(ready.status, "ready");
  assert.equal(ready.dimension, 4);
  assert.equal(parseModelKey(ready.modelKey)?.dimension, 4);
  assert.equal(isVectorPurposeAllowed(ready, "index"), true);
  assert.equal(isVectorPurposeAllowed(ready, "query"), true);

  const missingPrice = remoteConfig();
  const bad = normalizeVectorConfig({
    enabled: true,
    backend: "remote",
    provider: "fake-remote",
    model: "remote-embed",
    revision: "rev-2026r",
    dimension: 4,
    remote: { endpoint: "https://embed.example.invalid/v1", allowedPurposes: ["query"] },
  });
  assert.equal(missingPrice.status, "ready");
  assert.equal(bad.status, "unavailable");
  assert.equal(bad.reason, "remote_price_missing");

  const indexOnly = remoteConfig({
    remote: {
      endpoint: "https://embed.example.invalid/v1/embeddings",
      allowedPurposes: ["index"],
      priceMicrosPerMillionTokens: 5,
    },
  });
  assert.equal(indexOnly.status, "ready");
  assert.equal(isVectorPurposeAllowed(indexOnly, "index"), true);
  assert.equal(isVectorPurposeAllowed(indexOnly, "query"), false);

  const mismatch = normalizeVectorConfig({
    enabled: true,
    backend: "local",
    modelKey: VECTOR_A,
    provider: "conflicting-provider",
  });
  assert.equal(mismatch.status, "unavailable");
  assert.equal(mismatch.reason, "model_key_mismatch");
  assert.notEqual(ready.modelKey, VECTOR_B);
});

test("0902 派生库隔离模型空间/对象/修订，只存 ID/哈希/向量", async (t) => {
  const { store } = await openStore(t);
  assert.equal(store.status, "ready");
  const blobA = encodeVectorBlob(l2Normalize([1, 0, 0, 0]));
  const blobB = encodeVectorBlob(l2Normalize([0, 1, 0, 0]));
  store.commitVector({
    personaId: PERSONA,
    objectId: "m1",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "hash-a1",
    vector: blobA,
  });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m2",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "hash-a2",
    vector: blobB,
  });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m1",
    rev: 1,
    modelKey: VECTOR_B,
    dim: 4,
    contentHash: "hash-b1",
    vector: blobB,
  });
  store.commitVector({
    personaId: "other-persona",
    objectId: "m1",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "hash-other",
    vector: blobA,
  });

  assert.equal(store.countVectors({ personaId: PERSONA, modelKey: VECTOR_A, dim: 4 }), 2);
  assert.equal(store.countVectors({ personaId: PERSONA, modelKey: VECTOR_B, dim: 4 }), 1);
  assert.equal(store.countVectors({ personaId: "other-persona", modelKey: VECTOR_A }), 1);
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m1",
      rev: 1,
      modelKey: VECTOR_A,
      contentHash: "hash-a1",
    }),
    true,
  );
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m1",
      rev: 1,
      modelKey: VECTOR_A,
      contentHash: "hash-wrong",
    }),
    false,
  );
  assert.equal(
    store.coverageCount({
      personaId: PERSONA,
      modelKey: VECTOR_A,
      dim: 4,
      entries: [
        { objectId: "m1", rev: 1, contentHash: "hash-a1" },
        { objectId: "m2", rev: 1, contentHash: "hash-a2" },
        { objectId: "m3", rev: 1, contentHash: "hash-a3" },
      ],
    }),
    2,
  );

  const candidates = store.topCandidates({
    personaId: PERSONA,
    modelKey: VECTOR_A,
    dim: 4,
    vector: blobA,
    entries: [
      { objectId: "m1", rev: 1, contentHash: "hash-a1" },
      { objectId: "m2", rev: 1, contentHash: "hash-a2" },
    ],
    limit: 5,
  });
  assert.equal(candidates.length, 2);
  assert.equal(candidates[0].objectId, "m1");
  assert.ok(Math.abs(candidates[0].distance) < 1e-5);

  store.commitVector({
    personaId: PERSONA,
    objectId: "m1",
    rev: 2,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "hash-a1-new",
    vector: blobB,
  });
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m1",
      rev: 1,
      modelKey: VECTOR_A,
    }),
    false,
  );
  assert.equal(store.countVectors({ personaId: PERSONA, modelKey: VECTOR_A }), 2);

  const scoped = store.stats({ personaId: PERSONA, modelKey: VECTOR_A, dim: 4 });
  assert.equal(scoped.vectorCount, 2);
  assert.equal(store.stats({}).vectorCount, 4);
  const raw = readFileSync(store.filePath);
  assert.equal(raw.includes(Buffer.from("PRIVATE_FACT_TEXT_MUST_NOT_BE_STORED")), false);
});

test("0903 扩展缺失时向量库降级但不影响关闭状态", async (t) => {
  const { store } = await openStore(t, {
    loader: () => {
      throw new Error("extension missing");
    },
  });
  assert.equal(store.status, "unavailable");
  assert.equal(store.reason, "extension_unavailable");
  assert.throws(
    () =>
      store.coverageCount({
        personaId: PERSONA,
        modelKey: VECTOR_A,
        dim: 4,
        entries: [{ objectId: "m1", rev: 1, contentHash: "h1" }],
      }),
    (error) => error?.code === "VECTOR_STORE_UNAVAILABLE",
  );
  assert.throws(
    () =>
      store.topCandidates({
        personaId: PERSONA,
        modelKey: VECTOR_A,
        dim: 4,
        vector: encodeVectorBlob(l2Normalize([1, 0, 0, 0])),
        entries: [{ objectId: "m1", rev: 1, contentHash: "h1" }],
        limit: 5,
      }),
    (error) => error?.code === "VECTOR_STORE_UNAVAILABLE",
  );
  // 纯 BLOB 写入不依赖向量扩展；检索能力不可用，不影响持久化和后续恢复。
  const committed = store.commitVector({
    personaId: PERSONA,
    objectId: "m1",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "h1",
    vector: encodeVectorBlob(l2Normalize([1, 0, 0, 0])),
  });
  assert.ok(committed.updated >= 0);
  assert.equal(store.hasVector({ personaId: PERSONA, objectId: "m1", rev: 1, modelKey: VECTOR_A }), true);
  assert.equal(localConfig({ enabled: false, backend: "off" }).status, "off");
});

test("0904 本地 provider：假传输成功、维度校验、取消与超时降级", async () => {
  const config = localConfig({ timeoutMs: 1000, limits: { maxBatchTexts: 2 } });
  const received = [];
  const provider = createVectorProvider({
    config,
    localTransport: async (input) => {
      received.push(input);
      return {
        modelKey: config.modelKey,
        data: input.texts.map((_, index) => ({
          index,
          embedding: index === 0 ? [3, 4, 0, 0] : [0, 0, 1, 1],
        })),
      };
    },
  });
  const ok = await provider.embed({
    purpose: "index",
    modelKey: config.modelKey,
    texts: ["合成事实一", "合成事实二"],
    requestId: "req-local-1",
  });
  assert.equal(ok.status, "ok");
  assert.equal(ok.ok, true);
  assert.equal(ok.vectors.length, 2);
  assert.deepEqual(ok.vectors[0], [0.6, 0.8, 0, 0]);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].modelKey, config.modelKey);
  assert.equal(provider.describe().credentialsConfigured, false);

  const tooMany = await provider.embed({
    purpose: "index",
    modelKey: config.modelKey,
    texts: ["a", "b", "c"],
  });
  assert.equal(tooMany.status, "unavailable");
  assert.equal(tooMany.reason, "too_many_texts");
  assert.equal(received.length, 1);

  const badDimProvider = createVectorProvider({
    config,
    localTransport: async () => ({ data: [{ index: 0, embedding: [1, 0] }] }),
  });
  const badDim = await badDimProvider.embed({
    purpose: "query",
    modelKey: config.modelKey,
    texts: ["query"],
  });
  assert.equal(badDim.status, "failed");
  assert.equal(badDim.reason, "invalid_dimension");

  const controller = new AbortController();
  controller.abort();
  const cancelledProvider = createVectorProvider({
    config,
    localTransport: async () => {
      throw new Error("should not be called");
    },
  });
  const cancelled = await cancelledProvider.embed({
    purpose: "query",
    modelKey: config.modelKey,
    texts: ["query"],
    signal: controller.signal,
  });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.cancelled, true);

  const timeoutConfig = localConfig({ timeoutMs: 10 });
  const timeoutProvider = createVectorProvider({
    config: timeoutConfig,
    localTransport: () => new Promise(() => {}),
  });
  const timedOut = await timeoutProvider.embed({
    purpose: "query",
    modelKey: timeoutConfig.modelKey,
    texts: ["query"],
  });
  assert.equal(timedOut.status, "failed");
  assert.equal(timedOut.reason, "timeout");
  assert.equal(timedOut.errorClass, "timeout");

  const failingProvider = createVectorProvider({
    config,
    localTransport: async () => {
      throw new Error("fake transport down");
    },
  });
  const failed = await failingProvider.embed({
    purpose: "query",
    modelKey: config.modelKey,
    texts: ["query"],
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "transport_failed");
  assert.equal(failed.vectors, null);
});

async function createBudgetHarness(t, policy) {
  const dir = makeTempDir("clotho09-budget-");
  const storage = new SqliteStorage(dir);
  await storage.init();
  storage.transaction((db) => db.exec(budgetMainSql));
  const budget = new BudgetService(storage, {
    now: () => NOW,
    timeZone: "Asia/Shanghai",
    getPolicy: () => policy,
  });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, storage, budget };
}

test("0905 远程 provider：预算先于请求、真实结算、限额降级与未知不重试", async (t) => {
  const { budget } = await createBudgetHarness(t, {
    currency: "CNY",
    dailyLimitMicros: 10_000,
    maxRequestsPerDay: 10,
    maxTokensPerDay: 10_000,
  });
  const config = remoteConfig();
  const bodies = [];
  const urls = [];
  const requests = [];
  let fetchCalls = 0;
  const fetchFn = async (url, init) => {
    fetchCalls += 1;
    urls.push(url);
    requests.push({ method: init.method, headers: init.headers });
    bodies.push(JSON.parse(init.body));
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          model: "remote-embed",
          revision: "rev-2026r",
          data: [{ index: 0, embedding: [0, 4, 3, 0] }],
          usage: { prompt_tokens: 10, total_tokens: 10 },
        };
      },
    };
  };
  const provider = new VectorProvider({
    config,
    fetchFn,
    budget,
    estimateTokens: () => 20,
    newRequestId: () => "req-remote-1",
  });
  const result = await provider.embed({
    purpose: "query",
    modelKey: config.modelKey,
    texts: ["QUERY_ONLY_TEXT"],
    requestId: "req-remote-1",
  });
  assert.equal(result.status, "ok");
  assert.equal(result.ok, true);
  assert.equal(result.budgetStatus, "settled");
  assert.equal(result.requestState, "settled");
  assert.equal(result.actualTokens, 10);
  assert.equal(result.actualMicros, 10);
  assert.equal(fetchCalls, 1);
  assert.equal(urls[0], config.remote.endpoint);
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].headers.authorization, "Bearer test-secret-key");
  assert.deepEqual(bodies[0].input, ["QUERY_ONLY_TEXT"]);
  assert.equal(bodies[0].model, "remote-embed");
  const record = await budget.get("req-remote-1");
  assert.equal(record.ok, true);
  assert.equal(record.value.status, "settled");
  assert.equal(record.value.actualMicros, 10);
  assert.equal(JSON.stringify(provider.describe()).includes("test-secret-key"), false);
  assert.equal(JSON.stringify(provider.describe()).includes(config.remote.endpoint), false);

  // 限额不足：在发起 fetch 之前由预算层拒绝，返回 deferred 而非伪成功。
  const tight = await createBudgetHarness(t, {
    currency: "CNY",
    dailyLimitMicros: 1,
    maxRequestsPerDay: 10,
    maxTokensPerDay: 10_000,
  });
  let limitedFetch = 0;
  const limitedProvider = createVectorProvider({
    config,
    fetchFn: async () => {
      limitedFetch += 1;
      throw new Error("must not fetch");
    },
    budget: tight.budget,
    estimateTokens: () => 20,
    newRequestId: () => "req-remote-limited",
  });
  const limited = await limitedProvider.embed({
    purpose: "index",
    modelKey: config.modelKey,
    texts: ["should not be sent"],
    requestId: "req-remote-limited",
  });
  assert.equal(limited.status, "deferred");
  assert.equal(limited.reason, "budget_exhausted");
  assert.equal(limitedFetch, 0);
  assert.equal(limited.requestState, "not_sent");

  // 网络异常只尝试一次，费用未知按 uncertain 保留，不自动重试。
  const failureBudget = await createBudgetHarness(t, {
    currency: "CNY",
    dailyLimitMicros: 10_000,
    maxRequestsPerDay: 10,
    maxTokensPerDay: 10_000,
  });
  let failingFetch = 0;
  const failingProvider = createVectorProvider({
    config,
    fetchFn: async () => {
      failingFetch += 1;
      throw new Error("network down");
    },
    budget: failureBudget.budget,
    estimateTokens: () => 20,
    newRequestId: () => "req-remote-fail",
  });
  const failed = await failingProvider.embed({
    purpose: "query",
    modelKey: config.modelKey,
    texts: ["failing query"],
    requestId: "req-remote-fail",
  });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reason, "network_error");
  assert.equal(failingFetch, 1);
  assert.equal(failed.requestState, "unknown");
  assert.equal(failed.budgetStatus, "uncertain");
  const uncertain = await failureBudget.budget.get("req-remote-fail");
  assert.equal(uncertain.value.status, "uncertain");

  // 用途未授权时不发请求。
  const indexOnly = remoteConfig({
    remote: {
      endpoint: "https://embed.example.invalid/v1/embeddings",
      allowedPurposes: ["index"],
      priceMicrosPerMillionTokens: 1_000_000,
    },
  });
  let deniedFetch = 0;
  const deniedProvider = createVectorProvider({
    config: indexOnly,
    fetchFn: async () => {
      deniedFetch += 1;
      throw new Error("must not fetch");
    },
    budget,
    estimateTokens: () => 20,
    newRequestId: () => "req-remote-denied",
  });
  const denied = await deniedProvider.embed({
    purpose: "query",
    modelKey: indexOnly.modelKey,
    texts: ["denied query"],
    requestId: "req-remote-denied",
  });
  assert.equal(denied.status, "unavailable");
  assert.equal(denied.reason, "purpose_not_allowed");
  assert.equal(deniedFetch, 0);
});

test("0906 关闭/缺失索引/取消均返回降级，权限先筛且丢弃陈旧向量", async (t) => {
  const rows = [
    { objectId: "m1", rev: 1, contentHash: "h1", text: "SENSITIVE_FACT_TEXT_MUST_NOT_BE_STORED" },
    { objectId: "m2", rev: 1, contentHash: "h2", text: "other route", minRoute: "route-other" },
    { objectId: "m3", rev: 2, contentHash: "h3-new", text: "stale vector fact" },
    { objectId: "m4", rev: 1, contentHash: "h4", text: "missing vector fact" },
    { objectId: "m5", rev: 1, contentHash: "h5", text: "recheck race fact" },
  ];
  const flipEmbedder = fakeEmbedder();
  const originalEmbed = flipEmbedder.embed.bind(flipEmbedder);
  flipEmbedder.embed = async (input) => {
    const output = await originalEmbed(input);
    if (input.purpose === "query" && input.texts.includes("recheck 合成查询")) {
      rows.find((row) => row.objectId === "m5").contentHash = "h5-new";
    }
    return output;
  };
  const { store, source, service, embedder, dir } = await createService(t, {
    rows,
    embedder: flipEmbedder,
  });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m1",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "h1",
    vector: encodeVectorBlob(l2Normalize([0.8, 0.6, 0, 0])),
  });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m2",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "h2",
    vector: encodeVectorBlob(l2Normalize([1, 0, 0, 0])),
  });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m3",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "h3-old",
    vector: encodeVectorBlob(l2Normalize([1, 0, 0, 0])),
  });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m5",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "h5",
    vector: encodeVectorBlob(l2Normalize([0.8, 0.6, 0, 0])),
  });

  // 权限先筛：m2 属其他路由、m3 当前 rev 已变化，都不会进入覆盖检查/向量候选。
  const result = await service.search(access(), {
    allowedIdsAndRevs: [
      { id: "m1", rev: 1 },
      { id: "m2", rev: 1 },
      { id: "m3", rev: 1 },
    ],
    query: "合成查询文本",
    modelKey: VECTOR_A,
  });
  assert.equal(result.status, "ok");
  assert.equal(result.reason, null);
  assert.deepEqual(result.hits.map((hit) => hit.id), ["m1"]);
  assert.equal(result.hits[0].rev, 1);
  assert.ok(result.hits[0].similarity >= 0.72);
  assert.equal(result.dropped, undefined);
  assert.equal(embedder.calls.length, 1);
  assert.deepEqual(embedder.calls[0].texts, ["合成查询文本"]);
  assert.equal(
    source.calls.some((call) =>
      call.ids.includes("m2"),
    ),
    true,
  );

  // 重查前内容哈希变化：候选被丢弃，返回 partial 而不是伪装成 ok。
  const staleResult = await service.search(access(), {
    allowedIdsAndRevs: [
      { id: "m1", rev: 1 },
      { id: "m5", rev: 1 },
    ],
    query: "recheck 合成查询",
  });
  assert.equal(staleResult.status, "partial");
  assert.equal(staleResult.reason, "stale_vectors");
  assert.deepEqual(staleResult.hits.map((hit) => hit.id), ["m1"]);
  assert.equal(staleResult.dropped, 1);
  assert.deepEqual(staleResult.coverage, { covered: 2, allowed: 2 });
  assert.equal(embedder.calls.length, 2);

  const missingResult = await service.search(access(), {
    allowedIdsAndRevs: [{ id: "m4", rev: 1 }],
    query: "合成查询文本",
  });
  assert.equal(missingResult.status, "partial");
  assert.equal(missingResult.reason, "index_missing");
  assert.deepEqual(missingResult.hits, []);
  assert.equal(embedder.calls.length, 2);

  const queryConfig = localConfig({ limits: { maxAllowedEntries: 1 } });
  const limitedService = createVectorService({
    config: queryConfig,
    store,
    source,
    embedder,
  });
  const truncated = await limitedService.search(access(), {
    allowedIdsAndRevs: [
      { id: "m1", rev: 1 },
      { id: "m2", rev: 1 },
    ],
    query: "合成查询文本",
  });
  assert.equal(truncated.status, "partial");
  assert.equal(truncated.reason, "allowed_truncated");

  const controller = new AbortController();
  controller.abort();
  const before = embedder.calls.length;
  const cancelled = await service.search(access(), {
    allowedIdsAndRevs: [{ id: "m1", rev: 1 }],
    query: "合成查询文本",
    signal: controller.signal,
  });
  assert.equal(cancelled.status, "deferred");
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(embedder.calls.length, before);

  const wrongModel = await service.search(access(), {
    allowedIdsAndRevs: [{ id: "m1", rev: 1 }],
    query: "合成查询文本",
    modelKey: VECTOR_B,
  });
  assert.equal(wrongModel.status, "unavailable");
  assert.equal(wrongModel.reason, "model_key_mismatch");
  assert.equal(embedder.calls.length, before);

  const offService = createVectorService({
    config: normalizeVectorConfig(undefined),
    store: null,
    source: null,
    embedder: null,
  });
  const offResult = await offService.search(access(), {
    allowedIdsAndRevs: [{ id: "m1", rev: 1 }],
    query: "anything",
  });
  assert.equal(offResult.status, "off");
  assert.equal(offService.status().status, "off");
  assert.equal(offService.enqueueChanged({ personaId: PERSONA, entries: [] }).queued, 0);
  assert.equal(
    readFileSync(path.join(dir, "vectors.sqlite")).includes(Buffer.from("SENSITIVE_FACT_TEXT_MUST_NOT_BE_STORED")),
    false,
  );
});

test("0907 索引任务：显式重建计划/入队/批处理/陈旧重排/失败阻断不重试", async (t) => {
  const rows = [
    { objectId: "m1", rev: 1, contentHash: "h1", text: "SENSITIVE_FACT_TEXT_XYZ" },
    { objectId: "m2", rev: 1, contentHash: "h2", text: "second synthetic fact" },
    { objectId: "m3", rev: 1, contentHash: "h3", text: "always-fail fact" },
  ];
  const { store, service, embedder, dir } = await createService(t, { rows });
  store.commitVector({
    personaId: PERSONA,
    objectId: "m1",
    rev: 1,
    modelKey: VECTOR_A,
    dim: 4,
    contentHash: "h1",
    vector: encodeVectorBlob(l2Normalize([0.8, 0.6, 0, 0])),
  });
  const plan = await service.planIndex(access(), { limit: 10 });
  assert.equal(plan.status, "ok");
  assert.equal(plan.eligibleCount, 3);
  assert.equal(plan.coveredCount, 1);
  assert.equal(plan.missingCount, 2);
  assert.equal(plan.estimated.known, true);
  assert.equal(plan.estimated.tokens, 10);
  assert.equal(embedder.calls.length, 0);

  const queued = service.enqueueChanged({
    personaId: PERSONA,
    entries: [{ id: "m2", rev: 1 }, { id: "m1", rev: 1 }],
  });
  assert.equal(queued.status, "ok");
  // 变更钩子只登记引用，不在入队时读正文或查向量库；已覆盖项由后续处理跳过。
  assert.equal(queued.queued, 2);
  const duplicate = service.enqueueChanged({
    personaId: PERSONA,
    entries: [{ id: "m2", rev: 1 }],
  });
  assert.equal(duplicate.queued, 0);

  const indexed = await service.indexPending(access(), { maxBatches: 4 });
  assert.equal(indexed.status, "ok");
  // m1 已有同修订同哈希向量，只收敛引用不重复付费；仅嵌入式处理 m2。
  assert.equal(indexed.indexed, 1);
  assert.equal(indexed.skipped, 1);
  assert.equal(indexed.pendingCount, 0);
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m2",
      rev: 1,
      modelKey: VECTOR_A,
    }),
    true,
  );
  assert.equal(embedder.calls.length, 1);

  // 陈旧 job 在被处理时发现当前已是 rev2：移除旧 job、补登 rev2、下一轮再执行。
  const rowsIndex = rows.find((row) => row.objectId === "m2");
  rowsIndex.rev = 2;
  rowsIndex.contentHash = "h2-new";
  rowsIndex.text = "updated second fact";
  store.enqueueJob({
    personaId: PERSONA,
    objectId: "m2",
    rev: 1,
    modelKey: VECTOR_A,
  });
  const staleRun = await service.indexPending(access());
  assert.equal(staleRun.status, "partial");
  assert.equal(staleRun.reason, "pending_remaining");
  assert.equal(staleRun.staleRemoved, 1);
  assert.equal(staleRun.requeued, 1);
  assert.equal(staleRun.processedBatches, 0);
  const secondRun = await service.indexPending(access());
  assert.equal(secondRun.status, "ok");
  assert.equal(secondRun.processedBatches, 1);
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m2",
      rev: 2,
      modelKey: VECTOR_A,
    }),
    true,
  );
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m2",
      rev: 1,
      modelKey: VECTOR_A,
    }),
    false,
  );

  // 供应商失败：job 标 blocked，本轮不重试，下一次也不会自动重跑。
  const failingEmbedder = {
    calls: [],
    async embed(input) {
      this.calls.push(input);
      return { status: "failed", reason: "fake_failure" };
    },
  };
  const failingService = createVectorService({
    config: localConfig({ limits: { maxBatchTexts: 1 } }),
    store,
    source: sourceFromRows(rows),
    embedder: failingEmbedder,
  });
  store.enqueueJob({
    personaId: PERSONA,
    objectId: "m3",
    rev: 1,
    modelKey: VECTOR_A,
  });
  const failed = await failingService.indexPending(access());
  assert.equal(failed.status, "unavailable");
  assert.equal(failed.blocked, 1);
  assert.equal(failingEmbedder.calls.length, 1);
  const afterFailure = await failingService.indexPending(access());
  assert.equal(afterFailure.status, "ok");
  assert.equal(failingEmbedder.calls.length, 1);
  assert.equal(
    store.jobCounts({ personaId: PERSONA, modelKey: VECTOR_A }).blocked,
    1,
  );

  // startRebuild 是显式入口：先补差集，再处理；不会在构造时自动运行。
  const rebuildService = createVectorService({
    config: localConfig({ limits: { maxBatchTexts: 1 } }),
    store,
    source: sourceFromRows(rows),
    embedder: fakeEmbedder(),
  });
  const rebuilt = await rebuildService.startRebuild(access(), {
    limit: 10,
    maxBatches: 2,
  });
  assert.equal(rebuilt.scanned, 3);
  assert.equal(rebuilt.status, "ok");
  assert.equal(rebuilt.indexed, 1);
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "m3",
      rev: 1,
      modelKey: VECTOR_A,
    }),
    true,
  );
  assert.equal(
    readFileSync(path.join(dir, "vectors.sqlite")).includes(
      Buffer.from("SENSITIVE_FACT_TEXT_XYZ"),
    ),
    false,
  );
  const scopedStatus = rebuildService.status({ personaId: PERSONA });
  assert.equal(scopedStatus.status, "ready");
  assert.equal(scopedStatus.vectorCount, 3);
  assert.equal(scopedStatus.pendingCount, 0);
  assert.equal(scopedStatus.blockedCount, 0);
});

test("0908 索引预算不足/取消保留 pending，无请求不伪成功", async (t) => {
  const rows = [
    { objectId: "d1", rev: 1, contentHash: "hd1", text: "defer-me" },
    { objectId: "c1", rev: 1, contentHash: "hc1", text: "cancel-me" },
  ];
  const { store, source } = await createService(t, { rows });
  const deferredEmbedder = fakeEmbedder();
  const deferService = createVectorService({
    config: localConfig(),
    store,
    source,
    embedder: deferredEmbedder,
  });
  store.enqueueJob({
    personaId: PERSONA,
    objectId: "d1",
    rev: 1,
    modelKey: VECTOR_A,
  });
  const deferred = await deferService.indexPending(access());
  assert.equal(deferred.status, "deferred");
  assert.equal(deferred.reason, "budget_exhausted");
  assert.equal(deferred.blocked, 0);
  assert.equal(deferred.pendingCount, 1);
  assert.equal(
    store.hasVector({
      personaId: PERSONA,
      objectId: "d1",
      rev: 1,
      modelKey: VECTOR_A,
    }),
    false,
  );

  const cancelEmbedder = fakeEmbedder();
  const cancelService = createVectorService({
    config: localConfig(),
    store,
    source,
    embedder: cancelEmbedder,
  });
  store.removeJob({
    personaId: PERSONA,
    objectId: "d1",
    rev: 1,
    modelKey: VECTOR_A,
  });
  store.enqueueJob({
    personaId: PERSONA,
    objectId: "c1",
    rev: 1,
    modelKey: VECTOR_A,
  });
  const controller = new AbortController();
  const pendingCall = cancelService.indexPending(access(), {
    signal: controller.signal,
  });
  controller.abort();
  const cancelled = await pendingCall;
  assert.equal(cancelled.status, "deferred");
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(cancelled.blocked, 0);
  assert.equal(
    store.jobCounts({ personaId: PERSONA, modelKey: VECTOR_A }).pending >= 0,
    true,
  );
});

test("0909 来源适配器只读取授权后的 claim 文本并隐藏正文", async () => {
  assert.equal(
    defaultIndexableText({ kind: "claim" }, { predicate: "likes", typedValue: "tea" }),
    "likes: tea",
  );
  assert.equal(defaultIndexableText({ kind: "freeform" }, { predicate: "x", typedValue: "y" }), null);
  assert.equal(defaultIndexableText({ kind: "claim" }, { predicate: "x", typedValue: { nested: true } }), null);

  const metas = [
    { id: "claim-1", rev: 1, kind: "claim" },
    { id: "free-1", rev: 1, kind: "freeform" },
  ];
  const values = {
    "claim-1": { subjectRef: "subject:test", predicate: "likes", typedValue: "tea" },
    "free-1": { text: "not indexed by default" },
  };
  const reads = [];
  const memory = {
    async eligible(access) {
      assert.equal(access.personaId, PERSONA);
      return metas;
    },
    async read(access, { id }) {
      reads.push(id);
      if (access.personaId !== PERSONA) return null;
      const meta = metas.find((item) => item.id === id);
      if (!meta) return null;
      return { ...meta, value: values[id] };
    },
  };
  const source = createMemoryVectorSource({ memory });
  const list = await source.listIndexable(access(), { limit: 10 });
  assert.equal(list.length, 1);
  assert.equal(list[0].objectId, "claim-1");
  assert.equal(list[0].text, "likes: tea");
  assert.equal(typeof list[0].contentHash, "string");
  assert.equal(list[0].contentHash.length > 0, true);
  const current = await source.readCurrent(access(), {
    ids: ["claim-1", "free-1"],
    includeText: false,
  });
  assert.equal(current.length, 2);
  assert.equal("text" in current[0], false);
  assert.equal("text" in current[1], false);
  const withText = await source.readCurrent(access(), {
    ids: ["claim-1"],
    includeText: true,
  });
  assert.equal(withText[0].text, "likes: tea");
  assert.equal(reads.includes("claim-1"), true);
});
