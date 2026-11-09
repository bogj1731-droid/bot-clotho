/**
 * ActivityService：按 route 记录最近活动、夜间联系批次、接管与未解决关心。
 *
 * 只保存去重摘要、来源引用和时间，不复制聊天正文，也不写入长期疾病画像。
 * 本服务不发送消息；nightContact 只返回是否允许，实际发送由后续接线负责。
 */

import { createHash } from "node:crypto";

import { fail, ok } from "../core/contracts.js";

const DEFAULT_OPTIONS = Object.freeze({
  minCloseness: 70,
  effectiveMessages: 3,
  windowMs: 600_000,
  probability: 0.6,
  retryMs: 1_800_000,
});
const MAX_SOURCE_KEYS = 500;
const MAX_TEXT_CHARS = 100_000;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isUtcMillis(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function digestJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function normalizeText(text) {
  return text.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function digestText(text) {
  return createHash("sha256").update(normalizeText(text)).digest("hex");
}

function isEmojiOnly(text) {
  const compact = text
    .replace(/\[CQ:[^\]]+\]/gu, "")
    .replace(/[\s\uFE0F\u200D]/gu, "");
  if (compact.length === 0) return true;
  return /^(?:\p{Extended_Pictographic}|[\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}\u20E3])+$/u.test(compact);
}

function validateRouteId(routeId) {
  if (!isNonEmptyString(routeId)) return fail("INVALID_ROUTE", "routeId must be a non-empty string");
  return null;
}

function validateEvent({ eventId, sourceKey, text }) {
  if (!isNonEmptyString(eventId)) return fail("INVALID_EVENT", "eventId must be a non-empty string");
  if (!isNonEmptyString(sourceKey)) return fail("INVALID_EVENT", "sourceKey must be a non-empty string");
  if (typeof text !== "string" || text.length > MAX_TEXT_CHARS) {
    return fail("INVALID_EVENT", `text must be a string of at most ${MAX_TEXT_CHARS} chars`);
  }
  return null;
}

function readOptions(raw) {
  if (raw === undefined || raw === null) raw = {};
  if (!isRecord(raw)) return { error: fail("INVALID_OPTIONS", "options must be an object") };
  const options = {
    minCloseness: raw.minCloseness ?? DEFAULT_OPTIONS.minCloseness,
    effectiveMessages: raw.effectiveMessages ?? DEFAULT_OPTIONS.effectiveMessages,
    windowMs: raw.windowMs ?? DEFAULT_OPTIONS.windowMs,
    probability: raw.probability ?? DEFAULT_OPTIONS.probability,
    retryMs: raw.retryMs ?? DEFAULT_OPTIONS.retryMs,
  };
  if (!Number.isSafeInteger(options.minCloseness) || options.minCloseness < 0 || options.minCloseness > 100) {
    return { error: fail("INVALID_OPTIONS", "minCloseness must be an integer between 0 and 100") };
  }
  if (
    !Number.isSafeInteger(options.effectiveMessages) ||
    options.effectiveMessages < 1 ||
    options.effectiveMessages > 1000
  ) {
    return { error: fail("INVALID_OPTIONS", "effectiveMessages must be an integer between 1 and 1000") };
  }
  if (!Number.isSafeInteger(options.windowMs) || options.windowMs <= 0 || options.windowMs > 86_400_000) {
    return { error: fail("INVALID_OPTIONS", "windowMs must be a positive integer up to one day") };
  }
  if (
    typeof options.probability !== "number" ||
    !Number.isFinite(options.probability) ||
    options.probability < 0 ||
    options.probability > 1
  ) {
    return { error: fail("INVALID_OPTIONS", "probability must be a number between 0 and 1") };
  }
  if (!Number.isSafeInteger(options.retryMs) || options.retryMs < 0 || options.retryMs > 86_400_000) {
    return { error: fail("INVALID_OPTIONS", "retryMs must be an integer between 0 and one day") };
  }
  return { options };
}

