/**
 * 统一后台学习 Job runner：持久化 pending/started 状态机、启动恢复、
 * 并发上限、重试退避、后台 runtime context bucket 与 Apply 模式。
 *
 * 不直接写权威业务表：派生结果经 ApplyService / 权威适配器提交。
 * memory/profile 既有增量处理通过 registered legacy handler 统一在此执行，
 * 旧作业记录仍由 LearningRepository 维护（含 job_type/mode/bucket 元数据）。
 */
import { createHash } from "node:crypto";

import {
  bucketForJobType,
  classifyJobError,
  computeBackoffMs,
  isKnownJobType,
  isPlainObject,
  jobKeyBaseFromEnvelope,
  normalizeJobEnvelope,
  resolveJobMode,
} from "./job-envelope.js";
import { ApplyService } from "./apply-service.js";
import {
  createBackgroundJobRuntimeContext,
  runWithRuntimeContext,
} from "../hub/runtime-context.js";

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_RETRY_DEADLINE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TICK_MS = 15_000;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export class BackgroundJobRunner {
  constructor({
    repository,
    getConfig,
    applyService = null,
    adapterFor = null,
    handlers = null,
    legacyHandlers = null,
    now = () => Date.now(),
    logger = console,
    random = Math.random,
    setIntervalImpl = (callback, delay) => setInterval(callback, delay),
    clearIntervalImpl = (timer) => clearInterval(timer),
    tickMs = DEFAULT_TICK_MS,
  } = {}) {
    if (
      !repository ||
      typeof repository.listReadyJobs !== "function" ||
      typeof repository.claimPendingJob !== "function"
    ) {
      throw new TypeError("BackgroundJobRunner 需要 LearningRepository（含新 Job 接口）");
    }
    if (typeof getConfig !== "function") {
      throw new TypeError("BackgroundJobRunner 需要 getConfig");
    }
    this.repository = repository;
    this.getConfig = getConfig;
    this.applyService =
      applyService ?? new ApplyService({ repository, now, logger });
    this.adapterFor = adapterFor;
    this.now = now;
    this.logger = logger;
    this.random = random;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    this.tickMs =
      Number.isSafeInteger(tickMs) && tickMs >= 1000 ? tickMs : DEFAULT_TICK_MS;
    this._handlers = new Map();
    this._legacy = new Map();
    this._timer = null;
    this._tickPromise = null;
    this._stopped = true;
    this._closed = false;
    this._recovered = false;
    this._started = false;
    this._typeCursor = 0;
    this._inflight = new Set();
    this._stats = {
      ticks: 0,
      claimed: 0,
      committed: 0,
      skipped: 0,
      deferred: 0,
      blocked: 0,
      unknown: 0,
      legacyRuns: 0,
      legacyFailures: 0,
    };
    if (handlers) {
      for (const [jobType, handler] of Object.entries(handlers)) {
        this.registerHandler(jobType, handler);
      }
    }
    if (legacyHandlers) {
      for (const [jobType, entry] of Object.entries(legacyHandlers)) {
        this.registerLegacyHandler(jobType, entry);
      }
    }
  }

  registerHandler(jobType, handler) {
    if (!isKnownJobType(jobType)) {
      throw new TypeError(`未知 Job 类型：${String(jobType)}`);
    }
    const execute =
      typeof handler === "function" ? handler : handler?.execute;
    if (typeof execute !== "function") {
      throw new TypeError(`Job ${jobType} handler 需要 execute 函数`);
    }
    this._handlers.set(jobType, { execute, handler });
    return this;
  }

  /**
   * 注册既有生产者执行器：runner 负责开关/mode、runtime bucket、调度与并发；
   * 内部仍由生产者维护其增量输入与权威提交。旧开关不由 runner 猜测，调用方
   * 必须提供 legacyAllowed(config) 明确“旧有效行为是否允许”。
   */
  registerLegacyHandler(jobType, entry) {
    if (!isKnownJobType(jobType)) {
      throw new TypeError(`未知 Job 类型：${String(jobType)}`);
    }
    const run = typeof entry === "function" ? entry : entry?.run;
    if (typeof run !== "function") {
      throw new TypeError(`Job ${jobType} legacy handler 需要 run 函数`);
    }
    const legacyAllowed =
      entry && typeof entry === "object" && typeof entry.legacyAllowed === "function"
        ? entry.legacyAllowed
        : () => true;
    const allowShadow =
      entry && typeof entry === "object" && entry.allowShadow === true;
    this._legacy.set(jobType, { run, legacyAllowed, allowShadow });
    return this;
  }

  _config() {
    return this.getConfig() ?? {};
  }

  _backgroundConfig() {
    return this._config().backgroundLearning ?? {};
  }

  _maxConcurrent() {
    const value = this._backgroundConfig().maxConcurrentJobs;
    return Number.isSafeInteger(value) && value >= 1 && value <= 8
      ? value
      : DEFAULT_MAX_CONCURRENT;
  }

  _maxAttempts() {
    const value = this._backgroundConfig().maxAttempts;
    return Number.isSafeInteger(value) && value >= 1 && value <= 10
      ? value
      : DEFAULT_MAX_ATTEMPTS;
  }

  _legacyMode(jobType, entry, config) {
    let allowed = false;
    try {
      allowed = entry.legacyAllowed(config) === true;
    } catch {
      allowed = false;
    }
    return resolveJobMode(jobType, config, { legacyAllowed: allowed });
  }

  _modeForType(jobType, config) {
    const legacy = this._legacy.get(jobType);
    if (legacy) return this._legacyMode(jobType, legacy, config);
    const handler = this._handlers.get(jobType);
    const allowed =
      handler?.handler && typeof handler.handler.legacyAllowed === "function"
        ? handler.handler.legacyAllowed(config) === true
        : true;
    return resolveJobMode(jobType, config, { legacyAllowed: allowed });
  }

  _modeForJob(job, config) {
    return this._modeForType(job.jobType, config);
  }

  /**
   * 持久化一条 pending 作业（不执行）。off 模式不创建任何候选/作业。
   */
  async submit(input) {
    const config = this._config();
    const envelope = normalizeJobEnvelope(input, { now: this.now() });
    if (!this._handlers.has(envelope.jobType)) {
      if (this._legacy.has(envelope.jobType)) {
        throw new TypeError(
          `Job ${envelope.jobType} 由 legacy handler 调度，不能通过 submit 创建通用 Job`,
        );
      }
      throw new TypeError(`Job ${envelope.jobType} 尚未注册 handler`);
    }
    const mode = this._modeForType(envelope.jobType, config);
    if (mode === "off") {
      return { created: false, reason: "mode_off", jobType: envelope.jobType };
    }
    const base =
      envelope.jobKeyBase ?? jobKeyBaseFromEnvelope(envelope);
    const attempt = await this._nextAttempt(base);
    const jobKey = envelope.jobKey ?? `${base}:${attempt}`;
    const effective = normalizeJobEnvelope(
      {
        ...envelope,
        jobKey,
        jobKeyBase: base,
        mode,
        attempt,
        bucket: bucketForJobType(envelope.jobType),
      },
      { now: this.now() },
    );
    const inserted = await this.repository.insertPendingJob({
      jobKey,
      jobType: effective.jobType,
      pipeline: effective.pipeline,
      scopeKey: effective.scopeKey,
      epochs: effective.epochs,
      inputHash: effective.inputHash,
      mode,
      attemptCount: 0,
      now: this.now(),
    });
    if (!inserted) return { created: false, reason: "exists", jobKey };
    await this.repository.putDocument("background_job", jobKey, effective);
    return { created: true, jobKey, mode, envelope: effective };
  }

  async _nextAttempt(base) {
    const prefix = `${base}:`;
    const jobs = this.repository.listJobs({ limit: 2000 });
    let max = 0;
    for (const job of jobs) {
      if (!job.jobKey.startsWith(prefix)) continue;
      const suffix = job.jobKey.slice(prefix.length);
      if (/^\d+$/.test(suffix)) max = Math.max(max, Number(suffix));
    }
    return max + 1;
  }

  async recover() {
    if (this._recovered) return [];
    this._recovered = true;
    let recovered = [];
    try {
      recovered = await this.repository.recoverStartedJobs({ now: this.now() });
    } catch (error) {
      this.logger?.warn?.(
        "后台学习作业启动恢复失败",
        String(error?.message ?? error).slice(0, 300),
      );
      return [];
    }
    for (const job of recovered) {
      try {
        const doc = this.repository.getDocument("learning_job_inputs", job.jobKey);
        const ids = doc?.payload?.inputIds;
        if (Array.isArray(ids) && ids.length) {
          await this.repository.markInputs(ids, "skipped");
        }
      } catch {
        // 恢复尽力而为；作业已标 unknown，不重放。
      }
    }
    return recovered;
  }

  async start() {
    if (this._started) return;
    this._started = true;
    this._stopped = false;
    this._closed = false;
    await this.recover();
    if (this._stopped) return;
    const run = () => void this.tick();
    run();
    this._timer = this.setIntervalImpl(run, this.tickMs);
    this._timer?.unref?.();
  }

  async stop() {
    if (this._timer) {
      this.clearIntervalImpl(this._timer);
      this._timer = null;
    }
    this._stopped = true;
    this._closed = true;
    this._started = false;
    await this.flush();
  }

  /** 非阻塞唤醒：只安排一次 tick，不把错误抛给调用者。 */
  kick(jobType = null) {
    if (this._stopped) return false;
    if (jobType) this._kicked = jobType;
    if (this._kickScheduled) return true;
    this._kickScheduled = true;
    Promise.resolve()
      .then(() => {
        this._kickScheduled = false;
        return this.tick();
      })
      .catch(() => {});
    return true;
  }

  async tick() {
    if (this._tickPromise) return this._tickPromise;
    this._tickPromise = this._tick()
      .catch((error) => {
        try {
          this.logger?.warn?.(
            "后台学习 tick 失败",
            String(error?.message ?? error).slice(0, 300),
          );
        } catch {
          // ignore
        }
      })
      .finally(() => {
        this._tickPromise = null;
      });
    return this._tickPromise;
  }

  async _tick() {
    // 显式 stop() 之后不再启动新工作；直接调用 tick()（未 start 过）仍可测试/手动推进。
    if (this._closed) return;
    const config = this._config();
    const background = config.backgroundLearning ?? {};
    if (background.enabled !== true) return;
    if (!this._recovered) await this.recover();
    this._stats.ticks += 1;
    const maxConcurrent = this._maxConcurrent();

    // 1) 通用持久化 Job：按类型轮询分摊并发，避免单一类型长期占满。
    const activeTypes = [];
    for (const jobType of this._handlers.keys()) {
      const mode = this._modeForType(jobType, config);
      if (mode === "active" || mode === "shadow") activeTypes.push(jobType);
    }
    if (activeTypes.length) {
      const start = this._typeCursor % activeTypes.length;
      const ordered = activeTypes.slice(start).concat(activeTypes.slice(0, start));
      this._typeCursor = (start + 1) % activeTypes.length;
      const running = [];
      for (const jobType of ordered) {
        if (this._closed || running.length >= maxConcurrent) break;
        const ready = await this.repository.listReadyJobs({
          jobTypes: [jobType],
          now: this.now(),
          limit: maxConcurrent - running.length,
        });
        for (const job of ready) {
          if (this._closed || running.length >= maxConcurrent) break;
          const promise = this._runClaimed(job).catch(() => {});
          running.push(promise);
          this._inflight.add(promise);
          promise.finally(() => this._inflight.delete(promise));
        }
      }
      if (running.length) await Promise.allSettled(running);
    }

    // 2) 既有 memory/profile 生产者（旧有效行为子门在 legacyAllowed 中）。
    for (const [jobType, entry] of this._legacy) {
      if (this._closed) break;
      const mode = this._legacyMode(jobType, entry, this._config());
      if (mode !== "active" && !(mode === "shadow" && entry.allowShadow === true)) {
        continue;
      }
      if (this._inflight.size >= maxConcurrent) break;
      this._stats.legacyRuns += 1;
      const promise = runWithRuntimeContext(
        createBackgroundJobRuntimeContext(jobType, { now: this.now() }),
        () => entry.run({ config: this._config(), jobType, mode }),
      )
        .catch((error) => {
          this._stats.legacyFailures += 1;
          try {
            this.logger?.warn?.(
              "后台学习 legacy job 失败",
              jobType,
              String(error?.message ?? error).slice(0, 300),
            );
          } catch {
            // ignore
          }
        })
        .finally(() => this._inflight.delete(promise));
      this._inflight.add(promise);
    }
    if (this._inflight.size) {
      await Promise.allSettled([...this._inflight]);
    }
  }

  async _runClaimed(job) {
    const claimed = await this.repository.claimPendingJob(job.jobKey, {
      now: this.now(),
    });
    if (!claimed) return;
    this._stats.claimed += 1;
    // 领取已把 attempt_count 加一；必须使用最新行而不是 listReady 时的旧快照，
    // 否则 deferred 下一 attempt 会生成与当前相同的 jobKey 而丢失重试。
    const claimedJob =
      typeof this.repository.getJob === "function"
        ? this.repository.getJob(job.jobKey)
        : null;
    if (claimedJob) job = claimedJob;
    else job = { ...job, attemptCount: (job.attemptCount ?? 0) + 1 };
    const config = this._config();
    const mode = this._modeForJob(job, config);
    if (mode === "off") {
      await this.repository.transitionJob(job.jobKey, "cancelled", {
        result: { reason: "mode_off" },
      });
      this._stats.skipped += 1;
      return;
    }
    const handler = this._handlers.get(job.jobType);
    if (!handler) {
      await this.repository.transitionJob(job.jobKey, "skipped", {
        result: { reason: "handler_missing" },
      });
      this._stats.skipped += 1;
      return;
    }
    const doc = this.repository.getDocument("background_job", job.jobKey);
    const envelope = doc?.payload ?? {
      jobKey: job.jobKey,
      jobType: job.jobType,
      pipeline: job.pipeline,
      scopeKey: job.scopeKey,
      epochs: job.epochs,
      inputHash: job.inputHash,
      bucket: bucketForJobType(job.jobType) ?? "background",
      mode,
      attempt: job.attemptCount,
      createdAt: job.startedAt ?? this.now(),
    };
    let result;
    try {
      result = await runWithRuntimeContext(
        createBackgroundJobRuntimeContext(job.jobType, { now: this.now() }),
        () =>
          handler.execute(
            { ...job, envelope, attempt: job.attemptCount, mode },
            {
              repository: this.repository,
              applyService: this.applyService,
              mode,
              bucket: bucketForJobType(job.jobType) ?? "background",
              adapterFor: this.adapterFor,
              apply: (candidate, options = {}) =>
                this.applyService.applyCandidate(candidate, {
                  ...options,
                  mode: options.mode ?? mode,
                  adapter:
                    options.adapter ??
                    this.adapterFor?.(candidate?.authority) ??
                    null,
                }),
            },
          ),
      );
    } catch (error) {
      this._stats.deferred += 0;
      await this._recordError(job, envelope, error, mode);
      return;
    }
    await this._interpretResult(job, envelope, result, mode);
  }

  async _interpretResult(job, envelope, result, mode) {
    if (!isPlainObject(result)) {
      await this.repository.transitionJob(job.jobKey, "committed", {
        result: { status: "committed" },
      });
      this._stats.committed += 1;
      return;
    }
    const applied = result.apply ?? result.applyResult ?? null;
    if (applied) {
      if (applied.uncertain === true) {
        await this.repository.transitionJob(job.jobKey, "unknown", {
          result: {
            outcome: applied.outcome ?? "unknown",
            reason: applied.reason ?? null,
            errorCode: applied.errorCode ?? null,
          },
        });
        this._stats.unknown += 1;
        return;
      }
      if (applied.outcome === "deferred" || result.status === "deferred") {
        await this._scheduleDeferred(job, envelope, {
          errorCode: applied.errorCode ?? applied.reason ?? "DEFERRED",
          message: applied.reason ?? "deferred",
          confirmedNotAccepted: applied.confirmedNotAccepted === true,
        });
        return;
      }
      if (applied.outcome === "skipped") {
        await this.repository.transitionJob(job.jobKey, "skipped", {
          result: {
            outcome: "skipped",
            reason: applied.reason ?? "apply_skipped",
          },
        });
        this._stats.skipped += 1;
        return;
      }
      await this.repository.transitionJob(job.jobKey, "committed", {
        result: {
          outcome: applied.outcome,
          mode,
          receipt: applied.receipt ?? null,
          shadowKey: applied.shadowKey ?? null,
        },
      });
      this._stats.committed += 1;
      return;
    }
    const status = result.status ?? "committed";
    if (status === "deferred") {
      await this._scheduleDeferred(job, envelope, {
        errorCode: result.errorCode ?? result.reason ?? "DEFERRED",
        message: result.reason ?? "deferred",
        confirmedNotAccepted: result.confirmedNotAccepted === true,
      });
      return;
    }
    if (status === "blocked") {
      await this.repository.transitionJob(job.jobKey, "blocked", {
        result: { reason: result.reason ?? "blocked" },
      });
      this._stats.blocked += 1;
      return;
    }
    if (status === "unknown") {
      await this.repository.transitionJob(job.jobKey, "unknown", {
        result: { reason: result.reason ?? "unknown" },
      });
      this._stats.unknown += 1;
      return;
    }
    if (status === "cancelled") {
      await this.repository.transitionJob(job.jobKey, "cancelled", {
        result: { reason: result.reason ?? "cancelled" },
      });
      this._stats.skipped += 1;
      return;
    }
    if (status === "skipped") {
      await this.repository.transitionJob(job.jobKey, "skipped", {
        result: { reason: result.reason ?? "skipped" },
      });
      this._stats.skipped += 1;
      return;
    }
    await this.repository.transitionJob(job.jobKey, "committed", {
      result: { status: "committed", ...(result.result ?? {}) },
    });
    this._stats.committed += 1;
  }

  async _recordError(job, envelope, error, mode) {
    const classified = classifyJobError(error);
    if (classified.status === "deferred") {
      await this._scheduleDeferred(job, envelope, {
        errorCode: classified.code,
        message: classified.message,
        confirmedNotAccepted: classified.confirmedNotAccepted === true,
      });
      return;
    }
    const status =
      classified.status === "skipped" || classified.status === "cancelled"
        ? classified.status
        : "unknown";
    await this.repository.transitionJob(job.jobKey, status, {
      result: {
        errorCode: classified.code,
        reason: classified.message,
        confirmedNotAccepted: classified.confirmedNotAccepted === true,
        costMayHaveOccurred: classified.costMayHaveOccurred === true,
        mode,
      },
      lastError: classified.message,
    });
    if (status === "unknown") this._stats.unknown += 1;
    else this._stats.skipped += 1;
  }

  async _scheduleDeferred(job, envelope, { errorCode, message, confirmedNotAccepted }) {
    if (confirmedNotAccepted !== true) {
      // 未确认未受理绝不自动重试或释放预算。
      await this.repository.transitionJob(job.jobKey, "unknown", {
        result: {
          errorCode,
          reason: message,
          confirmedNotAccepted: false,
          costMayHaveOccurred: true,
        },
        lastError: message,
      });
      this._stats.unknown += 1;
      return;
    }
    const attempt = Number.isSafeInteger(job.attemptCount)
      ? job.attemptCount
      : 1;
    if (attempt >= this._maxAttempts()) {
      await this.repository.transitionJob(job.jobKey, "blocked", {
        result: { reason: "max_attempts", errorCode },
        lastError: message,
      });
      this._stats.blocked += 1;
      return;
    }
    const background = this._backgroundConfig();
    const delayMs = computeBackoffMs(
      attempt,
      {
        backoffBaseMs: background.backoffBaseMs,
        backoffMaxMs: background.backoffMaxMs,
        jitterRatio: background.jitterRatio,
      },
      this.random,
    );
    const nextRunAt = this.now() + delayMs;
    const deadlineMs =
      Number.isFinite(background.deadlineMs) && background.deadlineMs > 0
        ? background.deadlineMs
        : DEFAULT_RETRY_DEADLINE_MS;
    const createdAt = Number.isFinite(envelope.createdAt)
      ? envelope.createdAt
      : job.startedAt ?? this.now();
    if (nextRunAt > createdAt + deadlineMs) {
      await this.repository.transitionJob(job.jobKey, "blocked", {
        result: { reason: "deadline_exceeded", errorCode },
        lastError: message,
      });
      this._stats.blocked += 1;
      return;
    }
    const base =
      envelope.jobKeyBase ??
      job.jobKey.replace(/:\d+$/, "");
    const nextKey = `${base}:${attempt + 1}`;
    const finished = await this.repository.transitionJob(job.jobKey, "deferred", {
      result: {
        errorCode,
        reason: message,
        confirmedNotAccepted: true,
        nextRunAt,
      },
      lastError: message,
    });
    if (!finished) return;
    const mode = envelope.mode ?? "off";
    await this.repository.insertPendingJob({
      jobKey: nextKey,
      jobType: job.jobType,
      pipeline: job.pipeline,
      scopeKey: job.scopeKey,
      epochs: job.epochs,
      inputHash: job.inputHash,
      mode,
      nextRunAt,
      attemptCount: attempt,
      now: this.now(),
    });
    const nextEnvelope = {
      ...envelope,
      jobKey: nextKey,
      jobKeyBase: base,
      attempt: attempt + 1,
      mode,
      createdAt,
    };
    await this.repository.putDocument("background_job", nextKey, nextEnvelope);
    this._stats.deferred += 1;
  }

  stats() {
    return { ...this._stats, inflight: this._inflight.size };
  }

  async flush() {
    while (this._tickPromise || this._inflight.size) {
      if (this._tickPromise) await this._tickPromise;
      if (this._inflight.size) await Promise.allSettled([...this._inflight]);
    }
  }
}

export function createBackgroundRunner(options) {
  return new BackgroundJobRunner(options);
}
