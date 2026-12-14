/**
 * 异步媒体生成任务服务（阶段 11-Media）。
 *
 * 覆盖视频等需要“启动—轮询—取消/过期”的生成任务，语义与现有
 * MediaGenerationService 保持一致：
 * - 默认关闭；发起前同时检查生成能力与目标平台投递能力。平台不支持时
 *   在 provider 调用和预算预占之前就拒绝（平台不支持时生成前拒绝）。
 * - 受理后先落 accepted 再调用 provider；受理状态未知不自动重发，只能
 *   轮询既有 provider job id。受理被明确拒绝才释放预算。
 * - 成功只表示资源/产物可用（resourceReady），绝不表示聊天 sent 或空间
 *   published；投递由 MediaDeliveryService 单独记录回执。
 * - 取消/过期不退款；真实费用未知时保持 uncertain，不按 0 计。
 */

import { createHash, randomUUID } from "node:crypto";

import {
  createMediaCapabilityRegistry,
} from "../extensions/media-capabilities.js";

const JOB_KINDS = new Set(["image", "audio", "video"]);
const JOB_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/u;
const REQUEST_ID_PATTERN = /^[A-Za-z0-9_.:-]{1,160}$/u;
const TERMINAL_STATUSES = new Set([
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
  "expired",
]);

