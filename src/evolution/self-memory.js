/**
 * 06-Evolution：自我记忆（kind=claim, owner=self, predicate=self_experience）。
 *
 * 这里只接收已经真实送达或审核过的明确自我经历，不调用模型生成内容，
 * 不接受未送达草稿、调试表达、受限材料和未经审核的现实世界行为断言。
 * 记录、确认、拒绝、纠正、遗忘都写入修订历史；遗忘是终态，查询不再返回。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import { ensureEvolutionSchema } from "../storage/migrations/018-evolution.js";
import { containsUnverifiedRealWorldClaim } from "./policy.js";

const STATUSES = ["pending", "confirmed", "rejected", "corrected", "forgotten"];
const EVIDENCE_TYPES = ["sent_message", "reviewed_experience"];
const ALLOWED_PURPOSES = ["prompt", "recall"];
const MAX_NARRATIVE_CHARS = 2000;

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUtcMillis(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function normalizeLimit(limit, fallback = 50, max = 200) {
  const value = Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
  return Math.min(value, max);
}

function parseJson(text, fallback) {
  if (typeof text !== "string" || text === "") return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function normalizeNarrative(value) {
  if (typeof value !== "string") return null;
  const narrative = value.trim();
  if (narrative === "" || narrative.length > MAX_NARRATIVE_CHARS) return null;
  return narrative;
}

function normalizeEventRefs(value) {
  if (!Array.isArray(value)) return null;
  const refs = [];
  const seen = new Set();
  for (const item of value) {
    if (!isNonEmptyString(item)) return null;
    const ref = item.trim();
    if (!seen.has(ref)) {
      seen.add(ref);
      refs.push(ref);
    }
  }
  if (refs.length === 0) return null;
  return refs;
}

function normalizePurposes(value) {
  if (!Array.isArray(value) || value.length === 0) return null;
  const purposes = [];
  for (const item of value) {
    if (!ALLOWED_PURPOSES.includes(item)) return null;
    if (!purposes.includes(item)) purposes.push(item);
  }
  return purposes;
}

function normalizeAudience(value, personaOnly) {
  if (value === undefined || value === null) {
    return { targetPersonaOnly: Boolean(personaOnly) };
  }
  if (!isPlainObject(value)) return null;
  const audience = { ...value, targetPersonaOnly: Boolean(personaOnly) };
  if (audience.identities !== undefined) {
    if (
      !Array.isArray(audience.identities) ||
      audience.identities.some((item) => !isNonEmptyString(item))
    ) {
      return null;
    }
  }
  if (audience.scopes !== undefined) {
    if (
      !Array.isArray(audience.scopes) ||
      audience.scopes.some((item) => !isNonEmptyString(item))
    ) {
      return null;
    }
  }
  return audience;
}

export class SelfMemoryService {
  #storage;
  #now;
  #schemaReady = false;

  constructor(storage, options = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("storage must provide withWriteBarrier and transaction");
    }
    if (!isPlainObject(options)) {
      throw new TypeError("options must be an object");
    }
    const now = options.now ?? Date.now;
    if (typeof now !== "function") throw new TypeError("now must be a function");
    this.#storage = storage;
    this.#now = now;
  }

  #nowMillis() {
    const value = this.#now();
    if (!isUtcMillis(value)) throw new RangeError("now must return UTC milliseconds");
    return value;
  }

  #db() {
    const db = this.#storage.main;
    if (!db) throw new Error("SqliteStorage.init() 尚未完成");
    if (!this.#schemaReady) {
      ensureEvolutionSchema(db);
      this.#schemaReady = true;
    }
    return db;
  }

  async #write(operation) {
    const db = this.#db();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((connection) => operation(connection ?? db)),
    );
  }

  #view(row) {
    return {
      memoryId: row.memory_id,
      personaId: row.persona_id,
      kind: row.kind,
      owner: row.owner,
      predicate: row.predicate,
      narrative: row.narrative,
      occurredAt: row.occurred_at,
      eventRefs: parseJson(row.event_refs_json, []),
      evidenceType: row.evidence_type,
      confirmationStatus: row.confirmation_status,
      sourceRef: row.source_ref,
      sourceVersion: row.source_version,
      identityId: row.identity_id,
      visibility: row.visibility,
      scopeKey: row.scope_key,
      audience: parseJson(row.audience_json, {}),
      subject: row.subject,
      purposes: parseJson(row.purposes_json, []),
      rev: row.rev,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #revisionView(row) {
    return {
      memoryId: row.memory_id,
      rev: row.rev,
      narrative: row.narrative,
      confirmationStatus: row.confirmation_status,
      eventRefs: parseJson(row.event_refs_json, []),
      audience: parseJson(row.audience_json, {}),
      subject: row.subject,
      purposes: parseJson(row.purposes_json, []),
      changedAt: row.changed_at,
      changeKind: row.change_kind,
      changedBy: row.changed_by,
    };
  }

  #getRow(db, memoryId) {
    return (
      db.prepare("SELECT * FROM persona_self_memory WHERE memory_id = ?").get(memoryId) ??
      null
    );
  }

  #appendRevision(db, { memoryId, rev, narrative, confirmationStatus, eventRefs, audience, subject, purposes, changedAt, changeKind, changedBy }) {
    db.prepare(
      `INSERT INTO persona_self_memory_revisions (
        memory_id, rev, narrative, confirmation_status, event_refs_json,
        audience_json, subject, purposes_json, changed_at, change_kind, changed_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      memoryId,
      rev,
      narrative,
      confirmationStatus,
      JSON.stringify(eventRefs),
      JSON.stringify(audience),
      subject,
      JSON.stringify(purposes),
      changedAt,
      changeKind,
      changedBy ?? null,
    );
  }

  #writeRevisionFromRow(db, row, { rev, changedAt, changeKind, changedBy }) {
    this.#appendRevision(db, {
      memoryId: row.memory_id,
      rev,
      narrative: row.narrative,
      confirmationStatus: row.confirmation_status,
      eventRefs: parseJson(row.event_refs_json, []),
      audience: parseJson(row.audience_json, {}),
      subject: row.subject,
      purposes: parseJson(row.purposes_json, []),
      changedAt,
      changeKind,
      changedBy,
    });
  }

  async record(input = {}) {
    return this.#write((db) => this.#recordSync(db, input));
  }

  async recordSelfMemory(input = {}) {
    return this.record(input);
  }

  #recordSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    if (input.debug === true) {
      return fail("DEBUG_SOURCE", "调试/演示表达不写入自我记忆");
    }
    if (input.restricted === true) {
      return fail("RESTRICTED_SOURCE", "受限材料不写入自我记忆");
    }
    if (!isNonEmptyString(input.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    if (input.kind !== undefined && input.kind !== "claim") {
      return fail("INVALID_MEMORY_KIND", "自我记忆 kind 必须是 claim");
    }
    if (input.owner !== undefined && input.owner !== "self") {
      return fail("INVALID_MEMORY_OWNER", "自我记忆 owner 必须是 self");
    }
    if (input.predicate !== undefined && input.predicate !== "self_experience") {
      return fail("INVALID_MEMORY_PREDICATE", "自我记忆 predicate 必须是 self_experience");
    }
    const narrative = normalizeNarrative(input.narrative);
    if (!narrative) {
      return fail(
        "INVALID_NARRATIVE",
        `narrative 必须是非空短文本（≤${MAX_NARRATIVE_CHARS} 字符）`,
      );
    }
    const evidenceType = input.evidenceType ?? "sent_message";
    if (!EVIDENCE_TYPES.includes(evidenceType)) {
      return fail(
        "INVALID_EVIDENCE_TYPE",
        "evidenceType 必须是 sent_message 或 reviewed_experience",
      );
    }
    if (input.delivered !== true) {
      return fail("UNDELIVERED_SELF_MEMORY", "未真实送达的内容不能作为自我经历入库");
    }
    if (
      containsUnverifiedRealWorldClaim(narrative) &&
      !(evidenceType === "reviewed_experience" && input.reviewed === true)
    ) {
      return fail(
        "UNVERIFIED_REAL_WORLD_CLAIM",
        "提及现实世界行为但没有审核过的经历依据，不能写成自我经历",
      );
    }
    if (input.reviewed !== undefined && typeof input.reviewed !== "boolean") {
      return fail("INVALID_REVIEWED", "reviewed 必须是布尔值");
    }
    if (!isNonEmptyString(input.sourceRef)) {
      return fail("INVALID_SOURCE_REF", "sourceRef 必须是非空字符串");
    }
    const eventRefs = normalizeEventRefs(input.eventRefs);
    if (!eventRefs) {
      return fail("INVALID_EVENT_REFS", "eventRefs 必须是非空的事件引用列表");
    }
    let occurredAt;
    if (input.occurredAt === undefined || input.occurredAt === null) {
      occurredAt = this.#nowMillis();
    } else {
      if (!isUtcMillis(input.occurredAt)) {
        return fail("INVALID_TIME", "occurredAt 必须是 UTC 毫秒非负安全整数");
      }
      occurredAt = input.occurredAt;
    }
    const targetPersonaOnly = input.targetPersonaOnly === true;
    if (input.targetPersonaOnly !== undefined && typeof input.targetPersonaOnly !== "boolean") {
      return fail("INVALID_TARGET_PERSONA_ONLY", "targetPersonaOnly 必须是布尔值");
    }
    if (
      input.visibility !== undefined &&
      input.visibility !== "persona" &&
      input.visibility !== "scene"
    ) {
      return fail("INVALID_VISIBILITY", "visibility 必须是 persona 或 scene");
    }
    const visibility = targetPersonaOnly ? "persona" : (input.visibility ?? "scene");
    if (targetPersonaOnly && input.visibility === "scene") {
      return fail("VISIBILITY_CONFLICT", "targetPersonaOnly 与 visibility=scene 冲突");
    }
    let scopeKey = null;
    if (visibility === "scene") {
      if (!isNonEmptyString(input.scopeKey)) {
        return fail("SCENE_SCOPE_REQUIRED", "场景可见的自我记忆必须提供 scopeKey");
      }
      scopeKey = input.scopeKey.trim();
    }
    const audience = normalizeAudience(
      input.audience,
      visibility === "persona" || targetPersonaOnly,
    );
    if (!audience) {
      return fail("INVALID_AUDIENCE", "audience 必须是包含字符串数组的普通对象");
    }
    if (visibility === "persona" && audience.identities !== undefined && audience.identities.length > 0) {
      return fail("VISIBILITY_CONFLICT", "人格级记忆不能限定到个别身份");
    }
    const purposes = normalizePurposes(input.purposes ?? ["prompt", "recall"]);
    if (!purposes) {
      return fail("INVALID_PURPOSES", "purposes 只能包含 prompt 和 recall");
    }
    let subject = null;
    if (input.subject !== undefined && input.subject !== null) {
      if (!isNonEmptyString(input.subject)) {
        return fail("INVALID_SUBJECT", "subject 必须是非空字符串或 null");
      }
      subject = input.subject.trim();
    }
    const confirmationStatus = input.confirmationStatus ?? "pending";
    if (!["pending", "confirmed", "rejected"].includes(confirmationStatus)) {
      return fail(
        "INVALID_CONFIRMATION_STATUS",
        "首次写入确认状态只能是 pending、confirmed 或 rejected",
      );
    }
    if (
      (confirmationStatus === "confirmed" || confirmationStatus === "rejected") &&
      !isNonEmptyString(input.decidedBy)
    ) {
      return fail("DECIDED_BY_REQUIRED", "确认/拒绝自我记忆必须提供 decidedBy");
    }
    const memoryId = input.memoryId === undefined ? `selfmem-${randomUUID()}` : input.memoryId;
    if (!isNonEmptyString(memoryId)) {
      return fail("INVALID_MEMORY_ID", "memoryId 必须是非空字符串");
    }
    if (this.#getRow(db, memoryId)) {
      return fail("MEMORY_EXISTS", `自我记忆 ${memoryId} 已存在`);
    }
    const nowMs = this.#nowMillis();
    db.prepare(
      `INSERT INTO persona_self_memory (
        memory_id, persona_id, kind, owner, predicate, narrative, occurred_at,
        event_refs_json, evidence_type, confirmation_status, source_ref,
        source_version, identity_id, visibility, scope_key, audience_json,
        subject, purposes_json, rev, created_at, updated_at
      ) VALUES (?, ?, 'claim', 'self', 'self_experience', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      memoryId,
      input.personaId,
      narrative,
      occurredAt,
      JSON.stringify(eventRefs),
      evidenceType,
      confirmationStatus,
      input.sourceRef,
      input.sourceVersion ?? null,
      input.identityId ?? null,
      visibility,
      scopeKey,
      JSON.stringify(audience),
      subject,
      JSON.stringify(purposes),
      nowMs,
      nowMs,
    );
    const row = this.#getRow(db, memoryId);
    this.#writeRevisionFromRow(db, row, {
      rev: 1,
      changedAt: nowMs,
      changeKind: "record",
      changedBy: input.decidedBy ?? input.actor ?? input.sourceRef,
    });
    return ok(this.#view(row));
  }

  #transition(db, input, targetStatus, changeKind) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    if (!isNonEmptyString(input.memoryId)) {
      return fail("INVALID_MEMORY_ID", "memoryId 必须是非空字符串");
    }
    const row = this.#getRow(db, input.memoryId);
    if (!row) return fail("MEMORY_NOT_FOUND", `自我记忆 ${input.memoryId} 不存在`);
    if (
      input.expectedRev !== undefined &&
      input.expectedRev !== null &&
      row.rev !== input.expectedRev
    ) {
      return fail(
        "REV_CONFLICT",
        `自我记忆修订已变化：期望 ${input.expectedRev}，当前 ${row.rev}`,
      );
    }
    if (row.confirmation_status === targetStatus) {
      return ok({ changed: false, memory: this.#view(row) });
    }
    if (row.confirmation_status === "forgotten") {
      return fail("MEMORY_FORGOTTEN", "已遗忘的自我记忆不能再变更状态");
    }
    if (!isNonEmptyString(input.decidedBy)) {
      return fail("DECIDED_BY_REQUIRED", "变更自我记忆状态必须提供 decidedBy");
    }
    const nowMs = this.#nowMillis();
    const rev = row.rev + 1;
    db.prepare(
      "UPDATE persona_self_memory SET confirmation_status = ?, rev = ?, updated_at = ? WHERE memory_id = ?",
    ).run(targetStatus, rev, nowMs, row.memory_id);
    const updated = this.#getRow(db, row.memory_id);
    this.#writeRevisionFromRow(db, updated, {
      rev,
      changedAt: nowMs,
      changeKind,
      changedBy: input.decidedBy,
    });
    return ok({ changed: true, memory: this.#view(updated) });
  }

  async confirm(input = {}) {
    return this.#write((db) => {
      const row = isPlainObject(input) && isNonEmptyString(input.memoryId)
        ? this.#getRow(db, input.memoryId)
        : null;
      if (row && row.confirmation_status === "rejected") {
        return fail("INVALID_STATUS_TRANSITION", "已拒绝的自我记忆需要先纠正后才能确认");
      }
      if (row && row.confirmation_status === "forgotten") {
        return fail("MEMORY_FORGOTTEN", "已遗忘的自我记忆不能确认");
      }
      return this.#transition(db, input, "confirmed", "confirm");
    });
  }

  async reject(input = {}) {
    return this.#write((db) => {
      const row = isPlainObject(input) && isNonEmptyString(input.memoryId)
        ? this.#getRow(db, input.memoryId)
        : null;
      if (
        row &&
        !["pending", "rejected"].includes(row.confirmation_status)
      ) {
        return fail("INVALID_STATUS_TRANSITION", "只有待确认的记忆可以拒绝");
      }
      return this.#transition(db, input, "rejected", "reject");
    });
  }

  async forget(input = {}) {
    return this.#write((db) => this.#transition(db, input, "forgotten", "forget"));
  }

  async correct(input = {}) {
    return this.#write((db) => this.#correctSync(db, input));
  }

  #correctSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    if (!isNonEmptyString(input.memoryId)) {
      return fail("INVALID_MEMORY_ID", "memoryId 必须是非空字符串");
    }
    const row = this.#getRow(db, input.memoryId);
    if (!row) return fail("MEMORY_NOT_FOUND", `自我记忆 ${input.memoryId} 不存在`);
    if (
      input.expectedRev !== undefined &&
      input.expectedRev !== null &&
      row.rev !== input.expectedRev
    ) {
      return fail(
        "REV_CONFLICT",
        `自我记忆修订已变化：期望 ${input.expectedRev}，当前 ${row.rev}`,
      );
    }
    if (row.confirmation_status === "forgotten") {
      return fail("MEMORY_FORGOTTEN", "已遗忘的自我记忆不能纠正");
    }
    if (
      !["pending", "confirmed", "corrected", "rejected"].includes(
        row.confirmation_status,
      )
    ) {
      return fail("INVALID_STATUS_TRANSITION", "当前状态不能纠正");
    }
    if (!isNonEmptyString(input.decidedBy)) {
      return fail("DECIDED_BY_REQUIRED", "纠正自我记忆必须提供 decidedBy");
    }
    let narrative = row.narrative;
    if (input.narrative !== undefined) {
      const normalized = normalizeNarrative(input.narrative);
      if (!normalized) {
        return fail(
          "INVALID_NARRATIVE",
          `narrative 必须是非空短文本（≤${MAX_NARRATIVE_CHARS} 字符）`,
        );
      }
      narrative = normalized;
    }
    if (
      containsUnverifiedRealWorldClaim(narrative) &&
      !(row.evidence_type === "reviewed_experience" && input.reviewed === true)
    ) {
      return fail(
        "UNVERIFIED_REAL_WORLD_CLAIM",
        "纠正文本提及现实世界行为但没有审核过的经历依据",
      );
    }
    let occurredAt = row.occurred_at;
    if (input.occurredAt !== undefined) {
      if (!isUtcMillis(input.occurredAt)) {
        return fail("INVALID_TIME", "occurredAt 必须是 UTC 毫秒非负安全整数");
      }
      occurredAt = input.occurredAt;
    }
    let eventRefs = parseJson(row.event_refs_json, []);
    if (input.eventRefs !== undefined) {
      const normalized = normalizeEventRefs(input.eventRefs);
      if (!normalized) {
        return fail("INVALID_EVENT_REFS", "eventRefs 必须是非空的事件引用列表");
      }
      eventRefs = normalized;
    }
    let subject = row.subject;
    if (input.subject !== undefined) {
      if (input.subject === null) subject = null;
      else if (isNonEmptyString(input.subject)) subject = input.subject.trim();
      else return fail("INVALID_SUBJECT", "subject 必须是非空字符串或 null");
    }
    let purposes = parseJson(row.purposes_json, []);
    if (input.purposes !== undefined) {
      const normalized = normalizePurposes(input.purposes);
      if (!normalized) return fail("INVALID_PURPOSES", "purposes 只能包含 prompt 和 recall");
      purposes = normalized;
    }
    let audience = parseJson(row.audience_json, {});
    if (input.audience !== undefined) {
      const normalized = normalizeAudience(input.audience, row.visibility === "persona");
      if (!normalized) {
        return fail("INVALID_AUDIENCE", "audience 必须是包含字符串数组的普通对象");
      }
      audience = normalized;
    }
    const changed =
      narrative !== row.narrative ||
      occurredAt !== row.occurred_at ||
      input.eventRefs !== undefined ||
      subject !== row.subject ||
      input.purposes !== undefined ||
      input.audience !== undefined;
    if (!changed) {
      return fail("NO_MEMORY_CHANGES", "纠正必须提供至少一个实际变更字段");
    }
    const nowMs = this.#nowMillis();
    const rev = row.rev + 1;
    db.prepare(
      `UPDATE persona_self_memory SET narrative = ?, occurred_at = ?, event_refs_json = ?,
       confirmation_status = 'corrected', subject = ?, purposes_json = ?,
       audience_json = ?, rev = ?, updated_at = ? WHERE memory_id = ?`,
    ).run(
      narrative,
      occurredAt,
      JSON.stringify(eventRefs),
      subject,
      JSON.stringify(purposes),
      JSON.stringify(audience),
      rev,
      nowMs,
      row.memory_id,
    );
    const updated = this.#getRow(db, row.memory_id);
    this.#writeRevisionFromRow(db, updated, {
      rev,
      changedAt: nowMs,
      changeKind: "correct",
      changedBy: input.decidedBy,
    });
    return ok({ changed: true, memory: this.#view(updated) });
  }

  get(memoryId) {
    if (!isNonEmptyString(memoryId)) {
      return fail("INVALID_MEMORY_ID", "memoryId 必须是非空字符串");
    }
    const row = this.#getRow(this.#db(), memoryId);
    if (!row) return fail("MEMORY_NOT_FOUND", `自我记忆 ${memoryId} 不存在`);
    return ok(this.#view(row));
  }

  revisions(memoryId) {
    if (!isNonEmptyString(memoryId)) {
      return fail("INVALID_MEMORY_ID", "memoryId 必须是非空字符串");
    }
    const db = this.#db();
    const exists = this.#getRow(db, memoryId);
    if (!exists) return fail("MEMORY_NOT_FOUND", `自我记忆 ${memoryId} 不存在`);
    const rows = db
      .prepare(
        "SELECT * FROM persona_self_memory_revisions WHERE memory_id = ? ORDER BY rev ASC",
      )
      .all(memoryId);
    return ok(rows.map((row) => this.#revisionView(row)));
  }

  list(filters = {}) {
    if (!isPlainObject(filters)) return fail("INVALID_INPUT", "filters 必须是对象");
    if (!isNonEmptyString(filters.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    const db = this.#db();
    const clauses = ["persona_id = ?"];
    const params = [filters.personaId];
    if (filters.status !== undefined) {
      if (!STATUSES.includes(filters.status)) {
        return fail("INVALID_MEMORY_STATUS", "未知自我记忆状态");
      }
      clauses.push("confirmation_status = ?");
      params.push(filters.status);
    }
    if (filters.visibility !== undefined) {
      if (!["persona", "scene"].includes(filters.visibility)) {
        return fail("INVALID_VISIBILITY", "visibility 必须是 persona 或 scene");
      }
      clauses.push("visibility = ?");
      params.push(filters.visibility);
    }
    if (filters.scopeKey !== undefined) {
      clauses.push("scope_key = ?");
      params.push(String(filters.scopeKey));
    }
    if (filters.subject !== undefined) {
      if (filters.subject === null) {
        clauses.push("subject IS NULL");
      } else if (isNonEmptyString(filters.subject)) {
        clauses.push("subject = ?");
        params.push(filters.subject);
      } else {
        return fail("INVALID_SUBJECT", "subject 必须是非空字符串或 null");
      }
    }
    const limit = normalizeLimit(filters.limit, 100);
    const rows = db
      .prepare(
        `SELECT * FROM persona_self_memory WHERE ${clauses.join(" AND ")}
         ORDER BY occurred_at DESC, created_at DESC, memory_id ASC LIMIT ?`,
      )
      .all(...params, limit);
    return ok(rows.map((row) => this.#view(row)));
  }

  /**
   * 供 03 按当前 subject / purpose / 场景可见性选择可回忆的自我记忆。
   * 只返回 confirmed / corrected；subject 过滤同时包含无 subject 的通用经历。
   */
  query(filters = {}) {
    if (!isPlainObject(filters)) return fail("INVALID_INPUT", "filters 必须是对象");
    if (!isNonEmptyString(filters.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    const purpose = filters.purpose ?? null;
    if (purpose !== null && !ALLOWED_PURPOSES.includes(purpose)) {
      return fail("INVALID_PURPOSE", "purpose 只能是 prompt 或 recall");
    }
    const visibility = filters.visibility ?? "persona";
    if (!["persona", "scene"].includes(visibility)) {
      return fail("INVALID_VISIBILITY", "visibility 必须是 persona 或 scene");
    }
    let scopeKey = null;
    if (visibility === "scene") {
      if (!isNonEmptyString(filters.scopeKey)) {
        return fail("SCENE_SCOPE_REQUIRED", "场景查询必须提供 scopeKey");
      }
      scopeKey = filters.scopeKey.trim();
    }
    if (
      filters.subject !== undefined &&
      filters.subject !== null &&
      !isNonEmptyString(filters.subject)
    ) {
      return fail("INVALID_SUBJECT", "subject 必须是非空字符串或 null");
    }
    const includePending = filters.includePending === true;
    const limit = normalizeLimit(filters.limit, 50);
    const db = this.#db();
    const statuses = includePending
      ? ["confirmed", "corrected", "pending"]
      : ["confirmed", "corrected"];
    const clauses = [
      "persona_id = ?",
      `confirmation_status IN (${statuses.map(() => "?").join(", ")})`,
    ];
    const params = [filters.personaId, ...statuses];
    if (visibility === "persona") {
      clauses.push("visibility = 'persona'");
    } else {
      clauses.push("(visibility = 'persona' OR (visibility = 'scene' AND scope_key = ?))");
      params.push(scopeKey);
    }
    if (filters.subject === null) {
      clauses.push("subject IS NULL");
    } else if (filters.subject !== undefined) {
      clauses.push("(subject = ? OR subject IS NULL)");
      params.push(filters.subject);
    }
    const rows = db
      .prepare(
        `SELECT * FROM persona_self_memory WHERE ${clauses.join(" AND ")}
         ORDER BY occurred_at DESC, created_at DESC, memory_id ASC LIMIT ?`,
      )
      .all(...params, Math.min(limit * 4, 800));
    const memories = [];
    for (const row of rows) {
      if (purpose !== null) {
        const purposes = parseJson(row.purposes_json, []);
        if (!purposes.includes(purpose)) continue;
      }
      memories.push(this.#view(row));
      if (memories.length >= limit) break;
    }
    return ok({
      personaId: filters.personaId,
      subject: filters.subject === undefined ? null : filters.subject,
      purpose,
      visibility,
      scopeKey,
      includePending,
      memories,
    });
  }

  async forgetBySource(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (!isNonEmptyString(input.sourceRef)) {
        return fail("INVALID_SOURCE_REF", "sourceRef 必须是非空字符串");
      }
      if (!isNonEmptyString(input.decidedBy)) {
        return fail("DECIDED_BY_REQUIRED", "按来源遗忘必须提供 decidedBy");
      }
      const sourceVersion =
        input.sourceVersion === undefined || input.sourceVersion === null
          ? null
          : String(input.sourceVersion);
      const clauses = ["source_ref = ?", "confirmation_status <> 'forgotten'"];
      const params = [input.sourceRef];
      if (input.personaId !== undefined) {
        clauses.push("persona_id = ?");
        params.push(input.personaId);
      }
      if (sourceVersion !== null) {
        clauses.push("source_version = ?");
        params.push(sourceVersion);
      }
      const rows = db
        .prepare(
          `SELECT * FROM persona_self_memory WHERE ${clauses.join(" AND ")}`,
        )
        .all(...params);
      const nowMs = this.#nowMillis();
      let forgotten = 0;
      for (const row of rows) {
        const rev = row.rev + 1;
        db.prepare(
          "UPDATE persona_self_memory SET confirmation_status = 'forgotten', rev = ?, updated_at = ? WHERE memory_id = ?",
        ).run(rev, nowMs, row.memory_id);
        const updated = this.#getRow(db, row.memory_id);
        this.#writeRevisionFromRow(db, updated, {
          rev,
          changedAt: nowMs,
          changeKind: "forget_source",
          changedBy: input.decidedBy,
        });
        forgotten += 1;
      }
      return ok({ forgotten, memoryIds: rows.map((row) => row.memory_id) });
    });
  }
}