function parseSources(row) {
  try {
    const value = JSON.parse(row.care_sources_json);
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
  } catch {
    return [];
  }
}

export class ActivityService {
  #storage;
  #now;
  #random;

  constructor(storage, { now = Date.now, random = Math.random } = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function" || typeof storage.transaction !== "function") {
      throw new TypeError("storage must provide withWriteBarrier and transaction");
    }
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (typeof random !== "function") throw new TypeError("random must be a function");
    this.#storage = storage;
    this.#now = now;
    this.#random = random;
  }

  #nowMillis() {
    const value = this.#now();
    if (!isUtcMillis(value)) throw new RangeError("now must return UTC milliseconds");
    return value;
  }

  #ensureState(db, routeId, now) {
    let row = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
    if (!row) {
      db.prepare(
        `INSERT INTO conversation_state
           (route_id, version, mode, care_state, care_sources_json, created_at, updated_at)
         VALUES (?, 1, 'normal', 'none', '[]', ?, ?)`,
      ).run(routeId, now, now);
      row = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
    }
    return row;
  }

  #careView(row) {
    if (!row || !row.care_state || row.care_state === "none") return null;
    return {
      state: row.care_state,
      sources: parseSources(row),
      setAt: row.care_set_at,
      claimedAt: row.care_claimed_at,
      resolvedReason: row.care_resolved_reason,
    };
  }

  #stateView(row, now) {
    const takeoverActive = row.takeover_until !== null && row.takeover_until > now;
    const supportActive =
      row.support_state !== null && (row.support_expires_at === null || row.support_expires_at > now);
    let mode = row.mode;
    if (takeoverActive) mode = "takeover";
    else if (supportActive) mode = "support";
    else if (mode === "takeover" || mode === "support") mode = "normal";
    return {
      routeId: row.route_id,
      version: row.version,
      mode,
      lastUserAt: row.last_user_at,
      lastBotAt: row.last_bot_at,
      takeoverUntil: row.takeover_until,
      supportState: row.support_state,
      supportExpiresAt: row.support_expires_at,
      care: this.#careView(row),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #batchView(row) {
    if (!row) return null;
    return {
      id: row.id,
      routeId: row.route_id,
      windowStart: row.window_start,
      windowMs: row.window_ms,
      lastEventAt: row.last_event_at,
      effectiveCount: row.effective_count,
      drawResult: row.draw_result,
      drawAt: row.draw_at,
      retryAfter: row.retry_after,
      careState: row.care_state,
      closedAt: row.closed_at,
      version: row.version,
      createdAt: row.created_at,
      open: row.closed_at === null,
    };
  }

  #latestBatch(db, routeId) {
    return db.prepare("SELECT * FROM night_batches WHERE route_id = ? ORDER BY id DESC LIMIT 1").get(routeId) ?? null;
  }

  #batchById(db, id) {
    return db.prepare("SELECT * FROM night_batches WHERE id = ?").get(id) ?? null;
  }

  #closeBatch(db, id, now) {
    db.prepare(
      "UPDATE night_batches SET closed_at = ?, version = version + 1 WHERE id = ? AND closed_at IS NULL",
    ).run(now, id);
  }

  #mirrorCareOnLatestBatch(db, routeId, careState) {
    const latest = this.#latestBatch(db, routeId);
    if (latest) {
      db.prepare("UPDATE night_batches SET care_state = ? WHERE id = ?").run(careState, latest.id);
    }
  }

  async get(routeId) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = this.#ensureState(db, routeId, now);
        return ok(this.#stateView(row, now));
      }),
    );
  }

  async noteUser({ routeId, eventId, sourceKey, text, effective = true } = {}) {
    const invalid = validateRouteId(routeId) ?? validateEvent({ eventId, sourceKey, text });
    if (invalid) return invalid;
    if (typeof effective !== "boolean") return fail("INVALID_EVENT", "effective must be a boolean");
    const textDigest = digestText(text);
    const isEffective = effective && !isEmojiOnly(text);
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const state = this.#ensureState(db, routeId, now);
        const existing = db
          .prepare("SELECT event_id FROM activity_events WHERE route_id = ? AND event_id = ?")
          .get(routeId, eventId);
        if (existing) return ok(this.#stateView(state, now));

        db.prepare(
          `INSERT INTO activity_events
             (route_id, event_id, source_key, seen_at, text_digest, effective, counted_batch_id)
           VALUES (?, ?, ?, ?, ?, ?, NULL)`,
        ).run(routeId, eventId, sourceKey, now, textDigest, isEffective ? 1 : 0);
        db.prepare(
          `UPDATE conversation_state
              SET last_user_at = ?, version = version + 1, updated_at = ?
            WHERE route_id = ?`,
        ).run(now, now, routeId);
        return ok(this.#stateView(db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId), now));
      }),
    );
  }

  async noteBot({ routeId, unitId } = {}) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    if (!isNonEmptyString(unitId)) return fail("INVALID_BOT_UNIT", "unitId must be a non-empty string");
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const state = this.#ensureState(db, routeId, now);
        const result = db
          .prepare("INSERT OR IGNORE INTO activity_bot_units (route_id, unit_id, noted_at) VALUES (?, ?, ?)")
          .run(routeId, unitId, now);
        if (result.changes === 0) return ok(this.#stateView(state, now));
        db.prepare(
          `UPDATE conversation_state
              SET last_bot_at = ?, version = version + 1, updated_at = ?
            WHERE route_id = ?`,
        ).run(now, now, routeId);
        return ok(this.#stateView(db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId), now));
      }),
    );
  }

  async setTakeover(routeId, { until = null, operationId } = {}) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    if (until !== null && !isUtcMillis(until)) {
      return fail("INVALID_TAKEOVER", "until must be null or UTC milliseconds");
    }
    if (!isNonEmptyString(operationId)) return fail("INVALID_OPERATION", "operationId must be a non-empty string");
    const digest = digestJson({ kind: "takeover", routeId, until });
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const operation = db
          .prepare("SELECT * FROM activity_operations WHERE operation_id = ?")
          .get(operationId);
        if (operation) {
          if (operation.request_digest !== digest) {
            return fail("OP_CONFLICT", "operationId was used for a different takeover request");
          }
          return ok(JSON.parse(operation.result_json));
        }
        let state = this.#ensureState(db, routeId, now);
        if (until !== null && until <= now) {
          return fail("INVALID_TAKEOVER", "until must be in the future");
        }
        const supportActive =
          state.support_state !== null &&
          (state.support_expires_at === null || state.support_expires_at > now);
        const mode = until !== null ? "takeover" : supportActive ? "support" : "normal";
        const changed = state.takeover_until !== until || state.mode !== mode;
        if (changed) {
          db.prepare(
            `UPDATE conversation_state
                SET takeover_until = ?, mode = ?, version = version + 1, updated_at = ?
              WHERE route_id = ?`,
          ).run(until, mode, now, routeId);
          state = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
        }
        const view = this.#stateView(state, now);
        db.prepare(
          `INSERT INTO activity_operations
             (operation_id, kind, request_digest, result_json, created_at)
           VALUES (?, 'takeover', ?, ?, ?)`,
        ).run(operationId, digest, JSON.stringify(view), now);
        return ok(view);
      }),
    );
  }

  async setSupport(routeId, { state: supportState, expiresAt = null } = {}) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    if (supportState !== null && !isNonEmptyString(supportState)) {
      return fail("INVALID_SUPPORT", "state must be null or a non-empty string");
    }
    if (expiresAt !== null && !isUtcMillis(expiresAt)) {
      return fail("INVALID_SUPPORT", "expiresAt must be null or UTC milliseconds");
    }
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        let state = this.#ensureState(db, routeId, now);
        if (expiresAt !== null && expiresAt <= now) {
          return fail("INVALID_SUPPORT", "expiresAt must be in the future");
        }
        const takeoverActive = state.takeover_until !== null && state.takeover_until > now;
        const mode = takeoverActive ? "takeover" : supportState !== null ? "support" : "normal";
        const nextExpiresAt = supportState === null ? null : expiresAt;
        const changed =
          state.support_state !== supportState ||
          state.support_expires_at !== nextExpiresAt ||
          state.mode !== mode;
        if (changed) {
          db.prepare(
            `UPDATE conversation_state
                SET support_state = ?, support_expires_at = ?, mode = ?, version = version + 1, updated_at = ?
              WHERE route_id = ?`,
          ).run(supportState, nextExpiresAt, mode, now, routeId);
          state = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
        }
        return ok(this.#stateView(state, now));
      }),
    );
  }

  async nightContact({ routeId, eventId, sourceKey, text, closeness, sleeping, options } = {}) {
    const invalid = validateRouteId(routeId) ?? validateEvent({ eventId, sourceKey, text });
    if (invalid) return invalid;
    if (!Number.isSafeInteger(closeness) || closeness < 0 || closeness > 100) {
      return fail("INVALID_CLOSENESS", "closeness must be an integer between 0 and 100");
    }
    if (typeof sleeping !== "boolean") return fail("INVALID_SLEEPING", "sleeping must be a boolean");
    const optionResult = readOptions(options);
    if (optionResult.error) return optionResult.error;
    const { options: settings } = optionResult;
    const textDigest = digestText(text);
    const computedEffective = !isEmojiOnly(text);
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        let state = this.#ensureState(db, routeId, now);
        let event = db
          .prepare("SELECT * FROM activity_events WHERE route_id = ? AND event_id = ?")
          .get(routeId, eventId);
        if (!event) {
          db.prepare(
            `INSERT INTO activity_events
               (route_id, event_id, source_key, seen_at, text_digest, effective, counted_batch_id)
             VALUES (?, ?, ?, ?, ?, ?, NULL)`,
          ).run(routeId, eventId, sourceKey, now, textDigest, computedEffective ? 1 : 0);
          db.prepare(
            `UPDATE conversation_state
                SET last_user_at = ?, version = version + 1, updated_at = ?
              WHERE route_id = ?`,
          ).run(now, now, routeId);
          state = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
          event = db
            .prepare("SELECT * FROM activity_events WHERE route_id = ? AND event_id = ?")
            .get(routeId, eventId);
        }

        if (event.counted_batch_id !== null) {
          return ok({
            allowed: false,
            reason: "duplicate_event",
            batch: this.#batchView(this.#batchById(db, event.counted_batch_id)),
          });
        }
        const eventEffective = event.effective === 1;
        if (!eventEffective) {
          return ok({
            allowed: false,
            reason: "ineffective_text",
            batch: this.#batchView(this.#latestBatch(db, routeId)),
          });
        }
        let latest = this.#latestBatch(db, routeId);
        if (!sleeping) {
          return ok({ allowed: false, reason: "not_sleeping", batch: this.#batchView(latest) });
        }

        let active = null;
        if (latest && latest.closed_at === null) {
          if (now >= latest.window_start + latest.window_ms || latest.draw_result !== null) {
            this.#closeBatch(db, latest.id, now);
            latest = this.#batchById(db, latest.id);
          } else {
            active = latest;
          }
        }

        if (!active) {
          if (latest && latest.draw_result === "fail" && latest.retry_after !== null) {
            if (now < latest.retry_after) {
              db.prepare(
                "UPDATE activity_events SET counted_batch_id = ? WHERE route_id = ? AND event_id = ?",
              ).run(latest.id, routeId, eventId);
              return ok({ allowed: false, reason: "retry_cooldown", batch: this.#batchView(latest) });
            }
            if (event.seen_at < latest.retry_after) {
              db.prepare(
                "UPDATE activity_events SET counted_batch_id = ? WHERE route_id = ? AND event_id = ?",
              ).run(latest.id, routeId, eventId);
              return ok({
                allowed: false,
                reason: "retry_requires_new_contact",
                batch: this.#batchView(latest),
              });
            }
          }
          db.prepare(
            `INSERT INTO night_batches
               (route_id, window_start, window_ms, last_event_at, effective_count,
                draw_result, draw_at, retry_after, care_state, closed_at, version, created_at)
             VALUES (?, ?, ?, ?, 0, NULL, NULL, NULL, ?, NULL, 1, ?)`,
          ).run(routeId, event.seen_at, settings.windowMs, event.seen_at, state.care_state, now);
          active = this.#latestBatch(db, routeId);
        }

        const duplicateText = db
          .prepare(
            `SELECT 1 AS present FROM activity_events
              WHERE route_id = ? AND counted_batch_id = ? AND text_digest = ? AND event_id != ?
              LIMIT 1`,
          )
          .get(routeId, active.id, event.text_digest, eventId);
        const counted = eventEffective && !duplicateText;
        const nextCount = active.effective_count + (counted ? 1 : 0);
        db.prepare(
          `UPDATE activity_events SET counted_batch_id = ? WHERE route_id = ? AND event_id = ?`,
        ).run(active.id, routeId, eventId);
        db.prepare(
          `UPDATE night_batches
              SET last_event_at = ?, effective_count = ?, version = version + 1
            WHERE id = ?`,
        ).run(Math.max(active.last_event_at, event.seen_at), nextCount, active.id);

        if (
          nextCount >= settings.effectiveMessages &&
          closeness >= settings.minCloseness &&
          active.draw_result === null
        ) {
          const roll = this.#random();
          if (typeof roll !== "number" || !Number.isFinite(roll) || roll < 0 || roll >= 1) {
            throw new RangeError("random must return a number in [0, 1)");
          }
          const passed = roll < settings.probability;
          const retryAfter = passed ? null : now + settings.retryMs;
          db.prepare(
            `UPDATE night_batches
                SET draw_result = ?, draw_at = ?, retry_after = ?, closed_at = ?, version = version + 1
              WHERE id = ?`,
          ).run(passed ? "pass" : "fail", now, retryAfter, now, active.id);
          return ok({
            allowed: passed,
            reason: passed ? "sampled_pass" : "sampled_fail",
            batch: this.#batchView(this.#batchById(db, active.id)),
          });
        }

        let reason = "below_threshold";
        if (closeness < settings.minCloseness) reason = "closeness_below_threshold";
        else if (duplicateText) reason = "duplicate_text";
        return ok({ allowed: false, reason, batch: this.#batchView(this.#batchById(db, active.id)) });
      }),
    );
  }

  async setCare({ routeId, sourceKeys, operationId } = {}) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    if (!Array.isArray(sourceKeys) || sourceKeys.length === 0 || sourceKeys.length > MAX_SOURCE_KEYS) {
      return fail("INVALID_CARE", `sourceKeys must be a non-empty array of at most ${MAX_SOURCE_KEYS} strings`);
    }
    if (sourceKeys.some((key) => !isNonEmptyString(key))) {
      return fail("INVALID_CARE", "sourceKeys must contain only non-empty strings");
    }
    if (!isNonEmptyString(operationId)) return fail("INVALID_OPERATION", "operationId must be a non-empty string");
    const normalizedSources = [...new Set(sourceKeys)];
    const digest = digestJson({ kind: "care", routeId, sourceKeys: normalizedSources });
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const operation = db
          .prepare("SELECT * FROM activity_operations WHERE operation_id = ?")
          .get(operationId);
        if (operation) {
          if (operation.request_digest !== digest) {
            return fail("OP_CONFLICT", "operationId was used for a different care request");
          }
          return ok(JSON.parse(operation.result_json));
        }

        let state = this.#ensureState(db, routeId, now);
        let sources = normalizedSources;
        let careState = "unresolved";
        if (state.care_state === "unresolved") {
          sources = [...new Set([...parseSources(state), ...normalizedSources])];
        }
        db.prepare(
          `UPDATE conversation_state
              SET care_state = ?, care_sources_json = ?, care_set_at = ?,
                  care_claimed_at = NULL, care_resolved_reason = NULL,
                  version = version + 1, updated_at = ?
            WHERE route_id = ?`,
        ).run(careState, JSON.stringify(sources), state.care_state === "unresolved" ? state.care_set_at : now, now, routeId);
        state = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
        this.#mirrorCareOnLatestBatch(db, routeId, careState);
        const result = { care: this.#careView(state), state: this.#stateView(state, now) };
        db.prepare(
          `INSERT INTO activity_operations
             (operation_id, kind, request_digest, result_json, created_at)
           VALUES (?, 'care', ?, ?, ?)`,
        ).run(operationId, digest, JSON.stringify(result), now);
        return ok(result);
      }),
    );
  }

  async resolveCare(routeId, { reason } = {}) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    if (!isNonEmptyString(reason)) return fail("INVALID_REASON", "reason must be a non-empty string");
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        let state = this.#ensureState(db, routeId, now);
        const care = this.#careView(state);
        if (!care) {
          return ok({ resolved: false, reason: "no_care", care: null, state: this.#stateView(state, now) });
        }
        if (care.state === "resolved") {
          return ok({ resolved: true, reason: "already_resolved", care, state: this.#stateView(state, now) });
        }
        if (care.state === "invalidated") {
          return ok({ resolved: false, reason: "invalidated", care, state: this.#stateView(state, now) });
        }
        db.prepare(
          `UPDATE conversation_state
              SET care_state = 'resolved', care_resolved_reason = ?, version = version + 1, updated_at = ?
            WHERE route_id = ?`,
        ).run(reason, now, routeId);
        state = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
        this.#mirrorCareOnLatestBatch(db, routeId, "resolved");
        return ok({ resolved: true, reason: "resolved", care: this.#careView(state), state: this.#stateView(state, now) });
      }),
    );
  }

  async claimCare(routeId, { validSourceKeys = [], contactAllowed = true } = {}) {
    const invalid = validateRouteId(routeId);
    if (invalid) return invalid;
    if (!Array.isArray(validSourceKeys) || validSourceKeys.length > MAX_SOURCE_KEYS) {
      return fail("INVALID_SOURCE_KEYS", `validSourceKeys must be an array of at most ${MAX_SOURCE_KEYS} strings`);
    }
    if (validSourceKeys.some((key) => !isNonEmptyString(key))) {
      return fail("INVALID_SOURCE_KEYS", "validSourceKeys must contain only non-empty strings");
    }
    if (typeof contactAllowed !== "boolean") {
      return fail("INVALID_CLAIM", "contactAllowed must be a boolean");
    }
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        let state = this.#ensureState(db, routeId, now);
        const care = this.#careView(state);
        if (!care) {
          return ok({ claimed: false, reason: "no_care", care: null, state: this.#stateView(state, now) });
        }
        if (care.state === "claimed") {
          return ok({ claimed: false, reason: "already_claimed", care, state: this.#stateView(state, now) });
        }
        if (care.state === "resolved") {
          return ok({ claimed: false, reason: "resolved", care, state: this.#stateView(state, now) });
        }
        if (care.state === "invalidated") {
          return ok({ claimed: false, reason: "invalidated", care, state: this.#stateView(state, now) });
        }
        if (!contactAllowed) {
          return ok({ claimed: false, reason: "contact_not_allowed", care, state: this.#stateView(state, now) });
        }
        const valid = new Set(validSourceKeys);
        const sources = care.sources.filter((key) => valid.has(key));
        if (sources.length === 0) {
          return ok({ claimed: false, reason: "sources_invalid", care, state: this.#stateView(state, now) });
        }
        db.prepare(
          `UPDATE conversation_state
              SET care_state = 'claimed', care_sources_json = ?, care_claimed_at = ?,
                  version = version + 1, updated_at = ?
            WHERE route_id = ?`,
        ).run(JSON.stringify(sources), now, now, routeId);
        state = db.prepare("SELECT * FROM conversation_state WHERE route_id = ?").get(routeId);
        this.#mirrorCareOnLatestBatch(db, routeId, "claimed");
        return ok({
          claimed: true,
          reason: "claimed",
          care: this.#careView(state),
          state: this.#stateView(state, now),
        });
      }),
    );
  }

  async invalidateSourceKeys(keys) {
    if (!Array.isArray(keys) || keys.length > MAX_SOURCE_KEYS) {
      return fail("INVALID_SOURCE_KEYS", `keys must be an array of at most ${MAX_SOURCE_KEYS} strings`);
    }
    if (keys.some((key) => !isNonEmptyString(key))) {
      return fail("INVALID_SOURCE_KEYS", "keys must contain only non-empty strings");
    }
    if (keys.length === 0) return ok({ removed: 0, affectedRoutes: 0 });
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const invalid = new Set(keys);
        const rows = db
          .prepare(
            `SELECT * FROM conversation_state
              WHERE care_state != 'none' AND care_sources_json != '[]'`,
          )
          .all();
        let removed = 0;
        let affectedRoutes = 0;
        for (const row of rows) {
          const sources = parseSources(row);
          const kept = sources.filter((key) => !invalid.has(key));
          const removedHere = sources.length - kept.length;
          if (removedHere === 0) continue;
          removed += removedHere;
          affectedRoutes += 1;
          let nextState = row.care_state;
          let resolvedReason = row.care_resolved_reason;
          if (kept.length === 0 && (nextState === "unresolved" || nextState === "claimed")) {
            nextState = "invalidated";
            resolvedReason = "sources_invalidated";
          }
          db.prepare(
            `UPDATE conversation_state
                SET care_state = ?, care_sources_json = ?, care_resolved_reason = ?,
                    version = version + 1, updated_at = ?
              WHERE route_id = ?`,
          ).run(nextState, JSON.stringify(kept), resolvedReason, now, row.route_id);
          this.#mirrorCareOnLatestBatch(db, row.route_id, nextState);
        }
        return ok({ removed, affectedRoutes });
      }),
    );
  }

  async recover() {
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        let takeovers = 0;
        const expiredTakeovers = db
          .prepare(
            `SELECT * FROM conversation_state
              WHERE takeover_until IS NOT NULL AND takeover_until <= ?`,
          )
          .all(now);
        for (const row of expiredTakeovers) {
          const supportActive =
            row.support_state !== null &&
            (row.support_expires_at === null || row.support_expires_at > now);
          db.prepare(
            `UPDATE conversation_state
                SET takeover_until = NULL, mode = ?, version = version + 1, updated_at = ?
              WHERE route_id = ?`,
          ).run(supportActive ? "support" : "normal", now, row.route_id);
          takeovers += 1;
        }

        let supports = 0;
        const expiredSupports = db
          .prepare(
            `SELECT * FROM conversation_state
              WHERE support_expires_at IS NOT NULL AND support_expires_at <= ?`,
          )
          .all(now);
        for (const row of expiredSupports) {
          const takeoverActive = row.takeover_until !== null && row.takeover_until > now;
          db.prepare(
            `UPDATE conversation_state
                SET support_state = NULL, support_expires_at = NULL, mode = ?,
                    version = version + 1, updated_at = ?
              WHERE route_id = ?`,
          ).run(takeoverActive ? "takeover" : "normal", now, row.route_id);
          supports += 1;
        }

        const batches = db
          .prepare(
            `UPDATE night_batches
                SET closed_at = ?, version = version + 1
              WHERE closed_at IS NULL AND window_start + window_ms <= ?`,
          )
          .run(now, now).changes;

        return ok({ takeovers, supports, batches });
      }),
    );
  }
}
