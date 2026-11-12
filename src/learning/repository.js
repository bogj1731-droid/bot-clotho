import { randomUUID } from "node:crypto";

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

  getJob(jobKey) {
    const row = this.#get(
      "SELECT * FROM learning_jobs WHERE job_key = ?",
      requireString(jobKey, "jobKey"),
    );
    return row
      ? {
          jobKey: row.job_key,
          pipeline: row.pipeline,
          scopeKey: row.scope_key,
          epochs: parseJson(row.epoch_json, {}),
          inputHash: row.input_hash,
          status: row.status,
          result: parseJson(row.result_json, null),
          startedAt: row.started_at,
          finishedAt: row.finished_at,
        }
      : null;
  }

  async claimJob({
    jobKey,
    pipeline,
    scopeKey,
    epochs = {},
    inputHash,
  }) {
    const key = requireString(jobKey, "jobKey");
    const result = await this.#write((db) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO learning_jobs
             (job_key, pipeline, scope_key, epoch_json, input_hash, status, started_at)
           VALUES (?, ?, ?, ?, ?, 'started', ?)`,
        )
        .run(
          key,
          requireString(pipeline, "pipeline"),
          requireString(scopeKey, "scopeKey"),
          JSON.stringify(epochs ?? {}),
          String(inputHash ?? ""),
          this.now(),
        ),
    );
    return Boolean(result?.changes);
  }

  async finishJob(jobKey, status, result = null) {
    if (!["committed", "unknown", "skipped"].includes(status)) {
      throw new TypeError(`未知学习作业状态：${String(status)}`);
    }
    const changes = await this.#write((db) =>
      db
        .prepare(
          `UPDATE learning_jobs SET status = ?, result_json = ?, finished_at = ?
           WHERE job_key = ? AND status = 'started'`,
        )
        .run(
          status,
          result == null ? null : JSON.stringify(result),
          this.now(),
          requireString(jobKey, "jobKey"),
        ),
    );
    return changes?.changes ?? 0;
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