function nowMs(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
  return date.getTime();
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function normalizeKeys(value) {
  if (!Array.isArray(value)) return [];
  const keys = [];
  for (const item of value) {
    const key = String(item ?? "").trim();
    if (!key || key.length > 4096 || keys.includes(key)) continue;
    keys.push(key);
    if (keys.length >= 64) break;
  }
  return keys;
}

function safeMicros(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export class MediaJobService {
  constructor({
    store,
    provider = null,
    artifacts,
    capabilities = createMediaCapabilityRegistry(),
    budget = null,
    now = Date.now,
    logger = null,
    channel = "onebot",
    resourceTtlMs = 60 * 60 * 1000,
    maxPromptChars = 1000,
  } = {}) {
    if (!store || typeof store.createJob !== "function") {
      throw new TypeError("store 必须提供 createJob");
    }
    if (!artifacts || typeof artifacts.saveGenerated !== "function") {
      throw new TypeError("artifacts 必须提供 saveGenerated");
    }
    this.store = store;
    this.provider = provider;
    this.artifacts = artifacts;
    this.capabilities = capabilities;
    this.budget = budget;
    this.now = now;
    this.logger = logger;
    this.channel = channel;
    this.resourceTtlMs = resourceTtlMs;
    this.maxPromptChars = maxPromptChars;
  }

  #budgetRequestId(jobId) {
    return `media-job:${jobId}:1`;
  }

  #resourceReady(job) {
    return job.status === "succeeded" && Boolean(job.artifactId ?? job.resourceId);
  }

  #summary(job, { providerCalls = 0, platformCalls = 0 } = {}) {
    return {
      jobId: job.jobId,
      requestId: job.requestId,
      status: job.status,
      kind: job.kind,
      target: job.target,
      providerJobId: job.providerJobId,
      resourceReady: this.#resourceReady(job),
      resourceId: job.resourceId ?? null,
      artifactId: job.artifactId ?? null,
      sent: false,
      published: false,
      budgetState: job.budgetState,
      actualMicros: job.actualMicros,
      estimated: job.estimated,
      errorCode: job.errorCode ?? null,
      providerCalls,
      platformCalls,
    };
  }

  #resultFor(job) {
    const base = this.#summary(job);
    switch (job.status) {
      case "succeeded":
        return {
          ok: true,
          code: "generated",
          accepted: true,
          ...base,
          sent: false,
          published: false,
          resourceReady: true,
        };
      case "accepted":
        return { ok: true, code: "accepted", accepted: true, ...base };
      case "pending":
        return { ok: true, code: "pending", accepted: true, ...base };
      case "ready":
        return { ok: true, code: "ready", accepted: true, ...base };
      case "failed":
        return { ok: false, code: "failed", accepted: true, ...base, error: job.errorCode };
      case "cancelled":
        return { ok: false, code: "cancelled", accepted: job.providerJobId !== null, ...base };
      case "expired":
        return { ok: false, code: "expired", accepted: true, ...base };
      case "unknown":
      default:
        return { ok: false, code: "unknown", accepted: true, ...base, error: job.errorCode };
    }
  }

  #budgetFailedResult(errorCode, extra = {}) {
    return {
      ok: false,
      code: errorCode,
      accepted: false,
      status: "failed",
      sent: false,
      published: false,
      resourceReady: false,
      providerCalls: 0,
      platformCalls: 0,
      ...extra,
    };
  }

  /**
   * 结算已知实际/按配置估计的费用；只结算一次。
   */
  async #settleKnown(job, { actualMicros, estimated = true, providerUsage = null, outputBytes = null, outcome = null } = {}) {
    if (job.budgetState === "settled" || job.budgetState === "released") {
      return { settled: false, already: true, budgetState: job.budgetState, actualMicros: job.actualMicros };
    }
    const micros = safeMicros(actualMicros);
    if (micros === null) {
      return this.#settleUnknown(job, { outcome, providerUsage });
    }
    let updated = job;
    if (this.budget) {
      const usage = {
        kind: job.kind,
        ...(outcome ? { outcome } : {}),
        estimated: Boolean(estimated),
        ...(outputBytes !== null ? { outputBytes } : {}),
      };
      let result;
      try {
        result = await this.budget.settle(this.#budgetRequestId(job.jobId), {
          actualMicros: micros,
          usage,
        });
      } catch (error) {
        result = { ok: false, code: "budget_error", message: error?.message ?? String(error) };
      }
      if (!result || result.ok !== true) {
        updated =
          this.store.markUncertain(job.jobId, { now: nowMs(this.now) }) ?? job;
        return {
          settled: false,
          budgetState: updated.budgetState,
          error: result?.code ?? "budget_error",
        };
      }
    }
    const changed = this.store.settleBudget({
      jobId: job.jobId,
      actualMicros: micros,
      estimated,
      providerUsage,
      outputBytes,
      now: nowMs(this.now),
    });
    updated = this.store.getJob(job.jobId) ?? job;
    return {
      settled: changed,
      already: !changed && updated.budgetState === "settled",
      budgetState: updated.budgetState,
      actualMicros: updated.actualMicros,
    };
  }

  async #settleUnknown(job, { outcome = "unknown", providerUsage = null } = {}) {
    if (job.budgetState === "settled" || job.budgetState === "released") {
      return { settled: false, already: true, budgetState: job.budgetState, uncertain: false };
    }
    if (this.budget) {
      try {
        await this.budget.settle(this.#budgetRequestId(job.jobId), {
          usage: { kind: job.kind, outcome },
        });
      } catch {
        // 费用未知仍保持 uncertain，不因预算调用失败改写成 0。
      }
    }
    const updated = this.store.markUncertain(job.jobId, { now: nowMs(this.now) }) ?? job;
    if (providerUsage !== null) {
      this.store.updateJob(job.jobId, { providerUsageJson: JSON.stringify(providerUsage) });
    }
    return { settled: false, budgetState: "uncertain", uncertain: true, actualMicros: updated.actualMicros };
  }

  async #release(job, errorCode = null) {
    if (job.budgetState === "settled" || job.budgetState === "released") {
      return { released: false, already: true, budgetState: job.budgetState };
    }
    if (this.budget) {
      let result;
      try {
        result = await this.budget.settle(this.#budgetRequestId(job.jobId), {
          confirmedNotAccepted: true,
        });
      } catch (error) {
        result = { ok: false, code: "budget_error", message: error?.message ?? String(error) };
      }
      if (!result || result.ok !== true) {
        const updated = this.store.markUncertain(job.jobId, { now: nowMs(this.now) }) ?? job;
        if (errorCode) {
          this.store.updateJob(job.jobId, { errorCode });
        }
        return { released: false, budgetState: updated.budgetState, error: result?.code ?? "budget_error" };
      }
    }
    const changed = this.store.releaseBudget(job.jobId, { now: nowMs(this.now) });
    if (errorCode) {
      this.store.updateJob(job.jobId, { errorCode });
    }
    return { released: changed || !this.budget, budgetState: "released", actualMicros: null };
  }

  #getProvider(override = null) {
    return override ?? this.provider;
  }

  async start({
    requestId = null,
    jobId = null,
    kind = "video",
    prompt = "",
    config = null,
    access = null,
    event = null,
    routeId = null,
    sourceKeys = null,
    turnId = null,
    target = "chat",
    edge = null,
    channel = null,
    ttlMs = undefined,
    expiresAt = undefined,
    now = null,
    provider = null,
  } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    if (!JOB_KINDS.has(kind)) {
      return { ok: false, code: "invalid_media", accepted: false, providerCalls: 0, platformCalls: 0 };
    }
    if (typeof prompt !== "string" || !prompt.trim() || prompt.trim().length > this.maxPromptChars) {
      return { ok: false, code: "invalid_prompt", accepted: false, providerCalls: 0, platformCalls: 0 };
    }
    const cleanPrompt = prompt.trim();
    const cleanRoute =
      (typeof routeId === "string" && routeId.trim()) ||
      (typeof access?.routeId === "string" && access.routeId.trim()) ||
      null;
    if (!cleanRoute) {
      return { ok: false, code: "no_access", accepted: false, providerCalls: 0, platformCalls: 0 };
    }
    const channelName = channel ?? event?.channel ?? this.channel;
    const cleanRequestId =
      requestId ?? event?.ledgerEventId ?? null;
    if (cleanRequestId !== null && !REQUEST_ID_PATTERN.test(String(cleanRequestId))) {
      return { ok: false, code: "invalid_request", accepted: false, providerCalls: 0, platformCalls: 0 };
    }
    if (jobId !== null && !JOB_ID_PATTERN.test(String(jobId))) {
      return { ok: false, code: "invalid_job", accepted: false, providerCalls: 0, platformCalls: 0 };
    }
    // 重复请求：同 request/job 已有记录时直接返回现状，不发起第二次 provider 调用。
    if (cleanRequestId !== null) {
      const existingByRequest = this.store.findByRequest(String(cleanRequestId));
      if (existingByRequest) {
        return { ...this.#resultFor(existingByRequest), duplicate: true, providerCalls: 0, platformCalls: 0 };
      }
    }
    if (jobId !== null) {
      const existingById = this.store.getJob(String(jobId));
      if (existingById) {
        return { ...this.#resultFor(existingById), duplicate: true, providerCalls: 0, platformCalls: 0 };
      }
    }
    const preflight = this.capabilities.generationForDelivery({
      kind,
      target,
      config,
      channel: channelName,
      edge,
      budgetAvailable: Boolean(this.budget),
    });
    if (!preflight.available) {
      return {
        ok: false,
        code: preflight.reason,
        accepted: false,
        error: preflight.message,
        status: "disabled",
        sent: false,
        published: false,
        resourceReady: false,
        providerCalls: 0,
        platformCalls: 0,
        generation: preflight.generation,
        delivery: preflight.delivery,
      };
    }
    const activeProvider = this.#getProvider(provider);
    if (!activeProvider || typeof activeProvider.start !== "function") {
      return {
        ok: false,
        code: "provider_unavailable",
        accepted: false,
        error: "未配置视频生成 provider。",
        providerCalls: 0,
        platformCalls: 0,
      };
    }
    const providerConfig = config?.mediaGeneration?.[kind] ?? {};
    const priceMicros = providerConfig.priceMicrosPerRequest;
    const currency = config?.budget?.currency ?? null;
    const keys = normalizeKeys(sourceKeys ?? access?.sourceKeys ?? []);
    const effectiveTtl =
      ttlMs === undefined ? this.resourceTtlMs : ttlMs;
    let expiryMs;
    if (expiresAt !== undefined && expiresAt !== null) {
      expiryMs = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number(expiresAt);
      if (!Number.isFinite(expiryMs)) {
        return { ok: false, code: "invalid_expiry", accepted: false, providerCalls: 0, platformCalls: 0 };
      }
    } else if (effectiveTtl === null) {
      expiryMs = null;
    } else {
      expiryMs = at + Math.max(0, Number(effectiveTtl));
    }
    const finalJobId = jobId ?? `mgj_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const finalRequestId = cleanRequestId ?? `media-job:${finalJobId}`;
    const created = this.store.createJob({
      jobId: finalJobId,
      requestId: finalRequestId,
      routeId: cleanRoute,
      turnId: turnId ?? access?.turnId ?? null,
      kind,
      provider: preflight.generation.providerId ?? kind,
      model: providerConfig.model,
      target,
      audience: access?.audience ?? null,
      promptHash: createHash("sha256").update(cleanPrompt).digest("hex"),
      promptChars: cleanPrompt.length,
      sourceKeys: keys,
      priceMicros,
      currency,
      resourceTtlMs: effectiveTtl,
      expiresAt: expiryMs,
      now: at,
    });
    if (!created.ok) {
      if (created.reason === "duplicate_request") {
        const existing = this.store.findByRequest(finalRequestId);
        if (existing) {
          return { ...this.#resultFor(existing), duplicate: true, providerCalls: 0, platformCalls: 0 };
        }
      }
      return { ok: false, code: created.reason ?? "invalid_job", accepted: false, providerCalls: 0, platformCalls: 0 };
    }
    let job = created.job;
    const budgetRequestId = this.#budgetRequestId(finalJobId);
    try {
      const reserved = await this.budget.reserve({
        requestId: budgetRequestId,
        bucket: "media",
        routeId: cleanRoute,
        turnId: turnId ?? access?.turnId ?? null,
        currency,
        reservedMicros: priceMicros,
        reservedTokens: null,
      });
      if (!reserved || reserved.ok !== true) {
        this.store.updateJob(finalJobId, {
          status: "failed",
          errorCode: "budget_denied",
        });
        return this.#budgetFailedResult("budget_denied", {
          jobId: finalJobId,
          error: reserved?.message ?? reserved?.code ?? "预算不足",
          budgetCode: reserved?.code ?? null,
        });
      }
    } catch (error) {
      this.store.updateJob(finalJobId, { status: "failed", errorCode: "budget_error" });
      return this.#budgetFailedResult("budget_denied", {
        jobId: finalJobId,
        error: error?.message ?? String(error),
      });
    }
    this.store.updateJob(finalJobId, { budgetState: "reserved" });
    try {
      const submitted = await this.budget.markSubmitted(budgetRequestId);
      if (!submitted || submitted.ok !== true) {
        const released = await this.#release(
          this.store.getJob(finalJobId),
          "budget_submit_failed",
        );
        this.store.updateJob(finalJobId, { status: "failed", errorCode: "budget_submit_failed" });
        return this.#budgetFailedResult("budget_denied", {
          jobId: finalJobId,
          error: submitted?.message ?? "预算提交权失败",
          budgetState: released.budgetState,
        });
      }
    } catch (error) {
      const released = await this.#release(
        this.store.getJob(finalJobId),
        "budget_submit_failed",
      );
      this.store.updateJob(finalJobId, { status: "failed", errorCode: "budget_submit_failed" });
      return this.#budgetFailedResult("budget_denied", {
        jobId: finalJobId,
        error: error?.message ?? String(error),
        budgetState: released.budgetState,
      });
    }
    // 先落 accepted 再调用 provider：崩溃后只会 unknown，不会自动重发。
    this.store.updateJob(finalJobId, { status: "accepted", budgetState: "submitted" });
    job = this.store.getJob(finalJobId);
    let providerResult;
    try {
      providerResult = await activeProvider.start({
        kind,
        baseUrl: providerConfig.baseUrl,
        apiKey: providerConfig.apiKey,
        model: providerConfig.model,
        prompt: cleanPrompt,
        voice: providerConfig.voice,
        format: providerConfig.format,
        size: providerConfig.size,
        requestId: finalRequestId,
        jobId: finalJobId,
        target,
        expiresAt: expiryMs,
      });
    } catch (error) {
      this.store.updateJob(finalJobId, {
        status: "unknown",
        errorCode: error?.code ?? "provider_error",
      });
      await this.#settleUnknown(this.store.getJob(finalJobId), { outcome: "start_error" });
      return { ...this.#resultFor(this.store.getJob(finalJobId)), providerCalls: 1, platformCalls: 0, error: error?.code ?? "provider_error" };
    }
    const providerCalls = 1;
    if (providerResult && providerResult.status === "accepted") {
      const providerJobId = nonEmptyString(providerResult.providerJobId);
      if (!providerJobId) {
        this.store.updateJob(finalJobId, {
          status: "unknown",
          errorCode: "missing_provider_job_id",
        });
        await this.#settleUnknown(this.store.getJob(finalJobId), { outcome: "unknown" });
        return { ...this.#resultFor(this.store.getJob(finalJobId)), providerCalls, platformCalls: 0, error: "missing_provider_job_id" };
      }
      this.store.updateJob(finalJobId, {
        providerJobId,
        status: "accepted",
        errorCode: null,
      });
      const accepted = this.store.getJob(finalJobId);
      return { ...this.#summary(accepted, { providerCalls, platformCalls: 0 }), ok: true, code: "accepted", accepted: true };
    }
    if (providerResult && providerResult.status === "failed" && providerResult.definitelyNotAccepted === true) {
      const released = await this.#release(job, providerResult.code ?? "provider_rejected");
      this.store.updateJob(finalJobId, {
        status: "failed",
        errorCode: providerResult.code ?? "provider_rejected",
      });
      const failed = this.store.getJob(finalJobId);
      return {
        ...this.#summary(failed, { providerCalls, platformCalls: 0 }),
        ok: false,
        code: "rejected",
        accepted: false,
        error: failed.errorCode,
        released: released.released,
      };
    }
    // 未明确拒绝的失败/未知/异常一律 unknown，不自动重试也不释放受理证据。
    this.store.updateJob(finalJobId, {
      status: "unknown",
      errorCode: providerResult?.code ?? "provider_unknown",
    });
    await this.#settleUnknown(this.store.getJob(finalJobId), { outcome: "unknown" });
    return {
      ...this.#resultFor(this.store.getJob(finalJobId)),
      providerCalls,
      platformCalls: 0,
    };
  }

  async poll({ jobId, now = null, provider = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let job = this.store.getJob(jobId);
    if (!job) return { ok: false, code: "invalid_job", providerCalls: 0, platformCalls: 0 };
    if (!["accepted", "ready"].includes(job.status)) {
      return { ...this.#resultFor(job), providerCalls: 0, platformCalls: 0 };
    }
    if (job.expiresAt && Number.isFinite(Date.parse(job.expiresAt)) && at >= Date.parse(job.expiresAt)) {
      const expired = await this.expireIfDue(jobId, { now: at });
      const current = this.store.getJob(jobId);
      return {
        ...this.#resultFor(current),
        expired: true,
        settled: expired.settled ?? null,
        providerCalls: 0,
        platformCalls: 0,
      };
    }
    const activeProvider = this.#getProvider(provider);
    if (!activeProvider || typeof activeProvider.poll !== "function") {
      return { ok: false, code: "provider_unavailable", providerCalls: 0, platformCalls: 0, ...this.#summary(job) };
    }
    if (!job.providerJobId) {
      this.store.updateJob(jobId, { status: "unknown", errorCode: "missing_provider_job_id" });
      await this.#settleUnknown(this.store.getJob(jobId), { outcome: "unknown" });
      return { ...this.#resultFor(this.store.getJob(jobId)), providerCalls: 0, platformCalls: 0 };
    }
    let result;
    try {
      result = await activeProvider.poll({
        providerJobId: job.providerJobId,
        kind: job.kind,
        requestId: job.requestId,
        jobId: job.jobId,
      });
    } catch (error) {
      this.store.updateJob(jobId, { status: "unknown", errorCode: error?.code ?? "poll_unknown" });
      await this.#settleUnknown(this.store.getJob(jobId), { outcome: "poll_error" });
      return { ...this.#resultFor(this.store.getJob(jobId)), providerCalls: 1, platformCalls: 0 };
    }
    const providerCalls = 1;
    if (result && result.status === "pending") {
      this.store.updateJob(jobId, { status: "accepted" });
      const current = this.store.getJob(jobId);
      return {
        ...this.#summary(current, { providerCalls, platformCalls: 0 }),
        ok: true,
        code: "pending",
        accepted: true,
        pending: true,
      };
    }
    if (result && result.status === "ready") {
      return this.#complete(job, result.result ?? null, providerCalls);
    }
    if (result && result.status === "failed") {
      const actual = safeMicros(result.actualMicros);
      this.store.updateJob(jobId, {
        status: "failed",
        errorCode: result.code ?? "provider_failed",
      });
      job = this.store.getJob(jobId);
      let settlement;
      if (actual !== null) {
        settlement = await this.#settleKnown(job, {
          actualMicros: actual,
          estimated: false,
          providerUsage: result.usage ?? null,
          outcome: "failed",
        });
      } else {
        settlement = await this.#settleUnknown(job, {
          outcome: "failed_after_accept",
          providerUsage: result.usage ?? null,
        });
      }
      job = this.store.getJob(jobId);
      return {
        ...this.#resultFor(job),
        providerCalls,
        platformCalls: 0,
        settled: settlement.settled ?? null,
        uncertain: settlement.uncertain ?? false,
      };
    }
    this.store.updateJob(jobId, {
      status: "unknown",
      errorCode: result?.code ?? "poll_unknown",
    });
    const settlement = await this.#settleUnknown(this.store.getJob(jobId), {
      outcome: "unknown",
      providerUsage: result?.usage ?? null,
    });
    return {
      ...this.#resultFor(this.store.getJob(jobId)),
      providerCalls,
      platformCalls: 0,
      settled: settlement.settled ?? null,
      uncertain: settlement.uncertain ?? false,
    };
  }

  async #complete(job, result, providerCalls) {
    const jobId = job.jobId;
    if (!result || !Buffer.isBuffer(result.bytes) || result.bytes.length === 0 || typeof result.mime !== "string") {
      this.store.updateJob(jobId, { status: "failed", errorCode: "invalid_result" });
      job = this.store.getJob(jobId);
      const settlement = await this.#settleKnown(job, {
        actualMicros: job.priceMicros,
        estimated: true,
        outcome: "invalid_result",
      });
      return {
        ...this.#resultFor(this.store.getJob(jobId)),
        providerCalls,
        platformCalls: 0,
        settled: settlement.settled ?? null,
      };
    }
    const saved = await this.artifacts.saveGenerated({
      kind: job.kind,
      mime: result.mime,
      bytes: result.bytes,
      routeId: job.routeId,
      sourceKeys: job.sourceKeys,
      origin: {
        type: "generation",
        jobId: job.jobId,
        provider: job.provider,
        model: job.model,
        providerJobId: job.providerJobId,
        ...(nonEmptyString(result.providerRequestId)
          ? { providerRequestId: nonEmptyString(result.providerRequestId) }
          : {}),
      },
      metadata: {
        generated: true,
        provider: job.provider,
        model: job.model,
      },
      ttlMs: job.resourceTtlMs ?? undefined,
    });
    if (!saved.ok) {
      const reason = `resource_${saved.reason ?? "rejected"}`;
      this.store.updateJob(jobId, { status: "failed", errorCode: reason });
      job = this.store.getJob(jobId);
      const settlement = await this.#settleKnown(job, {
        actualMicros: job.priceMicros,
        estimated: true,
        providerUsage: result.usage ?? null,
        outcome: "resource_rejected",
      });
      return {
        ...this.#resultFor(this.store.getJob(jobId)),
        code: "resource_rejected",
        resourceReason: saved.reason ?? null,
        providerCalls,
        platformCalls: 0,
        settled: settlement.settled ?? null,
      };
    }
    const actual = safeMicros(result.actualMicros);
    const actualMicros = actual ?? job.priceMicros;
    const estimated = actual === null;
    const outputBytes = result.bytes.length;
    this.store.updateJob(jobId, {
      status: "succeeded",
      resourceId: saved.resourceId ?? null,
      artifactId: saved.artifactId,
      estimated,
      outputBytes,
      providerUsageJson: result.usage ? JSON.stringify(result.usage) : null,
      errorCode: null,
    });
    job = this.store.getJob(jobId);
    const settlement = await this.#settleKnown(job, {
      actualMicros,
      estimated,
      providerUsage: result.usage ?? null,
      outputBytes,
      outcome: "generated",
    });
    job = this.store.getJob(jobId);
    return {
      ...this.#resultFor(job),
      resourceId: saved.resourceId ?? null,
      artifactId: saved.artifactId,
      resourceReady: true,
      sent: false,
      published: false,
      providerCalls,
      platformCalls: 0,
      settled: settlement.settled ?? null,
      actualMicros: job.actualMicros ?? actualMicros,
      estimated,
    };
  }

  async cancel({ jobId, now = null, provider = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let job = this.store.getJob(jobId);
    if (!job) return { ok: false, code: "invalid_job", providerCalls: 0, platformCalls: 0 };
    if (TERMINAL_STATUSES.has(job.status) || job.status === "cancelled") {
      return { ...this.#resultFor(job), providerCalls: 0, platformCalls: 0 };
    }
    if (job.status === "pending") {
      const released = await this.#release(job, "cancelled_before_accept");
      this.store.updateJob(jobId, { status: "cancelled", errorCode: "cancelled_before_accept" });
      const current = this.store.getJob(jobId);
      return {
        ...this.#summary(current, { providerCalls: 0, platformCalls: 0 }),
        ok: true,
        code: "cancelled",
        accepted: false,
        cancelled: true,
        released: released.released,
      };
    }
    const activeProvider = this.#getProvider(provider);
    if (!job.providerJobId || !activeProvider || typeof activeProvider.cancel !== "function") {
      return {
        ...this.#summary(job, { providerCalls: 0, platformCalls: 0 }),
        ok: false,
        code: "cancel_unavailable",
        error: "无法联系 provider 取消任务，保持原状态等待轮询/过期。",
      };
    }
    let result;
    try {
      result = await activeProvider.cancel({
        providerJobId: job.providerJobId,
        kind: job.kind,
        requestId: job.requestId,
        jobId: job.jobId,
      });
    } catch (error) {
      result = { status: "unknown", code: error?.code ?? "cancel_unknown" };
    }
    const providerCalls = 1;
    if (result && result.status === "cancelled") {
      const actual = safeMicros(result.actualMicros);
      this.store.updateJob(jobId, {
        status: "cancelled",
        errorCode: "cancelled_by_request",
      });
      job = this.store.getJob(jobId);
      const settlement =
        actual !== null
          ? await this.#settleKnown(job, {
              actualMicros: actual,
              estimated: false,
              outcome: "cancelled",
            })
          : await this.#settleKnown(job, {
              actualMicros: job.priceMicros,
              estimated: true,
              outcome: "cancelled",
            });
      job = this.store.getJob(jobId);
      return {
        ...this.#summary(job, { providerCalls, platformCalls: 0 }),
        ok: true,
        code: "cancelled",
        cancelled: true,
        accepted: true,
        settled: settlement.settled ?? null,
        actualMicros: job.actualMicros,
        estimated: job.estimated,
      };
    }
    if (result && result.status === "too_late") {
      return {
        ...this.#summary(job, { providerCalls, platformCalls: 0 }),
        ok: false,
        code: "too_late",
        accepted: true,
        cancelled: false,
        error: "provider 已完成受理，取消过晚。",
      };
    }
    this.store.updateJob(jobId, {
      status: "unknown",
      errorCode: result?.code ?? "cancel_unknown",
    });
    const settlement = await this.#settleUnknown(this.store.getJob(jobId), {
      outcome: "cancel_unknown",
    });
    return {
      ...this.#resultFor(this.store.getJob(jobId)),
      providerCalls,
      platformCalls: 0,
      uncertain: settlement.uncertain ?? false,
    };
  }

  async expireIfDue(jobId, { now = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let job = this.store.getJob(jobId);
    if (!job) return { ok: false, expired: false, reason: "invalid_job", providerCalls: 0, platformCalls: 0 };
    if (!["accepted", "ready"].includes(job.status)) {
      return { ok: true, expired: false, status: job.status, providerCalls: 0, platformCalls: 0 };
    }
    const expiry = job.expiresAt ? Date.parse(job.expiresAt) : NaN;
    if (!Number.isFinite(expiry) || at < expiry) {
      return { ok: true, expired: false, status: job.status, providerCalls: 0, platformCalls: 0 };
    }
    this.store.updateJob(jobId, {
      status: "expired",
      errorCode: "expired_after_accept",
    });
    job = this.store.getJob(jobId);
    const settlement = await this.#settleKnown(job, {
      actualMicros: job.priceMicros,
      estimated: true,
      outcome: "expired",
    });
    job = this.store.getJob(jobId);
    return {
      ok: true,
      expired: true,
      jobId,
      status: "expired",
      settled: settlement.settled ?? false,
      budgetState: job.budgetState,
      actualMicros: job.actualMicros,
      estimated: job.estimated,
      providerCalls: 0,
      platformCalls: 0,
    };
  }

  async recover({ now = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    const result = this.store.recover({ now: at });
    const pendingReleased = [];
    for (const jobId of result.pending ?? []) {
      const job = this.store.getJob(jobId);
      if (!job) continue;
      const released = await this.#release(job, "cancelled_on_restart");
      pendingReleased.push({ jobId, budgetState: released.budgetState, released: released.released });
    }
    const acceptedUnknown = [];
    for (const jobId of result.accepted ?? []) {
      const job = this.store.getJob(jobId);
      if (!job) continue;
      const settlement = await this.#settleUnknown(job, { outcome: "restart_unknown" });
      acceptedUnknown.push({ jobId, budgetState: settlement.budgetState, uncertain: settlement.uncertain });
    }
    return {
      ok: true,
      jobs: result.jobs,
      pending: result.pending,
      accepted: result.accepted,
      pendingReleased,
      acceptedUnknown,
    };
  }

  getJob(jobId) {
    return this.store.getJob(jobId);
  }

  usage({ requestId } = {}) {
    const job = this.store.findByRequest(String(requestId ?? ""));
    if (!job) return { ok: false, code: "not_found", absent: true };
    return {
      ok: true,
      requestId: job.requestId,
      jobId: job.jobId,
      status: job.status,
      kind: job.kind,
      currency: job.currency,
      units: {
        kind: job.kind,
        promptChars: job.promptChars,
        outputBytes: job.outputBytes,
      },
      cost: {
        micros: job.actualMicros ?? job.priceMicros,
        estimated: job.estimated === null ? true : job.estimated,
        settled: job.budgetState === "settled",
        budgetState: job.budgetState,
      },
      providerUsage: job.providerUsage,
      resourceReady: this.#resourceReady(job),
      sent: false,
      published: false,
    };
  }
}

export function createMediaJobService(options) {
  return new MediaJobService(options);
}
