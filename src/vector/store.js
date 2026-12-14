// 独立派生向量库 memory-vectors.sqlite。
//
// 边界：
// - 只保存 ID、版本、内容哈希、模型命名空间与 Float32 向量；绝不保存正文/摘要/候选。
// - 只在派生库连接启用 SQLite 扩展加载；加载失败或校验失败只使向量检索 unavailable，
//   不影响主库与关键词/关系回忆。
// - 主库与派生库没有跨库事务：写入前由 VectorService 复核当前版本与哈希，迟到结果丢弃。

import { chmodSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { parseModelKey } from "./model-key.js";
import {
  cosineDistance,
  decodeVectorBlob,
  encodeVectorBlob,
  l2Normalize,
} from "./vectors.js";

const require = createRequire(import.meta.url);

export const VECTOR_STORE_SCHEMA_VERSION = "1";
const SQLITE_VEC_PACKAGE = "sqlite-vec";

export class VectorStoreError extends Error {
  constructor(code, message, { cause } = {}) {
    super(message);
    this.name = "VectorStoreError";
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireId(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${field} 必须是非空字符串`);
  }
  const trimmed = value.trim();
  if (trimmed.length > 512) throw new TypeError(`${field} 过长`);
  return trimmed;
}

function requireRev(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("rev 必须是非负整数");
  }
  return value;
}

function requireModelKey(value) {
  const parsed = parseModelKey(value);
  if (!parsed) throw new TypeError("modelKey 不合法");
  return parsed;
}

function requireOneOf(value, values, field) {
  if (!values.includes(value)) throw new TypeError(`${field} 不合法`);
  return value;
}

function requireNonNegativeInt(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError("数值必须是非负安全整数");
  }
  return value;
}

/**
 * 默认扩展加载器：只有显式启用向量检索时才动态 import sqlite-vec。
 */
export async function defaultSqliteVecLoader(db) {
  let module;
  try {
    module = await import(SQLITE_VEC_PACKAGE);
  } catch (error) {
    throw new VectorStoreError(
      "VECTOR_EXTENSION_MISSING",
      "sqlite-vec 未安装或当前平台不可用",
      { cause: error },
    );
  }
  const load =
    typeof module.load === "function"
      ? module.load
      : typeof module.default?.load === "function"
        ? module.default.load
        : null;
  if (!load) {
    throw new VectorStoreError(
      "VECTOR_EXTENSION_INVALID",
      "sqlite-vec 没有导出 load(db)",
    );
  }
  await load(db);
}

/**
 * 便于测试/打包检查的可用性探测（不创建文件、不加载扩展）。
 */
export function sqliteVecInstalled() {
  try {
    require.resolve(SQLITE_VEC_PACKAGE);
    return true;
  } catch {
    return false;
  }
}

export class VectorStore {
  #filePath;
  #loader;
  #now;
  #db = null;
  #status = "closed";
  #reason = null;
  #extensionVersion = null;

  constructor({ filePath, loader, now = Date.now } = {}) {
    if (typeof filePath !== "string" || !filePath.trim()) {
      throw new TypeError("VectorStore 需要派生库 filePath");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.#filePath = path.resolve(filePath);
    this.#loader = loader === undefined ? defaultSqliteVecLoader : loader;
    this.#now = now;
  }

  static async open(options) {
    const store = new VectorStore(options);
    await store.open();
    return store;
  }

  get filePath() {
    return this.#filePath;
  }

  get status() {
    return this.#status;
  }

  get reason() {
    return this.#reason;
  }

  get extensionVersion() {
    return this.#extensionVersion;
  }

  async open() {
    if (this.#db) return this;
    try {
      mkdirSync(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
      const db = new DatabaseSync(this.#filePath, { allowExtension: true });
      this.#db = db;
      try {
        chmodSync(this.#filePath, 0o600);
      } catch {
        // Windows 等平台不支持 chmod 时保持文件默认权限语义由目录保证。
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS vector_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS vectors (
          persona_id TEXT NOT NULL,
          object_id TEXT NOT NULL,
          rev INTEGER NOT NULL,
          model_key TEXT NOT NULL,
          dim INTEGER NOT NULL,
          content_hash TEXT NOT NULL,
          vector BLOB NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (persona_id, object_id, rev, model_key)
        );
        CREATE INDEX IF NOT EXISTS vectors_namespace_idx
          ON vectors (persona_id, model_key, dim, rev);
        CREATE TABLE IF NOT EXISTS vector_jobs (
          persona_id TEXT NOT NULL,
          object_id TEXT NOT NULL,
          rev INTEGER NOT NULL,
          model_key TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('pending', 'blocked')),
          reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (persona_id, object_id, rev, model_key)
        );
        CREATE INDEX IF NOT EXISTS vector_jobs_state_idx
          ON vector_jobs (persona_id, model_key, state, created_at);
        CREATE TABLE IF NOT EXISTS vector_calls (
          request_id TEXT PRIMARY KEY,
          purpose TEXT NOT NULL CHECK (purpose IN ('index', 'query')),
          item_count INTEGER NOT NULL,
          status TEXT NOT NULL,
          reason TEXT,
          model_key TEXT NOT NULL,
          budget_status TEXT,
          actual_micros INTEGER,
          actual_tokens INTEGER,
          usage_tokens INTEGER,
          created_at INTEGER NOT NULL
        );
        INSERT INTO vector_meta (key, value)
          VALUES ('schema_version', '${VECTOR_STORE_SCHEMA_VERSION}')
          ON CONFLICT(key) DO NOTHING;
      `);
    } catch (error) {
      this.#status = "unavailable";
      this.#reason = "store_open_failed";
      this.#db = null;
      throw new VectorStoreError(
        "VECTOR_STORE_UNAVAILABLE",
        `派生向量库打开失败: ${error.message}`,
        { cause: error },
      );
    }

    try {
      if (this.#loader === null) {
        throw new VectorStoreError(
          "VECTOR_EXTENSION_MISSING",
          "未提供向量扩展加载器",
        );
      }
      this.#db.enableLoadExtension(true);
      if (typeof this.#loader === "function") {
        await this.#loader(this.#db);
      } else if (
        this.#loader &&
        typeof this.#loader.load === "function"
      ) {
        await this.#loader.load(this.#db);
      } else {
        throw new VectorStoreError(
          "VECTOR_EXTENSION_INVALID",
          "向量扩展加载器必须提供 load(db)",
        );
      }
      this.#db.enableLoadExtension(false);
      const version = this.#verifyExtension(this.#db);
      this.#extensionVersion = version;
      this.#db
        .prepare(
          `INSERT INTO vector_meta (key, value) VALUES ('extension_version', ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(version);
      this.#status = "ready";
      this.#reason = null;
    } catch (error) {
      try {
        this.#db?.enableLoadExtension(false);
      } catch {
        // ignore
      }
      this.#status = "unavailable";
      if (error?.code === "VECTOR_EXTENSION_MISSING") {
        this.#reason = "extension_missing";
      } else if (error?.code === "VECTOR_EXTENSION_VERIFY_FAILED") {
        this.#reason = "extension_verification_failed";
      } else if (error?.code === "VECTOR_EXTENSION_INVALID") {
        this.#reason = "extension_invalid";
      } else {
        this.#reason = "extension_unavailable";
      }
    }
    return this;
  }

  #verifyExtension(db) {
    let version;
    try {
      const row = db.prepare("SELECT vec_version() AS version").get();
      version = row?.version;
      if (typeof version !== "string" || !version.trim()) {
        throw new Error("vec_version() 没有返回版本");
      }
      const left = encodeVectorBlob(l2Normalize([1, 0, 0]));
      const right = encodeVectorBlob(l2Normalize([0, 1, 0]));
      const same = db
        .prepare(
          "SELECT vec_distance_cosine(?, ?) AS same_distance, vec_distance_cosine(?, ?) AS other_distance",
        )
        .get(left, left, left, right);
      const sameDistance = same?.same_distance;
      const otherDistance = same?.other_distance;
      if (
        typeof sameDistance !== "number" ||
        !Number.isFinite(sameDistance) ||
        Math.abs(sameDistance) > 1e-3 ||
        typeof otherDistance !== "number" ||
        !Number.isFinite(otherDistance) ||
        Math.abs(otherDistance - 1) > 1e-3
      ) {
        throw new Error("vec_distance_cosine 已知向量校验失败");
      }
      // 顺带确认扩展确实按 Float32 BLOB 解析；失败即说明接线假设不成立。
      const roundTrip = cosineDistance(
        decodeVectorBlob(left),
        decodeVectorBlob(right),
      );
      if (Math.abs(roundTrip - 1) > 1e-3) {
        throw new Error("Float32 BLOB 编解码假设不成立");
      }
      return version.trim();
    } catch (error) {
      throw new VectorStoreError(
        "VECTOR_EXTENSION_VERIFY_FAILED",
        `sqlite-vec 校验失败: ${error.message}`,
        { cause: error },
      );
    }
  }

  #requireDb() {
    if (!this.#db) {
      throw new VectorStoreError(
        "VECTOR_STORE_UNAVAILABLE",
        "派生向量库尚未打开",
      );
    }
    return this.#db;
  }

  #requireReady() {
    const db = this.#requireDb();
    if (this.#status !== "ready") {
      throw new VectorStoreError(
        "VECTOR_STORE_UNAVAILABLE",
        `向量扩展不可用: ${this.#reason}`,
      );
    }
    return db;
  }

  #transaction(work) {
    const db = this.#requireDb();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work(db);
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 保留原始错误。
      }
      throw error;
    }
  }

  /**
   * 原子发布一条向量：同对象/模型只保留当前 rev，并清理已完成的当前作业。
   * 不得用派生库结果反推正文。
   */
  commitVector({
    personaId,
    objectId,
    rev,
    modelKey,
    dim,
    contentHash,
    vector,
  }) {
    const persona = requireId(personaId, "personaId");
    const object = requireId(objectId, "objectId");
    const revision = requireRev(rev);
    const parsedKey = requireModelKey(modelKey);
    if (parsedKey.dimension !== dim) {
      throw new TypeError("modelKey 维度与向量维度不一致");
    }
    if (!Number.isSafeInteger(dim) || dim < 1) {
      throw new TypeError("dim 必须是正整数");
    }
    const hash = requireId(contentHash, "contentHash");
    if (!(vector instanceof Uint8Array)) {
      throw new TypeError("vector 必须是 Uint8Array BLOB");
    }
    if (vector.byteLength !== dim * 4) {
      throw new TypeError("向量 BLOB 长度与维度不一致");
    }
    // 验证存储数值有限，避免写入损坏向量。
    decodeVectorBlob(vector);
    const nowMs = this.#now();
    return this.#transaction((db) => {
      db.prepare(
        `INSERT INTO vectors
           (persona_id, object_id, rev, model_key, dim, content_hash, vector, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(persona_id, object_id, rev, model_key) DO UPDATE SET
           dim = excluded.dim,
           content_hash = excluded.content_hash,
           vector = excluded.vector,
           updated_at = excluded.updated_at`,
      ).run(
        persona,
        object,
        revision,
        modelKey,
        dim,
        hash,
        vector,
        nowMs,
        nowMs,
      );
      db.prepare(
        `DELETE FROM vectors
          WHERE persona_id = ? AND object_id = ? AND model_key = ? AND rev < ?`,
      ).run(persona, object, modelKey, revision);
      db.prepare(
        `DELETE FROM vector_jobs
          WHERE persona_id = ? AND object_id = ? AND model_key = ? AND rev <= ?`,
      ).run(persona, object, modelKey, revision);
      return { updated: Number(db.prepare("SELECT changes() AS changes").get().changes) };
    });
  }

  hasVector({ personaId, objectId, rev, modelKey, contentHash }) {
    const db = this.#requireDb();
    const persona = requireId(personaId, "personaId");
    const object = requireId(objectId, "objectId");
    const revision = requireRev(rev);
    requireModelKey(modelKey);
    const row =
      contentHash === undefined
        ? db
            .prepare(
              `SELECT 1 AS found FROM vectors
                WHERE persona_id = ? AND object_id = ? AND rev = ? AND model_key = ?`,
            )
            .get(persona, object, revision, modelKey)
        : db
            .prepare(
              `SELECT 1 AS found FROM vectors
                WHERE persona_id = ? AND object_id = ? AND rev = ? AND model_key = ? AND content_hash = ?`,
            )
            .get(
              persona,
              object,
              revision,
              modelKey,
              requireId(contentHash, "contentHash"),
            );
    return Boolean(row);
  }

  countVectors({ personaId, modelKey, dim } = {}) {
    const db = this.#requireDb();
    const clauses = [];
    const params = [];
    if (personaId !== undefined) {
      clauses.push("persona_id = ?");
      params.push(requireId(personaId, "personaId"));
    }
    if (modelKey !== undefined) {
      clauses.push("model_key = ?");
      requireModelKey(modelKey);
      params.push(modelKey);
    }
    if (dim !== undefined) {
      if (!Number.isSafeInteger(dim) || dim < 1) throw new TypeError("dim 不合法");
      clauses.push("dim = ?");
      params.push(dim);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return Number(
      db.prepare(`SELECT COUNT(*) AS count FROM vectors ${where}`).get(...params)
        .count,
    );
  }

  enqueueJob({ personaId, objectId, rev, modelKey }) {
    const db = this.#requireDb();
    const persona = requireId(personaId, "personaId");
    const object = requireId(objectId, "objectId");
    const revision = requireRev(rev);
    requireModelKey(modelKey);
    const nowMs = this.#now();
    const result = db
      .prepare(
        `INSERT INTO vector_jobs
           (persona_id, object_id, rev, model_key, state, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?)
         ON CONFLICT(persona_id, object_id, rev, model_key) DO UPDATE SET
           state = 'pending',
           reason = NULL,
           updated_at = excluded.updated_at
         WHERE vector_jobs.state = 'blocked'`,
      )
      .run(persona, object, revision, modelKey, nowMs, nowMs);
    return { addedOrRequeued: Number(result.changes) > 0 };
  }

  markJobBlocked({ personaId, objectId, rev, modelKey, reason }) {
    const db = this.#requireDb();
    const persona = requireId(personaId, "personaId");
    const object = requireId(objectId, "objectId");
    const revision = requireRev(rev);
    requireModelKey(modelKey);
    const code =
      typeof reason === "string" && reason.trim()
        ? reason.trim().slice(0, 120)
        : "blocked";
    const nowMs = this.#now();
    db.prepare(
      `INSERT INTO vector_jobs
         (persona_id, object_id, rev, model_key, state, reason, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'blocked', ?, ?, ?)
       ON CONFLICT(persona_id, object_id, rev, model_key) DO UPDATE SET
         state = 'blocked',
         reason = excluded.reason,
         updated_at = excluded.updated_at`,
    ).run(persona, object, revision, modelKey, code, nowMs, nowMs);
  }

  removeJob({ personaId, objectId, rev, modelKey }) {
    const db = this.#requireDb();
    const result = db
      .prepare(
        `DELETE FROM vector_jobs
          WHERE persona_id = ? AND object_id = ? AND rev = ? AND model_key = ?`,
      )
      .run(
        requireId(personaId, "personaId"),
        requireId(objectId, "objectId"),
        requireRev(rev),
        (requireModelKey(modelKey), modelKey),
      );
    return Number(result.changes) > 0;
  }

  pendingJobs({ personaId, modelKey, limit = 16 }) {
    const db = this.#requireDb();
    const persona = requireId(personaId, "personaId");
    requireModelKey(modelKey);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new TypeError("limit 必须是 1..1000 的整数");
    }
    return db
      .prepare(
        `SELECT object_id, rev, created_at
           FROM vector_jobs
          WHERE persona_id = ? AND model_key = ? AND state = 'pending'
          ORDER BY created_at ASC, object_id ASC, rev ASC
          LIMIT ?`,
      )
      .all(persona, modelKey, limit)
      .map((row) => ({ objectId: row.object_id, rev: row.rev }));
  }

  jobCounts({ personaId, modelKey }) {
    const db = this.#requireDb();
    const persona = requireId(personaId, "personaId");
    requireModelKey(modelKey);
    const rows = db
      .prepare(
        `SELECT state, COUNT(*) AS count FROM vector_jobs
          WHERE persona_id = ? AND model_key = ?
          GROUP BY state`,
      )
      .all(persona, modelKey);
    const counts = { pending: 0, blocked: 0 };
    for (const row of rows) {
      if (Object.hasOwn(counts, row.state)) counts[row.state] = Number(row.count);
    }
    return counts;
  }

  recordCall({
    requestId,
    purpose,
    itemCount,
    status,
    reason = null,
    modelKey,
    budgetStatus = null,
    actualMicros = null,
    actualTokens = null,
    usageTokens = null,
  }) {
    const db = this.#requireDb();
    const id = requireId(requestId, "requestId");
    requireOneOf(purpose, ["index", "query"], "purpose");
    requireModelKey(modelKey);
    requireNonNegativeInt(itemCount);
    if (typeof status !== "string" || !status.trim()) {
      throw new TypeError("status 必须是非空字符串");
    }
    const nullableInt = (value, field) => {
      if (value === undefined || value === null) return null;
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new TypeError(`${field} 必须是非负安全整数或 null`);
      }
      return value;
    };
    db.prepare(
      `INSERT INTO vector_calls
         (request_id, purpose, item_count, status, reason, model_key,
          budget_status, actual_micros, actual_tokens, usage_tokens, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(request_id) DO UPDATE SET
         purpose = excluded.purpose,
         item_count = excluded.item_count,
         status = excluded.status,
         reason = excluded.reason,
         model_key = excluded.model_key,
         budget_status = excluded.budget_status,
         actual_micros = excluded.actual_micros,
         actual_tokens = excluded.actual_tokens,
         usage_tokens = excluded.usage_tokens`,
    ).run(
      id,
      purpose,
      itemCount,
      status.trim().slice(0, 80),
      typeof reason === "string" && reason ? reason.slice(0, 120) : null,
      modelKey,
      typeof budgetStatus === "string" ? budgetStatus.slice(0, 40) : null,
      nullableInt(actualMicros, "actualMicros"),
      nullableInt(actualTokens, "actualTokens"),
      nullableInt(usageTokens, "usageTokens"),
      this.#now(),
    );
  }

  callSummary() {
    const db = this.#requireDb();
    const rows = db
      .prepare(
        `SELECT purpose, COUNT(*) AS calls, SUM(item_count) AS items,
                SUM(CASE WHEN actual_micros IS NOT NULL THEN actual_micros ELSE 0 END) AS known_micros,
                SUM(CASE WHEN budget_status = 'uncertain' OR (actual_micros IS NULL AND budget_status IN ('submitted', 'settled')) THEN 1 ELSE 0 END) AS unknown_calls
           FROM vector_calls GROUP BY purpose`,
      )
      .all();
    const summary = {
      index: { calls: 0, items: 0, knownMicros: 0, unknownCalls: 0 },
      query: { calls: 0, items: 0, knownMicros: 0, unknownCalls: 0 },
    };
    for (const row of rows) {
      if (!Object.hasOwn(summary, row.purpose)) continue;
      summary[row.purpose] = {
        calls: Number(row.calls),
        items: Number(row.items),
        knownMicros: Number(row.known_micros ?? 0),
        unknownCalls: Number(row.unknown_calls ?? 0),
      };
    }
    return summary;
  }

  #chunkEntries(entries) {
    if (!Array.isArray(entries)) throw new TypeError("entries 必须是数组");
    const seen = new Set();
    const normalized = [];
    for (const entry of entries) {
      if (!isRecord(entry)) throw new TypeError("entries 项必须是对象");
      const objectId = requireId(entry.objectId, "entries[].objectId");
      const rev = requireRev(entry.rev);
      const token = `${objectId}\u0000${rev}`;
      if (seen.has(token)) continue;
      seen.add(token);
      normalized.push({ objectId, rev });
    }
    return normalized;
  }

  #coverageChunks(entries, chunkSize = 100) {
    const chunks = [];
    for (let index = 0; index < entries.length; index += chunkSize) {
      chunks.push(entries.slice(index, index + chunkSize));
    }
    return chunks;
  }

  coverageCount({ personaId, modelKey, dim, entries }) {
    const db = this.#requireReady();
    const persona = requireId(personaId, "personaId");
    requireModelKey(modelKey);
    if (!Number.isSafeInteger(dim) || dim < 1) throw new TypeError("dim 不合法");
    const normalized = this.#chunkEntries(entries);
    let count = 0;
    for (const chunk of this.#coverageChunks(normalized)) {
      const placeholders = chunk.map(() => "(?, ?)").join(", ");
      const params = [];
      for (const entry of chunk) params.push(entry.objectId, entry.rev);
      const row = db
        .prepare(
          `WITH allowed(object_id, rev) AS (VALUES ${placeholders})
           SELECT COUNT(*) AS count
             FROM vectors v
             JOIN allowed a ON a.object_id = v.object_id AND a.rev = v.rev
            WHERE v.persona_id = ? AND v.model_key = ? AND v.dim = ?`,
        )
        .get(...params, persona, modelKey, dim);
      count += Number(row?.count ?? 0);
    }
    return count;
  }

  /**
   * 只在给定 allowed (object_id, rev) 集合内做距离查询；分块取每块 top-K 后再合并。
   * 不会先对全库取 top-K 再过滤权限。
   */
  topCandidates({ personaId, modelKey, dim, vector, entries, limit }) {
    const db = this.#requireReady();
    const persona = requireId(personaId, "personaId");
    requireModelKey(modelKey);
    if (!Number.isSafeInteger(dim) || dim < 1) throw new TypeError("dim 不合法");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
      throw new TypeError("limit 必须是 1..10000 的整数");
    }
    if (!(vector instanceof Uint8Array)) {
      throw new TypeError("query vector 必须是 Uint8Array BLOB");
    }
    if (vector.byteLength !== dim * 4) {
      throw new TypeError("query vector 维度与索引命名空间不一致");
    }
    const normalized = this.#chunkEntries(entries);
    if (!normalized.length) return [];
    const merged = new Map();
    for (const chunk of this.#coverageChunks(normalized)) {
      const placeholders = chunk.map(() => "(?, ?)").join(", ");
      const params = [];
      for (const entry of chunk) params.push(entry.objectId, entry.rev);
      const chunkLimit = Math.min(limit, chunk.length);
      const rows = db
        .prepare(
          `WITH allowed(object_id, rev) AS (VALUES ${placeholders})
           SELECT v.object_id, v.rev, v.content_hash, v.dim,
                  vec_distance_cosine(v.vector, ?) AS distance
             FROM vectors v
             JOIN allowed a ON a.object_id = v.object_id AND a.rev = v.rev
            WHERE v.persona_id = ? AND v.model_key = ? AND v.dim = ?
            ORDER BY distance ASC, v.object_id ASC, v.rev ASC
            LIMIT ?`,
        )
        .all(...params, vector, persona, modelKey, dim, chunkLimit);
      for (const row of rows) {
        if (typeof row.distance !== "number" || !Number.isFinite(row.distance)) {
          continue;
        }
        const token = `${row.object_id}\u0000${row.rev}`;
        const candidate = {
          objectId: row.object_id,
          rev: row.rev,
          contentHash: row.content_hash,
          dim: row.dim,
          distance: row.distance,
        };
        const previous = merged.get(token);
        if (!previous || row.distance < previous.distance) {
          merged.set(token, candidate);
        }
      }
    }
    return [...merged.values()]
      .sort((left, right) => {
        if (left.distance !== right.distance) return left.distance - right.distance;
        if (left.objectId !== right.objectId) {
          return left.objectId < right.objectId ? -1 : 1;
        }
        return left.rev - right.rev;
      })
      .slice(0, limit);
  }

  stats({ personaId, modelKey, dim } = {}) {
    const db = this.#requireDb();
    const scope = {};
    if (personaId !== undefined) scope.personaId = requireId(personaId, "personaId");
    if (modelKey !== undefined) {
      requireModelKey(modelKey);
      scope.modelKey = modelKey;
    }
    if (dim !== undefined) scope.dim = dim;
    const vectorCount = this.countVectors(scope);
    let jobs = { pending: 0, blocked: 0 };
    if (scope.personaId && scope.modelKey) {
      jobs = this.jobCounts({ personaId: scope.personaId, modelKey: scope.modelKey });
    }
    return {
      storeStatus: this.#status,
      storeReason: this.#reason,
      extensionVersion: this.#extensionVersion,
      schemaVersion: VECTOR_STORE_SCHEMA_VERSION,
      vectorCount,
      pendingCount: jobs.pending,
      blockedCount: jobs.blocked,
      calls: this.callSummary(),
    };
  }

  close() {
    if (!this.#db) return;
    try {
      this.#db.close();
    } finally {
      this.#db = null;
      this.#status = "closed";
    }
  }
}
