/**
 * SourceService：来源墓碑/版本、派生依赖、记忆证据与独立撤权日志。
 *
 * 设计边界（阶段2 T02，未接线）：
 * - 只写 004 迁移新增的表、store_memories 治理字段与证据表；正文清理由 Hub
 *   调各模块公开接口完成，本模块不改 identity/ledger/memory 正文。
 * - 治理事实先追加独立 journal 并 fsync，再写 SQLite 投影；投影失败返回失败，
 *   下次 init/操作先重放日志，未完成投影保留为 pending。
 * - 恢复旧备份时由调用者显式提供“可信最新日志”给 replayJournal；本服务
 *   不判断离线备份之后是否还有删除，也不擅自解除 restore gate。
 */
import path from "node:path";

import { fail, ok } from "../core/contracts.js";
import {
  normalizeAudience,
  normalizeSourceKeys,
  normalizeStringList,
  parseAudienceJson,
  parseSourceKey,
} from "./keys.js";
import {
  JournalError,
  RevocationJournal,
  normalizeMetadata,
  stableStringify,
} from "./journal.js";

export { sourceKey } from "./keys.js";

const INVALIDATION_KINDS = new Map([
  ["recall", "recalled"],
  ["delete", "deleted"],
  ["revoke", "revoked"],
]);
const SOURCE_STATUSES = new Set(["active", "recalled", "deleted", "revoked"]);
// SQLite 默认变量上限约 999；分块查询避免大 operation 越界。
const IN_CHUNK_SIZE = 400;

class SourceConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "SourceConflictError";
    this.code = "OPERATION_CONFLICT";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value, pathName) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${pathName} 必须是非空字符串`);
  }
  return value;
}

function parseJsonArray(text) {
  try {
    const value = JSON.parse(String(text));
    if (!Array.isArray(value)) return [];
    return value.filter((item) => typeof item === "string");
  } catch {
    return [];
  }
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(String(text));
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function uniquePush(list, value) {
  if (value !== null && !list.includes(value)) list.push(value);
}

/**
 * @typedef {object} SourceRef
 * @property {string} key
 * @property {string | null} routeId 墓碑在未知 route 时为 null
 * @property {string | null} eventId
 * @property {number} version
 * @property {"active" | "recalled" | "deleted" | "revoked"} status
 * @property {{kind: string, routeIds?: string[], routeId?: string, postKey?: string}} audience
 */
export class SourceService {
  #journal;
  #now;
  #ready = false;
  #initPromise = null;

  /**
   * @param {object} storage SqliteStorage 兼容实例（init/withWriteBarrier/transaction/main）
   * @param {{journalPath?: string | null, now?: () => number}} [options]
   */
  constructor(storage, { journalPath = null, now = Date.now } = {}) {
    if (
      !isRecord(storage) ||
      typeof storage.init !== "function" ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("storage 必须是 SqliteStorage 兼容实例");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    let resolvedJournalPath;
    if (journalPath === null || journalPath === undefined) {
      if (typeof storage.dataDir !== "string" || storage.dataDir.trim() === "") {
        throw new TypeError("storage.dataDir 必须是非空字符串以定位默认日志");
      }
      resolvedJournalPath = path.join(storage.dataDir, "revocations.jsonl");
    } else {
      requireNonEmptyString(journalPath, "journalPath");
      resolvedJournalPath = path.resolve(journalPath);
    }
    this.storage = storage;
    this.journalPath = resolvedJournalPath;
    this.#journal = new RevocationJournal(resolvedJournalPath);
    this.#now = now;
  }

  /**
   * 打开存储并恢复“已追加但未投影”的日志记录；返回
   * {recovered, lastSeq}。日志缺号/冲突返回失败，调用方必须视为治理未完成。
   */
  async init() {
    if (this.#ready) {
      return ok({ recovered: 0, lastSeq: this.#journal.lastSeq });
    }
    if (this.#initPromise) return this.#initPromise;
    const promise = this.#initialize().catch((error) => {
      this.#initPromise = null;
      throw error;
    });
    this.#initPromise = promise;
    const result = await promise;
    if (!result.ok) this.#initPromise = null;
    return result;
  }

  /**
   * 登记来源。首次为 active/version=1；已有撤回/删除/撤权墓碑时永不复活。
   * @returns {Promise<import("../core/contracts.js").OkResult | import("../core/contracts.js").FailResult>}
   */
  async observe(input = {}) {
    let key;
    let routeId;
    let eventId;
    let platformMessageId = null;
    let audience;
    try {
      if (!isRecord(input)) throw new TypeError("observe 参数必须是普通对象");
      key = input.key;
      const parsed = parseSourceKey(key);
      platformMessageId = parsed.platformMessageId;
      routeId = input.routeId;
      requireNonEmptyString(routeId, "routeId");
      if (parsed.routeId !== routeId) {
        throw new TypeError("key 的 routeId 与 routeId 参数不一致");
      }
      eventId = input.eventId ?? null;
      if (eventId !== null) requireNonEmptyString(eventId, "eventId");
      if (parsed.eventId !== null) {
        if (eventId === null) eventId = parsed.eventId;
        else if (eventId !== parsed.eventId) {
          throw new TypeError("key 的 eventId 与 eventId 参数不一致");
        }
      }
      audience = normalizeAudience(input.audience);
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_OBSERVATION", error.message);
      throw error;
    }
    const now = this.#timestamp();
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;

    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const db = this.storage.main;
      const existing = this.#selectSource(db, key);
      if (existing) {
        const audienceStored = parseAudienceJson(existing.audience_json);
        const needsRoute = existing.route_id === null;
        const needsEvent = existing.event_id === null && eventId !== null;
        const needsAudience = audienceStored.kind === "none" && audience.kind !== "none";
        if (needsRoute || needsEvent || needsAudience) {
          db.prepare(
            `UPDATE source_status
                SET route_id = COALESCE(route_id, ?),
                    event_id = COALESCE(event_id, ?),
                    audience_json = CASE WHEN audience_json = '{"kind":"none"}' THEN ? ELSE audience_json END,
                    updated_at = ?
              WHERE source_key = ?`,
          ).run(routeId, eventId, JSON.stringify(audience), now, key);
        }
        return ok(this.#toSourceRef(this.#selectSource(db, key)));
      }
      this.storage.transaction((tx) => {
        tx.prepare(
          `INSERT INTO source_status
             (source_key, route_id, event_id, platform_message_id, version, status,
              audience_json, created_at, updated_at, last_operation_id)
           VALUES (?, ?, ?, ?, 1, 'active', ?, ?, ?, NULL)`,
        ).run(key, routeId, eventId, platformMessageId, JSON.stringify(audience), now, now);
        tx.prepare(
          `INSERT INTO source_events (source_key, kind, version, operation_id, created_at)
           VALUES (?, 'observed', 1, NULL, ?)`,
        ).run(key, now);
      });
      return ok(this.#toSourceRef(this.#selectSource(db, key)));
    });
  }

  /**
   * 读取来源；未知返回 null（不泄露正文，只返回状态/版本/受众）。
   * @param {string} key
   */
  async get(key) {
    try {
      parseSourceKey(key);
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_SOURCE_KEY", error.message);
      throw error;
    }
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const row = this.#selectSource(this.storage.main, key);
      return ok(row ? this.#toSourceRef(row) : null);
    });
  }

  /**
   * 生成来源快照；不包含正文。未知/已失效来源以 version=0 占位，供 isCurrent 判定。
   * @param {string[]} keys
   */
  async snapshot(keys) {
    let normalized;
    try {
      normalized = normalizeStringList(keys, "keys", { allowEmpty: true });
      for (const key of normalized) parseSourceKey(key);
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_SNAPSHOT_KEYS", error.message);
      throw error;
    }
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const sources = normalized.map((key) => {
        const row = this.#selectSource(this.storage.main, key);
        return {
          key,
          version: row && row.status === "active" ? row.version : 0,
        };
      });
      return ok({ sources });
    });
  }

  /**
   * 判断快照是否仍可当输入使用；未知、已失效或版本不符一律不当前。
   * @param {{sources: Array<{key: string, version: number}>}} snapshot
   */
  async isCurrent(snapshot) {
    let entries;
    try {
      if (!isRecord(snapshot) || !Array.isArray(snapshot.sources)) {
        throw new TypeError("snapshot.sources 必须是数组");
      }
      entries = snapshot.sources.map((entry, index) => {
        if (!isRecord(entry)) throw new TypeError(`snapshot.sources[${index}] 必须是普通对象`);
        parseSourceKey(entry.key);
        if (!Number.isSafeInteger(entry.version) || entry.version < 0) {
          throw new TypeError(`snapshot.sources[${index}].version 必须是非负整数`);
        }
        return { key: entry.key, version: entry.version };
      });
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_SNAPSHOT", error.message);
      throw error;
    }
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const staleKeys = [];
      for (const entry of entries) {
        const row = this.#selectSource(this.storage.main, entry.key);
        if (
          !row ||
          entry.version < 1 ||
          row.status !== "active" ||
          row.version !== entry.version
        ) {
          uniquePush(staleKeys, entry.key);
        }
      }
      return ok({ current: staleKeys.length === 0, staleKeys });
    });
  }

  /**
   * 撤回/删除/撤权治理。operationId 幂等；同 ID 不同内容明确冲突。
   * 返回 {operationId, seq, affectedArtifactIds, affectedRouteIds}。
   */
  async invalidate(input = {}) {
    let operationId;
    let kind;
    let sourceKeys;
    let routeIds;
    let metadata;
    try {
      if (!isRecord(input)) throw new TypeError("invalidate 参数必须是普通对象");
      operationId = requireNonEmptyString(input.operationId, "operationId");
      kind = input.kind;
      if (!INVALIDATION_KINDS.has(kind)) {
        throw new TypeError("kind 必须是 recall、delete 或 revoke");
      }
      sourceKeys = normalizeSourceKeys(input.sourceKeys ?? [], "sourceKeys", {
        allowEmpty: true,
      });
      routeIds = normalizeStringList(input.routeIds ?? [], "routeIds", {
        allowEmpty: true,
      });
      metadata = normalizeMetadata(input.metadata ?? {});
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_INVALIDATION", error.message);
      throw error;
    }
    const now = this.#timestamp();
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;

    try {
      return await this.storage.withWriteBarrier(() => {
        this.#recoverLocked();
        const db = this.storage.main;
        const existing = this.#selectRevocationByOperation(db, operationId);
        if (existing) {
          if (!this.#matchesRevocation(existing, { kind, sourceKeys, routeIds, metadata })) {
            throw new SourceConflictError(
              `operationId ${operationId} 已存在且治理内容不同`,
            );
          }
          return ok(this.#revocationSummary(existing));
        }

        let record = this.#journal.get(operationId);
        if (record) {
          if (!this.#matchesJournalRecord(record, { kind, sourceKeys, routeIds, metadata })) {
            throw new SourceConflictError(
              `operationId ${operationId} 已在独立日志中以不同内容存在`,
            );
          }
        } else {
          record = this.#journal.append({
            operationId,
            kind,
            sourceKeys,
            routeIds,
            metadata,
            createdAt: now,
          });
        }

        let projection;
        try {
          projection = this.storage.transaction((tx) =>
            this.#applyRecordLocked(tx, record),
          );
        } catch (error) {
          // 日志已经落盘；返回失败，后续 init/操作会重放该日志。
          return fail(
            "PROJECTION_FAILED",
            `治理事实已追加独立日志，但数据库投影失败：${error.message}`,
            { retryable: true },
          );
        }
        return ok({
          operationId,
          seq: projection.seq,
          affectedArtifactIds: projection.affectedArtifactIds,
          affectedRouteIds: projection.affectedRouteIds,
        });
      });
    } catch (error) {
      if (error instanceof SourceConflictError) {
        return fail("OPERATION_CONFLICT", error.message);
      }
      if (error instanceof JournalError) return fail(error.code, error.message);
      throw error;
    }
  }

  /**
   * 待跨模块投影的治理元数据（按 seq 升序）。
   */
  async pendingOperations() {
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const rows = this.storage.main
        .prepare(
          `SELECT * FROM revocations
            WHERE projection_state = 'pending'
            ORDER BY seq ASC`,
        )
        .all();
      return ok(
        rows.map((row) => ({
          operationId: row.operation_id,
          seq: row.seq,
          kind: row.kind,
          sourceKeys: parseJsonArray(row.source_keys_json),
          routeIds: parseJsonArray(row.route_ids_json),
          affectedArtifactIds: parseJsonArray(row.affected_artifact_ids_json),
          affectedRouteIds: parseJsonArray(row.affected_route_ids_json),
          metadata: parseJsonObject(row.metadata_json),
          createdAt: row.created_at,
          state: "pending",
        })),
      );
    });
  }

  /**
   * 标记某次治理的跨模块投影完成；重复完成幂等。
   * @param {string} operationId
   */
  async completeProjection(operationId) {
    try {
      requireNonEmptyString(operationId, "operationId");
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_OPERATION_ID", error.message);
      throw error;
    }
    const now = this.#timestamp();
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const db = this.storage.main;
      const row = this.#selectRevocationByOperation(db, operationId);
      if (!row) {
        return fail("OPERATION_NOT_FOUND", `operationId ${operationId} 不存在`);
      }
      if (row.projection_state === "pending") {
        db.prepare(
          `UPDATE revocations
              SET projection_state = 'completed', completed_at = ?
            WHERE operation_id = ?`,
        ).run(now, operationId);
        return ok({ operationId, status: "completed", completedAt: now });
      }
      return ok({
        operationId,
        status: "completed",
        completedAt: row.completed_at,
      });
    });
  }

  /**
   * 存在未完成跨模块投影的 routeIds；调用方在这些路由上停止读取/生成/外发。
   */
  async blockedRoutes() {
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const rows = this.storage.main
        .prepare(
          `SELECT affected_route_ids_json FROM revocations
            WHERE projection_state = 'pending'`,
        )
        .all();
      const routes = [];
      for (const row of rows) {
        for (const routeId of parseJsonArray(row.affected_route_ids_json)) {
          uniquePush(routes, routeId);
        }
      }
      routes.sort();
      return ok(routes);
    });
  }

  /**
   * 重放调用者提供的可信最新日志（恢复旧备份时使用）。
   * 返回 {applied, operations, lastSeq}；operations 是 opaque 治理元数据，
   * 由 identity/Hub 各自按 operationId 幂等应用。本方法不解除 restore gate。
   *
   * @param {string} filePath
   */
  async replayJournal(filePath) {
    let resolvedPath;
    try {
      requireNonEmptyString(filePath, "filePath");
      resolvedPath = path.resolve(filePath);
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_JOURNAL_PATH", error.message);
      throw error;
    }
    const external = new RevocationJournal(resolvedPath);
    try {
      external.load();
    } catch (error) {
      if (error instanceof JournalError) return fail(error.code, error.message);
      throw error;
    }

    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    try {
      const applied = await this.storage.withWriteBarrier(() => {
        this.#recoverLocked();
        let count = 0;
        for (const record of external.records()) {
          const db = this.storage.main;
          const existing = this.#selectRevocationByOperation(db, record.operationId);
          if (existing) {
            if (!this.#matchesJournalRecord(existing, record)) {
              throw new SourceConflictError(
                `operationId ${record.operationId} 的外部日志内容与数据库不一致`,
              );
            }
            continue;
          }
          this.storage.transaction((tx) => this.#applyRecordLocked(tx, record));
          count += 1;
        }
        return count;
      });

      if (resolvedPath === this.#journal.filePath) {
        // 若调用者直接传入本服务的日志文件，追平内存水位后再继续追加。
        try {
          this.#journal.load();
        } catch (error) {
          if (error instanceof JournalError) return fail(error.code, error.message);
          throw error;
        }
      }

      return ok({
        applied,
        operations: external.records().map((record) => ({
          seq: record.seq,
          operationId: record.operationId,
          kind: record.kind,
          sourceKeys: record.sourceKeys,
          routeIds: record.routeIds,
          metadata: record.metadata,
          createdAt: record.createdAt,
        })),
        lastSeq: external.lastSeq,
      });
    } catch (error) {
      if (error instanceof SourceConflictError) {
        return fail("OPERATION_CONFLICT", error.message);
      }
      throw error;
    }
  }

  /**
   * 登记派生依赖（摘要/引用缓存/资源等）。不复制正文；来源晚到无效时
   * 返回 status=stale 且不写可信产物。
   * @param {{artifactId: string, kind: string, sourceKeys: string[]}} input
   */
  async registerDerived(input = {}) {
    let artifactId;
    let kind;
    let sourceKeys;
    try {
      if (!isRecord(input)) throw new TypeError("registerDerived 参数必须是普通对象");
      artifactId = requireNonEmptyString(input.artifactId, "artifactId");
      kind = requireNonEmptyString(input.kind, "kind");
      sourceKeys = normalizeSourceKeys(input.sourceKeys, "sourceKeys", {
        allowEmpty: false,
      });
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_DERIVED", error.message);
      throw error;
    }
    const now = this.#timestamp();
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    try {
      return await this.storage.withWriteBarrier(() => {
        this.#recoverLocked();
        const db = this.storage.main;
        const rows = db
          .prepare(
            `SELECT artifact_id, kind, source_key, source_version
               FROM derived_sources
              WHERE artifact_id = ?
              ORDER BY source_key ASC`,
          )
          .all(artifactId);
        if (rows.length > 0) {
          if (rows[0].kind !== kind) {
            throw new SourceConflictError(`artifactId ${artifactId} 已存在且 kind 不同`);
          }
          const existingKeys = rows.map((row) => row.source_key);
          const sameKeys =
            existingKeys.length === sourceKeys.length &&
            sourceKeys.every((key) => existingKeys.includes(key));
          if (!sameKeys) {
            throw new SourceConflictError(
              `artifactId ${artifactId} 已存在且来源依赖不同`,
            );
          }
          return ok({
            artifactId,
            status: this.#derivedStatusLocked(db, rows),
          });
        }

        const sourceRows = this.#selectSourceRows(db, sourceKeys);
        if (
          sourceRows.length !== sourceKeys.length ||
          sourceRows.some((row) => row.status !== "active")
        ) {
          return ok({ artifactId, status: "stale" });
        }
        this.storage.transaction((tx) => {
          const insert = tx.prepare(
            `INSERT INTO derived_sources
               (artifact_id, kind, source_key, source_version, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          );
          for (const row of sourceRows) {
            insert.run(artifactId, kind, row.source_key, row.version, now);
          }
        });
        return ok({ artifactId, status: "active" });
      });
    } catch (error) {
      if (error instanceof SourceConflictError) {
        return fail("DERIVED_CONFLICT", error.message);
      }
      throw error;
    }
  }

  /**
   * 覆盖式登记派生依赖（会话状态/每日画像等每次更新都依赖当前来源版本）。
   * 已有同 kind 行时以本次 active 版本整体替换；来源缺失/已失效时删除旧行并
   * 返回 stale，调用方不得写入派生正文。空来源返回 none，不登记。
   * @param {{artifactId: string, kind: string, sourceKeys: string[]}} input
   */
  async updateDerived(input = {}) {
    let artifactId;
    let kind;
    let sourceKeys;
    try {
      if (!isRecord(input)) throw new TypeError("updateDerived 参数必须是普通对象");
      artifactId = requireNonEmptyString(input.artifactId, "artifactId");
      kind = requireNonEmptyString(input.kind, "kind");
      sourceKeys = normalizeSourceKeys(input.sourceKeys ?? [], "sourceKeys", {
        allowEmpty: true,
      });
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_DERIVED", error.message);
      throw error;
    }
    const now = this.#timestamp();
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    try {
      return await this.storage.withWriteBarrier(() => {
        this.#recoverLocked();
        const db = this.storage.main;
        const existing = db
          .prepare("SELECT DISTINCT kind FROM derived_sources WHERE artifact_id = ?")
          .all(artifactId);
        if (existing.length > 0 && existing.some((row) => row.kind !== kind)) {
          throw new SourceConflictError(`artifactId ${artifactId} 已存在且 kind 不同`);
        }
        if (sourceKeys.length === 0) {
          this.storage.transaction((tx) => {
            tx.prepare("DELETE FROM derived_sources WHERE artifact_id = ?").run(artifactId);
          });
          return ok({ artifactId, status: "none" });
        }
        const sourceRows = this.#selectSourceRows(db, sourceKeys);
        const staleKeys = [];
        for (const key of sourceKeys) {
          const row = sourceRows.find((item) => item.source_key === key);
          if (!row || row.status !== "active") uniquePush(staleKeys, key);
        }
        if (staleKeys.length > 0) {
          this.storage.transaction((tx) => {
            tx.prepare("DELETE FROM derived_sources WHERE artifact_id = ?").run(artifactId);
          });
          return ok({ artifactId, status: "stale", staleKeys });
        }
        this.storage.transaction((tx) => {
          tx.prepare("DELETE FROM derived_sources WHERE artifact_id = ?").run(artifactId);
          const insert = tx.prepare(
            `INSERT INTO derived_sources
               (artifact_id, kind, source_key, source_version, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          );
          for (const row of sourceRows) {
            insert.run(artifactId, kind, row.source_key, row.version, now);
          }
        });
        return ok({ artifactId, status: "active" });
      });
    } catch (error) {
      if (error instanceof SourceConflictError) {
        return fail("DERIVED_CONFLICT", error.message);
      }
      throw error;
    }
  }

  /**
   * 读取来源行的治理字段（不含正文），供投影清理定位原事件/平台消息。
   * @param {string[]} keys
   */
  async sourceRecords(keys) {
    let normalized;
    try {
      normalized = normalizeSourceKeys(keys ?? [], "sourceKeys", { allowEmpty: true });
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_SOURCE_KEYS", error.message);
      throw error;
    }
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const db = this.storage.main;
      const records = [];
      for (const key of normalized) {
        const row = this.#selectSource(db, key);
        if (!row) continue;
        records.push({
          key: row.source_key,
          routeId: row.route_id ?? null,
          eventId: row.event_id ?? null,
          platformMessageId: row.platform_message_id ?? null,
          status: row.status,
          version: row.version,
          audience: row.audience_json ? JSON.parse(row.audience_json) : null,
        });
      }
      return ok({ sources: records });
    });
  }

  /**
   * 读取派生依赖及当前来源状态；调用方（security）据此计算受众交集。
   * @param {string} artifactId
   */
  async getDerived(artifactId) {
    try {
      requireNonEmptyString(artifactId, "artifactId");
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_ARTIFACT_ID", error.message);
      throw error;
    }
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const db = this.storage.main;
      const rows = db
        .prepare(
          `SELECT kind, source_key, source_version
             FROM derived_sources
            WHERE artifact_id = ?
            ORDER BY source_key ASC`,
        )
        .all(artifactId);
      if (rows.length === 0) {
        return fail("DERIVED_NOT_FOUND", `artifactId ${artifactId} 不存在`);
      }
      const sources = [];
      for (const row of rows) {
        const sourceRow = this.#selectSource(db, row.source_key);
        if (!sourceRow) {
          return fail(
            "DERIVED_INCONSISTENT",
            `artifactId ${artifactId} 引用了缺失来源 ${row.source_key}`,
          );
        }
        sources.push(this.#toSourceRef(sourceRow));
      }
      return ok({
        artifactId,
        kind: rows[0].kind,
        status: this.#derivedStatusLocked(db, rows),
        sources,
      });
    });
  }

  /**
   * 绑定记忆证据。只撤回证据支持 => retracted_pending；保留独立有效来源 =>
   * confirmed；无证据 => candidate。bot 复述必须沿用原 sourceKeys，重复绑定
   * 不会制造新的独立证据。
   * @param {{memoryKey: string, memoryId: string, sourceKeys: string[]}} input
   */
  async attachEvidence(input = {}) {
    let memoryKey;
    let memoryId;
    let sourceKeys;
    try {
      if (!isRecord(input)) throw new TypeError("attachEvidence 参数必须是普通对象");
      memoryKey = requireNonEmptyString(input.memoryKey, "memoryKey");
      memoryId = requireNonEmptyString(input.memoryId, "memoryId");
      sourceKeys = normalizeSourceKeys(input.sourceKeys ?? [], "sourceKeys", {
        allowEmpty: true,
      });
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_EVIDENCE", error.message);
      throw error;
    }
    const now = this.#timestamp();
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const db = this.storage.main;
      if (sourceKeys.length > 0) {
        const sourceRows = this.#selectSourceRows(db, sourceKeys);
        if (sourceRows.length !== sourceKeys.length) {
          return fail("INVALID_EVIDENCE", "证据来源必须先通过 observe 登记");
        }
        const byKey = new Map(sourceRows.map((row) => [row.source_key, row]));
        this.storage.transaction((tx) => {
          const insert = tx.prepare(
            `INSERT OR IGNORE INTO memory_evidence
               (memory_key, memory_id, source_key, source_version, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          );
          for (const key of sourceKeys) {
            insert.run(memoryKey, memoryId, key, byKey.get(key).version, now);
          }
          const state = this.#computeMemoryState(tx, memoryKey, memoryId);
          this.#syncMemoryGovernance(tx, memoryKey, memoryId, state);
        });
      }
      const state = this.#computeMemoryState(db, memoryKey, memoryId);
      return ok({
        status: state.status,
        activeEvidenceCount: state.activeEvidenceCount,
      });
    });
  }

  /**
   * 读取记忆治理状态（不写库）。
   * @param {string} memoryKey
   * @param {string} memoryId
   */
  async memoryState(memoryKey, memoryId) {
    try {
      requireNonEmptyString(memoryKey, "memoryKey");
      requireNonEmptyString(memoryId, "memoryId");
    } catch (error) {
      if (error instanceof TypeError) return fail("INVALID_MEMORY_KEY", error.message);
      throw error;
    }
    const notReady = await this.#ensureReady();
    if (notReady) return notReady;
    return this.storage.withWriteBarrier(() => {
      this.#recoverLocked();
      const db = this.storage.main;
      const state = this.#computeMemoryState(db, memoryKey, memoryId);
      const row = db
        .prepare("SELECT status FROM store_memories WHERE key = ? AND id = ?")
        .get(memoryKey, memoryId);
      return ok({
        status: row && row.status === "deleted" ? "deleted" : state.status,
        activeEvidenceCount: state.activeEvidenceCount,
      });
    });
  }

  async #initialize() {
    await this.storage.init();
    try {
      this.#journal.load();
    } catch (error) {
      if (error instanceof JournalError) return fail(error.code, error.message);
      throw error;
    }
    let recovered;
    try {
      recovered = await this.storage.withWriteBarrier(() => this.#recoverLocked());
    } catch (error) {
      if (error instanceof SourceConflictError) {
        return fail("OPERATION_CONFLICT", error.message);
      }
      throw error;
    }
    this.#ready = true;
    return ok({ recovered, lastSeq: this.#journal.lastSeq });
  }

  async #ensureReady() {
    if (this.#ready) return null;
    const result = await this.init();
    return result.ok ? null : result;
  }

  #timestamp() {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("now() 必须返回 UTC 毫秒非负安全整数");
    }
    return value;
  }

  /**
   * 把内存日志中“已追加但未投影”的记录按 seq 顺序补写数据库。
   * 已有投影必须内容一致；冲突抛出，绝不静默跳过。
   */
  #recoverLocked() {
    let applied = 0;
    for (const record of this.#journal.records()) {
      const db = this.storage.main;
      const existing = this.#selectRevocationByOperation(db, record.operationId);
      if (existing) {
        if (!this.#matchesJournalRecord(existing, record)) {
          throw new SourceConflictError(
            `operationId ${record.operationId} 的日志内容与数据库投影不一致`,
          );
        }
        continue;
      }
      this.storage.transaction((tx) => this.#applyRecordLocked(tx, record));
      applied += 1;
    }
    return applied;
  }

  #applyRecordLocked(db, record) {
    // 只有“route 级治理”（未点名具体来源）才扩展为该 route 下所有已知来源；
    // 点名来源的撤回/删除不得因为附带 route 上下文而误伤同 route 其他消息。
    const routeRows =
      record.sourceKeys.length === 0
        ? this.#selectSourcesByRoutes(db, record.routeIds)
        : [];
    const explicitRows = this.#selectSourceRows(db, record.sourceKeys);
    const known = new Map();
    for (const row of [...explicitRows, ...routeRows]) {
      known.set(row.source_key, row);
    }

    const affectedSourceKeys = [];
    for (const key of record.sourceKeys) uniquePush(affectedSourceKeys, key);
    for (const row of routeRows) uniquePush(affectedSourceKeys, row.source_key);

    const affectedRouteIds = [];
    for (const routeId of record.routeIds) uniquePush(affectedRouteIds, routeId);
    for (const row of explicitRows) {
      if (row.route_id !== null) uniquePush(affectedRouteIds, row.route_id);
    }

    const affectedArtifactIds = this.#selectArtifactIds(db, affectedSourceKeys);
    const status = INVALIDATION_KINDS.get(record.kind);
    if (!SOURCE_STATUSES.has(status)) {
      throw new Error(`未支持的撤权类型：${record.kind}`);
    }
    const now = record.createdAt;

    const inserted = db
      .prepare(
        `INSERT INTO revocations
           (operation_id, kind, journal_seq, source_keys_json, route_ids_json,
            affected_route_ids_json, affected_artifact_ids_json, metadata_json,
            projection_state, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
      )
      .run(
        record.operationId,
        record.kind,
        record.seq,
        JSON.stringify(record.sourceKeys),
        JSON.stringify(record.routeIds),
        JSON.stringify(affectedRouteIds),
        JSON.stringify(affectedArtifactIds),
        JSON.stringify(record.metadata),
        now,
      );
    const seq = Number(inserted.lastInsertRowid);

    const insertTarget = db.prepare(
      `INSERT INTO revocation_targets (revocation_seq, target_type, target_id)
       VALUES (?, ?, ?)`,
    );
    for (const key of record.sourceKeys) insertTarget.run(seq, "source", key);
    for (const routeId of record.routeIds) insertTarget.run(seq, "route", routeId);

    const insertSource = db.prepare(
      `INSERT INTO source_status
         (source_key, route_id, event_id, platform_message_id, version, status,
          audience_json, created_at, updated_at, last_operation_id)
       VALUES (?, ?, NULL, NULL, 1, ?, '{"kind":"none"}', ?, ?, ?)`,
    );
    const updateSource = db.prepare(
      `UPDATE source_status
          SET status = ?, version = version + 1,
              route_id = COALESCE(route_id, ?), updated_at = ?,
              last_operation_id = ?
        WHERE source_key = ?`,
    );
    const insertEvent = db.prepare(
      `INSERT INTO source_events (source_key, kind, version, operation_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    for (const key of affectedSourceKeys) {
      const existing = known.get(key) ?? null;
      let version;
      if (existing) {
        version = existing.version + 1;
        const routeHint = record.routeIds.length === 1 ? record.routeIds[0] : null;
        updateSource.run(status, routeHint, now, record.operationId, key);
      } else {
        version = 1;
        const routeId = record.routeIds.length === 1 ? record.routeIds[0] : null;
        insertSource.run(key, routeId, status, now, now, record.operationId);
      }
      insertEvent.run(key, status, version, record.operationId, now);
    }

    this.#bumpWatermark(db, "last_journal_seq", record.seq, now);
    this.#bumpWatermark(db, "last_revocation_seq", seq, now);

    return { seq, affectedArtifactIds, affectedRouteIds };
  }

  #bumpWatermark(db, key, value, now) {
    const row = db
      .prepare("SELECT value FROM source_governance WHERE key = ?")
      .get(key);
    if (!row) {
      db.prepare(
        "INSERT INTO source_governance (key, value, updated_at) VALUES (?, ?, ?)",
      ).run(key, String(value), now);
      return;
    }
    const previous = Number(row.value);
    if (!Number.isFinite(previous) || previous < value) {
      db.prepare(
        "UPDATE source_governance SET value = ?, updated_at = ? WHERE key = ?",
      ).run(String(value), now, key);
    }
  }

  #selectSource(db, key) {
    return (
      db
        .prepare(
          `SELECT source_key, route_id, event_id, version, status, audience_json
             FROM source_status
            WHERE source_key = ?`,
        )
        .get(key) ?? null
    );
  }

  #selectSourceRows(db, keys) {
    if (keys.length === 0) return [];
    const rows = [];
    for (let start = 0; start < keys.length; start += IN_CHUNK_SIZE) {
      const chunk = keys.slice(start, start + IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      rows.push(
        ...db
          .prepare(
            `SELECT source_key, route_id, version, status
               FROM source_status
              WHERE source_key IN (${placeholders})`,
          )
          .all(...chunk),
      );
    }
    return rows;
  }

  #selectSourcesByRoutes(db, routeIds) {
    if (routeIds.length === 0) return [];
    const rows = [];
    for (let start = 0; start < routeIds.length; start += IN_CHUNK_SIZE) {
      const chunk = routeIds.slice(start, start + IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      rows.push(
        ...db
          .prepare(
            `SELECT source_key, route_id, version, status
               FROM source_status
              WHERE route_id IN (${placeholders})`,
          )
          .all(...chunk),
      );
    }
    return rows;
  }

  #selectArtifactIds(db, sourceKeys) {
    if (sourceKeys.length === 0) return [];
    const artifactIds = [];
    for (let start = 0; start < sourceKeys.length; start += IN_CHUNK_SIZE) {
      const chunk = sourceKeys.slice(start, start + IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT DISTINCT artifact_id
             FROM derived_sources
            WHERE source_key IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) uniquePush(artifactIds, row.artifact_id);
    }
    artifactIds.sort();
    return artifactIds;
  }

  #selectRevocationByOperation(db, operationId) {
    return (
      db
        .prepare("SELECT * FROM revocations WHERE operation_id = ?")
        .get(operationId) ?? null
    );
  }

  #matchesRevocation(row, { kind, sourceKeys, routeIds, metadata }) {
    if (row.kind !== kind) return false;
    const storedSources = [...new Set(parseJsonArray(row.source_keys_json))].sort();
    const storedRoutes = [...new Set(parseJsonArray(row.route_ids_json))].sort();
    if (stableStringify(storedSources) !== stableStringify([...sourceKeys].sort())) {
      return false;
    }
    if (stableStringify(storedRoutes) !== stableStringify([...routeIds].sort())) {
      return false;
    }
    return (
      stableStringify(parseJsonObject(row.metadata_json)) ===
      stableStringify(metadata)
    );
  }

  #matchesJournalRecord(row, record) {
    return this.#matchesRevocation(row, {
      kind: record.kind,
      sourceKeys: record.sourceKeys,
      routeIds: record.routeIds,
      metadata: record.metadata,
    });
  }

  #revocationSummary(row) {
    return {
      operationId: row.operation_id,
      seq: row.seq,
      affectedArtifactIds: parseJsonArray(row.affected_artifact_ids_json),
      affectedRouteIds: parseJsonArray(row.affected_route_ids_json),
    };
  }

  #toSourceRef(row) {
    return {
      key: row.source_key,
      routeId: row.route_id,
      eventId: row.event_id,
      version: row.version,
      status: row.status,
      audience: parseAudienceJson(row.audience_json),
    };
  }

  #derivedStatusLocked(db, rows) {
    if (rows.length === 0) return "stale";
    for (const row of rows) {
      const source = this.#selectSource(db, row.source_key);
      if (
        !source ||
        source.status !== "active" ||
        source.version !== row.source_version
      ) {
        return "stale";
      }
    }
    return "active";
  }

  #computeMemoryState(db, memoryKey, memoryId) {
    const evidenceRow = db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM memory_evidence
          WHERE memory_key = ? AND memory_id = ?`,
      )
      .get(memoryKey, memoryId);
    const evidenceCount = Number(evidenceRow?.n ?? 0);
    const activeRow = db
      .prepare(
        `SELECT COUNT(*) AS n
           FROM memory_evidence AS me
           JOIN source_status AS ss ON ss.source_key = me.source_key
          WHERE me.memory_key = ? AND me.memory_id = ?
            AND ss.status = 'active'
            AND ss.version = me.source_version`,
      )
      .get(memoryKey, memoryId);
    const activeEvidenceCount = Number(activeRow?.n ?? 0);
    let status = "candidate";
    if (activeEvidenceCount > 0) status = "confirmed";
    else if (evidenceCount > 0) status = "retracted_pending";
    return { status, activeEvidenceCount };
  }

  /**
   * 只同步治理列，且不覆盖 deleted、不把无证据的 legacy 行改写成 candidate。
   * 正文与其余字段仍由 memory/Hub 负责。
   */
  #syncMemoryGovernance(tx, memoryKey, memoryId, state) {
    const row = tx
      .prepare("SELECT status FROM store_memories WHERE key = ? AND id = ?")
      .get(memoryKey, memoryId);
    if (!row) return;
    if (row.status === "deleted") return;
    if (state.status === "candidate") return;
    if (row.status === state.status) return;
    tx.prepare(
      `UPDATE store_memories
          SET status = ?, version = version + 1
        WHERE key = ? AND id = ?`,
    ).run(state.status, memoryKey, memoryId);
  }
}
