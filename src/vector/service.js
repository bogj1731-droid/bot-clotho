// 09-Vector：可选语义检索服务边界。
//
// 流程要点：
// 1. 关闭/缺失/扩展不可用直接降级，关键词/关系回忆不受影响。
// 2. 查询前先按 03 给出的 allowed(id,rev) 做权限复查，只有合法当前子集进入距离计算。
// 3. 只在合法集合内计算并重查当前修订/内容哈希；旧向量、撤回内容不返回。
// 4. 远程请求的预算/用途/超时/取消由 embedder（vector-provider）处理；本层不重试。
// 5. 派生库只写 ID/版本/哈希/模型空间/向量与内部账本，不写正文。

import { randomUUID } from "node:crypto";
import {
  isVectorPurposeAllowed,
  normalizeVectorConfig,
} from "./config.js";
import { encodeVectorBlob, l2Normalize } from "./vectors.js";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonNegativeIntOrNull(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function usageTokenCountFromUsage(usage) {
  if (!usage || typeof usage !== "object") return null;
  const total = nonNegativeIntOrNull(usage.total_tokens);
  if (total !== null) return total;
  const input = nonNegativeIntOrNull(usage.input_tokens ?? usage.prompt_tokens);
  const output = nonNegativeIntOrNull(usage.output_tokens ?? usage.completion_tokens);
  if (input !== null && output !== null) return input + output;
  if (input !== null) return input;
  return null;
}

function normalizeConfigInput(config) {
  if (
    isRecord(config) &&
    typeof config.status === "string" &&
    isRecord(config.limits) &&
    typeof config.enabled === "boolean"
  ) {
    return config;
  }
  return normalizeVectorConfig(config);
}

function normalizeAllowedEntries(raw, maxEntries) {
  const entries = [];
  const seen = new Set();
  const list = Array.isArray(raw) ? raw : [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawId = item.id ?? item.objectId;
    const rev = item.rev;
    if (typeof rawId !== "string" || !rawId.trim() || rawId.trim().length > 512) {
      continue;
    }
    if (!Number.isSafeInteger(rev) || rev < 0) continue;
    const id = rawId.trim();
    const token = `${id}\u0000${rev}`;
    if (seen.has(token)) continue;
    seen.add(token);
    entries.push({ id, rev });
  }
  const truncated = entries.length > maxEntries;
  return {
    entries: truncated ? entries.slice(0, maxEntries) : entries,
    truncated,
    valid: Array.isArray(raw),
  };
}

function noHits(partialReason, normalReason, extra = {}) {
  if (partialReason) {
    return {
      hits: [],
      status: "partial",
      reason: partialReason,
      ...extra,
    };
  }
  return { hits: [], status: "ok", reason: normalReason, ...extra };
}

function normalizeBatchLimit(value) {
  return Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export class VectorService {
  #config;
  #store;
  #source;
  #embedder;
  #newRequestId;

  constructor(options = {}) {
    if (!isRecord(options)) throw new TypeError("options 必须是对象");
    this.#config = normalizeConfigInput(options.config);
    this.#store = options.store ?? null;
    this.#source = options.source ?? null;
    this.#embedder = options.embedder ?? null;
    if (options.store && typeof options.store !== "object") {
      throw new TypeError("store 必须是对象或 null");
    }
    if (options.source && typeof options.source !== "object") {
      throw new TypeError("source 必须是对象或 null");
    }
    if (
      options.embedder &&
      (typeof options.embedder !== "object" ||
        typeof options.embedder.embed !== "function")
    ) {
      throw new TypeError("embedder 必须提供 embed(input)");
    }
    this.#newRequestId =
      options.newRequestId ?? (() => `vec_${randomUUID()}`);
    if (typeof this.#newRequestId !== "function") {
      throw new TypeError("newRequestId 必须是函数");
    }
  }

  get config() {
    return this.#config;
  }

  #gate() {
    const config = this.#config;
    if (!config || config.status === "off") {
      return {
        ok: false,
        status: "off",
        reason: config?.reason ?? "disabled",
      };
    }
    if (config.status !== "ready") {
      return {
        ok: false,
        status: "unavailable",
        reason: config?.reason ?? "config_unavailable",
      };
    }
    if (config.normalization !== "l2") {
      return { ok: false, status: "unavailable", reason: "normalization_unsupported" };
    }
    if (!this.#store) {
      return { ok: false, status: "unavailable", reason: "store_missing" };
    }
    if (this.#store.status !== "ready") {
      return {
        ok: false,
        status: "unavailable",
        reason: this.#store.reason
          ? `store_${this.#store.reason}`
          : "store_unavailable",
      };
    }
    if (!this.#embedder) {
      return { ok: false, status: "unavailable", reason: "embedder_missing" };
    }
    if (!this.#source || typeof this.#source.readCurrent !== "function") {
      return { ok: false, status: "unavailable", reason: "source_missing" };
    }
    return { ok: true };
  }

  #personaId(access) {
    if (typeof access?.personaId !== "string") return null;
    const trimmed = access.personaId.trim();
    return trimmed ? trimmed : null;
  }

  #nextRequestId() {
    const value = this.#newRequestId();
    if (typeof value !== "string" || !value.trim()) {
      throw new TypeError("requestId 生成失败");
    }
    return value.trim();
  }

  #recordEmbedding(purpose, itemCount, requestId, embedded) {
    if (!this.#store || typeof this.#store.recordCall !== "function") return;
    const embeddedStatus =
      typeof embedded?.status === "string" && embedded.status.trim()
        ? embedded.status
        : "failed";
    const reason =
      typeof embedded?.reason === "string" && embedded.reason.trim()
        ? embedded.reason
        : embeddedStatus === "ok"
          ? null
          : "embed_failed";
    const rawUsageTokens = embedded?.usageTokens;
    const usageTokens =
      nonNegativeIntOrNull(rawUsageTokens) ??
      usageTokenCountFromUsage(embedded?.usage);
    try {
      this.#store.recordCall({
        requestId,
        purpose,
        itemCount,
        status: embeddedStatus,
        reason,
        modelKey: this.#config.modelKey,
        budgetStatus:
          typeof embedded?.budgetStatus === "string"
            ? embedded.budgetStatus
            : null,
        actualMicros: nonNegativeIntOrNull(embedded?.actualMicros),
        actualTokens: nonNegativeIntOrNull(embedded?.actualTokens),
        usageTokens,
      });
    } catch {
      // 调用账本写入失败不应让已完成的检索退化成异常；预算账本仍是费用权威。
    }
  }

  #pendingCount(personaId) {
    try {
      const counts = this.#store.jobCounts({
        personaId,
        modelKey: this.#config.modelKey,
      });
      return Number.isSafeInteger(counts?.pending) ? counts.pending : null;
    } catch {
      return null;
    }
  }

  /**
   * 管理端可读状态；不返回 endpoint、密钥或模型请求正文。
   * 传入 { personaId } 时按当前模型空间统计该人格的向量/任务量。
   */
  status(scope = {}) {
    const config = this.#config;
    const out = {
      capability: "vector",
      status: config?.status ?? "off",
      reason: config?.reason ?? null,
      backend: config?.backend ?? null,
      modelKey: config?.modelKey ?? null,
      dimension: config?.dimension ?? null,
      minSimilarity: config?.minSimilarity ?? null,
      limits: config?.limits ? { ...config.limits } : null,
      purposes: [],
      storeStatus: null,
      storeReason: null,
      embedderConfigured: Boolean(this.#embedder),
      sourceConfigured: Boolean(this.#source),
      vectorCount: null,
      pendingCount: null,
      blockedCount: null,
      calls: null,
    };
    if (config?.status === "ready") {
      out.purposes = ["index", "query"].filter((purpose) =>
        isVectorPurposeAllowed(config, purpose),
      );
    }
    if (config?.status === "ready" && this.#store) {
      out.storeStatus = this.#store.status ?? null;
      out.storeReason = this.#store.reason ?? null;
      try {
        const filter = {};
        if (
          isRecord(scope) &&
          typeof scope.personaId === "string" &&
          scope.personaId.trim()
        ) {
          filter.personaId = scope.personaId.trim();
          filter.modelKey = config.modelKey;
        }
        const stats = this.#store.stats(filter);
        if (stats && typeof stats === "object") {
          out.vectorCount = nonNegativeIntOrNull(stats.vectorCount);
          out.pendingCount = nonNegativeIntOrNull(stats.pendingCount);
          out.blockedCount = nonNegativeIntOrNull(stats.blockedCount);
        }
      } catch {
        // 状态查询降级
      }
      try {
        const summary = this.#store.callSummary();
        if (summary && typeof summary === "object") out.calls = summary;
      } catch {
        // 状态查询降级
      }
      const gate = this.#gate();
      if (!gate.ok) {
        out.status = gate.status;
        out.reason = gate.reason;
      } else {
        out.status = "ready";
        out.reason = null;
      }
    } else if (!this.#store) {
      out.storeStatus = "missing";
    }
    return out;
  }

  /**
   * 语义检索。返回命中只带 id/rev/similarity；不返回正文或内部费用细节。
   * 传入 allowedIdsAndRevs 必须来自 03 的权限筛查结果；本层会再次按 ReadGate 复查。
   */
  async search(access, options = {}) {
    const config = this.#config;
    const gate = this.#gate();
    if (!gate.ok) return noHits(null, gate.reason, { status: gate.status });
    const personaId = this.#personaId(access);
    if (!personaId) {
      return noHits(null, "access_required", { status: "unavailable" });
    }
    const signal = options?.signal;
    const opts = isRecord(options) ? options : {};
    if (signal?.aborted === true) {
      return {
        hits: [],
        status: "deferred",
        reason: "cancelled",
        cancelled: true,
      };
    }
    if (!isVectorPurposeAllowed(config, "query")) {
      return noHits(null, "purpose_not_allowed", { status: "unavailable" });
    }
    if (opts.modelKey !== undefined && opts.modelKey !== config.modelKey) {
      return noHits(null, "model_key_mismatch", { status: "unavailable" });
    }

    const query = opts.query;
    if (typeof query !== "string" || query.trim().length === 0) {
      return noHits(null, "invalid_query", { status: "unavailable" });
    }
    if (
      query.length > config.limits.maxQueryChars ||
      query.length > config.limits.maxBatchChars
    ) {
      return noHits(null, "query_too_long", { status: "unavailable" });
    }

    const requestedLimit =
      opts.limit === undefined
        ? Math.min(5, config.limits.maxQueryCandidates)
        : opts.limit;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return noHits(null, "invalid_limit", { status: "unavailable" });
    }
    const effectiveLimit = Math.min(
      requestedLimit,
      config.limits.maxQueryCandidates,
    );
    let partialReason =
      requestedLimit > effectiveLimit ? "limit_truncated" : null;

    const allowed = normalizeAllowedEntries(
      opts.allowedIdsAndRevs,
      config.limits.maxAllowedEntries,
    );
    if (!allowed.valid) {
      return noHits(null, "invalid_allowed_set", { status: "unavailable" });
    }
    if (allowed.truncated) partialReason ??= "allowed_truncated";
    if (allowed.entries.length === 0) {
      return noHits(partialReason, "no_allowed_candidates", {
        ...(partialReason ? { allowedTruncated: allowed.truncated } : {}),
      });
    }

    // 权限先筛：未获准或已不是当前版本的条目不会进入后续距离计算。
    let currentRows;
    try {
      currentRows = await this.#source.readCurrent(access, {
        ids: allowed.entries.map((entry) => entry.id),
        includeText: false,
      });
    } catch {
      return noHits(null, "access_check_failed", { status: "unavailable" });
    }
    if (!Array.isArray(currentRows)) {
      return noHits(null, "access_check_failed", { status: "unavailable" });
    }
    const currentById = new Map(
      currentRows
        .filter(
          (row) =>
            row &&
            typeof row.objectId === "string" &&
            typeof row.rev === "number" &&
            typeof row.contentHash === "string",
        )
        .map((row) => [row.objectId, row]),
    );
    const allowedCurrent = [];
    for (const entry of allowed.entries) {
      const row = currentById.get(entry.id);
      if (!row || row.rev !== entry.rev) continue;
      allowedCurrent.push({
        objectId: entry.id,
        rev: row.rev,
        contentHash: row.contentHash,
      });
    }
    if (allowedCurrent.length === 0) {
      return noHits(partialReason, "no_allowed_candidates");
    }

    let coverageCount;
    try {
      coverageCount = this.#store.coverageCount({
        personaId,
        modelKey: config.modelKey,
        dim: config.dimension,
        entries: allowedCurrent,
      });
    } catch {
      return noHits(null, "index_query_failed", { status: "unavailable" });
    }
    if (!Number.isSafeInteger(coverageCount) || coverageCount <= 0) {
      return {
        hits: [],
        status: "partial",
        reason: "index_missing",
        coverage: { covered: 0, allowed: allowedCurrent.length },
      };
    }
    if (coverageCount < allowedCurrent.length) {
      partialReason ??= "index_incomplete";
    }

    if (signal?.aborted === true) {
      return {
        hits: [],
        status: "deferred",
        reason: "cancelled",
        cancelled: true,
      };
    }

    let requestId;
    try {
      requestId = this.#nextRequestId();
    } catch {
      return noHits(null, "request_id_failed", { status: "unavailable" });
    }
    let embedded;
    try {
      embedded = await this.#embedder.embed({
        purpose: "query",
        modelKey: config.modelKey,
        texts: [query],
        requestId,
        signal,
      });
    } catch {
      embedded = { status: "failed", reason: "embed_failed" };
    }
    this.#recordEmbedding("query", 1, requestId, embedded);

    if (!(embedded && embedded.status === "ok" && embedded.ok !== false)) {
      const upstreamStatus = embedded?.status;
      if (upstreamStatus === "deferred") {
        return {
          hits: [],
          status: "deferred",
          reason:
            typeof embedded?.reason === "string"
              ? embedded.reason
              : "budget_unavailable",
        };
      }
      if (upstreamStatus === "cancelled" || embedded?.cancelled === true) {
        return {
          hits: [],
          status: "deferred",
          reason: "cancelled",
          cancelled: true,
        };
      }
      if (upstreamStatus === "off") {
        return {
          hits: [],
          status: "off",
          reason:
            typeof embedded?.reason === "string" ? embedded.reason : "disabled",
        };
      }
      return {
        hits: [],
        status: "unavailable",
        reason:
          typeof embedded?.reason === "string" && embedded.reason.trim()
            ? embedded.reason
            : "embed_failed",
      };
    }

    const vectors = embedded.vectors;
    if (!Array.isArray(vectors) || vectors.length !== 1) {
      return noHits(null, "invalid_embedding", { status: "unavailable" });
    }
    let queryVector;
    try {
      const normalized = l2Normalize(vectors[0]);
      if (normalized.length !== config.dimension) {
        return noHits(null, "invalid_embedding_dimension", { status: "unavailable" });
      }
      queryVector = encodeVectorBlob(normalized);
    } catch {
      return noHits(null, "invalid_embedding", { status: "unavailable" });
    }

    let candidates;
    try {
      candidates = this.#store.topCandidates({
        personaId,
        modelKey: config.modelKey,
        dim: config.dimension,
        vector: queryVector,
        entries: allowedCurrent,
        limit: Math.min(
          config.limits.maxQueryCandidates,
          allowedCurrent.length,
        ),
      });
    } catch {
      return noHits(null, "candidate_query_failed", { status: "unavailable" });
    }
    if (!Array.isArray(candidates)) {
      return noHits(null, "candidate_query_failed", { status: "unavailable" });
    }
    const ranked = [];
    for (const candidate of candidates) {
      if (
        !candidate ||
        typeof candidate.objectId !== "string" ||
        !Number.isFinite(candidate.distance)
      ) {
        continue;
      }
      const similarity = 1 - candidate.distance;
      if (!(similarity >= config.minSimilarity)) continue;
      ranked.push({ ...candidate, similarity });
    }
    if (ranked.length === 0) {
      return noHits(partialReason, null, {
        ...(partialReason ? { coverage: { covered: coverageCount, allowed: allowedCurrent.length } } : {}),
      });
    }

    // 返回前重查当前修订与权限；旧哈希/旧版本一律丢弃，再从同批合法候选中补足。
    let recheckedRows;
    try {
      recheckedRows = await this.#source.readCurrent(access, {
        ids: ranked.map((candidate) => candidate.objectId),
        includeText: false,
      });
    } catch {
      return noHits(null, "access_recheck_failed", { status: "unavailable" });
    }
    if (!Array.isArray(recheckedRows)) {
      return noHits(null, "access_recheck_failed", { status: "unavailable" });
    }
    const recheckedById = new Map(
      recheckedRows
        .filter(
          (row) =>
            row &&
            typeof row.objectId === "string" &&
            typeof row.rev === "number" &&
            typeof row.contentHash === "string",
        )
        .map((row) => [row.objectId, row]),
    );
    const hits = [];
    let dropped = 0;
    for (const candidate of ranked) {
      if (hits.length >= effectiveLimit) break;
      const current = recheckedById.get(candidate.objectId);
      if (
        !current ||
        current.rev !== candidate.rev ||
        current.contentHash !== candidate.contentHash
      ) {
        dropped += 1;
        continue;
      }
      hits.push({
        id: candidate.objectId,
        rev: candidate.rev,
        similarity: candidate.similarity,
      });
    }
    if (dropped > 0) partialReason ??= "stale_vectors";
    if (partialReason) {
      return {
        hits,
        status: "partial",
        reason: partialReason,
        coverage: { covered: coverageCount, allowed: allowedCurrent.length },
        ...(dropped > 0 ? { dropped } : {}),
      };
    }
    return { hits, status: "ok", reason: null };
  }

  /**
   * 处理本地变更登记产生的待索引 job。每次显式调用最多处理 maxBatches 批；
   * 预算不足/取消保留 pending，供应商失败标记 blocked，均不自动重试。
   */
  async indexPending(access, options = {}) {
    const config = this.#config;
    const gate = this.#gate();
    const empty = {
      indexed: 0,
      blocked: 0,
      staleRemoved: 0,
      requeued: 0,
      skipped: 0,
      processedBatches: 0,
      pendingCount: null,
      cancelled: false,
    };
    if (!gate.ok) return { ...empty, status: gate.status, reason: gate.reason };
    const personaId = this.#personaId(access);
    if (!personaId) {
      return { ...empty, status: "unavailable", reason: "access_required" };
    }
    const opts = isRecord(options) ? options : {};
    if (!isVectorPurposeAllowed(config, "index")) {
      return { ...empty, status: "unavailable", reason: "purpose_not_allowed" };
    }
    if (opts.signal?.aborted === true) {
      return { ...empty, status: "deferred", reason: "cancelled", cancelled: true };
    }
    const requestedBatches =
      opts.maxBatches === undefined
        ? config.limits.maxBatchesPerRun
        : opts.maxBatches;
    const validBatches = normalizeBatchLimit(requestedBatches);
    if (validBatches === null) {
      return { ...empty, status: "unavailable", reason: "invalid_max_batches" };
    }
    const maxBatches = Math.min(validBatches, config.limits.maxBatchesPerRun);
    const jobScanLimit = Math.min(
      1000,
      Math.max(1, config.limits.maxBatchTexts * maxBatches * 2),
    );

    let jobs;
    try {
      jobs = this.#store.pendingJobs({
        personaId,
        modelKey: config.modelKey,
        limit: jobScanLimit,
      });
    } catch {
      return { ...empty, status: "unavailable", reason: "store_unavailable" };
    }
    if (!Array.isArray(jobs) || jobs.length === 0) {
      return {
        ...empty,
        status: "ok",
        reason: null,
        pendingCount: this.#pendingCount(personaId),
      };
    }

    let currentRows;
    try {
      currentRows = await this.#source.readCurrent(access, {
        ids: jobs.map((job) => job.objectId),
        includeText: true,
      });
    } catch {
      return { ...empty, status: "unavailable", reason: "access_check_failed" };
    }
    if (!Array.isArray(currentRows)) {
      return { ...empty, status: "unavailable", reason: "access_check_failed" };
    }
    const currentById = new Map(
      currentRows
        .filter((row) => row && typeof row.objectId === "string")
        .map((row) => [row.objectId, row]),
    );

    let blocked = 0;
    let staleRemoved = 0;
    let requeued = 0;
    let skipped = 0;
    const work = [];
    for (const job of jobs) {
      const ref = {
        personaId,
        objectId: job.objectId,
        rev: job.rev,
        modelKey: config.modelKey,
      };
      const current = currentById.get(job.objectId);
      if (!current) {
        try {
          this.#store.removeJob(ref);
        } catch {
          // ignore
        }
        staleRemoved += 1;
        continue;
      }
      if (current.rev !== job.rev) {
        try {
          this.#store.removeJob(ref);
          if (
            typeof current.text === "string" &&
            current.text.trim() &&
            current.text.length <= config.limits.maxBatchChars
          ) {
            const added = this.#store.enqueueJob({
              personaId,
              objectId: current.objectId,
              rev: current.rev,
              modelKey: config.modelKey,
            });
            if (added?.addedOrRequeued) requeued += 1;
          }
        } catch {
          // ignore
        }
        staleRemoved += 1;
        continue;
      }
      if (
        typeof current.text !== "string" ||
        current.text.trim().length === 0
      ) {
        try {
          this.#store.removeJob(ref);
        } catch {
          // ignore
        }
        skipped += 1;
        continue;
      }
      if (current.text.length > config.limits.maxBatchChars) {
        try {
          this.#store.markJobBlocked({ ...ref, reason: "text_too_long" });
        } catch {
          // ignore
        }
        blocked += 1;
        continue;
      }
      if (
        typeof current.contentHash !== "string" ||
        current.contentHash.length === 0
      ) {
        try {
          this.#store.markJobBlocked({ ...ref, reason: "content_hash_missing" });
        } catch {
          // ignore
        }
        blocked += 1;
        continue;
      }
      // 已覆盖同一修订/模型空间且内容哈希一致的引用不重复付费嵌入；
      // 早先的重复登记在这里收敛，随后按改写/失败规则继续处理。
      let covered;
      try {
        covered = this.#store.hasVector({
          ...ref,
          contentHash: current.contentHash,
        });
      } catch {
        return { ...empty, status: "unavailable", reason: "store_unavailable" };
      }
      if (covered) {
        try {
          this.#store.removeJob(ref);
        } catch {
          // ignore
        }
        skipped += 1;
        continue;
      }
      work.push({
        objectId: job.objectId,
        rev: job.rev,
        contentHash: current.contentHash,
        text: current.text,
      });
    }

    const batches = [];
    let batch = [];
    let batchChars = 0;
    for (const item of work) {
      if (
        batch.length > 0 &&
        (batch.length >= config.limits.maxBatchTexts ||
          batchChars + item.text.length > config.limits.maxBatchChars)
      ) {
        batches.push(batch);
        batch = [];
        batchChars = 0;
      }
      batch.push(item);
      batchChars += item.text.length;
    }
    if (batch.length > 0) batches.push(batch);

    let indexed = 0;
    let processedBatches = 0;
    let cancelled = false;
    let deferredReason = null;
    let providerFailure = null;

    for (const currentBatch of batches) {
      if (processedBatches >= maxBatches) break;
      if (opts.signal?.aborted === true) {
        cancelled = true;
        break;
      }
      let requestId;
      try {
        requestId = this.#nextRequestId();
      } catch {
        providerFailure = { reason: "request_id_failed" };
        break;
      }
      let embedded;
      try {
        embedded = await this.#embedder.embed({
          purpose: "index",
          modelKey: config.modelKey,
          texts: currentBatch.map((item) => item.text),
          requestId,
          signal: opts.signal,
        });
      } catch {
        embedded = { status: "failed", reason: "embed_failed" };
      }
      processedBatches += 1;
      this.#recordEmbedding("index", currentBatch.length, requestId, embedded);

      if (!(embedded && embedded.status === "ok" && embedded.ok !== false)) {
        if (embedded?.status === "deferred") {
          deferredReason = embedded.reason ?? "budget_unavailable";
          break;
        }
        if (
          embedded?.status === "cancelled" ||
          embedded?.cancelled === true
        ) {
          cancelled = true;
          break;
        }
        const reason =
          typeof embedded?.reason === "string" && embedded.reason.trim()
            ? `embed_${embedded.reason}`
            : "embed_failed";
        for (const item of currentBatch) {
          try {
            this.#store.markJobBlocked({
              personaId,
              objectId: item.objectId,
              rev: item.rev,
              modelKey: config.modelKey,
              reason,
            });
          } catch {
            // ignore
          }
        }
        blocked += currentBatch.length;
        providerFailure = { reason: embedded?.reason ?? "embed_failed" };
        break;
      }

      const vectors = embedded.vectors;
      if (!Array.isArray(vectors) || vectors.length !== currentBatch.length) {
        for (const item of currentBatch) {
          try {
            this.#store.markJobBlocked({
              personaId,
              objectId: item.objectId,
              rev: item.rev,
              modelKey: config.modelKey,
              reason: "invalid_vector_count",
            });
          } catch {
            // ignore
          }
        }
        blocked += currentBatch.length;
        providerFailure = { reason: "invalid_vector_count" };
        break;
      }
      let encodedVectors;
      try {
        encodedVectors = vectors.map((vector) => {
          const normalized = l2Normalize(vector);
          if (normalized.length !== config.dimension) {
            throw new TypeError("dimension mismatch");
          }
          return encodeVectorBlob(normalized);
        });
      } catch {
        for (const item of currentBatch) {
          try {
            this.#store.markJobBlocked({
              personaId,
              objectId: item.objectId,
              rev: item.rev,
              modelKey: config.modelKey,
              reason: "invalid_vector",
            });
          } catch {
            // ignore
          }
        }
        blocked += currentBatch.length;
        providerFailure = { reason: "invalid_vector" };
        break;
      }

      // 晚回结果写回前再次确认权限、当前修订与内容哈希；仅提交仍匹配的条目。
      let postRows;
      try {
        postRows = await this.#source.readCurrent(access, {
          ids: currentBatch.map((item) => item.objectId),
          includeText: false,
        });
      } catch {
        providerFailure = { reason: "access_recheck_failed" };
        break;
      }
      if (!Array.isArray(postRows)) {
        providerFailure = { reason: "access_recheck_failed" };
        break;
      }
      const postById = new Map(
        postRows
          .filter((row) => row && typeof row.objectId === "string")
          .map((row) => [row.objectId, row]),
      );

      try {
        for (let i = 0; i < currentBatch.length; i += 1) {
          const item = currentBatch[i];
          const current = postById.get(item.objectId);
          const stillCurrent =
            current &&
            current.rev === item.rev &&
            current.contentHash === item.contentHash;
          if (!stillCurrent) {
            this.#store.removeJob({
              personaId,
              objectId: item.objectId,
              rev: item.rev,
              modelKey: config.modelKey,
            });
            staleRemoved += 1;
            if (
              current &&
              current.rev !== item.rev &&
              typeof current.rev === "number"
            ) {
              const added = this.#store.enqueueJob({
                personaId,
                objectId: item.objectId,
                rev: current.rev,
                modelKey: config.modelKey,
              });
              if (added?.addedOrRequeued) requeued += 1;
            }
            continue;
          }
          this.#store.commitVector({
            personaId,
            objectId: item.objectId,
            rev: item.rev,
            modelKey: config.modelKey,
            dim: config.dimension,
            contentHash: item.contentHash,
            vector: encodedVectors[i],
          });
          indexed += 1;
        }
      } catch {
        providerFailure = { reason: "store_write_failed" };
        break;
      }
    }

    const pendingCount = this.#pendingCount(personaId);
    if (cancelled) {
      return {
        ...empty,
        status: "deferred",
        reason: "cancelled",
        cancelled: true,
        indexed,
        blocked,
        staleRemoved,
        requeued,
        skipped,
        processedBatches,
        pendingCount,
      };
    }
    if (deferredReason !== null) {
      return {
        ...empty,
        status: "deferred",
        reason: deferredReason,
        indexed,
        blocked,
        staleRemoved,
        requeued,
        skipped,
        processedBatches,
        pendingCount,
      };
    }
    if (providerFailure !== null) {
      return {
        ...empty,
        status: "unavailable",
        reason: providerFailure.reason,
        indexed,
        blocked,
        staleRemoved,
        requeued,
        skipped,
        processedBatches,
        pendingCount,
      };
    }
    if (pendingCount !== null && pendingCount > 0) {
      return {
        ...empty,
        status: "partial",
        reason: "pending_remaining",
        indexed,
        blocked,
        staleRemoved,
        requeued,
        skipped,
        processedBatches,
        pendingCount,
      };
    }
    return {
      ...empty,
      status: "ok",
      reason: null,
      indexed,
      blocked,
      staleRemoved,
      requeued,
      skipped,
      processedBatches,
      pendingCount,
    };
  }

  /**
   * 重建前只读计划：合法范围、待处理量、可计算的预计成本；不发模型请求。
   */
  async planIndex(access, options = {}) {
    const config = this.#config;
    const gate = this.#gate();
    const empty = {
      eligibleCount: 0,
      missingCount: 0,
      coveredCount: 0,
      pendingCount: 0,
      blockedCount: 0,
      estimated: { known: false, tokens: null, micros: null, currency: null },
      truncated: false,
    };
    if (!gate.ok) return { ...empty, status: gate.status, reason: gate.reason };
    const personaId = this.#personaId(access);
    if (!personaId) {
      return { ...empty, status: "unavailable", reason: "access_required" };
    }
    if (!isVectorPurposeAllowed(config, "index")) {
      return { ...empty, status: "unavailable", reason: "purpose_not_allowed" };
    }
    if (typeof this.#source.listIndexable !== "function") {
      return { ...empty, status: "unavailable", reason: "source_missing" };
    }
    const opts = isRecord(options) ? options : {};
    const requestedLimit =
      opts.limit === undefined
        ? config.limits.maxAllowedEntries
        : opts.limit;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return { ...empty, status: "unavailable", reason: "invalid_limit" };
    }
    const limit = Math.min(requestedLimit, config.limits.maxAllowedEntries);
    let rows;
    try {
      rows = await this.#source.listIndexable(access, { limit });
    } catch {
      return { ...empty, status: "unavailable", reason: "access_read_failed" };
    }
    if (!Array.isArray(rows)) {
      return { ...empty, status: "unavailable", reason: "access_read_failed" };
    }
    const missing = [];
    let covered = 0;
    for (const row of rows) {
      let has;
      try {
        has = this.#store.hasVector({
          personaId,
          objectId: row.objectId,
          rev: row.rev,
          modelKey: config.modelKey,
          contentHash: row.contentHash,
        });
      } catch {
        return { ...empty, status: "unavailable", reason: "store_unavailable" };
      }
      if (has) covered += 1;
      else missing.push(row);
    }
    let counts = null;
    try {
      counts = this.#store.jobCounts({
        personaId,
        modelKey: config.modelKey,
      });
    } catch {
      counts = null;
    }
    let estimated = {
      known: false,
      tokens: null,
      micros: null,
      currency: null,
    };
    if (missing.length === 0) {
      estimated = {
        known: true,
        tokens: 0,
        micros: 0,
        currency: config.backend === "remote" ? config.currency : null,
      };
    } else if (typeof this.#embedder.estimate === "function") {
      try {
        const estimate = this.#embedder.estimate({
          purpose: "index",
          texts: missing.map((row) => row.text),
        });
        if (estimate?.known === true) {
          estimated = {
            known: true,
            tokens: nonNegativeIntOrNull(estimate.tokens),
            micros: nonNegativeIntOrNull(estimate.micros),
            currency:
              typeof estimate.currency === "string" ? estimate.currency : null,
          };
        }
      } catch {
        // 估算未知保持 null
      }
    }
    const truncated = rows.length >= limit || requestedLimit > limit;
    return {
      status: truncated ? "partial" : "ok",
      reason: truncated ? "range_limited" : null,
      eligibleCount: rows.length,
      missingCount: missing.length,
      coveredCount: covered,
      pendingCount: Number.isSafeInteger(counts?.pending) ? counts.pending : 0,
      blockedCount: Number.isSafeInteger(counts?.blocked) ? counts.blocked : 0,
      estimated,
      truncated,
    };
  }

  /**
   * 显式启动重建：先按当前合法清单补登差集 job，再处理有限批次数。
   * 构造和恢复流程不会自动调用本方法。
   */
  async startRebuild(access, options = {}) {
    const config = this.#config;
    const gate = this.#gate();
    if (!gate.ok) {
      return {
        enqueued: 0,
        scanned: 0,
        status: gate.status,
        reason: gate.reason,
      };
    }
    const personaId = this.#personaId(access);
    if (!personaId) {
      return { enqueued: 0, scanned: 0, status: "unavailable", reason: "access_required" };
    }
    if (!isVectorPurposeAllowed(config, "index")) {
      return { enqueued: 0, scanned: 0, status: "unavailable", reason: "purpose_not_allowed" };
    }
    const opts = isRecord(options) ? options : {};
    if (opts.signal?.aborted === true) {
      return {
        enqueued: 0,
        scanned: 0,
        status: "deferred",
        reason: "cancelled",
        cancelled: true,
      };
    }
    if (typeof this.#source.listIndexable !== "function") {
      return { enqueued: 0, scanned: 0, status: "unavailable", reason: "source_missing" };
    }
    const requestedLimit =
      opts.limit === undefined
        ? config.limits.maxAllowedEntries
        : opts.limit;
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      return { enqueued: 0, scanned: 0, status: "unavailable", reason: "invalid_limit" };
    }
    const limit = Math.min(requestedLimit, config.limits.maxAllowedEntries);
    let rows;
    try {
      rows = await this.#source.listIndexable(access, { limit });
    } catch {
      return { enqueued: 0, scanned: 0, status: "unavailable", reason: "access_read_failed" };
    }
    if (!Array.isArray(rows)) {
      return { enqueued: 0, scanned: 0, status: "unavailable", reason: "access_read_failed" };
    }
    let enqueued = 0;
    for (const row of rows) {
      if (
        !row ||
        typeof row.objectId !== "string" ||
        !Number.isSafeInteger(row.rev) ||
        typeof row.contentHash !== "string"
      ) {
        continue;
      }
      let has;
      try {
        has = this.#store.hasVector({
          personaId,
          objectId: row.objectId,
          rev: row.rev,
          modelKey: config.modelKey,
          contentHash: row.contentHash,
        });
      } catch {
        return { enqueued, scanned: rows.length, status: "unavailable", reason: "store_unavailable" };
      }
      if (has) continue;
      try {
        const added = this.#store.enqueueJob({
          personaId,
          objectId: row.objectId,
          rev: row.rev,
          modelKey: config.modelKey,
        });
        if (added?.addedOrRequeued) enqueued += 1;
      } catch {
        // 单条失败不阻断其余差集登记
      }
    }
    const indexedResult = await this.indexPending(access, {
      maxBatches: opts.maxBatches,
      signal: opts.signal,
    });
    return {
      ...indexedResult,
      enqueued,
      scanned: rows.length,
      truncated: rows.length >= limit || requestedLimit > limit,
    };
  }

  /**
   * 本地变更钩子只登记 (persona,id,rev,modelKey) 引用；不读正文、不发请求。
   * 是否合法/可索引在 indexPending 里按当前 ReadGate 再查。
   */
  enqueueChanged({ personaId, entries } = {}) {
    const gate = this.#gate();
    if (!gate.ok) return { status: gate.status, reason: gate.reason, queued: 0 };
    if (!isVectorPurposeAllowed(this.#config, "index")) {
      return { status: "unavailable", reason: "purpose_not_allowed", queued: 0 };
    }
    if (typeof personaId !== "string" || !personaId.trim()) {
      return { status: "unavailable", reason: "persona_id_required", queued: 0 };
    }
    if (!Array.isArray(entries)) {
      return { status: "unavailable", reason: "invalid_entries", queued: 0 };
    }
    let queued = 0;
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      const rawId = entry.id ?? entry.objectId;
      if (
        typeof rawId !== "string" ||
        !rawId.trim() ||
        rawId.trim().length > 512 ||
        !Number.isSafeInteger(entry.rev) ||
        entry.rev < 0
      ) {
        continue;
      }
      try {
        const added = this.#store.enqueueJob({
          personaId: personaId.trim(),
          objectId: rawId.trim(),
          rev: entry.rev,
          modelKey: this.#config.modelKey,
        });
        if (added?.addedOrRequeued) queued += 1;
      } catch {
        // 单条失败继续
      }
    }
    return { status: "ok", reason: null, queued };
  }
}

export function createVectorService(options) {
  return new VectorService(options);
}
