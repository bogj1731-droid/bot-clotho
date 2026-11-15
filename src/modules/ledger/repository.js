import { randomUUID } from "node:crypto";

import { assertEvent, assertRoute, fail, ok } from "../../core/contracts.js";
import { dedupeKey, identityKey, routeKey } from "../../core/keys.js";

const PROJECTOR = "ledger";
const DEFAULT_LIMIT = 50;
const DEFAULT_WINDOW_MS = 90 * 24 * 60 * 60 * 1000;
const PROCESS_STATES = new Set(["handled", "suppressed"]);
const YEAR_PATTERN = /^\d{4}$/;

/**
 * 年库事实与既有 locator 不一致（含跨年重复）时抛出的数据错误。
 * 公开 repair()/init() 直接抛出；register()/query()/get()/markProcessed()
 * 会转换成 LEDGER_BLOCKED 失败结果，避免在不完整索引上继续写入。
 */
export class LedgerConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = "LedgerConflictError";
    this.code = "LEDGER_CROSS_YEAR_CONFLICT";
  }
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function yearOf(utcMillis) {
  if (!Number.isSafeInteger(utcMillis) || utcMillis < 0) return null;
  const date = new Date(utcMillis);
  const year = date.getUTCFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999) return null;
  return year;
}

/**
 * 按有效事件时间归档；异常时间回退 receivedAt，原值仍保存在事件 envelope。
 */
function eventYear(event) {
  return yearOf(event.occurredAt) ?? yearOf(event.receivedAt);
}

function normalizeAccess(access) {
  if (!isRecord(access)) return null;
  const routeIds = access.routeIds;
  if (!Array.isArray(routeIds) || routeIds.length === 0) return null;
  const result = [];
  for (const routeId of routeIds) {
    if (typeof routeId !== "string" || routeId.trim() === "") return null;
    if (!result.includes(routeId)) result.push(routeId);
  }
  return result;
}

function normalizeLimit(limit) {
  if (limit === undefined || limit === null) return DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) return null;
  return limit;
}

function encodeCursor(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeCursor(text) {
  let value;
  try {
    value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1) return null;
  if (!isRecord(value.w) || !isRecord(value.l)) return null;
  const watermarks = {};
  for (const [year, seq] of Object.entries(value.w)) {
    if (!YEAR_PATTERN.test(year)) return null;
    if (!Number.isSafeInteger(seq) || seq < 0) return null;
    watermarks[year] = seq;
  }
  if (!Number.isSafeInteger(value.l.t) || value.l.t < 0) return null;
  if (typeof value.l.i !== "string" || value.l.i.trim() === "") return null;
  return {
    watermarks,
    last: { occurredAt: value.l.t, eventId: value.l.i },
  };
}

function decodeEnvelope(raw) {
  let envelope;
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new Error("年库 events.segments_json 不是有效 JSON");
  }
  if (
    !isRecord(envelope) ||
    typeof envelope.text !== "string" ||
    !Array.isArray(envelope.segments) ||
    !isRecord(envelope.metadata) ||
    typeof envelope.epoch !== "string" ||
    !Number.isSafeInteger(envelope.sequence)
  ) {
    throw new Error("年库 events.segments_json 缺少阶段1 envelope 字段");
  }
  return envelope;
}

function parseRouteId(routeId) {
  let tuple;
  try {
    tuple = JSON.parse(routeId);
  } catch {
    tuple = null;
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 5 ||
    !tuple.every((part) => typeof part === "string" && part.trim() !== "")
  ) {
    throw new Error("年库 events.route_id 不是有效 routeKey");
  }
  const route = {
    platform: tuple[0],
    namespace: tuple[1],
    botAccountId: tuple[2],
    conversationType: tuple[3],
    conversationId: tuple[4],
  };
  assertRoute(route);
  if (routeKey(route) !== routeId) {
    throw new Error("年库 events.route_id 与 routeKey 序列化不一致");
  }
  return route;
}

