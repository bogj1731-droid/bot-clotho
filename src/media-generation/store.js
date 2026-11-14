/**
 * 生成媒体任务/attempt/usage 的最小同步存储。
 *
 * 只保存任务状态、来源键、资源 ID 与用量；不保存 prompt 正文、二进制、
 * provider URL 或凭据。accepted 任务在重启后只恢复为 unknown，不自动重发。
 */
const TASK_STATUSES = new Set([
  "pending",
  "accepted",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
  "expired",
]);
const ATTEMPT_STATUSES = new Set([
  "pending",
  "accepted",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
]);

function parseJson(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function toTask(row) {
  if (!row) return null;
  return {
    taskId: row.task_id,
    routeId: row.route_id,
    botAccountId: row.bot_account_id,
    conversationKey: row.conversation_key,
    turnId: row.turn_id,
    kind: row.kind,
    provider: row.provider,
    model: row.model,
    promptHash: row.prompt_hash,
    promptChars: row.prompt_chars === null ? null : Number(row.prompt_chars),
    sourceKeys: parseJson(row.source_keys_json, []),
    inputVersion: Number(row.input_version),
    accessVersion: Number(row.access_version),
    status: row.status,
    attemptCount: Number(row.attempt_count),
    resourceId: row.resource_id,
    providerRequestId: row.provider_request_id,
    errorCode: row.error_code,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
  };
}

function toAttempt(row) {
  if (!row) return null;
  return {
    attemptId: row.attempt_id,
    taskId: row.task_id,
    ordinal: Number(row.ordinal),
    requestId: row.request_id,
    provider: row.provider,
    model: row.model,
    status: row.status,
    httpStatus: row.http_status === null ? null : Number(row.http_status),
    providerRequestId: row.provider_request_id,
    errorCode: row.error_code,
    startedAt: Number(row.started_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  };
}

function toUsage(row) {
  if (!row) return null;
  return {
    usageId: row.usage_id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    kind: row.kind,
    currency: row.currency,
    inputChars: row.input_chars === null ? null : Number(row.input_chars),
    outputBytes: row.output_bytes === null ? null : Number(row.output_bytes),
    estimated: Number(row.estimated) === 1,
    priceMicros: row.price_micros === null ? null : Number(row.price_micros),
    actualMicros: row.actual_micros === null ? null : Number(row.actual_micros),
    providerUsage: parseJson(row.provider_usage_json, null),
    createdAt: Number(row.created_at),
  };
}

function assertStatus(value, allowed, label) {
  if (!allowed.has(value)) throw new TypeError(`${label}无效：${value}`);
  return value;
}

export class MediaGenerationStore {
  #storage;
  #now;

  constructor(storage, { now = Date.now } = {}) {
    if (!storage || !storage.main || typeof storage.transaction !== "function") {
      throw new TypeError("MediaGenerationStore 需要已打开的 SqliteStorage");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.#storage = storage;
    this.#now = now;
  }

  get db() {
    return this.#storage.main;
  }

  #nowMs() {
    const value = Number(this.#now());
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("now() 必须返回非负安全整数 UTC 毫秒");
    }
    return value;
  }

  #write(operation) {
    return this.#storage.transaction(() => operation(this.db));
  }

  createTask({
    taskId,
    routeId,
    botAccountId = null,
    conversationKey = null,
    turnId = null,
    kind,
    provider,
    model,
    promptHash = null,
    promptChars = null,
    sourceKeys = [],
    inputVersion = 0,
    accessVersion = 0,
    expiresAt = null,
  }) {
    if (!taskId || !routeId || !provider || !model) {
      throw new TypeError("createTask 需要 taskId/routeId/provider/model");
    }
    if (kind !== "image" && kind !== "audio") {
      throw new TypeError("createTask.kind 必须是 image 或 audio");
    }
    const now = this.#nowMs();
    this.#write((db) => {
      db.prepare(
        `INSERT INTO media_generation_tasks
          (task_id, route_id, bot_account_id, conversation_key, turn_id, kind,
           provider, model, prompt_hash, prompt_chars, source_keys_json,
           input_version, access_version, status, attempt_count, created_at,
           updated_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
      ).run(
        taskId,
        routeId,
        botAccountId,
        conversationKey,
        turnId,
        kind,
        provider,
        model,
        promptHash,
        promptChars,
        JSON.stringify(Array.isArray(sourceKeys) ? sourceKeys : []),
        Number(inputVersion) || 0,
        Number(accessVersion) || 0,
        now,
        now,
        expiresAt,
      );
    });
    return this.getTask(taskId);
  }

  getTask(taskId) {
    const row = this.db
      .prepare("SELECT * FROM media_generation_tasks WHERE task_id = ?")
      .get(String(taskId));
    return toTask(row);
  }

  findByTurn({ routeId, turnId, kind }) {
    if (!routeId || !turnId) return null;
    const row = this.db
      .prepare(
        `SELECT * FROM media_generation_tasks
          WHERE route_id = ? AND turn_id = ? AND kind = ?
          ORDER BY created_at DESC, task_id DESC LIMIT 1`,
      )
      .get(String(routeId), String(turnId), String(kind));
    return toTask(row);
  }

  getAttempt(attemptId) {
    const row = this.db
      .prepare("SELECT * FROM media_generation_attempts WHERE attempt_id = ?")
      .get(String(attemptId));
    return toAttempt(row);
  }

  createAttempt({ attemptId, taskId, ordinal, requestId, provider, model }) {
    if (!attemptId || !taskId || !requestId || !provider || !model) {
      throw new TypeError("createAttempt 需要 attemptId/taskId/requestId/provider/model");
    }
    if (!Number.isSafeInteger(ordinal) || ordinal < 1) {
      throw new TypeError("createAttempt.ordinal 必须是正整数");
    }
    const now = this.#nowMs();
    this.#write((db) => {
      const result = db
        .prepare(
          `INSERT INTO media_generation_attempts
            (attempt_id, task_id, ordinal, request_id, provider, model, status, started_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
        )
        .run(attemptId, taskId, ordinal, requestId, provider, model, now);
      if (!result.changes) throw new Error("attempt_insert_failed");
      db.prepare(
        `UPDATE media_generation_tasks
            SET attempt_count = ?, updated_at = ?
          WHERE task_id = ?`,
      ).run(ordinal, now, taskId);
    });
    return this.getAttempt(attemptId);
  }

  markTaskStatus(taskId, status, { providerRequestId = null, resourceId = null, errorCode = null } = {}) {
    assertStatus(status, TASK_STATUSES, "task.status");
    const now = this.#nowMs();
    const result = this.db
      .prepare(
        `UPDATE media_generation_tasks
            SET status = ?, provider_request_id = COALESCE(?, provider_request_id),
                resource_id = COALESCE(?, resource_id),
                error_code = ?, updated_at = ?
          WHERE task_id = ?`,
      )
      .run(status, providerRequestId, resourceId, errorCode, now, String(taskId));
    if (!result.changes) throw new Error("task_not_found");
    return this.getTask(taskId);
  }

  markAttemptStatus(attemptId, status, { httpStatus = null, providerRequestId = null, errorCode = null } = {}) {
    assertStatus(status, ATTEMPT_STATUSES, "attempt.status");
    const now = this.#nowMs();
    const result = this.db
      .prepare(
        `UPDATE media_generation_attempts
            SET status = ?, http_status = ?, provider_request_id = COALESCE(?, provider_request_id),
                error_code = ?, finished_at = ?
          WHERE attempt_id = ?`,
      )
      .run(status, httpStatus, providerRequestId, errorCode, now, String(attemptId));
    if (!result.changes) throw new Error("attempt_not_found");
    return this.getAttempt(attemptId);
  }

  markAccepted(taskId, attemptId, { providerRequestId = null, httpStatus = null } = {}) {
    this.#write(() => {
      this.markTaskStatus(taskId, "accepted", { providerRequestId });
      this.markAttemptStatus(attemptId, "accepted", { providerRequestId, httpStatus });
    });
  }

  markSucceeded(taskId, attemptId, { resourceId, providerRequestId = null, httpStatus = null } = {}) {
    if (!resourceId) throw new TypeError("markSucceeded 需要 resourceId");
    this.#write(() => {
      this.markTaskStatus(taskId, "succeeded", { providerRequestId, resourceId });
      this.markAttemptStatus(attemptId, "succeeded", { providerRequestId, httpStatus });
    });
  }

  markFailed(taskId, attemptId = null, { errorCode = null, httpStatus = null } = {}) {
    this.#write(() => {
      this.markTaskStatus(taskId, "failed", { errorCode });
      if (attemptId) this.markAttemptStatus(attemptId, "failed", { errorCode, httpStatus });
    });
  }

  markUnknown(taskId, attemptId = null, { errorCode = null, httpStatus = null } = {}) {
    this.#write(() => {
      this.markTaskStatus(taskId, "unknown", { errorCode });
      if (attemptId) this.markAttemptStatus(attemptId, "unknown", { errorCode, httpStatus });
    });
  }

  markCancelled(taskId, attemptId = null, { errorCode = null } = {}) {
    this.#write(() => {
      this.markTaskStatus(taskId, "cancelled", { errorCode });
      if (attemptId) this.markAttemptStatus(attemptId, "cancelled", { errorCode });
    });
  }

  markExpired(taskId) {
    return this.markTaskStatus(taskId, "expired", { errorCode: "expired" });
  }

  recordUsage({
    usageId,
    taskId,
    attemptId,
    kind,
    currency = null,
    inputChars = null,
    outputBytes = null,
    estimated = true,
    priceMicros = null,
    actualMicros = null,
    providerUsage = null,
  }) {
    if (!usageId || !taskId || !attemptId) {
      throw new TypeError("recordUsage 需要 usageId/taskId/attemptId");
    }
    if (kind !== "image" && kind !== "audio") {
      throw new TypeError("recordUsage.kind 必须是 image 或 audio");
    }
    const now = this.#nowMs();
    this.db
      .prepare(
        `INSERT INTO media_generation_usage
          (usage_id, task_id, attempt_id, kind, currency, input_chars, output_bytes,
           estimated, price_micros, actual_micros, provider_usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        usageId,
        taskId,
        attemptId,
        kind,
        currency,
        inputChars,
        outputBytes,
        estimated ? 1 : 0,
        priceMicros,
        actualMicros,
        providerUsage === null ? null : JSON.stringify(providerUsage),
        now,
      );
    const row = this.db
      .prepare("SELECT * FROM media_generation_usage WHERE usage_id = ?")
      .get(usageId);
    return toUsage(row);
  }

  listUsage(taskId) {
    return this.db
      .prepare(
        "SELECT * FROM media_generation_usage WHERE task_id = ? ORDER BY created_at ASC",
      )
      .all(String(taskId))
      .map(toUsage);
  }

  /**
   * 重启恢复：已经发出但未回执的任务/attempt 一律 unknown，不重发。
   */
  recover() {
    const now = this.#nowMs();
    let tasks = 0;
    let attempts = 0;
    this.#write((db) => {
      attempts = db
        .prepare(
          `UPDATE media_generation_attempts
              SET status = 'unknown', error_code = 'restart_unknown', finished_at = ?
            WHERE status = 'accepted'`,
        )
        .run(now).changes;
      tasks = db
        .prepare(
          `UPDATE media_generation_tasks
              SET status = 'unknown', error_code = 'restart_unknown', updated_at = ?
            WHERE status = 'accepted'`,
        )
        .run(now).changes;
      db.prepare(
        `UPDATE media_generation_tasks
            SET status = 'cancelled', error_code = 'cancelled_on_restart', updated_at = ?
          WHERE status = 'pending' AND attempt_count = 0`,
      ).run(now);
    });
    return { tasks, attempts };
  }
}
