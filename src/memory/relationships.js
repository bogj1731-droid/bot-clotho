/**
 * RelationshipService：按可信主体维护长期亲近度、近期热度、联系偏好与印象窗口。
 *
 * 用户关系按 user id，群关系按群 id；二者互不影响。关系只服务提示词/主动联系判断，
 * 不赋予任何权限。身份合并/拆分只搬移 Hub 明确提供的来源，不复制无依据的分值。
 */

import { createHash } from "node:crypto";

import { fail, ok } from "../core/contracts.js";

const SUBJECT_TYPES = new Set(["user", "group"]);
const MAX_ALIAS_DEPTH = 8;
const DAY_MS = 86_400_000;
const MAX_SOURCE_KEYS = 500;
const MAX_MERGE_IDS = 200;
const MAX_PREFERENCE_CHARS = 64;

const DEFAULT_POLICY = Object.freeze({
  initialCloseness: 50,
  maxDailyGain: 5,
  impressionMax: 5,
  impressionHours: 24,
  impressionTurns: 3,
});

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function isUtcMillis(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function digestJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function subjectKeyOf(type, id) {
  return JSON.stringify([type, id]);
}

function parseSubject(raw) {
  if (!isRecord(raw)) return { error: fail("INVALID_SUBJECT", "subject must be an object") };
  if (!SUBJECT_TYPES.has(raw.type)) {
    return { error: fail("INVALID_SUBJECT", "subject.type must be user or group") };
  }
  if (!isNonEmptyString(raw.id)) {
    return { error: fail("INVALID_SUBJECT", "subject.id must be a non-empty string") };
  }
  return { type: raw.type, id: raw.id };
}

function normalizePreference(value) {
  if (value === null || value === undefined) return { value: null };
  if (!isNonEmptyString(value) || value.length > MAX_PREFERENCE_CHARS) {
    return {
      error: fail(
        "INVALID_PREFERENCE",
        `contactPreference must be null or a non-empty string of at most ${MAX_PREFERENCE_CHARS} chars`,
      ),
    };
  }
  return { value };
}

/**
 * 主动消息偏好只认三个稳定值：welcome / neutral / avoid。
 * 历史自由文本、空值与无法识别的内容一律按 neutral 处理，绝不把
 * 客气话、人格设定或模型判断猜成 welcome。
 */
export const CONTACT_PREFERENCES = Object.freeze([
  "welcome",
  "neutral",
  "avoid",
]);

export function normalizeContactPreference(value) {
  if (typeof value !== "string") return "neutral";
  const text = value.trim().toLowerCase();
  if (text === "welcome" || text === "avoid") return text;
  return "neutral";
}

function readPolicy(getPolicy) {
  const raw = getPolicy();
  if (raw === undefined || raw === null) return { ...DEFAULT_POLICY };
  if (!isRecord(raw)) throw new TypeError("getPolicy must return an object");
  const policy = {
    initialCloseness: raw.initialCloseness ?? DEFAULT_POLICY.initialCloseness,
    maxDailyGain: raw.maxDailyGain ?? DEFAULT_POLICY.maxDailyGain,
    impressionMax: raw.impressionMax ?? DEFAULT_POLICY.impressionMax,
    impressionHours: raw.impressionHours ?? DEFAULT_POLICY.impressionHours,
    impressionTurns: raw.impressionTurns ?? DEFAULT_POLICY.impressionTurns,
  };
  if (!Number.isSafeInteger(policy.initialCloseness) || policy.initialCloseness < 0 || policy.initialCloseness > 100) {
    throw new RangeError("initialCloseness must be an integer between 0 and 100");
  }
  if (!Number.isSafeInteger(policy.maxDailyGain) || policy.maxDailyGain < 0 || policy.maxDailyGain > 100) {
    throw new RangeError("maxDailyGain must be an integer between 0 and 100");
  }
  if (!Number.isSafeInteger(policy.impressionMax) || policy.impressionMax < 0 || policy.impressionMax > 100) {
    throw new RangeError("impressionMax must be an integer between 0 and 100");
  }
  if (
    typeof policy.impressionHours !== "number" ||
    !Number.isFinite(policy.impressionHours) ||
    policy.impressionHours <= 0 ||
    policy.impressionHours > 24 * 366
  ) {
    throw new RangeError("impressionHours must be a positive finite number of hours");
  }
  if (!Number.isSafeInteger(policy.impressionTurns) || policy.impressionTurns < 1 || policy.impressionTurns > 1000) {
    throw new RangeError("impressionTurns must be a positive integer");
  }
  return policy;
}

function utcDayBounds(ms) {
  const start = Math.floor(ms / DAY_MS) * DAY_MS;
  return { start, end: start + DAY_MS };
}

export class RelationshipService {
  #storage;
  #now;
  #getPolicy;

  constructor(storage, { now = Date.now, getPolicy = () => ({}) } = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function" || typeof storage.transaction !== "function") {
      throw new TypeError("storage must provide withWriteBarrier and transaction");
    }
    if (typeof now !== "function") throw new TypeError("now must be a function");
    if (typeof getPolicy !== "function") throw new TypeError("getPolicy must be a function");
    this.#storage = storage;
    this.#now = now;
    this.#getPolicy = getPolicy;
  }

  #nowMillis() {
    const value = this.#now();
    if (!isUtcMillis(value)) throw new RangeError("now must return UTC milliseconds");
    return value;
  }

  #policyOrFail() {
    try {
      return { policy: readPolicy(this.#getPolicy) };
    } catch (error) {
      return { error: fail("INVALID_POLICY", error.message) };
    }
  }

  #selectRelationship(db, key) {
    return db.prepare("SELECT * FROM relationships WHERE subject_key = ?").get(key) ?? null;
  }

  #selectWindow(db, key) {
    return db.prepare("SELECT * FROM impression_windows WHERE subject_key = ?").get(key) ?? null;
  }

  #canonicalKey(db, key) {
    let current = key;
    const seen = new Set();
    for (let depth = 0; depth < MAX_ALIAS_DEPTH; depth += 1) {
      const row = db.prepare("SELECT merged_into FROM relationships WHERE subject_key = ?").get(current);
      if (!row || row.merged_into === null || row.merged_into === undefined) return current;
      if (seen.has(current)) return current;
      seen.add(current);
      current = row.merged_into;
    }
    return current;
  }

  #closeWindow(db, key, reason, now) {
    db.prepare(
      `UPDATE impression_windows
          SET state = 'closed', close_reason = ?, closed_at = ?,
              ends_at = COALESCE(ends_at, ?), version = version + 1, updated_at = ?
        WHERE subject_key = ? AND state != 'closed'`,
    ).run(reason, now, now, now, key);
  }

  #ensureImpression(db, key, known, now) {
    let window = this.#selectWindow(db, key);
    if (!window) {
      db.prepare(
        `INSERT INTO impression_windows
           (subject_key, started_at, ends_at, valid_turns, adjustment, state, close_reason, closed_at,
            version, created_at, updated_at)
         VALUES (?, NULL, NULL, 0, 0, ?, ?, ?, 1, ?, ?)`,
      ).run(
        key,
        known ? "closed" : "pending",
        known ? "known_subject" : null,
        known ? now : null,
        now,
        now,
      );
      window = this.#selectWindow(db, key);
    } else if (known && window.state !== "closed") {
      this.#closeWindow(db, key, "known_subject", now);
      window = this.#selectWindow(db, key);
    }
    return window;
  }

  #ensureRelationship(db, type, id, known, now, policy) {
    const key = subjectKeyOf(type, id);
    let row = this.#selectRelationship(db, key);
    if (!row) {
      db.prepare(
        `INSERT INTO relationships
           (subject_key, subject_type, subject_id, base_closeness, closeness, heat, contact_preference,
            known, merged_into, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, NULL, ?, NULL, 1, ?, ?)`,
      ).run(key, type, id, policy.initialCloseness, policy.initialCloseness, known ? 1 : 0, now, now);
      row = this.#selectRelationship(db, key);
    } else if (known && row.known !== 1) {
      db.prepare("UPDATE relationships SET known = 1, version = version + 1, updated_at = ? WHERE subject_key = ?").run(
        now,
        key,
      );
      row = this.#selectRelationship(db, key);
    }
    this.#ensureImpression(db, key, known || row.known === 1, now);
    return this.#selectRelationship(db, key);
  }

  #relationshipView(db, row) {
    const window = this.#selectWindow(db, row.subject_key);
    return {
      subjectKey: row.subject_key,
      subjectType: row.subject_type,
      subjectId: row.subject_id,
      subject: { type: row.subject_type, id: row.subject_id },
      baseCloseness: row.base_closeness,
      closeness: row.closeness,
      heat: row.heat,
      contactPreference: row.contact_preference,
      known: row.known === 1,
      mergedInto: row.merged_into,
      version: row.version,
      impression: window
        ? {
            state: window.state,
            startedAt: window.started_at,
            endsAt: window.ends_at,
            validTurns: window.valid_turns,
            adjustment: window.adjustment,
            closeReason: window.close_reason,
            closedAt: window.closed_at,
          }
        : null,
      impressionState: window?.state ?? null,
      impressionStartedAt: window?.started_at ?? null,
      impressionEndsAt: window?.ends_at ?? null,
      impressionValidTurns: window?.valid_turns ?? 0,
      impressionAdjustment: window?.adjustment ?? 0,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #recompute(db, key, now) {
    const row = this.#selectRelationship(db, key);
    if (!row) return null;
    const sums = db
      .prepare(
        `SELECT COALESCE(SUM(applied_closeness_delta), 0) AS closeness,
                COALESCE(SUM(applied_heat_delta), 0) AS heat
           FROM relationship_changes
          WHERE subject_key = ? AND applied = 1`,
      )
      .get(key);
    const preference = db
      .prepare(
        `SELECT contact_preference
           FROM relationship_changes
          WHERE subject_key = ? AND applied = 1 AND contact_preference IS NOT NULL
          ORDER BY id DESC LIMIT 1`,
      )
      .get(key);
    const closeness = clamp(row.base_closeness + sums.closeness, 0, 100);
    const heat = clamp(sums.heat, 0, 100);
    db.prepare(
      `UPDATE relationships
          SET closeness = ?, heat = ?, contact_preference = ?, version = version + 1, updated_at = ?
        WHERE subject_key = ?`,
    ).run(closeness, heat, preference?.contact_preference ?? null, now, key);
    return this.#relationshipView(db, this.#selectRelationship(db, key));
  }

  #adjustDetachedImpression(db, key, { adjustment, turns }, policy, now) {
    const window = this.#selectWindow(db, key);
    if (!window) return;
    const nextAdjustment = clamp(window.adjustment - adjustment, -policy.impressionMax, policy.impressionMax);
    const nextTurns = Math.max(0, window.valid_turns - turns);
    if (nextAdjustment === window.adjustment && nextTurns === window.valid_turns) return;
    db.prepare(
      `UPDATE impression_windows
          SET adjustment = ?, valid_turns = ?, version = version + 1, updated_at = ?
        WHERE subject_key = ?`,
    ).run(nextAdjustment, nextTurns, now, key);
  }

  async setContactPreference({ subject, preference, sourceKey = null } = {}) {
    const parsedSubject = parseSubject(subject);
    if (parsedSubject.error) return parsedSubject.error;
    if (!isNonEmptyString(preference) || !CONTACT_PREFERENCES.includes(preference.trim())) {
      return fail(
        "INVALID_PREFERENCE",
        `preference must be one of ${CONTACT_PREFERENCES.join(", ")}`,
      );
    }
    let key = sourceKey;
    if (!isNonEmptyString(key)) {
      key = `explicit_contact_preference:${parsedSubject.type}:${parsedSubject.id}:${this.#nowMillis()}`;
    }
    return this.apply({
      subject: parsedSubject,
      sourceKey: key,
      reason: "explicit_contact_preference",
      contactPreference: preference.trim(),
    });
  }

  async get({ type, id } = {}, { known = false } = {}) {
    const subject = parseSubject({ type, id });
    if (subject.error) return subject.error;
    if (typeof known !== "boolean") return fail("INVALID_KNOWN", "known must be a boolean");
    const policyResult = this.#policyOrFail();
    if (policyResult.error) return policyResult.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    const { policy } = policyResult;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const rawKey = subjectKeyOf(subject.type, subject.id);
        const key = this.#canonicalKey(db, rawKey);
        let row = this.#selectRelationship(db, key);
        if (!row) {
          row = this.#ensureRelationship(db, subject.type, subject.id, known, now, policy);
        } else {
          if (known && row.known !== 1) {
            db.prepare(
              "UPDATE relationships SET known = 1, version = version + 1, updated_at = ? WHERE subject_key = ?",
            ).run(now, key);
            row = this.#selectRelationship(db, key);
          }
          this.#ensureImpression(db, key, known || row.known === 1, now);
          row = this.#selectRelationship(db, key);
        }
        const window = this.#selectWindow(db, key);
        if (window?.state === "collecting" && window.ends_at !== null && now >= window.ends_at) {
          this.#closeWindow(db, key, "time_elapsed", now);
        }
        return ok(this.#relationshipView(db, row));
      }),
    );
  }

  async apply({
    subject,
    sourceKey,
    reason,
    delta = 0,
    heatDelta = 0,
    impressionDelta = 0,
    validTurn = false,
    contactPreference = null,
  } = {}) {
    const parsedSubject = parseSubject(subject);
    if (parsedSubject.error) return parsedSubject.error;
    if (!isNonEmptyString(sourceKey)) return fail("INVALID_SOURCE", "sourceKey must be a non-empty string");
    if (!isNonEmptyString(reason)) return fail("INVALID_REASON", "reason must be a non-empty string");
    for (const [name, value] of [
      ["delta", delta],
      ["heatDelta", heatDelta],
      ["impressionDelta", impressionDelta],
    ]) {
      if (!Number.isSafeInteger(value) || Math.abs(value) > 100) {
        return fail("INVALID_CHANGE", `${name} must be a safe integer between -100 and 100`);
      }
    }
    if (typeof validTurn !== "boolean") return fail("INVALID_CHANGE", "validTurn must be a boolean");
    const preference = normalizePreference(contactPreference);
    if (preference.error) return preference.error;
    const policyResult = this.#policyOrFail();
    if (policyResult.error) return policyResult.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    const { policy } = policyResult;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const rawKey = subjectKeyOf(parsedSubject.type, parsedSubject.id);
        const key = this.#canonicalKey(db, rawKey);
        let row = this.#selectRelationship(db, key);
        if (!row) {
          row = this.#ensureRelationship(db, parsedSubject.type, parsedSubject.id, false, now, policy);
        }

        const existing = db
          .prepare(
            "SELECT * FROM relationship_changes WHERE subject_key = ? AND source_key = ? AND reason = ?",
          )
          .get(key, sourceKey, reason);
        if (existing) {
          const same =
            existing.delta === delta &&
            existing.heat_delta === heatDelta &&
            existing.impression_delta === impressionDelta &&
            existing.valid_turn === (validTurn ? 1 : 0) &&
            (existing.contact_preference ?? null) === preference.value;
          if (!same) {
            return fail("SOURCE_CONFLICT", "sourceKey and reason were already applied with different values");
          }
          return ok(this.#relationshipView(db, this.#selectRelationship(db, key)));
        }

        let window = this.#ensureImpression(db, key, row.known === 1, now);
        if (window.state === "pending") {
          const endsAt = now + Math.round(policy.impressionHours * 3_600_000);
          db.prepare(
            `UPDATE impression_windows
                SET started_at = ?, ends_at = ?, state = 'collecting', version = version + 1, updated_at = ?
              WHERE subject_key = ?`,
          ).run(now, endsAt, now, key);
          window = this.#selectWindow(db, key);
        } else if (window.state === "collecting" && window.ends_at !== null && now >= window.ends_at) {
          this.#closeWindow(db, key, "time_elapsed", now);
          window = this.#selectWindow(db, key);
        }

        const priorTurn = db
          .prepare(
            `SELECT 1 AS present FROM relationship_changes
              WHERE subject_key = ? AND source_key = ? AND valid_turn = 1 AND applied = 1 LIMIT 1`,
          )
          .get(key, sourceKey);
        const countsTurn = validTurn && !priorTurn;
        const windowOpen = window.state === "collecting";

        let appliedImpression = 0;
        if (windowOpen && impressionDelta !== 0) {
          const next = clamp(window.adjustment + impressionDelta, -policy.impressionMax, policy.impressionMax);
          appliedImpression = next - window.adjustment;
        }
        const turnsAfter = window.valid_turns + (windowOpen && countsTurn ? 1 : 0);

        let appliedCloseness = delta;
        if (delta > 0) {
          const { start, end } = utcDayBounds(now);
          const used = db
            .prepare(
              `SELECT COALESCE(SUM(applied_closeness_delta), 0) AS used
                 FROM relationship_changes
                WHERE subject_key = ? AND applied = 1 AND applied_closeness_delta > 0
                  AND created_at >= ? AND created_at < ?`,
            )
            .get(key, start, end).used;
          const remaining = Math.max(0, policy.maxDailyGain - used);
          appliedCloseness = Math.min(delta, remaining);
        }
        const newCloseness = clamp(row.closeness + appliedCloseness, 0, 100);
        appliedCloseness = newCloseness - row.closeness;
        const newHeat = clamp(row.heat + heatDelta, 0, 100);
        const appliedHeat = newHeat - row.heat;

        const nextPreference = preference.value !== null ? preference.value : row.contact_preference;
        db.prepare(
          `UPDATE relationships
              SET closeness = ?, heat = ?, contact_preference = ?, version = version + 1, updated_at = ?
            WHERE subject_key = ?`,
        ).run(newCloseness, newHeat, nextPreference, now, key);

        db.prepare(
          `INSERT INTO relationship_changes
             (subject_key, source_key, reason, delta, heat_delta, impression_delta, valid_turn,
              contact_preference, applied, applied_closeness_delta, applied_heat_delta,
              applied_impression_delta, created_at, applied_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?)`,
        ).run(
          key,
          sourceKey,
          reason,
          delta,
          heatDelta,
          impressionDelta,
          validTurn ? 1 : 0,
          preference.value,
          appliedCloseness,
          appliedHeat,
          appliedImpression,
          now,
          now,
        );

        if (windowOpen && (appliedImpression !== 0 || countsTurn)) {
          db.prepare(
            `UPDATE impression_windows
                SET adjustment = ?, valid_turns = ?, version = version + 1, updated_at = ?
              WHERE subject_key = ?`,
          ).run(window.adjustment + appliedImpression, turnsAfter, now, key);
          if (windowOpen && countsTurn && turnsAfter >= policy.impressionTurns) {
            this.#closeWindow(db, key, "turn_limit", now);
          }
        }

        return ok(this.#relationshipView(db, this.#selectRelationship(db, key)));
      }),
    );
  }

  async invalidateSourceKeys(keys) {
    if (!Array.isArray(keys) || keys.length > MAX_SOURCE_KEYS) {
      return fail("INVALID_KEYS", `keys must be an array of at most ${MAX_SOURCE_KEYS} strings`);
    }
    if (keys.some((key) => !isNonEmptyString(key))) {
      return fail("INVALID_KEYS", "keys must contain only non-empty strings");
    }
    if (keys.length === 0) return ok({ invalidated: 0, subjects: [] });
    const policyResult = this.#policyOrFail();
    if (policyResult.error) return policyResult.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    const { policy } = policyResult;
    const uniqueKeys = [...new Set(keys)];
    const placeholders = uniqueKeys.map(() => "?").join(", ");
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const rows = db
          .prepare(
            `SELECT * FROM relationship_changes
              WHERE applied = 1 AND source_key IN (${placeholders})
              ORDER BY id`,
          )
          .all(...uniqueKeys);
        if (rows.length === 0) return ok({ invalidated: 0, subjects: [] });

        const bySubject = new Map();
        for (const row of rows) {
          if (!bySubject.has(row.subject_key)) bySubject.set(row.subject_key, []);
          bySubject.get(row.subject_key).push(row);
        }

        const subjects = [];
        for (const [key, changes] of bySubject) {
          let impressionSum = 0;
          let turns = 0;
          for (const change of changes) {
            impressionSum += change.applied_impression_delta;
            turns += change.valid_turn;
            db.prepare(
              `UPDATE relationship_changes
                  SET applied = 0, invalidated_at = ?, invalidate_reason = 'source_invalidated'
                WHERE id = ?`,
            ).run(now, change.id);
          }
          this.#adjustDetachedImpression(db, key, { adjustment: impressionSum, turns }, policy, now);
          const view = this.#recompute(db, key, now);
          if (view) subjects.push(view);
        }
        return ok({ invalidated: rows.length, subjects });
      }),
    );
  }

  async mergeUsers({ operationId, fromIds, toId } = {}) {
    if (!isNonEmptyString(operationId)) return fail("INVALID_OPERATION", "operationId must be a non-empty string");
    if (!isNonEmptyString(toId)) return fail("INVALID_MERGE", "toId must be a non-empty string");
    if (!Array.isArray(fromIds) || fromIds.length === 0 || fromIds.length > MAX_MERGE_IDS) {
      return fail("INVALID_MERGE", `fromIds must be a non-empty array of at most ${MAX_MERGE_IDS} ids`);
    }
    if (fromIds.some((id) => !isNonEmptyString(id))) {
      return fail("INVALID_MERGE", "fromIds must contain only non-empty strings");
    }
    const normalizedFrom = [...new Set(fromIds)].sort();
    const digest = digestJson({ kind: "merge_users", fromIds: normalizedFrom, toId });
    const policyResult = this.#policyOrFail();
    if (policyResult.error) return policyResult.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    const { policy } = policyResult;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const operation = db
          .prepare("SELECT * FROM relationship_operations WHERE operation_id = ?")
          .get(operationId);
        if (operation) {
          if (operation.request_digest !== digest) {
            return fail("OP_CONFLICT", "operationId was used for a different merge request");
          }
          return ok(JSON.parse(operation.result_json));
        }

        const toRawKey = subjectKeyOf("user", toId);
        const toKey = this.#canonicalKey(db, toRawKey);
        let toRow = this.#selectRelationship(db, toKey);
        if (!toRow) {
          toRow = this.#ensureRelationship(db, "user", toId, true, now, policy);
        } else if (toRow.known !== 1) {
          db.prepare(
            "UPDATE relationships SET known = 1, version = version + 1, updated_at = ? WHERE subject_key = ?",
          ).run(now, toKey);
          this.#ensureImpression(db, toKey, true, now);
        }

        const mergedFromIds = [];
        for (const fromId of normalizedFrom) {
          const fromKey = this.#canonicalKey(db, subjectKeyOf("user", fromId));
          if (fromKey === toKey) continue;
          const fromRow = this.#selectRelationship(db, fromKey);
          if (!fromRow) continue;

          const changes = db
            .prepare("SELECT * FROM relationship_changes WHERE subject_key = ? ORDER BY id")
            .all(fromKey);
          for (const change of changes) {
            const duplicate = db
              .prepare(
                `SELECT id FROM relationship_changes
                  WHERE subject_key = ? AND source_key = ? AND reason = ?`,
              )
              .get(toKey, change.source_key, change.reason);
            if (duplicate) {
              db.prepare(
                `UPDATE relationship_changes
                    SET applied = 0, invalidated_at = ?, invalidate_reason = 'identity_merge_duplicate'
                  WHERE id = ?`,
              ).run(now, change.id);
            } else {
              db.prepare("UPDATE relationship_changes SET subject_key = ? WHERE id = ?").run(toKey, change.id);
            }
          }
          db.prepare(
            "UPDATE relationships SET merged_into = ?, version = version + 1, updated_at = ? WHERE subject_key = ?",
          ).run(toKey, now, fromKey);
          mergedFromIds.push(fromId);
        }

        const relationship = this.#recompute(db, toKey, now);
        const result = { relationship, mergedFromIds };
        db.prepare(
          `INSERT INTO relationship_operations
             (operation_id, kind, request_digest, result_json, created_at)
           VALUES (?, 'merge_users', ?, ?, ?)`,
        ).run(operationId, digest, JSON.stringify(result), now);
        return ok(result);
      }),
    );
  }

  async splitUser({ operationId, fromId, toId, sourceKeys } = {}) {
    if (!isNonEmptyString(operationId)) return fail("INVALID_OPERATION", "operationId must be a non-empty string");
    if (!isNonEmptyString(fromId) || !isNonEmptyString(toId)) {
      return fail("INVALID_SPLIT", "fromId and toId must be non-empty strings");
    }
    if (!Array.isArray(sourceKeys) || sourceKeys.length === 0 || sourceKeys.length > MAX_SOURCE_KEYS) {
      return fail("INVALID_SPLIT", `sourceKeys must be a non-empty array of at most ${MAX_SOURCE_KEYS} strings`);
    }
    if (sourceKeys.some((key) => !isNonEmptyString(key))) {
      return fail("INVALID_SPLIT", "sourceKeys must contain only non-empty strings");
    }
    const normalizedSources = [...new Set(sourceKeys)].sort();
    const digest = digestJson({ kind: "split_user", fromId, toId, sourceKeys: normalizedSources });
    const policyResult = this.#policyOrFail();
    if (policyResult.error) return policyResult.error;
    let now;
    try {
      now = this.#nowMillis();
    } catch (error) {
      return fail("INVALID_NOW", error.message);
    }
    const { policy } = policyResult;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const operation = db
          .prepare("SELECT * FROM relationship_operations WHERE operation_id = ?")
          .get(operationId);
        if (operation) {
          if (operation.request_digest !== digest) {
            return fail("OP_CONFLICT", "operationId was used for a different split request");
          }
          return ok(JSON.parse(operation.result_json));
        }

        const fromKey = this.#canonicalKey(db, subjectKeyOf("user", fromId));
        const fromRow = this.#selectRelationship(db, fromKey);
        if (!fromRow) return fail("SUBJECT_NOT_FOUND", "fromId has no relationship");
        const selected = [];
        for (const sourceKey of normalizedSources) {
          const rows = db
            .prepare(
              `SELECT * FROM relationship_changes
                WHERE subject_key = ? AND source_key = ? AND applied = 1`,
            )
            .all(fromKey, sourceKey);
          if (rows.length === 0) {
            return fail("SOURCE_NOT_FOUND", `sourceKey ${sourceKey} is not active on fromId`);
          }
          selected.push(...rows);
        }

        const toRawKey = subjectKeyOf("user", toId);
        const toRawRow = this.#selectRelationship(db, toRawKey);
        let toKey;
        if (toRawRow && this.#canonicalKey(db, toRawKey) === fromKey) {
          // 拆分到一个曾经合并进 fromId 的身份：解除该别名，让 toId 重新独立。
          db.prepare(
            `UPDATE relationships
                SET merged_into = NULL, known = 1, version = version + 1, updated_at = ?
              WHERE subject_key = ?`,
          ).run(now, toRawKey);
          this.#ensureImpression(db, toRawKey, true, now);
          toKey = toRawKey;
        } else {
          toKey = this.#canonicalKey(db, toRawKey);
        }
        if (toKey === fromKey) return fail("INVALID_SPLIT", "fromId and toId resolve to the same subject");

        let toRow = this.#selectRelationship(db, toKey);
        if (!toRow) {
          toRow = this.#ensureRelationship(db, "user", toId, true, now, policy);
        } else if (toRow.known !== 1) {
          db.prepare(
            "UPDATE relationships SET known = 1, version = version + 1, updated_at = ? WHERE subject_key = ?",
          ).run(now, toKey);
          this.#ensureImpression(db, toKey, true, now);
        }

        let impressionSum = 0;
        let turns = 0;
        let transferred = 0;
        for (const change of selected) {
          impressionSum += change.applied_impression_delta;
          turns += change.valid_turn;
          const duplicate = db
            .prepare(
              `SELECT id FROM relationship_changes
                WHERE subject_key = ? AND source_key = ? AND reason = ?`,
            )
            .get(toKey, change.source_key, change.reason);
          if (duplicate) {
            db.prepare(
              `UPDATE relationship_changes
                  SET applied = 0, invalidated_at = ?, invalidate_reason = 'split_target_conflict'
                WHERE id = ?`,
            ).run(now, change.id);
          } else {
            db.prepare("UPDATE relationship_changes SET subject_key = ? WHERE id = ?").run(toKey, change.id);
            transferred += 1;
          }
        }

        this.#adjustDetachedImpression(db, fromKey, { adjustment: impressionSum, turns }, policy, now);
        const fromView = this.#recompute(db, fromKey, now);
        const toView = this.#recompute(db, toKey, now);
        const result = { from: fromView, to: toView, transferred };
        db.prepare(
          `INSERT INTO relationship_operations
             (operation_id, kind, request_digest, result_json, created_at)
           VALUES (?, 'split_user', ?, ?, ?)`,
        ).run(operationId, digest, JSON.stringify(result), now);
        return ok(result);
      }),
    );
  }
}