function parseLinkId(linkId) {
  let tuple;
  try {
    tuple = JSON.parse(linkId);
  } catch {
    tuple = null;
  }
  if (
    !Array.isArray(tuple) ||
    tuple.length !== 3 ||
    !tuple.every((part) => typeof part === "string" && part.trim() !== "")
  ) {
    throw new Error("年库 events.sender_link_id 不是有效 identityKey");
  }
  return { platform: tuple[0], namespace: tuple[1], externalId: tuple[2] };
}

/**
 * 事件账本：主库 locator 去重，年库保存唯一正文，跨年查询按显式路由访问。
 *
 * 写路径全部进入 SqliteStorage 单一写屏障；屏障内只使用同步 transaction，
 * 不再次排队等待自己。年库事实先提交，主库 locator 与投影水位随后提交；
 * 后者失败时标记需要修复，下一次读写前先由 repair 补齐。
 */
export class LedgerRepository {
  #ready = false;
  #initPromise = null;
  #needsRepair = false;

  constructor(storage) {
    if (
      !isRecord(storage) ||
      typeof storage.init !== "function" ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("storage 必须是 SqliteStorage 兼容实例");
    }
    this.storage = storage;
  }

  /**
   * 打开存储并补齐年库已有事实的 locator；返回 this。
   * 跨年重复等数据冲突会抛 LedgerConflictError，阻止在不完整索引上启动。
   */
  async init() {
    if (this.#ready) return this;
    if (this.#initPromise) return this.#initPromise;
    this.#initPromise = this.#initialize();
    try {
      return await this.#initPromise;
    } catch (error) {
      this.#initPromise = null;
      throw error;
    }
  }

  async #initialize() {
    await this.storage.init();
    await this.storage.withWriteBarrier(() => this.#repairLocked());
    this.#ready = true;
    return this;
  }

  /**
   * 扫描各年库 offset 之后的增量并补 locator/投影水位，返回补写数量。
   * 冲突直接抛错；本方法不删除或静默选择任一重复事实。
   */
  async repair() {
    await this.storage.init();
    return this.storage.withWriteBarrier(() => this.#repairLocked());
  }

  /**
   * 幂等登记：locator 命中直接返回 duplicate；否则年库 append 后写 locator。
   * @returns {Promise<{ok: true, value: {eventId: string, status: "accepted" | "duplicate"}} | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async register(event) {
    let routeId;
    let dedupe;
    let year;
    let linkId;
    try {
      assertEvent(event);
      routeId = routeKey(event.route);
      dedupe = dedupeKey(event);
      year = eventYear(event);
      linkId =
        event.senderId === null
          ? null
          : identityKey({
              platform: event.route.platform,
              namespace: event.route.namespace,
              externalId: event.senderId,
            });
    } catch (error) {
      if (error instanceof TypeError) {
        return fail("INVALID_EVENT", error.message);
      }
      throw error;
    }
    if (year === null) {
      return fail("INVALID_EVENT", "事件时间无法映射到 1-9999 年");
    }

    let envelope;
    let audience;
    try {
      envelope = JSON.stringify({
        text: event.text,
        segments: event.segments,
        originalTimestamp: event.originalTimestamp,
        metadata: event.metadata,
        epoch: event.epoch,
        sequence: event.sequence,
      });
      audience = JSON.stringify({
        routeId,
        conversationType: event.route.conversationType,
      });
    } catch (error) {
      if (error instanceof TypeError) {
        return fail("INVALID_EVENT", "事件内容无法序列化为 JSON");
      }
      throw error;
    }

    const initFailure = await this.#ensureReadyResult();
    if (initFailure) return initFailure;

    const eventId = randomUUID();
    let outcome;
    try {
      outcome = await this.storage.withWriteBarrier(() =>
        this.#registerLocked({
          event,
          eventId,
          routeId,
          dedupe,
          year,
          linkId,
          envelope,
          audience,
        }),
      );
    } catch (error) {
      if (error instanceof LedgerConflictError) {
        return fail("LEDGER_BLOCKED", error.message);
      }
      throw error;
    }
    return ok(outcome);
  }

  /**
   * 受限读取一条可见事件；access.routeIds 外的事件返回 null，不泄露存在性。
   * @returns {Promise<{ok: true, value: object | null} | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async get(eventId, access) {
    if (typeof eventId !== "string" || eventId.trim() === "") {
      return fail("INVALID_EVENT_ID", "eventId 必须是非空字符串");
    }
    const routeIds = normalizeAccess(access);
    if (!routeIds) {
      return fail("ACCESS_DENIED", "access.routeIds 必须是非空字符串数组");
    }
    const initFailure = await this.#ensureReadyResult();
    if (initFailure) return initFailure;

    try {
      return await this.storage.withWriteBarrier(() => {
        this.#repairIfNeededLocked();
        const row = this.storage.main
          .prepare(
            `SELECT event_id, year, local_seq, route_id, sender_link_id,
                    occurred_at, process_state
               FROM event_locator
              WHERE event_id = ?`,
          )
          .get(eventId);
        if (!row) return ok(null);
        if (!routeIds.includes(row.route_id)) return ok(null);
        return ok(this.#loadVisible(row));
      });
    } catch (error) {
      if (error instanceof LedgerConflictError) {
        return fail("LEDGER_BLOCKED", error.message);
      }
      throw error;
    }
  }

  /**
   * 按显式准入路由分页查询；默认最近 90 天，游标固定各年 seq 水位，
   * 新写入不会混入同一快照，跨年分页不重复。
   *
   * options.authorize 是可选的逐事件同步判定：只拿 event_locator 元数据
   * （不含正文），返回 true 表示可读正文，返回 "tombstone" 表示保留占位但不读正文，
   * 其他返回值视为不可见。过滤发生在加载正文与分页截断之前，被拒绝的事件
   * 不会因分页后过滤而泄漏正文。
   * @returns {Promise<{ok: true, value: {items: object[], nextCursor: string | null}} | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async query(access, options = {}) {
    const accessRouteIds = normalizeAccess(access);
    if (!accessRouteIds) {
      return fail("ACCESS_DENIED", "access.routeIds 必须是非空字符串数组");
    }
    if (!isRecord(options)) {
      return fail("INVALID_QUERY", "options 必须是普通对象");
    }

    const limit = normalizeLimit(options.limit);
    if (limit === null) {
      return fail("INVALID_QUERY", "limit 必须是正整数");
    }

    const routeKeyFilter = options.routeKey;
    if (
      routeKeyFilter !== undefined &&
      routeKeyFilter !== null &&
      (typeof routeKeyFilter !== "string" || routeKeyFilter.trim() === "")
    ) {
      return fail("INVALID_QUERY", "routeKey 必须是非空字符串");
    }
    const senderLinkId = options.senderLinkId;
    if (
      senderLinkId !== undefined &&
      senderLinkId !== null &&
      (typeof senderLinkId !== "string" || senderLinkId.trim() === "")
    ) {
      return fail("INVALID_QUERY", "senderLinkId 必须是非空字符串");
    }

    for (const [name, value] of [
      ["from", options.from],
      ["to", options.to],
    ]) {
      if (
        value !== undefined &&
        value !== null &&
        (!Number.isSafeInteger(value) || value < 0)
      ) {
        return fail("INVALID_QUERY", `${name} 必须是 UTC 毫秒非负安全整数`);
      }
    }
    const to = options.to ?? Date.now();
    const from = options.from ?? to - DEFAULT_WINDOW_MS;
    if (from > to) {
      return fail("INVALID_QUERY", "from 不能晚于 to");
    }

    let snapshot = null;
    if (options.cursor !== undefined && options.cursor !== null) {
      if (typeof options.cursor !== "string" || options.cursor.trim() === "") {
        return fail("INVALID_CURSOR", "cursor 必须是非空字符串");
      }
      snapshot = decodeCursor(options.cursor);
      if (!snapshot) {
        return fail("INVALID_CURSOR", "cursor 无法解析或版本不受支持");
      }
    }

    const initFailure = await this.#ensureReadyResult();
    if (initFailure) return initFailure;

    try {
      return await this.storage.withWriteBarrier(() => {
        this.#repairIfNeededLocked();

        let watermarks;
        if (snapshot) {
          watermarks = snapshot.watermarks;
        } else {
          watermarks = {};
          for (const year of this.storage.listYears()) {
            const row = this.storage
              .year(year)
              .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM events")
              .get();
            watermarks[String(year)] = Number(row.max_seq);
          }
        }

        const years = Object.keys(watermarks)
          .map(Number)
          .filter((year) => Number.isInteger(year))
          .sort((a, b) => a - b);
        if (years.length === 0) {
          return ok({ items: [], nextCursor: null });
        }

        const placeholders = accessRouteIds.map(() => "?").join(", ");
        const clauses = [
          `route_id IN (${placeholders})`,
          "occurred_at >= ?",
          "occurred_at <= ?",
        ];
        const params = [...accessRouteIds, from, to];
        if (routeKeyFilter !== undefined && routeKeyFilter !== null) {
          clauses.push("route_id = ?");
          params.push(routeKeyFilter);
        }
        if (senderLinkId !== undefined && senderLinkId !== null) {
          clauses.push("sender_link_id = ?");
          params.push(senderLinkId);
        }
        clauses.push(
          `(${years
            .map(() => "(year = ? AND local_seq <= ?)")
            .join(" OR ")})`,
        );
        for (const year of years) {
          params.push(year, watermarks[String(year)]);
        }

        const authorize =
          typeof options.authorize === "function" ? options.authorize : null;
        const tombstoneRows = new Set();
        const pageRows = [];
        let scanAfter = snapshot ? snapshot.last : null;
        let exhausted = false;

        while (pageRows.length <= limit && !exhausted) {
          const need = limit + 1 - pageRows.length;
          const batchClauses = [...clauses];
          const batchParams = [...params];
          if (scanAfter) {
            batchClauses.push(
              "(occurred_at > ? OR (occurred_at = ? AND event_id > ?))",
            );
            batchParams.push(
              scanAfter.occurredAt,
              scanAfter.occurredAt,
              scanAfter.eventId,
            );
          }
          const batch = this.storage.main
            .prepare(
              `SELECT event_id, year, local_seq, route_id, sender_link_id,
                      occurred_at, process_state
                 FROM event_locator
                WHERE ${batchClauses.join(" AND ")}
                ORDER BY occurred_at ASC, event_id ASC
                LIMIT ?`,
            )
            .all(...batchParams, need);

          if (batch.length === 0) break;
          exhausted = batch.length < need;
          for (const row of batch) {
            scanAfter = {
              occurredAt: Number(row.occurred_at),
              eventId: row.event_id,
            };
            if (pageRows.length > limit) break;
            if (authorize) {
              const verdict = authorize({
                eventId: row.event_id,
                routeId: row.route_id,
                senderLinkId: row.sender_link_id ?? null,
                occurredAt: Number(row.occurred_at),
                processState: row.process_state,
              });
              if (verdict === "tombstone") {
                tombstoneRows.add(row.event_id);
              } else if (verdict !== true) {
                continue;
              }
            }
            pageRows.push(row);
          }
        }

        const hasMore = pageRows.length > limit;
        const items = pageRows
          .slice(0, limit)
          .map((row) =>
            tombstoneRows.has(row.event_id)
              ? this.#loadVisible(row, { includeBody: false })
              : this.#loadVisible(row),
          );
        let nextCursor = null;
        if (hasMore) {
          const lastRow = pageRows[limit - 1];
          nextCursor = encodeCursor({
            v: 1,
            w: watermarks,
            l: {
              t: Number(lastRow.occurred_at),
              i: lastRow.event_id,
            },
          });
        }
        return ok({ items, nextCursor });
      });
    } catch (error) {
      if (error instanceof LedgerConflictError) {
        return fail("LEDGER_BLOCKED", error.message);
      }
      throw error;
    }
  }

  /**
   * 更新处理状态；只接受 handled/suppressed。
   * @returns {Promise<{ok: true, value: {eventId: string, state: string}} | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async markProcessed(eventId, state) {
    if (typeof eventId !== "string" || eventId.trim() === "") {
      return fail("INVALID_EVENT_ID", "eventId 必须是非空字符串");
    }
    if (!PROCESS_STATES.has(state)) {
      return fail("INVALID_STATE", "state 必须是 handled 或 suppressed");
    }
    const initFailure = await this.#ensureReadyResult();
    if (initFailure) return initFailure;

    try {
      return await this.storage.withWriteBarrier(() => {
        this.#repairIfNeededLocked();
        const row = this.storage.main
          .prepare("SELECT 1 AS present FROM event_locator WHERE event_id = ?")
          .get(eventId);
        if (!row) {
          return fail("EVENT_NOT_FOUND", "eventId 不存在于 locator");
        }
        this.storage.transaction((db) => {
          db.prepare(
            "UPDATE event_locator SET process_state = ? WHERE event_id = ?",
          ).run(state, eventId);
        });
        return ok({ eventId, state });
      });
    } catch (error) {
      if (error instanceof LedgerConflictError) {
        return fail("LEDGER_BLOCKED", error.message);
      }
      throw error;
    }
  }

  async #ensureReadyResult() {
    try {
      await this.init();
      return null;
    } catch (error) {
      if (error instanceof LedgerConflictError) {
        return fail("LEDGER_BLOCKED", error.message);
      }
      throw error;
    }
  }

  #registerLocked(payload) {
    this.#repairIfNeededLocked();

    const existing = this.storage.main
      .prepare("SELECT event_id FROM event_locator WHERE dedupe_key = ?")
      .get(payload.dedupe);
    if (existing) {
      return { eventId: existing.event_id, status: "duplicate" };
    }

    const yearDb = this.storage.year(payload.year);
    let seq;
    try {
      seq = this.storage.transaction((db) => {
        const info = db
          .prepare(
            `INSERT INTO events (
               id, dedupe_key, route_id, sender_link_id, kind, direction,
               platform_message_id, occurred_at, received_at, segments_json,
               reply_to_key, audience_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            payload.eventId,
            payload.dedupe,
            payload.routeId,
            payload.linkId,
            payload.event.kind,
            payload.event.direction,
            payload.event.platformEventId,
            payload.event.occurredAt,
            payload.event.receivedAt,
            payload.envelope,
            payload.event.replyToKey,
            payload.audience,
          );
        return Number(info.lastInsertRowid);
      }, yearDb);
    } catch (error) {
      // 年库可能已被上一次中断的登记写入；下一次进入前先 repair 再判断重复。
      this.#needsRepair = true;
      throw error;
    }

    try {
      this.storage.transaction((db) => {
        this.#ensureRoute(db, payload.routeId, payload.event.route);
        this.#ensureLink(
          db,
          payload.linkId,
          payload.event.route,
          payload.event.senderId,
        );
        db.prepare(
          `INSERT INTO event_locator (
             event_id, dedupe_key, year, local_seq, route_id, sender_link_id,
             occurred_at, process_state
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
        ).run(
          payload.eventId,
          payload.dedupe,
          payload.year,
          seq,
          payload.routeId,
          payload.linkId,
          payload.event.occurredAt,
        );
        this.#setOffset(db, payload.year, seq);
      });
    } catch (error) {
      // 年库正文已提交、locator 未提交：停止继续收下一条，下一次先补。
      this.#needsRepair = true;
      throw error;
    }

    return { eventId: payload.eventId, status: "accepted" };
  }

  #repairIfNeededLocked() {
    if (this.#needsRepair) this.#repairLocked();
  }

  #repairLocked() {
    const storage = this.storage;
    const years = storage.listYears();
    if (years.length === 0) {
      this.#needsRepair = false;
      return 0;
    }

    let repaired = 0;
    try {
      storage.transaction((db) => {
        for (const year of years) {
          const yearDb = storage.year(year);
          const offsetRow = db
            .prepare(
              `SELECT last_seq FROM projection_offsets
                WHERE projector = ? AND year = ?`,
            )
            .get(PROJECTOR, year);
          const offset = offsetRow ? Number(offsetRow.last_seq) : 0;
          const rows = yearDb
            .prepare(
              `SELECT seq, id, dedupe_key, route_id, sender_link_id, occurred_at
                 FROM events
                WHERE seq > ?
                ORDER BY seq ASC`,
            )
            .all(offset);
          if (rows.length === 0) continue;

          for (const row of rows) {
            const seq = Number(row.seq);
            const existing = db
              .prepare(
                `SELECT event_id, year, local_seq
                   FROM event_locator
                  WHERE dedupe_key = ?`,
              )
              .get(row.dedupe_key);
            if (existing) {
              if (
                existing.event_id !== row.id ||
                Number(existing.year) !== year ||
                Number(existing.local_seq) !== seq
              ) {
                throw new LedgerConflictError(
                  "年库事实与既有 locator 不一致：检测到跨年/重复事实，已停止修复",
                );
              }
              continue;
            }
            this.#ensureRouteFromId(db, row.route_id);
            this.#ensureLinkFromId(db, row.sender_link_id);
            db.prepare(
              `INSERT INTO event_locator (
                 event_id, dedupe_key, year, local_seq, route_id, sender_link_id,
                 occurred_at, process_state
               ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')`,
            ).run(
              row.id,
              row.dedupe_key,
              year,
              seq,
              row.route_id,
              row.sender_link_id,
              Number(row.occurred_at),
            );
            repaired += 1;
          }
          this.#setOffset(db, year, Number(rows[rows.length - 1].seq));
        }
      });
    } catch (error) {
      this.#needsRepair = true;
      throw error;
    }

    this.#needsRepair = false;
    return repaired;
  }

  #setOffset(db, year, seq) {
    const existing = db
      .prepare(
        `SELECT last_seq FROM projection_offsets
          WHERE projector = ? AND year = ?`,
      )
      .get(PROJECTOR, year);
    if (!existing) {
      db.prepare(
        `INSERT INTO projection_offsets (projector, year, last_seq, version)
         VALUES (?, ?, ?, 1)`,
      ).run(PROJECTOR, year, seq);
      return;
    }
    if (seq > Number(existing.last_seq)) {
      db.prepare(
        `UPDATE projection_offsets
            SET last_seq = ?, version = version + 1
          WHERE projector = ? AND year = ?`,
      ).run(seq, PROJECTOR, year);
    }
  }

  #ensureRoute(db, routeId, route) {
    const existing = db
      .prepare("SELECT 1 AS present FROM routes WHERE id = ?")
      .get(routeId);
    if (existing) return;
    db.prepare(
      `INSERT INTO routes (
         id, platform, namespace, bot_account_id, kind, external_id, enabled
       ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    ).run(
      routeId,
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );
  }

  #ensureLink(db, linkId, route, senderId) {
    if (linkId === null) return;
    const existing = db
      .prepare("SELECT 1 AS present FROM platform_links WHERE id = ?")
      .get(linkId);
    if (existing) return;
    db.prepare(
      `INSERT INTO identities (id, created_at, status, version)
       VALUES (?, ?, 'active', 1)
       ON CONFLICT DO NOTHING`,
    ).run(linkId, Date.now());
    db.prepare(
      `INSERT INTO platform_links (
         id, platform, namespace, external_id, identity_id, version, status
       ) VALUES (?, ?, ?, ?, ?, 1, 'active')
       ON CONFLICT DO NOTHING`,
    ).run(
      linkId,
      route.platform,
      route.namespace,
      senderId,
      linkId,
    );
  }

  #ensureRouteFromId(db, routeId) {
    const existing = db
      .prepare("SELECT 1 AS present FROM routes WHERE id = ?")
      .get(routeId);
    if (existing) return;
    const route = parseRouteId(routeId);
    this.#ensureRoute(db, routeId, route);
  }

  #ensureLinkFromId(db, linkId) {
    if (linkId === null || linkId === undefined) return;
    const existing = db
      .prepare("SELECT 1 AS present FROM platform_links WHERE id = ?")
      .get(linkId);
    if (existing) return;
    const ref = parseLinkId(linkId);
    db.prepare(
      `INSERT INTO identities (id, created_at, status, version)
       VALUES (?, ?, 'active', 1)
       ON CONFLICT DO NOTHING`,
    ).run(linkId, Date.now());
    db.prepare(
      `INSERT INTO platform_links (
         id, platform, namespace, external_id, identity_id, version, status
       ) VALUES (?, ?, ?, ?, ?, 1, 'active')
       ON CONFLICT DO NOTHING`,
    ).run(
      linkId,
      ref.platform,
      ref.namespace,
      ref.externalId,
      linkId,
    );
  }

  #loadVisible(row, { includeBody = true } = {}) {
    const routeRow = this.storage.main
      .prepare(
        `SELECT platform, namespace, bot_account_id, kind, external_id
           FROM routes
          WHERE id = ?`,
      )
      .get(row.route_id);
    if (!routeRow) {
      throw new Error("event_locator 引用了不存在的 route");
    }

    const yearDb = this.storage.year(Number(row.year));
    const eventRow = yearDb
      .prepare(
        `SELECT id, route_id, sender_link_id, kind, direction,
                platform_message_id, occurred_at, received_at,
                ${includeBody ? "segments_json," : "NULL AS segments_json,"}
                reply_to_key, audience_json
           FROM events
          WHERE id = ?`,
      )
      .get(row.event_id);
    if (!eventRow) {
      throw new Error("event_locator 引用了不存在的年库事件");
    }

    const envelope = includeBody
      ? decodeEnvelope(String(eventRow.segments_json))
      : null;
    return {
      eventId: row.event_id,
      routeId: row.route_id,
      senderLinkId: row.sender_link_id ?? null,
      route: {
        platform: routeRow.platform,
        namespace: routeRow.namespace,
        botAccountId: routeRow.bot_account_id,
        conversationType: routeRow.kind,
        conversationId: routeRow.external_id,
      },
      platformEventId: eventRow.platform_message_id ?? null,
      kind: eventRow.kind,
      direction: eventRow.direction,
      senderId: this.#senderIdFromLink(row.sender_link_id ?? null),
      text: envelope ? envelope.text : null,
      segments: envelope ? envelope.segments : [],
      occurredAt: Number(eventRow.occurred_at),
      receivedAt: Number(eventRow.received_at),
      originalTimestamp: envelope ? envelope.originalTimestamp ?? null : null,
      replyToKey: eventRow.reply_to_key ?? null,
      epoch: envelope ? envelope.epoch : null,
      sequence: envelope ? envelope.sequence : null,
      metadata: envelope ? envelope.metadata : {},
      processState: row.process_state,
    };
  }

  #senderIdFromLink(linkId) {
    if (linkId === null) return null;
    try {
      const tuple = JSON.parse(linkId);
      if (
        Array.isArray(tuple) &&
        tuple.length === 3 &&
        typeof tuple[2] === "string"
      ) {
        return tuple[2];
      }
    } catch {
      // 非 JSON 的历史链接 ID 回退到主库查询。
    }
    const row = this.storage.main
      .prepare("SELECT external_id FROM platform_links WHERE id = ?")
      .get(linkId);
    return row ? row.external_id : null;
  }
}
