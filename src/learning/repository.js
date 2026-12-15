import { randomUUID } from "node:crypto";

import {
  ACTIVE_JOB_STATUSES,
  JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  bucketForJobType,
  canTransitionJob,
  defaultModeForJobType,
  isJobMode,
  jobTypeForPipeline,
} from "../background/job-envelope.js";

const INPUT_STATUSES = new Set([
  "pending",
  "processing",
  "processed",
  "skipped",
  "superseded",
]);

function requireString(value, name) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} 必须是非空字符串`);
  }
  return value;
}

function parseJson(value, fallback = null) {
  if (typeof value !== "string") return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function inputMatchesSources(payloadJson, keys) {
  const payload = parseJson(payloadJson, {});
  const payloadKeys = new Set();
  if (Array.isArray(payload.sourceKeys)) {
    for (const key of payload.sourceKeys) payloadKeys.add(key);
  }
  if (payload.evidenceSnapshot?.keys) {
    for (const key of payload.evidenceSnapshot.keys) payloadKeys.add(key);
  }
  for (const message of payload.messages ?? []) {
    for (const source of message?.sources ?? []) {
      if (source?.key) payloadKeys.add(source.key);
    }
  }
  return [...payloadKeys].some((key) => keys.has(key));
}

/**
 * 增量学习管线的 SQLite 仓库。
 *
 * 只处理本地登记、水位、作业与文档，不调用模型、不读取正文来源。
 * 所有写操作共享 SqliteStorage 的写屏障，避免与 Store/来源治理并发写。
 */
export class LearningRepository {
  constructor(storage, { now = () => Date.now() } = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("LearningRepository 需要 SqliteStorage");
    }
    this.storage = storage;
    this.now = typeof now === "function" ? now : () => Date.now();
  }

  #db() {
    const db = this.storage.main;
    if (!db) throw new Error("SqliteStorage.init() 尚未完成");
    return db;
  }

  #all(sql, ...params) {
    return this.#db().prepare(sql).all(...params);
  }

  #get(sql, ...params) {
    return this.#db().prepare(sql).get(...params);
  }

  #write(operation) {
    return this.storage.withWriteBarrier(() => {
      const db = this.#db();
      return this.storage.transaction((connection) => operation(connection ?? db));
    });
  }

  getEpoch(scopeKey) {
    const key = requireString(scopeKey, "scopeKey");
    const row = this.#get(
      "SELECT epoch FROM learning_epochs WHERE scope_key = ?",
      key,
    );
    return Number.isSafeInteger(row?.epoch) ? row.epoch : 0;
  }

  getEpochs(scopeKeys = []) {
    const result = {};
    for (const key of scopeKeys) {
      result[key] = this.getEpoch(key);
    }
    return result;
  }

  async bumpEpoch(scopeKey, reason = null) {
    const key = requireString(scopeKey, "scopeKey");
    await this.#write((db) => {
      db.prepare(
        `INSERT INTO learning_epochs (scope_key, epoch, reason, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(scope_key) DO UPDATE SET
           epoch = learning_epochs.epoch + 1,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      ).run(key, reason ?? null, this.now());
    });
    return this.getEpoch(key);
  }

  getWatermark(pipeline, scopeKey) {
    const row = this.#get(
      "SELECT watermark_json FROM learning_watermarks WHERE pipeline = ? AND scope_key = ?",
      requireString(pipeline, "pipeline"),
      requireString(scopeKey, "scopeKey"),
    );
    return parseJson(row?.watermark_json, null);
  }

  async setWatermark(pipeline, scopeKey, value) {
    const pipe = requireString(pipeline, "pipeline");
    const key = requireString(scopeKey, "scopeKey");
    const json = JSON.stringify(value ?? {});
    await this.#write((db) => {
      db.prepare(
        `INSERT INTO learning_watermarks (pipeline, scope_key, watermark_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(pipeline, scope_key) DO UPDATE SET
           watermark_json = excluded.watermark_json,
           updated_at = excluded.updated_at`,
      ).run(pipe, key, json, this.now());
    });
    return parseJson(json, {});
  }

  async registerInput({
    pipeline,
    scopeKey,
    day = "",
    sourceKey,
    sourceVersion = 1,
    sourceEventId = null,
    payload,
    now = null,
  }) {
    const pipe = requireString(pipeline, "pipeline");
    const scope = requireString(scopeKey, "scopeKey");
    const source = requireString(sourceKey, "sourceKey");
    const version =
      Number.isSafeInteger(sourceVersion) && sourceVersion >= 1
        ? sourceVersion
        : 1;
    const timestamp = Number.isSafeInteger(now) ? now : this.now();
    const id = `li_${randomUUID()}`;
    const json = JSON.stringify(payload ?? {});
    const inserted = await this.#write((db) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO learning_inputs
             (id, pipeline, scope_key, day, source_key, source_version,
              source_event_id, payload_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          id,
          pipe,
          scope,
          String(day ?? ""),
          source,
          version,
          sourceEventId ?? null,
          json,
          timestamp,
          timestamp,
        ),
    );
    if (!inserted?.changes) {
      const existing = this.#get(
        `SELECT id FROM learning_inputs
         WHERE pipeline = ? AND scope_key = ? AND source_key = ? AND source_version = ?`,
        pipe,
        scope,
        source,
        version,
      );
      return { inserted: false, id: existing?.id ?? id };
    }
    return { inserted: true, id };
  }

  pendingInputs({ pipeline, scopeKey, limit = 10, day = null } = {}) {
    const pipe = requireString(pipeline, "pipeline");
    const scope = requireString(scopeKey, "scopeKey");
    const capped =
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 500) : 10;
    const rows = day
      ? this.#all(
          `SELECT * FROM learning_inputs
           WHERE pipeline = ? AND scope_key = ? AND day = ? AND status = 'pending'
           ORDER BY created_at, id LIMIT ?`,
          pipe,
          scope,
          String(day),
          capped,
        )
      : this.#all(
          `SELECT * FROM learning_inputs
           WHERE pipeline = ? AND scope_key = ? AND status = 'pending'
           ORDER BY created_at, id LIMIT ?`,
          pipe,
          scope,
          capped,
        );
    return rows.map((row) => this.#mapInput(row));
  }

  pendingDays({ pipeline } = {}) {
    const pipe = requireString(pipeline, "pipeline");
    return this.#all(
      `SELECT scope_key, day, COUNT(*) AS count FROM learning_inputs
       WHERE pipeline = ? AND status = 'pending'
       GROUP BY scope_key, day
       ORDER BY day, scope_key`,
      pipe,
    ).map((row) => ({
      scopeKey: row.scope_key,
      day: row.day,
      count: row.count,
    }));
  }

  #mapInput(row) {
    return {
      id: row.id,
      pipeline: row.pipeline,
      scopeKey: row.scope_key,
      day: row.day,
      sourceKey: row.source_key,
      sourceVersion: row.source_version,
      sourceEventId: row.source_event_id,
      payload: parseJson(row.payload_json, {}),
      status: row.status,
      createdAt: row.created_at,
    };
  }

  getInput(id) {
    const row = this.#get(
      "SELECT * FROM learning_inputs WHERE id = ?",
      requireString(id, "id"),
    );
    return row ? this.#mapInput(row) : null;
  }

  /**
   * 按来源定位已登记输入（含任意状态）。用于入站重复判断，避免同一来源
   * 版本在窗口/作业中再次计费。
   */
  findInput({ pipeline, sourceKey, sourceVersion = 1, scopeKey = null } = {}) {
    const pipe = requireString(pipeline, "pipeline");
    const source = requireString(sourceKey, "sourceKey");
    const version =
      Number.isSafeInteger(sourceVersion) && sourceVersion >= 1
        ? sourceVersion
        : 1;
    const row =
      scopeKey === null
        ? this.#get(
            `SELECT * FROM learning_inputs
             WHERE pipeline = ? AND source_key = ? AND source_version = ?
             ORDER BY created_at, id LIMIT 1`,
            pipe,
            source,
            version,
          )
        : this.#get(
            `SELECT * FROM learning_inputs
             WHERE pipeline = ? AND scope_key = ? AND source_key = ? AND source_version = ?
             ORDER BY created_at, id LIMIT 1`,
            pipe,
            requireString(scopeKey, "scopeKey"),
            source,
            version,
          );
    return row ? this.#mapInput(row) : null;
  }

  async markInputs(ids, status) {
    if (!INPUT_STATUSES.has(status)) {
      throw new TypeError(`未知学习输入状态：${String(status)}`);
    }
    const list = [...new Set((ids ?? []).filter((id) => typeof id === "string"))];
    if (!list.length) return 0;
    const placeholders = list.map(() => "?").join(",");
    const result = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_inputs SET status = ?, updated_at = ?
           WHERE id IN (${placeholders})`,
        )
        .run(status, this.now(), ...list),
    );
    return result?.changes ?? 0;
  }

  async markInputsSupersededByScope({ pipeline, scopeKey } = {}) {
    const result = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_inputs SET status = 'superseded', updated_at = ?
           WHERE pipeline = ? AND scope_key = ? AND status IN ('pending', 'processing')`,
        )
        .run(this.now(), requireString(pipeline, "pipeline"), requireString(scopeKey, "scopeKey")),
    );
    return result?.changes ?? 0;
  }

  async markInputsSupersededByPipeline({ pipeline } = {}) {
    const result = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_inputs SET status = 'superseded', updated_at = ?
           WHERE pipeline = ? AND status IN ('pending', 'processing')`,
        )
        .run(this.now(), requireString(pipeline, "pipeline")),
    );
    return result?.changes ?? 0;
  }

  async markInputsSupersededBySources({ pipeline, sourceKeys = [], limit = 500 } = {}) {
    const keys = new Set(
      (sourceKeys ?? []).filter((key) => typeof key === "string" && key),
    );
    if (!keys.size) return 0;
    const rows = this.#all(
      `SELECT * FROM learning_inputs
       WHERE pipeline = ? AND status IN ('pending', 'processing')
       ORDER BY created_at, id LIMIT ?`,
      requireString(pipeline, "pipeline"),
      Number.isSafeInteger(limit) && limit > 0 ? limit : 500,
    );
    const hit = [];
    for (const row of rows) {
      if (inputMatchesSources(row.payload_json, keys)) hit.push(row.id);
    }
    return this.markInputs(hit, "superseded");
  }

  async affectedScopesBySources({ pipeline, sourceKeys = [], limit = 500 } = {}) {
    const keys = new Set(
      (sourceKeys ?? []).filter((key) => typeof key === "string" && key),
    );
    if (!keys.size) return [];
    const rows = this.#all(
      `SELECT * FROM learning_inputs
       WHERE pipeline = ? AND status IN ('pending', 'processing')
       ORDER BY created_at, id LIMIT ?`,
      requireString(pipeline, "pipeline"),
      Number.isSafeInteger(limit) && limit > 0 ? limit : 500,
    );
    const scopes = new Set();
    for (const row of rows) {
      if (inputMatchesSources(row.payload_json, keys)) scopes.add(row.scope_key);
    }
    return [...scopes];
  }

  /**
   * 把已领取但尚未调用模型的输入放回待领取；只在原状态为 processing 时生效。
   * 已进入未知/成功终态的行不会被回滚。
   */
  async releaseInputs(ids) {
    const list = [...new Set((ids ?? []).filter((id) => typeof id === "string" && id))];
    if (!list.length) return 0;
    const placeholders = list.map(() => "?").join(",");
    const result = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_inputs SET status = 'pending', updated_at = ?
           WHERE id IN (${placeholders}) AND status = 'processing'`,
        )
        .run(this.now(), ...list),
    );
    return result?.changes ?? 0;
  }

  /**
   * 主库短事务内一次完成：校验全部输入仍 pending → 标记 processing →
   * 写 job（含自动递增 attempt）→ 写 job 输入清单文档。
   * 任一步失败整事务回滚，保证一个片段只有一个消费者/一次扣费入口。
   */
  async claimInputsAndJob({
    pipeline,
    scopeKey,
    inputIds,
    jobKeyBase,
    epochs = {},
    inputHash = "",
    now = null,
  }) {
    const pipe = requireString(pipeline, "pipeline");
    const scope = requireString(scopeKey, "scopeKey");
    const base = requireString(jobKeyBase, "jobKeyBase");
    const ids = [
      ...new Set((inputIds ?? []).filter((id) => typeof id === "string" && id)),
    ];
    if (!ids.length) throw new TypeError("inputIds 不能为空");
    const timestamp = Number.isSafeInteger(now) ? now : this.now();
    const placeholders = ids.map(() => "?").join(",");
    const likePrefix = `${base.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_")}:%`;
    return this.#write((db) => {
      const rows = db
        .prepare(`SELECT * FROM learning_inputs WHERE id IN (${placeholders})`)
        .all(...ids);
      if (rows.length !== ids.length) {
        const found = new Set(rows.map((row) => row.id));
        return {
          claimed: false,
          reason: "missing_input",
          missing: ids.filter((id) => !found.has(id)),
        };
      }
      for (const row of rows) {
        if (row.pipeline !== pipe) {
          return {
            claimed: false,
            reason: "pipeline_mismatch",
            inputId: row.id,
            inputPipeline: row.pipeline,
          };
        }
        if (row.status !== "pending") {
          return {
            claimed: false,
            reason: "not_pending",
            inputId: row.id,
            status: row.status,
          };
        }
      }
      const jobs = db
        .prepare(
          "SELECT job_key FROM learning_jobs WHERE job_key LIKE ? ESCAPE '\\'",
        )
        .all(likePrefix);
      let attempt = 0;
      for (const job of jobs) {
        const suffix = job.job_key.slice(base.length + 1);
        if (/^\d+$/.test(suffix)) attempt = Math.max(attempt, Number(suffix));
      }
      const nextAttempt = attempt + 1;
      const jobKey = `${base}:${nextAttempt}`;
      const updated = db
        .prepare(
          `UPDATE learning_inputs SET status = 'processing', updated_at = ?
           WHERE id IN (${placeholders}) AND status = 'pending'`,
        )
        .run(timestamp, ...ids);
      if (Number(updated?.changes) !== ids.length) {
        throw new Error("学习输入领取并发冲突");
      }
      const claimedJobType = jobTypeForPipeline(pipe);
      const claimedBucket = bucketForJobType(claimedJobType);
      db.prepare(
        `INSERT INTO learning_jobs
           (job_key, pipeline, scope_key, epoch_json, input_hash, status,
            job_type, mode, bucket, attempt_count, started_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'started', ?, ?, ?, ?, ?, ?)`,
      ).run(
        jobKey,
        pipe,
        scope,
        JSON.stringify(epochs ?? {}),
        String(inputHash ?? ""),
        claimedJobType,
        defaultModeForJobType(claimedJobType),
        claimedBucket,
        nextAttempt,
        timestamp,
        timestamp,
      );
      db.prepare(
        `INSERT INTO learning_documents (kind, doc_key, payload_json, updated_at)
         VALUES ('learning_job_inputs', ?, ?, ?)
         ON CONFLICT(kind, doc_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(
        jobKey,
        JSON.stringify({
          baseKey: base,
          pipeline: pipe,
          scopeKey: scope,
          inputIds: ids,
        }),
        timestamp,
      );
      return {
        claimed: true,
        jobKey,
        attempt: nextAttempt,
        inputIds: ids,
        pipeline: pipe,
        scopeKey: scope,
        epochs: epochs ?? {},
        inputHash: String(inputHash ?? ""),
      };
    });
  }

  getJob(jobKey) {
    const row = this.#get(
      "SELECT * FROM learning_jobs WHERE job_key = ?",
      requireString(jobKey, "jobKey"),
    );
    return row ? this.#mapJob(row) : null;
  }

  #mapJob(row) {
    return {
      jobKey: row.job_key,
      pipeline: row.pipeline,
      scopeKey: row.scope_key,
      epochs: parseJson(row.epoch_json, {}),
      inputHash: row.input_hash,
      status: row.status,
      result: parseJson(row.result_json, null),
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      jobType: row.job_type ?? null,
      mode: row.mode ?? null,
      bucket: row.bucket ?? null,
      nextRunAt: row.next_run_at ?? null,
      attemptCount: row.attempt_count ?? 0,
      lastError: row.last_error ?? null,
      updatedAt: row.updated_at ?? row.started_at ?? null,
    };
  }

  listJobs({
    pipeline = null,
    scopeKey = null,
    status = null,
    jobType = null,
    limit = 100,
  } = {}) {
    const clauses = [];
    const params = [];
    if (pipeline) {
      clauses.push("pipeline = ?");
      params.push(requireString(pipeline, "pipeline"));
    }
    if (scopeKey) {
      clauses.push("scope_key = ?");
      params.push(requireString(scopeKey, "scopeKey"));
    }
    if (status) {
      clauses.push("status = ?");
      params.push(requireString(status, "status"));
    }
    if (jobType) {
      clauses.push("job_type = ?");
      params.push(requireString(jobType, "jobType"));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const capped =
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 2000) : 100;
    return this.#all(
      `SELECT * FROM learning_jobs ${where}
       ORDER BY COALESCE(started_at, 0), job_key LIMIT ?`,
      ...params,
      capped,
    ).map((row) => this.#mapJob(row));
  }

  async claimJob({
    jobKey,
    pipeline,
    scopeKey,
    epochs = {},
    inputHash,
    jobType = null,
    mode = null,
    bucket = null,
  }) {
    const key = requireString(jobKey, "jobKey");
    const pipe = requireString(pipeline, "pipeline");
    const resolvedType =
      jobType ?? jobTypeForPipeline(pipe);
    if (jobType !== null && jobTypeForPipeline(pipe) !== jobType) {
      throw new TypeError(`jobType ${jobType} 与 pipeline ${pipe} 不匹配`);
    }
    const resolvedMode =
      mode === null ? defaultModeForJobType(resolvedType) : mode;
    if (!isJobMode(resolvedMode)) throw new TypeError(`未知 Job 模式：${String(resolvedMode)}`);
    const resolvedBucket =
      bucket === null ? bucketForJobType(resolvedType) : bucket;
    if (resolvedBucket !== null && resolvedBucket !== bucketForJobType(resolvedType)) {
      throw new TypeError(`Job bucket ${resolvedBucket} 与类型不匹配`);
    }
    const stamp = this.now();
    const result = await this.#write((db) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO learning_jobs
             (job_key, pipeline, scope_key, epoch_json, input_hash, status,
              job_type, mode, bucket, attempt_count, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'started', ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          key,
          pipe,
          requireString(scopeKey, "scopeKey"),
          JSON.stringify(epochs ?? {}),
          String(inputHash ?? ""),
          resolvedType,
          resolvedMode,
          resolvedBucket,
          stamp,
          stamp,
        ),
    );
    return Boolean(result?.changes);
  }

  /**
   * Runner 生成 pending 作业；真正执行前必须由 claimPendingJob 以 CAS 领取。
   */
  async insertPendingJob({
    jobKey,
    jobType,
    pipeline,
    scopeKey,
    epochs = {},
    inputHash = "",
    mode = "off",
    nextRunAt = null,
    attemptCount = 0,
    now = null,
  }) {
    const key = requireString(jobKey, "jobKey");
    const pipe = requireString(pipeline, "pipeline");
    const type = requireString(jobType, "jobType");
    if (jobTypeForPipeline(pipe) !== type) {
      throw new TypeError(`jobType ${type} 与 pipeline ${pipe} 不匹配`);
    }
    if (!isJobMode(mode)) throw new TypeError(`未知 Job 模式：${String(mode)}`);
    if (
      nextRunAt !== null &&
      (!Number.isSafeInteger(nextRunAt) || nextRunAt < 0)
    ) {
      throw new TypeError("nextRunAt 必须是非负安全整数或 null");
    }
    if (!Number.isSafeInteger(attemptCount) || attemptCount < 0) {
      throw new TypeError("attemptCount 必须是非负安全整数");
    }
    const stamp = Number.isSafeInteger(now) ? now : this.now();
    const result = await this.#write((db) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO learning_jobs
             (job_key, pipeline, scope_key, epoch_json, input_hash, status,
              job_type, mode, bucket, next_run_at, attempt_count, updated_at)
           VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          key,
          pipe,
          requireString(scopeKey, "scopeKey"),
          JSON.stringify(epochs ?? {}),
          String(inputHash ?? ""),
          type,
          mode,
          bucketForJobType(type),
          nextRunAt,
          attemptCount,
          stamp,
        ),
    );
    return Boolean(result?.changes);
  }

  /** pending → started 的 CAS 领取；到期时间未到/状态不符返回 claimed:false。 */
  async claimPendingJob(jobKey, { now = null } = {}) {
    const key = requireString(jobKey, "jobKey");
    const stamp = Number.isSafeInteger(now) ? now : this.now();
    const changes = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_jobs
             SET status = 'started', attempt_count = attempt_count + 1,
                 started_at = ?, updated_at = ?, last_error = NULL
           WHERE job_key = ? AND status = 'pending'
             AND (next_run_at IS NULL OR next_run_at <= ?)`,
        )
        .run(stamp, stamp, key, stamp),
    );
    return (changes?.changes ?? 0) > 0;
  }

  async listReadyJobs({ jobTypes = null, now = null, limit = 50 } = {}) {
    const stamp = Number.isSafeInteger(now) ? now : this.now();
    const capped =
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
    const types = Array.isArray(jobTypes)
      ? jobTypes.filter((type) => typeof type === "string" && type)
      : [];
    const typeClause = types.length
      ? `AND job_type IN (${types.map(() => "?").join(",")})`
      : "";
    const rows = this.#all(
      `SELECT * FROM learning_jobs
       WHERE status = 'pending' AND (next_run_at IS NULL OR next_run_at <= ?)
       ${typeClause}
       ORDER BY COALESCE(next_run_at, 0), COALESCE(started_at, 0), job_key
       LIMIT ?`,
      stamp,
      ...types,
      capped,
    );
    return rows.map((row) => this.#mapJob(row));
  }

  /**
   * 启动恢复：所有遗留 started（含旧 memory/profile 作业）一律转 unknown，
   * 不自动重放、不推断费用为 0。返回受影响作业供 runner 跳过输入。
   */
  async recoverStartedJobs({ now = null } = {}) {
    const stamp = Number.isSafeInteger(now) ? now : this.now();
    const rows = this.#all(
      "SELECT * FROM learning_jobs WHERE status = 'started' ORDER BY job_key",
    );
    if (!rows.length) return [];
    await this.#write((db) => {
      db.prepare(
        `UPDATE learning_jobs
           SET status = 'unknown', finished_at = ?, updated_at = ?,
               last_error = COALESCE(last_error, 'RECOVERED_STARTED')
         WHERE status = 'started'`,
      ).run(stamp, stamp);
    });
    return rows.map((row) => this.#mapJob(row));
  }

  /**
   * 受状态机约束的终态迁移。started → 任一终态；pending → cancelled。
   * result 为空时保留原 result_json；lastError 可单独记录。
   */
  async transitionJob(
    jobKey,
    status,
    { result = undefined, lastError = null, now = null } = {},
  ) {
    if (!JOB_STATUSES.includes(status) || ACTIVE_JOB_STATUSES.includes(status)) {
      throw new TypeError(`未知学习作业终态：${String(status)}`);
    }
    const key = requireString(jobKey, "jobKey");
    const stamp = Number.isSafeInteger(now) ? now : this.now();
    const current = this.getJob(key);
    if (!current) return 0;
    if (!canTransitionJob(current.status, status)) return 0;
    if (!TERMINAL_JOB_STATUSES.includes(status)) return 0;
    const resultJson =
      result === undefined
        ? null
        : result === null
          ? null
          : JSON.stringify(result);
    const changes = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_jobs
             SET status = ?, result_json = COALESCE(?, result_json),
                 last_error = COALESCE(?, last_error),
                 finished_at = ?, updated_at = ?
           WHERE job_key = ? AND status = ?`,
        )
        .run(
          status,
          resultJson,
          lastError === null || lastError === undefined
            ? null
            : String(lastError).slice(0, 500),
          stamp,
          stamp,
          key,
          current.status,
        ),
    );
    return changes?.changes ?? 0;
  }

  async finishJob(jobKey, status, result = null) {
    if (
      !["committed", "unknown", "skipped", "deferred", "blocked", "cancelled"].includes(
        status,
      )
    ) {
      throw new TypeError(`未知学习作业状态：${String(status)}`);
    }
    return this.transitionJob(jobKey, status, { result });
  }

  getDocument(kind, docKey) {
    const row = this.#get(
      "SELECT payload_json, updated_at FROM learning_documents WHERE kind = ? AND doc_key = ?",
      requireString(kind, "kind"),
      requireString(docKey, "docKey"),
    );
    if (!row) return null;
    const payload = parseJson(row.payload_json, null);
    return payload === null
      ? null
      : { payload, updatedAt: row.updated_at };
  }

  listDocuments(kind, { limit = 500 } = {}) {
    const capped =
      Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 5000) : 500;
    const rows = this.#all(
      `SELECT doc_key, payload_json, updated_at FROM learning_documents
       WHERE kind = ? ORDER BY updated_at, doc_key LIMIT ?`,
      requireString(kind, "kind"),
      capped,
    );
    const result = [];
    for (const row of rows) {
      const payload = parseJson(row.payload_json, null);
      if (payload === null) continue;
      result.push({
        docKey: row.doc_key,
        payload,
        updatedAt: row.updated_at,
      });
    }
    return result;
  }

  async deleteDocument(kind, docKey) {
    const result = await this.#write((db) =>
      db
        .prepare(
          "DELETE FROM learning_documents WHERE kind = ? AND doc_key = ?",
        )
        .run(requireString(kind, "kind"), requireString(docKey, "docKey")),
    );
    return result?.changes ?? 0;
  }

  async putDocument(kind, docKey, payload) {
    const json = JSON.stringify(payload ?? {});
    await this.#write((db) => {
      db.prepare(
        `INSERT INTO learning_documents (kind, doc_key, payload_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(kind, doc_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(
        requireString(kind, "kind"),
        requireString(docKey, "docKey"),
        json,
        this.now(),
      );
    });
    return parseJson(json, {});
  }

  hasImportSource(sourceFile) {
    return Boolean(
      this.#get(
        "SELECT source_file FROM learning_imports WHERE source_file = ?",
        requireString(sourceFile, "sourceFile"),
      ),
    );
  }

  async importDocument({
    kind,
    docKey,
    payload,
    sourceFile,
    fingerprint,
  }) {
    const source = requireString(sourceFile, "sourceFile");
    const print = requireString(fingerprint, "fingerprint");
    const json = JSON.stringify(payload ?? {});
    return this.#write((db) => {
      const existing = db
        .prepare("SELECT fingerprint FROM learning_imports WHERE source_file = ?")
        .get(source);
      if (existing) return false;
      db.prepare(
        "INSERT INTO learning_imports (source_file, fingerprint, imported_at) VALUES (?, ?, ?)",
      ).run(source, print, this.now());
      db.prepare(
        `INSERT INTO learning_documents (kind, doc_key, payload_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(kind, doc_key) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      ).run(
        requireString(kind, "kind"),
        requireString(docKey, "docKey"),
        json,
        this.now(),
      );
      return true;
    });
  }

  countInputs({ pipeline = null, status = null } = {}) {
    const clauses = [];
    const params = [];
    if (pipeline) {
      clauses.push("pipeline = ?");
      params.push(pipeline);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const row = this.#get(
      `SELECT COUNT(*) AS count FROM learning_inputs ${where}`,
      ...params,
    );
    return row?.count ?? 0;
  }

  countJobs(status = null) {
    const row = status
      ? this.#get(
          "SELECT COUNT(*) AS count FROM learning_jobs WHERE status = ?",
          status,
        )
      : this.#get("SELECT COUNT(*) AS count FROM learning_jobs");
    return row?.count ?? 0;
  }
}
