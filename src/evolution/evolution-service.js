/**
 * 06-Evolution：人格维度的周结算、稳定化、人工覆盖与撤销重放。
 *
 * 默认不自动应用任何变化（enabled=false）；默认慢速 step=0.02。所有写入在
 * SqliteStorage 的写屏障与同步事务中串行完成；B1/B2 并发提交同一维度时，
 * 调用方携带 expectedRev 即可得到 REV_CONFLICT，而不会发生丢失更新。
 *
 * 这里只使用已保存的记录重放：不调用模型、不重读聊天，也不伪造现实经历。
 * 自我记忆由 SelfMemoryService 维护，与数值维度共享同一 SQLite 主库。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import { ensureEvolutionSchema } from "../storage/migrations/018-evolution.js";
import {
  assertTimeZone,
  areConsecutiveWindows,
  localDateAt,
  weekWindowAt,
} from "./week.js";
import {
  SPEEDS,
  clamp01,
  computeWeekDelta,
  computeWindowResult,
  isUnitValue,
  meanRounded,
  normalizePolicy,
  parseTraitKey,
  round6,
  stepForSpeed,
} from "./policy.js";

const EPSILON = 1e-9;
const WINDOW_CHANGE_KINDS = ["evidence_delta", "baseline_pull"];
const DERIVED_CHANGE_KINDS = [
  ...WINDOW_CHANGE_KINDS,
  "stabilize",
  "stabilize_revoke",
  "replay",
];

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isUtcMillis(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJson(text, fallback) {
  if (typeof text !== "string" || text === "") return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function normalizeLimit(limit, fallback = 50, max = 500) {
  const value = Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
  return Math.min(value, max);
}

function optionalExpectedRevError(row, expectedRev) {
  if (expectedRev === undefined || expectedRev === null) return null;
  if (row.rev !== expectedRev) {
    return fail(
      "REV_CONFLICT",
      `维度 ${row.trait_key} 修订已变化：期望 ${expectedRev}，当前 ${row.rev}`,
    );
  }
  return null;
}

const UNSAFE_EVIDENCE_SOURCES = new Map([
  ["draft", ["UNDELIVERED_SOURCE", "未发出的草稿不构成真实经历"]],
  ["model_imagination", ["NOT_REAL_EXPERIENCE", "模型自我想象不构成真实经历"]],
  ["repetition", ["NOT_NEW_EXPERIENCE", "一次偶然复述不构成新经历"]],
  ["hearsay", ["NOT_NEW_EXPERIENCE", "转述传闻不构成可信的新经历"]],
  ["passive_response", ["PASSIVE_NOT_DIRECTIONAL", "被动回应不构成主动性/参与的正向证据"]],
  ["rate_limit", ["NOT_REAL_EXPERIENCE", "限流/失败响应不构成真实互动证据"]],
  ["disconnect", ["NOT_REAL_EXPERIENCE", "断开连接不构成真实互动证据"]],
]);

export class EvolutionService {
  #storage;
  #now;
  #timeZone;
  #policy;
  #enabled;
  #globalSpeed;
  #personaSpeeds = new Map();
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
    this.#timeZone = assertTimeZone(options.timeZone ?? "Asia/Shanghai");
    this.#policy = normalizePolicy(options.policy ?? {});
    const enabled = options.enabled ?? this.#policy.enabled;
    if (typeof enabled !== "boolean") {
      throw new TypeError("enabled must be a boolean");
    }
    const speed = options.speed ?? this.#policy.speed;
    if (!SPEEDS.includes(speed)) {
      throw new TypeError("speed must be paused, slow or normal");
    }
    this.#enabled = enabled;
    this.#globalSpeed = speed;
    if (options.personaSpeeds !== undefined) {
      if (!isPlainObject(options.personaSpeeds)) {
        throw new TypeError("personaSpeeds must be an object");
      }
      for (const [personaId, personaSpeed] of Object.entries(options.personaSpeeds)) {
        if (!isNonEmptyString(personaId)) {
          throw new TypeError("personaSpeeds keys must be non-empty persona ids");
        }
        if (!SPEEDS.includes(personaSpeed)) {
          throw new TypeError("personaSpeeds values must be paused, slow or normal");
        }
        this.#personaSpeeds.set(personaId, personaSpeed);
      }
    }
  }

  getPolicySnapshot() {
    return deepFreeze({
      ...this.#policy,
      pullFactors: { ...this.#policy.pullFactors },
    });
  }

  getRuntimeConfig() {
    return deepFreeze({
      enabled: this.#enabled,
      speed: this.#globalSpeed,
      personaSpeeds: Object.fromEntries(this.#personaSpeeds),
      timezone: this.#timeZone,
      policy: { ...this.#policy, pullFactors: { ...this.#policy.pullFactors } },
    });
  }

  setEnabled(enabled) {
    if (typeof enabled !== "boolean") throw new TypeError("enabled must be a boolean");
    this.#enabled = enabled;
  }

  setSpeed({ personaId = null, speed } = {}) {
    if (!SPEEDS.includes(speed)) {
      throw new TypeError("speed must be paused, slow or normal");
    }
    if (personaId === null || personaId === undefined) {
      this.#globalSpeed = speed;
      return;
    }
    if (!isNonEmptyString(personaId)) {
      throw new TypeError("personaId must be a non-empty string or null");
    }
    this.#personaSpeeds.set(personaId, speed);
  }

  #speedFor(personaId) {
    return this.#personaSpeeds.get(personaId) ?? this.#globalSpeed;
  }

  #pullFactor(traitType) {
    return this.#policy.pullFactors[traitType];
  }

  #nowMillis() {
    const value = this.#now();
    if (!isUtcMillis(value)) {
      throw new RangeError("now must return UTC milliseconds");
    }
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

  #traitContext(db, personaId, traitKey) {
    if (!isNonEmptyString(personaId)) {
      return { failure: fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串") };
    }
    const parsed = parseTraitKey(traitKey);
    if (!parsed.ok) return { failure: fail(parsed.code, parsed.message) };
    const row = db
      .prepare(
        "SELECT * FROM persona_traits WHERE persona_id = ? AND trait_key = ?",
      )
      .get(personaId, parsed.key);
    if (!row) {
      return {
        failure: fail("TRAIT_NOT_FOUND", `角色 ${personaId} 没有维度 ${parsed.key}`),
      };
    }
    return { key: parsed.key, parsed, row };
  }

  #activeOverride(db, personaId, traitKey) {
    return (
      db
        .prepare(
          "SELECT * FROM persona_manual_overrides WHERE persona_id = ? AND trait_key = ? AND active = 1",
        )
        .get(personaId, traitKey) ?? null
    );
  }

  #traitView(db, row) {
    const override = this.#activeOverride(db, row.persona_id, row.trait_key);
    const effective = override ? override.value : row.current;
    return {
      personaId: row.persona_id,
      traitKey: row.trait_key,
      traitType: row.trait_type,
      baselineRev: row.baseline_rev,
      packageValue: row.package_value,
      original: row.original,
      stable: row.stable,
      current: row.current,
      override: override
        ? {
            value: override.value,
            operator: override.operator,
            reason: override.reason,
            updatedAt: override.updated_at,
            rev: override.rev,
          }
        : null,
      effective,
      paused: Boolean(row.paused),
      lastWindow: row.last_window,
      rev: row.rev,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      relation: {
        autoDeltaFromOriginal: round6(row.current - row.original),
        autoDeltaFromStable: round6(row.current - row.stable),
        overrideDeltaFromProjection: override
          ? round6(override.value - row.current)
          : 0,
      },
    };
  }

  #evidenceView(row) {
    return {
      evidenceId: row.evidence_id,
      personaId: row.persona_id,
      traitKey: row.trait_key,
      episodeId: row.episode_id,
      sourceRef: row.source_ref,
      sourceVersion: row.source_version,
      identityId: row.identity_id,
      accountId: row.account_id,
      eventId: row.event_id,
      sign: row.sign,
      decision: row.decision,
      scope: row.scope,
      sceneRef: row.scene_ref,
      localDate: row.local_date,
      windowId: row.window_id,
      occurredAt: row.occurred_at,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
      decidedBy: row.decided_by,
      reason: row.reason,
      memoryId: row.memory_id,
      late: Boolean(row.late),
      sourceRefs: parseJson(row.source_refs_json, []),
      rev: row.rev,
    };
  }

  #windowView(row) {
    return {
      personaId: row.persona_id,
      traitKey: row.trait_key,
      windowId: row.window_id,
      windowStart: row.window_start,
      windowEnd: row.window_end,
      timezone: row.timezone,
      localDates: parseJson(row.local_dates_json, []),
      p: row.p,
      n: row.n,
      distinctDates: row.distinct_dates,
      qualifying: Boolean(row.qualifying),
      direction: row.direction,
      appliedSpeed: row.applied_speed,
      step: row.step,
      deltaD: row.delta_d,
      beforeValue: row.before_value,
      afterEvidence: row.after_evidence,
      pull: row.pull,
      nextValue: row.next_value,
      stableBefore: row.stable_before,
      stableAfter: row.stable_after,
      supportRef: row.support_ref,
      evidenceIds: parseJson(row.evidence_ids_json, []),
      status: row.status,
      replayRev: row.replay_rev,
      settledAt: row.settled_at,
    };
  }

  #changeView(row) {
    return {
      changeId: row.change_id,
      personaId: row.persona_id,
      traitKey: row.trait_key,
      kind: row.kind,
      windowId: row.window_id,
      delta: row.delta,
      appliedSpeed: row.applied_speed,
      supportRef: row.support_ref,
      beforeRev: row.before_rev,
      afterRev: row.after_rev,
      beforeValue: row.before_value,
      afterValue: row.after_value,
      status: row.status,
      details: parseJson(row.details_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #proposalView(row) {
    return {
      proposalId: row.proposal_id,
      personaId: row.persona_id,
      traitKey: row.trait_key,
      direction: row.direction,
      windowIds: parseJson(row.window_ids_json, []),
      weekly: parseJson(row.weekly_json, []),
      proposedStable: row.proposed_stable,
      baseTraitRev: row.base_trait_rev,
      baseStable: row.base_stable,
      status: row.status,
      decidedBy: row.decided_by,
      decidedAt: row.decided_at,
      reason: row.reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  #insertChange(db, input) {
    const changeId = `chg-${randomUUID()}`;
    const nowMs = input.createdAt ?? this.#nowMillis();
    db.prepare(
      `INSERT INTO persona_changes (
        change_id, persona_id, trait_key, kind, window_id, delta, applied_speed,
        support_ref, before_rev, after_rev, before_value, after_value, status,
        details_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      changeId,
      input.personaId,
      input.traitKey,
      input.kind,
      input.windowId ?? null,
      input.delta,
      input.appliedSpeed ?? null,
      input.supportRef ?? null,
      input.beforeRev,
      input.afterRev,
      input.beforeValue ?? null,
      input.afterValue ?? null,
      input.status ?? "applied",
      JSON.stringify(input.details ?? {}),
      nowMs,
      nowMs,
    );
    return { changeId, afterRev: input.afterRev, createdAt: nowMs };
  }

  #getTraitRow(db, personaId, traitKey) {
    return (
      db
        .prepare(
          "SELECT * FROM persona_traits WHERE persona_id = ? AND trait_key = ?",
        )
        .get(personaId, traitKey) ?? null
    );
  }

  // ---------------------------------------------------------------------------
  // 维度与运行时配置
  // ---------------------------------------------------------------------------

  async createTrait(input = {}) {
    return this.#write((db) => this.#createTraitSync(db, input));
  }

  #createTraitSync(db, input) {
    if (!isNonEmptyString(input.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    const parsed = parseTraitKey(input.traitKey);
    if (!parsed.ok) return fail(parsed.code, parsed.message);
    if (parsed.requiresReview && input.reviewed !== true) {
      return fail(
        "INTEREST_NOT_REVIEWED",
        `兴趣维度 ${parsed.key} 必须经过明确审核（reviewed:true）才能建立数值起点`,
      );
    }
    const base = input.original ?? input.value;
    if (base === undefined) {
      return fail(
        "TRAIT_VALUE_REQUIRED",
        "建立维度必须提供明确的 0..1 初始档位，不能默认 0.5",
      );
    }
    if (!isUnitValue(base)) {
      return fail("INVALID_TRAIT_VALUE", "初始档位必须是 0..1 之间的有限数值");
    }
    const original = round6(base);
    const stableValue = input.stable ?? input.current ?? original;
    const currentValue = input.current ?? stableValue;
    if (!isUnitValue(stableValue) || !isUnitValue(currentValue)) {
      return fail("INVALID_TRAIT_VALUE", "stable/current 必须是 0..1 之间的有限数值");
    }
    let baselineRev = null;
    if (input.baselineRev !== undefined && input.baselineRev !== null) {
      if (!isNonEmptyString(String(input.baselineRev))) {
        return fail("INVALID_BASELINE_REV", "baselineRev 必须是非空字符串");
      }
      baselineRev = String(input.baselineRev);
    }
    if (
      input.paused !== undefined &&
      typeof input.paused !== "boolean"
    ) {
      return fail("INVALID_PAUSED", "paused 必须是布尔值");
    }
    const existing = db
      .prepare(
        "SELECT 1 AS present FROM persona_traits WHERE persona_id = ? AND trait_key = ?",
      )
      .get(input.personaId, parsed.key);
    if (existing) {
      return fail("TRAIT_EXISTS", `角色 ${input.personaId} 已存在维度 ${parsed.key}`);
    }
    const nowMs = this.#nowMillis();
    db.prepare(
      `INSERT INTO persona_traits (
        persona_id, trait_key, trait_type, baseline_rev, original, package_value,
        initial_stable, stable, initial_current, current, last_window, paused,
        rev, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, ?, ?)`,
    ).run(
      input.personaId,
      parsed.key,
      parsed.type,
      baselineRev,
      original,
      original,
      round6(stableValue),
      round6(stableValue),
      round6(currentValue),
      round6(currentValue),
      input.paused ? 1 : 0,
      nowMs,
      nowMs,
    );
    const row = this.#getTraitRow(db, input.personaId, parsed.key);
    return ok(this.#traitView(db, row));
  }

  getTrait(personaId, traitKey) {
    const db = this.#db();
    const context = this.#traitContext(db, personaId, traitKey);
    if (context.failure) return context.failure;
    return ok(this.#traitView(db, context.row));
  }

  listTraits(personaId) {
    if (!isNonEmptyString(personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    const db = this.#db();
    const rows = db
      .prepare(
        "SELECT * FROM persona_traits WHERE persona_id = ? ORDER BY trait_key ASC",
      )
      .all(personaId);
    return ok(rows.map((row) => this.#traitView(db, row)));
  }

  /**
   * 05 读取已确认可用参数与版本的快照。返回深冻结对象；之后的变更不会修改
   * 已交给本轮调用的快照，因此只在后续轮次生效。
   */
  current(personaId, packageRev = null) {
    if (!isNonEmptyString(personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    if (packageRev !== null && packageRev !== undefined && !isNonEmptyString(String(packageRev))) {
      return fail("INVALID_PACKAGE_REV", "packageRev 必须是非空字符串或 null");
    }
    const db = this.#db();
    const rows = db
      .prepare(
        "SELECT * FROM persona_traits WHERE persona_id = ? ORDER BY trait_key ASC",
      )
      .all(personaId);
    const traits = {};
    for (const row of rows) {
      const view = this.#traitView(db, row);
      traits[row.trait_key] = {
        traitType: row.trait_type,
        original: view.original,
        stable: view.stable,
        current: view.current,
        override: view.override ? view.override.value : null,
        effective: view.effective,
        rev: view.rev,
        baselineRev: view.baselineRev,
        packageValue: view.packageValue,
        paused: view.paused,
      };
    }
    const snapshot = {
      personaId,
      packageRev: packageRev === undefined ? null : packageRev,
      generatedAt: this.#nowMillis(),
      traits,
    };
    return ok(deepFreeze(snapshot));
  }

  async setTraitPaused(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (typeof input.paused !== "boolean") {
        return fail("INVALID_PAUSED", "paused 必须是布尔值");
      }
      const context = this.#traitContext(db, input.personaId, input.traitKey);
      if (context.failure) return context.failure;
      const conflict = optionalExpectedRevError(context.row, input.expectedRev);
      if (conflict) return conflict;
      if (Boolean(context.row.paused) === input.paused) {
        return ok({ changed: false, trait: this.#traitView(db, context.row) });
      }
      const nowMs = this.#nowMillis();
      const rev = context.row.rev + 1;
      db.prepare(
        "UPDATE persona_traits SET paused = ?, rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
      ).run(input.paused ? 1 : 0, rev, nowMs, context.row.persona_id, context.row.trait_key);
      const change = this.#insertChange(db, {
        personaId: context.row.persona_id,
        traitKey: context.row.trait_key,
        kind: input.paused ? "pause" : "resume",
        windowId: null,
        delta: 0,
        appliedSpeed: null,
        supportRef: input.actor ?? null,
        beforeRev: context.row.rev,
        afterRev: rev,
        beforeValue: context.row.current,
        afterValue: context.row.current,
        details: {
          paused: input.paused,
          reason: input.reason ?? null,
          actor: input.actor ?? null,
        },
        createdAt: nowMs,
      });
      const updated = this.#getTraitRow(db, context.row.persona_id, context.row.trait_key);
      return ok({
        changed: true,
        trait: this.#traitView(db, updated),
        change: this.#changeView(
          db.prepare("SELECT * FROM persona_changes WHERE change_id = ?").get(change.changeId),
        ),
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 证据
  // ---------------------------------------------------------------------------

  async recordEvidence(input = {}) {
    return this.#write((db) => this.#recordEvidenceSync(db, input));
  }

  #recordEvidenceSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    const context = this.#traitContext(db, input.personaId, input.traitKey);
    if (context.failure) return context.failure;
    const trait = context.row;

    if (!isNonEmptyString(input.episodeId)) {
      return fail("INVALID_EPISODE_ID", "episodeId 必须是非空字符串");
    }
    if (!isNonEmptyString(input.sourceRef)) {
      return fail("INVALID_SOURCE_REF", "sourceRef 必须是非空字符串");
    }
    if (input.sign !== 1 && input.sign !== -1) {
      return fail("INVALID_SIGN", "sign 必须是 1（正向）或 -1（负向）");
    }
    const occurredAt = input.occurredAt ?? input.time;
    if (!isUtcMillis(occurredAt)) {
      return fail("INVALID_TIME", "occurredAt/time 必须是 UTC 毫秒非负安全整数");
    }
    const decision = input.decision ?? "approved";
    if (!["pending", "approved", "rejected"].includes(decision)) {
      return fail("INVALID_DECISION", "decision 必须是 pending、approved 或 rejected");
    }
    const sourceType = input.sourceType ?? "reviewed_interaction";
    if (input.debug === true || sourceType === "debug") {
      return fail("DEBUG_SOURCE", "调试/演示表达不写入正常演化库");
    }
    if (input.restricted === true) {
      return fail("RESTRICTED_SOURCE", "受限材料不进入人格数值演化");
    }
    const unsafe = UNSAFE_EVIDENCE_SOURCES.get(sourceType);
    if (unsafe) return fail(unsafe[0], unsafe[1]);
    if (input.delivered !== true) {
      return fail("UNDELIVERED_SOURCE", "未真实送达的内容不构成演化证据");
    }
    if (input.scope !== undefined && input.scope !== "persona") {
      return fail(
        "SCENE_EVIDENCE_NOT_PERSONA",
        "私有/场景经历只保留为原场景自我记忆，不进入人格级数值学习",
      );
    }

    const observation = {
      sourceRef: input.sourceRef,
      sourceVersion: input.sourceVersion ?? null,
      identityId: input.identityId ?? null,
      accountId: input.accountId ?? null,
      eventId: input.eventId ?? null,
      sourceType,
    };

    const existing = db
      .prepare(
        "SELECT * FROM persona_evidence WHERE persona_id = ? AND trait_key = ? AND episode_id = ?",
      )
      .get(trait.persona_id, context.key, input.episodeId);
    if (existing) {
      const refs = parseJson(existing.source_refs_json, []);
      const same = refs.some(
        (ref) =>
          ref.sourceRef === observation.sourceRef &&
          (ref.sourceVersion ?? null) === observation.sourceVersion &&
          (ref.accountId ?? null) === observation.accountId &&
          (ref.identityId ?? null) === observation.identityId,
      );
      if (!same) {
        refs.push(observation);
        db.prepare(
          "UPDATE persona_evidence SET source_refs_json = ?, rev = rev + 1 WHERE evidence_id = ?",
        ).run(JSON.stringify(refs), existing.evidence_id);
      }
      const updated = db
        .prepare("SELECT * FROM persona_evidence WHERE evidence_id = ?")
        .get(existing.evidence_id);
      return ok({
        duplicate: true,
        counted: false,
        evidence: this.#evidenceView(updated),
      });
    }

    const window = weekWindowAt(occurredAt, this.#timeZone);
    const localDate = localDateAt(occurredAt, this.#timeZone);
    const late =
      Boolean(trait.last_window && window.windowId <= trait.last_window) ||
      Boolean(trait.paused);
    const nowMs = this.#nowMillis();
    const evidenceId = `ev-${randomUUID()}`;
    const refs = [observation];
    db.prepare(
      `INSERT INTO persona_evidence (
        evidence_id, persona_id, trait_key, episode_id, source_ref, source_version,
        identity_id, account_id, event_id, sign, decision, scope, scene_ref,
        local_date, window_id, occurred_at, created_at, decided_at, decided_by,
        reason, memory_id, late, source_refs_json, rev
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'persona', NULL, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 0)`,
    ).run(
      evidenceId,
      trait.persona_id,
      context.key,
      input.episodeId,
      input.sourceRef,
      input.sourceVersion ?? null,
      input.identityId ?? null,
      input.accountId ?? null,
      input.eventId ?? null,
      input.sign,
      decision,
      localDate,
      window.windowId,
      occurredAt,
      nowMs,
      decision === "pending" ? null : nowMs,
      input.memoryId ?? null,
      late ? 1 : 0,
      JSON.stringify(refs),
    );
    const row = db
      .prepare("SELECT * FROM persona_evidence WHERE evidence_id = ?")
      .get(evidenceId);
    return ok({
      duplicate: false,
      counted: decision === "approved" && !late,
      late,
      windowId: window.windowId,
      evidence: this.#evidenceView(row),
    });
  }

  async decideEvidence(input = {}) {
    return this.#write((db) => this.#decideEvidenceSync(db, input));
  }

  async confirmEvidence(input = {}) {
    const decision = input.decision ?? "approved";
    if (!["approved", "rejected"].includes(decision)) {
      return fail("INVALID_DECISION", "confirmEvidence 只接受 approved 或 rejected");
    }
    return this.decideEvidence({ ...input, decision });
  }

  async revokeEvidence(input = {}) {
    return this.decideEvidence({ ...input, decision: "invalidated" });
  }

  #decideEvidenceSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    if (!isNonEmptyString(input.evidenceId)) {
      return fail("INVALID_EVIDENCE_ID", "evidenceId 必须是非空字符串");
    }
    const decision = input.decision;
    if (!["approved", "rejected", "invalidated"].includes(decision)) {
      return fail("INVALID_DECISION", "decision 必须是 approved、rejected 或 invalidated");
    }
    const evidence = db
      .prepare("SELECT * FROM persona_evidence WHERE evidence_id = ?")
      .get(input.evidenceId);
    if (!evidence) return fail("EVIDENCE_NOT_FOUND", `证据 ${input.evidenceId} 不存在`);
    if (input.expectedRev !== undefined && input.expectedRev !== null && evidence.rev !== input.expectedRev) {
      return fail(
        "REV_CONFLICT",
        `证据 ${input.evidenceId} 修订已变化：期望 ${input.expectedRev}，当前 ${evidence.rev}`,
      );
    }
    if (evidence.decision === decision) {
      return ok({
        changed: false,
        evidence: this.#evidenceView(evidence),
        replay: null,
      });
    }
    if (evidence.decision === "invalidated") {
      return fail("EVIDENCE_INVALIDATED", "已撤销的证据不能重新确认");
    }
    const trait = this.#getTraitRow(db, evidence.persona_id, evidence.trait_key);
    if (!trait) {
      return fail("TRAIT_NOT_FOUND", "证据所属维度不存在");
    }
    const wasCounted =
      evidence.decision === "approved" &&
      !evidence.late &&
      Boolean(trait.last_window && evidence.window_id <= trait.last_window);
    const nowMs = this.#nowMillis();
    let late = evidence.late;
    if (decision === "approved") {
      late =
        Boolean(trait.last_window && evidence.window_id <= trait.last_window) ||
        Boolean(trait.paused)
          ? 1
          : 0;
    }
    db.prepare(
      `UPDATE persona_evidence SET decision = ?, late = ?, decided_at = ?, decided_by = ?,
       reason = ?, rev = rev + 1 WHERE evidence_id = ?`,
    ).run(
      decision,
      late,
      nowMs,
      input.decidedBy ?? null,
      input.reason ?? null,
      input.evidenceId,
    );
    const updated = db
      .prepare("SELECT * FROM persona_evidence WHERE evidence_id = ?")
      .get(input.evidenceId);
    let replay = null;
    if (wasCounted && decision !== "approved") {
      const latestTrait = this.#getTraitRow(db, trait.persona_id, trait.trait_key);
      replay = this.#replayTrait(db, latestTrait, {
        reason: `evidence_${decision}:${input.evidenceId}${input.reason ? `:${input.reason}` : ""}`,
        nowMs,
        actor: input.decidedBy ?? null,
      });
    }
    return ok({
      changed: true,
      evidence: this.#evidenceView(updated),
      replay: replay
        ? {
            changed: replay.changed,
            trait: replay.trait,
            current: replay.current,
            stable: replay.stable,
          }
        : null,
    });
  }

  async revokeBySource(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (!isNonEmptyString(input.sourceRef)) {
        return fail("INVALID_SOURCE_REF", "sourceRef 必须是非空字符串");
      }
      if (input.personaId !== undefined && !isNonEmptyString(input.personaId)) {
        return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
      }
      const sourceRef = input.sourceRef;
      const sourceVersion =
        input.sourceVersion === undefined || input.sourceVersion === null
          ? undefined
          : String(input.sourceVersion);
      const nowMs = this.#nowMillis();
      const rows = input.personaId
        ? db
            .prepare("SELECT * FROM persona_evidence WHERE persona_id = ?")
            .all(input.personaId)
        : db.prepare("SELECT * FROM persona_evidence").all();
      const refMatches = (ref) =>
        ref &&
        ref.sourceRef === sourceRef &&
        (sourceVersion === undefined || (ref.sourceVersion ?? null) === sourceVersion);
      let revoked = 0;
      let observationsRemoved = 0;
      const touched = new Map();
      const markTrait = (row, counted) => {
        const key = `${row.persona_id}\u0000${row.trait_key}`;
        const current = touched.get(key) ?? {
          personaId: row.persona_id,
          traitKey: row.trait_key,
          needsReplay: false,
        };
        current.needsReplay = current.needsReplay || counted;
        touched.set(key, current);
      };
      for (const row of rows) {
        const primaryMatch =
          row.source_ref === sourceRef &&
          (sourceVersion === undefined || (row.source_version ?? null) === sourceVersion);
        if (primaryMatch) {
          if (row.decision === "invalidated") continue;
          const trait = this.#getTraitRow(db, row.persona_id, row.trait_key);
          const counted =
            row.decision === "approved" &&
            !row.late &&
            Boolean(trait?.last_window && row.window_id <= trait.last_window);
          db.prepare(
            `UPDATE persona_evidence SET decision = 'invalidated', decided_at = ?, decided_by = ?,
             reason = ?, rev = rev + 1 WHERE evidence_id = ?`,
          ).run(
            nowMs,
            input.decidedBy ?? null,
            input.reason ?? null,
            row.evidence_id,
          );
          revoked += 1;
          markTrait(row, counted);
          continue;
        }
        const refs = parseJson(row.source_refs_json, []);
        const filtered = refs.filter((ref) => !refMatches(ref));
        if (filtered.length !== refs.length) {
          observationsRemoved += refs.length - filtered.length;
          db.prepare(
            "UPDATE persona_evidence SET source_refs_json = ?, rev = rev + 1 WHERE evidence_id = ?",
          ).run(JSON.stringify(filtered), row.evidence_id);
        }
      }
      const replays = [];
      for (const item of touched.values()) {
        if (!item.needsReplay) continue;
        const trait = this.#getTraitRow(db, item.personaId, item.traitKey);
        if (!trait) continue;
        const replay = this.#replayTrait(db, trait, {
          reason: `revoke_source:${sourceRef}${sourceVersion !== undefined ? `@${sourceVersion}` : ""}${input.reason ? `:${input.reason}` : ""}`,
          nowMs,
          actor: input.decidedBy ?? null,
        });
        replays.push({
          personaId: item.personaId,
          traitKey: item.traitKey,
          ...replay,
        });
      }
      return ok({
        revoked,
        observationsRemoved,
        replays,
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 周结算
  // ---------------------------------------------------------------------------

  async settleWindow(input = {}) {
    return this.#write((db) => this.#settleWindowSync(db, input));
  }

  #settleWindowSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    const nowMs = input.now === undefined ? this.#nowMillis() : input.now;
    if (!isUtcMillis(nowMs)) {
      return fail("INVALID_TIME", "now 必须是 UTC 毫秒非负安全整数");
    }
    const context = this.#traitContext(db, input.personaId, input.traitKey);
    if (context.failure) return context.failure;
    if (!this.#enabled) {
      return ok({
        settled: false,
        skipped: true,
        reason: "disabled",
        trait: this.#traitView(db, context.row),
      });
    }
    const trait = context.row;
    if (trait.paused) {
      return ok({
        settled: false,
        skipped: true,
        reason: "trait_paused",
        trait: this.#traitView(db, trait),
      });
    }
    const speed = this.#speedFor(trait.persona_id);
    if (speed === "paused") {
      return ok({
        settled: false,
        skipped: true,
        reason: "paused",
        trait: this.#traitView(db, trait),
      });
    }
    const window = weekWindowAt(nowMs, this.#timeZone);
    if (trait.last_window) {
      if (trait.last_window === window.windowId) {
        return ok({
          settled: false,
          alreadySettled: true,
          windowId: window.windowId,
          trait: this.#traitView(db, trait),
        });
      }
      if (window.windowId < trait.last_window) {
        return fail(
          "WINDOW_OUT_OF_ORDER",
          `当前周 ${window.windowId} 早于已结算周 ${trait.last_window}，不能倒序结算`,
        );
      }
    }
    const conflict = optionalExpectedRevError(trait, input.expectedRev);
    if (conflict) return conflict;

    const evidenceRows = db
      .prepare(
        `SELECT * FROM persona_evidence
         WHERE persona_id = ? AND trait_key = ? AND window_id = ?
           AND decision = 'approved' AND late = 0 AND scope = 'persona'
         ORDER BY occurred_at ASC, evidence_id ASC`,
      )
      .all(trait.persona_id, context.key, window.windowId);
    let p = 0;
    let n = 0;
    const dates = new Set();
    for (const row of evidenceRows) {
      if (row.sign === 1) p += 1;
      else n += 1;
      dates.add(row.local_date);
    }
    const delta = computeWeekDelta({
      p,
      n,
      distinctDateCount: dates.size,
      speed,
      policy: this.#policy,
    });
    const result = computeWindowResult({
      x: trait.current,
      stable: trait.stable,
      d: delta.d,
      direction: delta.direction,
      qualifying: delta.qualifying,
      pullFactor: this.#pullFactor(trait.trait_type),
      deadband: this.#policy.deadband,
    });
    const evidenceDelta = round6(result.y - trait.current);
    const pullDelta = round6(result.next - result.y);
    const hasDelta =
      Math.abs(evidenceDelta) > EPSILON || Math.abs(pullDelta) > EPSILON;
    const windowStatus = hasDelta ? "applied" : "noop";
    const evidenceIds = evidenceRows.map((row) => row.evidence_id);
    const supportRef = `window:${window.windowId}`;
    const nowWrite = nowMs;

    db.prepare(
      `INSERT INTO persona_windows (
        persona_id, trait_key, window_id, window_start, window_end, timezone,
        local_dates_json, p, n, distinct_dates, qualifying, direction,
        applied_speed, step, delta_d, before_value, after_evidence, pull,
        next_value, stable_before, stable_after, support_ref, evidence_ids_json,
        status, replay_rev, settled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    ).run(
      trait.persona_id,
      context.key,
      window.windowId,
      window.start,
      window.end,
      this.#timeZone,
      JSON.stringify(dates.size > 0 ? [...dates].sort() : []),
      p,
      n,
      dates.size,
      delta.qualifying ? 1 : 0,
      delta.direction,
      speed,
      delta.step,
      delta.d,
      trait.current,
      result.y,
      result.pull,
      result.next,
      trait.stable,
      trait.stable,
      supportRef,
      JSON.stringify(evidenceIds),
      windowStatus,
      nowWrite,
    );

    let rev = trait.rev;
    if (Math.abs(evidenceDelta) > EPSILON) {
      const change = this.#insertChange(db, {
        personaId: trait.persona_id,
        traitKey: context.key,
        kind: "evidence_delta",
        windowId: window.windowId,
        delta: evidenceDelta,
        appliedSpeed: speed,
        supportRef: `${supportRef}#evidence`,
        beforeRev: rev,
        afterRev: rev + 1,
        beforeValue: trait.current,
        afterValue: result.y,
        details: {
          windowId: window.windowId,
          p,
          n,
          distinctDates: dates.size,
          qualifying: delta.qualifying,
          direction: delta.direction,
          step: delta.step,
          d: delta.d,
          sameDirectionSupport: result.sameDirectionSupport,
          evidenceIds,
        },
        createdAt: nowWrite,
      });
      rev = change.afterRev;
    }
    if (Math.abs(pullDelta) > EPSILON) {
      const change = this.#insertChange(db, {
        personaId: trait.persona_id,
        traitKey: context.key,
        kind: "baseline_pull",
        windowId: window.windowId,
        delta: pullDelta,
        appliedSpeed: speed,
        supportRef: `${supportRef}#baseline`,
        beforeRev: rev,
        afterRev: rev + 1,
        beforeValue: result.y,
        afterValue: result.next,
        details: {
          windowId: window.windowId,
          pull: result.pull,
          y: result.y,
          next: result.next,
          stable: trait.stable,
          deadband: this.#policy.deadband,
          pullFactor: this.#pullFactor(trait.trait_type),
          sameDirectionSupport: result.sameDirectionSupport,
        },
        createdAt: nowWrite,
      });
      rev = change.afterRev;
    }

    const updated = db
      .prepare(
        "SELECT * FROM persona_traits WHERE persona_id = ? AND trait_key = ?",
      )
      .get(trait.persona_id, context.key);
    db.prepare(
      "UPDATE persona_traits SET current = ?, rev = ?, last_window = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
    ).run(result.next, rev, window.windowId, nowWrite, trait.persona_id, context.key);
    const traitAfter = this.#getTraitRow(db, trait.persona_id, context.key);
    const proposalRow = this.#maybeCreateProposal(db, traitAfter, nowWrite);
    const windowRow = db
      .prepare(
        "SELECT * FROM persona_windows WHERE persona_id = ? AND trait_key = ? AND window_id = ?",
      )
      .get(trait.persona_id, context.key, window.windowId);
    const changes = db
      .prepare(
        "SELECT * FROM persona_changes WHERE persona_id = ? AND trait_key = ? AND window_id = ? ORDER BY after_rev ASC",
      )
      .all(trait.persona_id, context.key, window.windowId);
    return ok({
      settled: true,
      windowId: window.windowId,
      window: this.#windowView(windowRow),
      changes: changes.map((row) => this.#changeView(row)),
      trait: this.#traitView(db, traitAfter),
      proposal: proposalRow ? this.#proposalView(proposalRow) : null,
      summary: {
        p,
        n,
        distinctDates: dates.size,
        qualifying: delta.qualifying,
        direction: delta.direction,
        step: delta.step,
        d: delta.d,
        y: result.y,
        pull: result.pull,
        next: result.next,
        stable: trait.stable,
        evidenceIds,
      },
      _previousTraitCreated: Boolean(updated),
    });
  }

  // ---------------------------------------------------------------------------
  // 稳定化提案
  // ---------------------------------------------------------------------------

  #proposalBasis(db, trait, proposal) {
    const windowIds = parseJson(proposal.window_ids_json, []);
    if (!Array.isArray(windowIds) || windowIds.length !== this.#policy.stabilizeWeeks) {
      return { valid: false, reason: "窗口数量不符合稳定化周期" };
    }
    const rows = [];
    let previous = null;
    for (const windowId of windowIds) {
      const row = db
        .prepare(
          "SELECT * FROM persona_windows WHERE persona_id = ? AND trait_key = ? AND window_id = ?",
        )
        .get(trait.persona_id, trait.trait_key, windowId);
      if (
        !row ||
        row.status === "revoked" ||
        !row.qualifying ||
        row.direction === 0 ||
        row.direction !== proposal.direction
      ) {
        return { valid: false, reason: "存在不再合格或方向不同的窗口" };
      }
      if (previous && !areConsecutiveWindows(previous.window_id, row.window_id)) {
        return { valid: false, reason: "稳定化窗口不是连续自然周" };
      }
      rows.push(row);
      previous = row;
    }
    const last = rows[rows.length - 1];
    const offset = Math.abs(round6(last.next_value - last.stable_after));
    if (offset + EPSILON < this.#policy.stabilizeMinOffset) {
      return { valid: false, reason: "偏移未达到稳定化阈值" };
    }
    return { valid: true, rows, windowIds };
  }

  #maybeCreateProposal(db, trait, nowMs) {
    const pending = db
      .prepare(
        "SELECT 1 AS present FROM persona_stabilization_proposals WHERE persona_id = ? AND trait_key = ? AND status = 'pending'",
      )
      .get(trait.persona_id, trait.trait_key);
    if (pending) return null;
    const rows = db
      .prepare(
        `SELECT * FROM persona_windows
         WHERE persona_id = ? AND trait_key = ? AND status IN ('applied', 'noop')
         ORDER BY window_start DESC LIMIT ?`,
      )
      .all(trait.persona_id, trait.trait_key, this.#policy.stabilizeWeeks);
    if (rows.length < this.#policy.stabilizeWeeks) return null;
    const asc = [...rows].reverse();
    const direction = asc[0].direction;
    if (direction === 0) return null;
    for (let index = 0; index < asc.length; index += 1) {
      const row = asc[index];
      if (!row.qualifying || row.direction === 0 || row.direction !== direction) {
        return null;
      }
      if (
        index > 0 &&
        !areConsecutiveWindows(asc[index - 1].window_id, row.window_id)
      ) {
        return null;
      }
    }
    const last = asc[asc.length - 1];
    if (
      Math.abs(round6(last.next_value - last.stable_after)) + EPSILON <
      this.#policy.stabilizeMinOffset
    ) {
      return null;
    }
    const windowIds = asc.map((row) => row.window_id);
    const windowIdsJson = JSON.stringify(windowIds);
    const acceptedSame = db
      .prepare(
        "SELECT 1 AS present FROM persona_stabilization_proposals WHERE persona_id = ? AND trait_key = ? AND status = 'accepted' AND window_ids_json = ?",
      )
      .get(trait.persona_id, trait.trait_key, windowIdsJson);
    if (acceptedSame) return null;
    const rejectedSame = db
      .prepare(
        "SELECT 1 AS present FROM persona_stabilization_proposals WHERE persona_id = ? AND trait_key = ? AND status = 'rejected' AND window_ids_json = ?",
      )
      .get(trait.persona_id, trait.trait_key, windowIdsJson);
    if (rejectedSame) return null;
    const weekly = asc.map((row) => ({
      windowId: row.window_id,
      direction: row.direction,
      p: row.p,
      n: row.n,
      qualifying: Boolean(row.qualifying),
      deltaD: row.delta_d,
      nextValue: row.next_value,
      stableBefore: row.stable_before,
      stableAfter: row.stable_after,
      offset: round6(row.next_value - row.stable_after),
      settledAt: row.settled_at,
    }));
    const proposedStable = meanRounded(asc.map((row) => row.next_value));
    const proposalId = `prop-${randomUUID()}`;
    db.prepare(
      `INSERT INTO persona_stabilization_proposals (
        proposal_id, persona_id, trait_key, direction, window_ids_json, weekly_json,
        proposed_stable, base_trait_rev, base_stable, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(
      proposalId,
      trait.persona_id,
      trait.trait_key,
      direction,
      windowIdsJson,
      JSON.stringify(weekly),
      proposedStable,
      trait.rev,
      trait.stable,
      nowMs,
      nowMs,
    );
    return db
      .prepare(
        "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
      )
      .get(proposalId);
  }

  async acceptStabilization(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (!isNonEmptyString(input.proposalId)) {
        return fail("INVALID_PROPOSAL_ID", "proposalId 必须是非空字符串");
      }
      const proposal = db
        .prepare(
          "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
        )
        .get(input.proposalId);
      if (!proposal) return fail("PROPOSAL_NOT_FOUND", "稳定化提案不存在");
      if (proposal.status !== "pending") {
        return fail(
          "PROPOSAL_NOT_PENDING",
          `稳定化提案状态为 ${proposal.status}，不能确认`,
        );
      }
      const trait = this.#getTraitRow(db, proposal.persona_id, proposal.trait_key);
      if (!trait) return fail("TRAIT_NOT_FOUND", "提案所属维度不存在");
      const conflict = optionalExpectedRevError(trait, input.expectedRev);
      if (conflict) return conflict;
      const basis = this.#proposalBasis(db, trait, proposal);
      const nowMs = this.#nowMillis();
      if (!basis.valid) {
        db.prepare(
          "UPDATE persona_stabilization_proposals SET status = 'invalidated', reason = ?, updated_at = ? WHERE proposal_id = ?",
        ).run(`basis_lost:${basis.reason}`, nowMs, proposal.proposal_id);
        const updatedProposal = db
          .prepare(
            "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
          )
          .get(proposal.proposal_id);
        return fail(
          "STALE_PROPOSAL",
          `稳定化提案依据已失效：${basis.reason}（提案已标记 invalidated）`,
        );
      }
      const newStable = meanRounded(basis.rows.map((row) => row.next_value));
      const oldStable = trait.stable;
      const rev = trait.rev + 1;
      const change = this.#insertChange(db, {
        personaId: trait.persona_id,
        traitKey: trait.trait_key,
        kind: "stabilize",
        windowId: basis.windowIds[basis.windowIds.length - 1],
        delta: round6(newStable - oldStable),
        appliedSpeed: null,
        supportRef: proposal.proposal_id,
        beforeRev: trait.rev,
        afterRev: rev,
        beforeValue: oldStable,
        afterValue: newStable,
        details: {
          proposalId: proposal.proposal_id,
          windowIds: basis.windowIds,
          direction: proposal.direction,
          oldStable,
          newStable,
          proposedStable: proposal.proposed_stable,
          weekly: parseJson(proposal.weekly_json, []),
          decidedBy: input.decidedBy ?? null,
        },
        createdAt: nowMs,
      });
      db.prepare(
        "UPDATE persona_traits SET stable = ?, rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
      ).run(newStable, rev, nowMs, trait.persona_id, trait.trait_key);
      db.prepare(
        "UPDATE persona_stabilization_proposals SET status = 'accepted', decided_by = ?, decided_at = ?, reason = ?, updated_at = ? WHERE proposal_id = ?",
      ).run(
        input.decidedBy ?? null,
        nowMs,
        input.reason ?? null,
        nowMs,
        proposal.proposal_id,
      );
      const updatedTrait = this.#getTraitRow(db, trait.persona_id, trait.trait_key);
      const updatedProposal = db
        .prepare(
          "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
        )
        .get(proposal.proposal_id);
      return ok({
        trait: this.#traitView(db, updatedTrait),
        proposal: this.#proposalView(updatedProposal),
        change: this.#changeView(
          db.prepare("SELECT * FROM persona_changes WHERE change_id = ?").get(change.changeId),
        ),
      });
    });
  }

  async rejectStabilization(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (!isNonEmptyString(input.proposalId)) {
        return fail("INVALID_PROPOSAL_ID", "proposalId 必须是非空字符串");
      }
      const proposal = db
        .prepare(
          "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
        )
        .get(input.proposalId);
      if (!proposal) return fail("PROPOSAL_NOT_FOUND", "稳定化提案不存在");
      if (proposal.status !== "pending") {
        return fail(
          "PROPOSAL_NOT_PENDING",
          `稳定化提案状态为 ${proposal.status}，不能拒绝`,
        );
      }
      const trait = this.#getTraitRow(db, proposal.persona_id, proposal.trait_key);
      if (!trait) return fail("TRAIT_NOT_FOUND", "提案所属维度不存在");
      const conflict = optionalExpectedRevError(trait, input.expectedRev);
      if (conflict) return conflict;
      const nowMs = this.#nowMillis();
      db.prepare(
        "UPDATE persona_stabilization_proposals SET status = 'rejected', decided_by = ?, decided_at = ?, reason = ?, updated_at = ? WHERE proposal_id = ?",
      ).run(
        input.decidedBy ?? null,
        nowMs,
        input.reason ?? null,
        nowMs,
        proposal.proposal_id,
      );
      const updatedProposal = db
        .prepare(
          "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
        )
        .get(proposal.proposal_id);
      return ok({
        trait: this.#traitView(db, trait),
        proposal: this.#proposalView(updatedProposal),
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 人工覆盖
  // ---------------------------------------------------------------------------

  async setManualOverride(input = {}) {
    return this.#write((db) => this.#setManualOverrideSync(db, input));
  }

  #setManualOverrideSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    const context = this.#traitContext(db, input.personaId, input.traitKey);
    if (context.failure) return context.failure;
    const trait = context.row;
    const conflict = optionalExpectedRevError(trait, input.expectedRev);
    if (conflict) return conflict;
    if (input.value === null || input.value === undefined) {
      return this.#clearManualOverrideSync(db, input);
    }
    if (!isUnitValue(input.value)) {
      return fail("INVALID_OVERRIDE_VALUE", "人工覆盖值必须是 0..1 之间的有限数值");
    }
    const newValue = round6(input.value);
    const existing = db
      .prepare(
        "SELECT * FROM persona_manual_overrides WHERE persona_id = ? AND trait_key = ?",
      )
      .get(trait.persona_id, context.key);
    const nowMs = this.#nowMillis();
    if (existing && existing.active && round6(existing.value) === newValue) {
      db.prepare(
        "UPDATE persona_manual_overrides SET operator = ?, reason = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
      ).run(
        input.operator ?? existing.operator,
        input.reason ?? existing.reason,
        nowMs,
        trait.persona_id,
        context.key,
      );
      return ok({
        changed: false,
        trait: this.#traitView(
          db,
          this.#getTraitRow(db, trait.persona_id, context.key),
        ),
        change: null,
      });
    }
    const oldOverride = existing && existing.active ? existing.value : null;
    const oldEffective = oldOverride ?? trait.current;
    const overrideRev = existing ? existing.rev + 1 : 1;
    const createdAt = existing ? existing.created_at : nowMs;
    db.prepare(
      `INSERT INTO persona_manual_overrides (
        persona_id, trait_key, value, operator, reason, active, rev, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)
      ON CONFLICT(persona_id, trait_key) DO UPDATE SET
        value = excluded.value, operator = excluded.operator, reason = excluded.reason,
        active = 1, rev = excluded.rev, updated_at = excluded.updated_at`,
    ).run(
      trait.persona_id,
      context.key,
      newValue,
      input.operator ?? null,
      input.reason ?? null,
      overrideRev,
      createdAt,
      nowMs,
    );
    const rev = trait.rev + 1;
    const change = this.#insertChange(db, {
      personaId: trait.persona_id,
      traitKey: context.key,
      kind: "manual_override",
      windowId: null,
      delta: round6(newValue - oldEffective),
      appliedSpeed: null,
      supportRef: input.operator ?? "manual",
      beforeRev: trait.rev,
      afterRev: rev,
      beforeValue: oldEffective,
      afterValue: newValue,
      details: {
        reason: input.reason ?? null,
        operator: input.operator ?? null,
        projectionCurrent: trait.current,
        projectionStable: trait.stable,
        previousOverride: oldOverride,
        overrideRev,
      },
      createdAt: nowMs,
    });
    db.prepare(
      "UPDATE persona_traits SET rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
    ).run(rev, nowMs, trait.persona_id, context.key);
    const updated = this.#getTraitRow(db, trait.persona_id, context.key);
    const changeRow = db
      .prepare("SELECT * FROM persona_changes WHERE change_id = ?")
      .get(change.changeId);
    return ok({
      changed: true,
      trait: this.#traitView(db, updated),
      change: this.#changeView(changeRow),
    });
  }

  async clearManualOverride(input = {}) {
    return this.#write((db) => this.#clearManualOverrideSync(db, input));
  }

  #clearManualOverrideSync(db, input) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    const context = this.#traitContext(db, input.personaId, input.traitKey);
    if (context.failure) return context.failure;
    const trait = context.row;
    const conflict = optionalExpectedRevError(trait, input.expectedRev);
    if (conflict) return conflict;
    const existing = this.#activeOverride(db, trait.persona_id, context.key);
    if (!existing) {
      return ok({
        changed: false,
        trait: this.#traitView(db, trait),
        change: null,
      });
    }
    const nowMs = this.#nowMillis();
    const oldEffective = existing.value;
    const newEffective = trait.current;
    db.prepare(
      "UPDATE persona_manual_overrides SET active = 0, rev = rev + 1, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
    ).run(nowMs, trait.persona_id, context.key);
    const rev = trait.rev + 1;
    const change = this.#insertChange(db, {
      personaId: trait.persona_id,
      traitKey: context.key,
      kind: "override_clear",
      windowId: null,
      delta: round6(newEffective - oldEffective),
      appliedSpeed: null,
      supportRef: input.operator ?? "manual",
      beforeRev: trait.rev,
      afterRev: rev,
      beforeValue: oldEffective,
      afterValue: newEffective,
      details: {
        clearedValue: oldEffective,
        reason: input.reason ?? null,
        operator: input.operator ?? null,
        projectionCurrent: trait.current,
        projectionStable: trait.stable,
      },
      createdAt: nowMs,
    });
    db.prepare(
      "UPDATE persona_traits SET rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
    ).run(rev, nowMs, trait.persona_id, context.key);
    const updated = this.#getTraitRow(db, trait.persona_id, context.key);
    const changeRow = db
      .prepare("SELECT * FROM persona_changes WHERE change_id = ?")
      .get(change.changeId);
    return ok({
      changed: true,
      trait: this.#traitView(db, updated),
      change: this.#changeView(changeRow),
    });
  }

  // ---------------------------------------------------------------------------
  // 重放（撤销/更正证据后）
  // ---------------------------------------------------------------------------

  #buildTrajectory(db, trait, acceptedProposals) {
    const windows = db
      .prepare(
        "SELECT * FROM persona_windows WHERE persona_id = ? AND trait_key = ? ORDER BY window_start ASC",
      )
      .all(trait.persona_id, trait.trait_key);
    const evidenceRows = db
      .prepare(
        `SELECT * FROM persona_evidence
         WHERE persona_id = ? AND trait_key = ? AND decision = 'approved'
           AND late = 0 AND scope = 'persona'
         ORDER BY occurred_at ASC, evidence_id ASC`,
      )
      .all(trait.persona_id, trait.trait_key);
    const evidenceByWindow = new Map();
    for (const row of evidenceRows) {
      const list = evidenceByWindow.get(row.window_id) ?? [];
      list.push(row);
      evidenceByWindow.set(row.window_id, list);
    }
    const accepted = [...acceptedProposals].sort((a, b) => {
      const timeA = a.decided_at ?? a.created_at ?? 0;
      const timeB = b.decided_at ?? b.created_at ?? 0;
      if (timeA !== timeB) return timeA - timeB;
      return String(a.proposal_id).localeCompare(String(b.proposal_id));
    });
    const recomputed = new Map();
    const ops = [];
    const proposalDecisions = [];
    let x = trait.initial_current;
    let b = trait.initial_stable;
    let proposalIndex = 0;

    const applyAccepted = (proposal) => {
      const ids = parseJson(proposal.window_ids_json, []);
      const entries = [];
      let valid =
        Array.isArray(ids) && ids.length === this.#policy.stabilizeWeeks;
      if (valid) {
        for (let index = 0; index < ids.length; index += 1) {
          const entry = recomputed.get(ids[index]);
          if (
            !entry ||
            entry.skipped ||
            entry.status === "revoked" ||
            !entry.qualifying ||
            entry.direction === 0 ||
            entry.direction !== proposal.direction
          ) {
            valid = false;
            break;
          }
          if (
            index > 0 &&
            !areConsecutiveWindows(entries[index - 1].window_id, ids[index])
          ) {
            valid = false;
            break;
          }
          const decidedAt = proposal.decided_at ?? proposal.created_at ?? 0;
          if (entry.settled_at > decidedAt) {
            valid = false;
            break;
          }
          entries.push(entry);
        }
      }
      if (valid) {
        const last = entries[entries.length - 1];
        if (
          Math.abs(round6(last.next_value - b)) + EPSILON <
          this.#policy.stabilizeMinOffset
        ) {
          valid = false;
        }
      }
      const lastWindowId = Array.isArray(ids) && ids.length > 0 ? ids[ids.length - 1] : null;
      if (!valid) {
        const oldStable = Number(proposal.proposed_stable);
        ops.push({
          type: "stabilize_revoke",
          proposalId: proposal.proposal_id,
          windowId: lastWindowId,
          delta: round6(b - oldStable),
          beforeStable: oldStable,
          afterStable: b,
          decidedAt: proposal.decided_at ?? null,
        });
        proposalDecisions.push({
          proposalId: proposal.proposal_id,
          applied: false,
          stable: b,
          reason: "basis no longer qualifies",
        });
        return;
      }
      const newStable = meanRounded(entries.map((entry) => entry.next_value));
      ops.push({
        type: "stabilize",
        proposalId: proposal.proposal_id,
        windowId: lastWindowId,
        delta: round6(newStable - b),
        beforeStable: b,
        afterStable: newStable,
        windowIds: ids,
        decidedAt: proposal.decided_at ?? null,
      });
      proposalDecisions.push({
        proposalId: proposal.proposal_id,
        applied: true,
        stable: newStable,
      });
      b = newStable;
    };

    const processProposalsUpTo = (time) => {
      while (proposalIndex < accepted.length) {
        const proposal = accepted[proposalIndex];
        const decidedAt = proposal.decided_at ?? proposal.created_at ?? 0;
        if (decidedAt > time) break;
        applyAccepted(proposal);
        proposalIndex += 1;
      }
    };

    for (const row of windows) {
      processProposalsUpTo(row.settled_at);
      if (row.status === "revoked") {
        recomputed.set(row.window_id, {
          window_id: row.window_id,
          skipped: true,
          status: "revoked",
          settled_at: row.settled_at,
          qualifying: Boolean(row.qualifying),
          direction: row.direction,
        });
        continue;
      }
      const rows = evidenceByWindow.get(row.window_id) ?? [];
      let p = 0;
      let n = 0;
      const dates = new Set();
      for (const evidence of rows) {
        if (evidence.sign === 1) p += 1;
        else n += 1;
        dates.add(evidence.local_date);
      }
      const delta = computeWeekDelta({
        p,
        n,
        distinctDateCount: dates.size,
        speed: row.applied_speed,
        policy: this.#policy,
      });
      const result = computeWindowResult({
        x,
        stable: b,
        d: delta.d,
        direction: delta.direction,
        qualifying: delta.qualifying,
        pullFactor: this.#pullFactor(trait.trait_type),
        deadband: this.#policy.deadband,
      });
      const evidenceDelta = round6(result.y - x);
      const pullDelta = round6(result.next - result.y);
      const status =
        Math.abs(evidenceDelta) > EPSILON || Math.abs(pullDelta) > EPSILON
          ? "applied"
          : "noop";
      const entry = {
        window_id: row.window_id,
        window_start: row.window_start,
        window_end: row.window_end,
        settled_at: row.settled_at,
        applied_speed: row.applied_speed,
        skipped: false,
        p,
        n,
        distinct_dates: dates.size,
        qualifying: delta.qualifying,
        direction: delta.direction,
        step: delta.step,
        delta_d: delta.d,
        before_value: x,
        after_evidence: result.y,
        pull: result.pull,
        next_value: result.next,
        stable_before: b,
        stable_after: b,
        status,
        evidenceDelta,
        pullDelta,
        evidenceIds: rows.map((evidence) => evidence.evidence_id),
        sameDirectionSupport: result.sameDirectionSupport,
      };
      recomputed.set(row.window_id, entry);
      ops.push({ type: "window", ...entry });
      x = result.next;
    }
    processProposalsUpTo(Number.POSITIVE_INFINITY);
    return {
      windows: recomputed,
      ops,
      proposalDecisions,
      current: x,
      stable: b,
    };
  }

  #replayTrait(db, trait, { reason, nowMs, actor = null }) {
    const accepted = db
      .prepare(
        "SELECT * FROM persona_stabilization_proposals WHERE persona_id = ? AND trait_key = ? AND status = 'accepted' ORDER BY COALESCE(decided_at, created_at) ASC, proposal_id ASC",
      )
      .all(trait.persona_id, trait.trait_key);
    const trajectory = this.#buildTrajectory(db, trait, accepted);
    let changed =
      trajectory.current !== trait.current || trajectory.stable !== trait.stable;
    if (!changed) {
      for (const entry of trajectory.windows.values()) {
        if (entry.skipped) continue;
        const stored = db
          .prepare(
            "SELECT * FROM persona_windows WHERE persona_id = ? AND trait_key = ? AND window_id = ?",
          )
          .get(trait.persona_id, trait.trait_key, entry.window_id);
        if (
          !stored ||
          stored.p !== entry.p ||
          stored.n !== entry.n ||
          stored.distinct_dates !== entry.distinct_dates ||
          Boolean(stored.qualifying) !== entry.qualifying ||
          stored.direction !== entry.direction ||
          stored.step !== entry.step ||
          stored.delta_d !== entry.delta_d ||
          stored.before_value !== entry.before_value ||
          stored.after_evidence !== entry.after_evidence ||
          stored.pull !== entry.pull ||
          stored.next_value !== entry.next_value ||
          stored.stable_before !== entry.stable_before ||
          stored.stable_after !== entry.stable_after ||
          stored.status !== entry.status
        ) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) {
      for (const decision of trajectory.proposalDecisions) {
        const stored = db
          .prepare(
            "SELECT status FROM persona_stabilization_proposals WHERE proposal_id = ?",
          )
          .get(decision.proposalId);
        if (!stored) continue;
        if (decision.applied && stored.status !== "accepted") changed = true;
        if (!decision.applied && stored.status !== "invalidated") changed = true;
      }
    }
    if (!changed) {
      return {
        changed: false,
        trait: this.#traitView(db, trait),
        current: trait.current,
        stable: trait.stable,
        rev: trait.rev,
      };
    }
    const now = nowMs ?? this.#nowMillis();
    db.prepare(
      `UPDATE persona_changes SET status = 'invalidated', updated_at = ?
       WHERE persona_id = ? AND trait_key = ? AND status = 'applied'
         AND kind IN (${DERIVED_CHANGE_KINDS.map(() => "?").join(", ")})`,
    ).run(now, trait.persona_id, trait.trait_key, ...DERIVED_CHANGE_KINDS);
    for (const entry of trajectory.windows.values()) {
      if (entry.skipped) continue;
      db.prepare(
        `UPDATE persona_windows SET p = ?, n = ?, distinct_dates = ?, qualifying = ?,
         direction = ?, step = ?, delta_d = ?, before_value = ?, after_evidence = ?,
         pull = ?, next_value = ?, stable_before = ?, stable_after = ?, status = ?,
         replay_rev = replay_rev + 1
         WHERE persona_id = ? AND trait_key = ? AND window_id = ?`,
      ).run(
        entry.p,
        entry.n,
        entry.distinct_dates,
        entry.qualifying ? 1 : 0,
        entry.direction,
        entry.step,
        entry.delta_d,
        entry.before_value,
        entry.after_evidence,
        entry.pull,
        entry.next_value,
        entry.stable_before,
        entry.stable_after,
        entry.status,
        trait.persona_id,
        trait.trait_key,
        entry.window_id,
      );
    }
    let rev = trait.rev;
    let cur = trait.initial_current;
    let stable = trait.initial_stable;
    for (const op of trajectory.ops) {
      if (op.type === "window") {
        if (Math.abs(op.evidenceDelta) > EPSILON) {
          const change = this.#insertChange(db, {
            personaId: trait.persona_id,
            traitKey: trait.trait_key,
            kind: "evidence_delta",
            windowId: op.window_id,
            delta: op.evidenceDelta,
            appliedSpeed: op.applied_speed,
            supportRef: `window:${op.window_id}#evidence`,
            beforeRev: rev,
            afterRev: rev + 1,
            beforeValue: cur,
            afterValue: op.after_evidence,
            details: {
              replay: true,
              reason,
              windowId: op.window_id,
              p: op.p,
              n: op.n,
              distinctDates: op.distinct_dates,
              qualifying: op.qualifying,
              direction: op.direction,
              step: op.step,
              d: op.delta_d,
              sameDirectionSupport: op.sameDirectionSupport,
              evidenceIds: op.evidenceIds,
            },
            createdAt: now,
          });
          rev = change.afterRev;
        }
        if (Math.abs(op.pullDelta) > EPSILON) {
          const change = this.#insertChange(db, {
            personaId: trait.persona_id,
            traitKey: trait.trait_key,
            kind: "baseline_pull",
            windowId: op.window_id,
            delta: op.pullDelta,
            appliedSpeed: op.applied_speed,
            supportRef: `window:${op.window_id}#baseline`,
            beforeRev: rev,
            afterRev: rev + 1,
            beforeValue: op.after_evidence,
            afterValue: op.next_value,
            details: {
              replay: true,
              reason,
              windowId: op.window_id,
              pull: op.pull,
              y: op.after_evidence,
              next: op.next_value,
              stable: op.stable_before,
              deadband: this.#policy.deadband,
            },
            createdAt: now,
          });
          rev = change.afterRev;
        }
        cur = op.next_value;
      } else if (op.type === "stabilize") {
        const change = this.#insertChange(db, {
          personaId: trait.persona_id,
          traitKey: trait.trait_key,
          kind: "stabilize",
          windowId: op.windowId,
          delta: op.delta,
          appliedSpeed: null,
          supportRef: op.proposalId,
          beforeRev: rev,
          afterRev: rev + 1,
          beforeValue: op.beforeStable,
          afterValue: op.afterStable,
          details: {
            replay: true,
            reason,
            proposalId: op.proposalId,
            windowIds: op.windowIds,
            decidedAt: op.decidedAt,
          },
          createdAt: now,
        });
        rev = change.afterRev;
        stable = op.afterStable;
      } else if (op.type === "stabilize_revoke") {
        if (op.windowId) {
          const change = this.#insertChange(db, {
            personaId: trait.persona_id,
            traitKey: trait.trait_key,
            kind: "stabilize_revoke",
            windowId: op.windowId,
            delta: op.delta,
            appliedSpeed: null,
            supportRef: op.proposalId,
            beforeRev: rev,
            afterRev: rev + 1,
            beforeValue: op.beforeStable,
            afterValue: op.afterStable,
            details: {
              replay: true,
              reason,
              proposalId: op.proposalId,
              decidedAt: op.decidedAt,
            },
            createdAt: now,
          });
          rev = change.afterRev;
        }
        stable = op.afterStable;
      }
    }
    const replayRev = rev + 1;
    this.#insertChange(db, {
      personaId: trait.persona_id,
      traitKey: trait.trait_key,
      kind: "replay",
      windowId: null,
      delta: 0,
      appliedSpeed: null,
      supportRef: reason ?? null,
      beforeRev: rev,
      afterRev: replayRev,
      beforeValue: trait.current,
      afterValue: trajectory.current,
      details: {
        reason,
        actor,
        previousCurrent: trait.current,
        newCurrent: trajectory.current,
        previousStable: trait.stable,
        newStable: trajectory.stable,
        operationCount: trajectory.ops.length,
        replayedWindowIds: [...trajectory.windows.values()]
          .filter((entry) => !entry.skipped)
          .map((entry) => entry.window_id),
        invalidatedProposalIds: trajectory.proposalDecisions
          .filter((decision) => !decision.applied)
          .map((decision) => decision.proposalId),
      },
      createdAt: now,
    });
    rev = replayRev;
    const invalidatedIds = trajectory.proposalDecisions
      .filter((decision) => !decision.applied)
      .map((decision) => decision.proposalId);
    for (const decision of trajectory.proposalDecisions) {
      if (decision.applied) {
        db.prepare(
          "UPDATE persona_stabilization_proposals SET status = 'accepted', updated_at = ? WHERE proposal_id = ?",
        ).run(now, decision.proposalId);
      } else {
        db.prepare(
          "UPDATE persona_stabilization_proposals SET status = 'invalidated', reason = ?, updated_at = ? WHERE proposal_id = ?",
        ).run(`replay:${reason ?? "basis_lost"}`, now, decision.proposalId);
      }
    }
    db.prepare(
      "UPDATE persona_stabilization_proposals SET status = 'invalidated', reason = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ? AND status = 'pending'",
    ).run(`replay:${reason ?? "recompute"}`, now, trait.persona_id, trait.trait_key);
    db.prepare(
      "UPDATE persona_traits SET current = ?, stable = ?, rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
    ).run(
      trajectory.current,
      trajectory.stable,
      rev,
      now,
      trait.persona_id,
      trait.trait_key,
    );
    const updated = this.#getTraitRow(db, trait.persona_id, trait.trait_key);
    const proposalRow = this.#maybeCreateProposal(db, updated, now);
    return {
      changed: true,
      trait: this.#traitView(db, updated),
      current: trajectory.current,
      stable: trajectory.stable,
      rev,
      invalidatedProposalIds: invalidatedIds,
      proposal: proposalRow ? this.#proposalView(proposalRow) : null,
    };
  }

  // ---------------------------------------------------------------------------
  // 撤销一条变化
  // ---------------------------------------------------------------------------

  async revokeChange(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (!isNonEmptyString(input.changeId)) {
        return fail("INVALID_CHANGE_ID", "changeId 必须是非空字符串");
      }
      const change = db
        .prepare("SELECT * FROM persona_changes WHERE change_id = ?")
        .get(input.changeId);
      if (!change) return fail("CHANGE_NOT_FOUND", "变化记录不存在");
      if (change.status !== "applied") {
        return fail(
          "CHANGE_NOT_ACTIVE",
          `变化记录状态为 ${change.status}，不能撤销`,
        );
      }
      const trait = this.#getTraitRow(db, change.persona_id, change.trait_key);
      if (!trait) return fail("TRAIT_NOT_FOUND", "变化所属维度不存在");
      const conflict = optionalExpectedRevError(trait, input.expectedRev);
      if (conflict) return conflict;
      const nowMs = this.#nowMillis();

      if (WINDOW_CHANGE_KINDS.includes(change.kind)) {
        if (!change.window_id) {
          return fail("CHANGE_NOT_REPLAYABLE", "窗口变化缺少 window_id");
        }
        db.prepare(
          "UPDATE persona_windows SET status = 'revoked' WHERE persona_id = ? AND trait_key = ? AND window_id = ?",
        ).run(trait.persona_id, trait.trait_key, change.window_id);
        const replay = this.#replayTrait(db, trait, {
          reason: `change_revoke:${change.change_id}${input.reason ? `:${input.reason}` : ""}`,
          nowMs,
          actor: input.decidedBy ?? null,
        });
        return ok({
          revokedChangeId: change.change_id,
          replay,
          trait: replay.trait,
        });
      }

      if (change.kind === "stabilize") {
        if (change.support_ref) {
          const proposal = db
            .prepare(
              "SELECT * FROM persona_stabilization_proposals WHERE proposal_id = ?",
            )
            .get(change.support_ref);
          if (proposal) {
            db.prepare(
              "UPDATE persona_stabilization_proposals SET status = 'invalidated', reason = ?, updated_at = ? WHERE proposal_id = ?",
            ).run(
              `change_revoke:${input.reason ?? change.change_id}`,
              nowMs,
              proposal.proposal_id,
            );
          }
        }
        db.prepare(
          "UPDATE persona_changes SET status = 'invalidated', updated_at = ? WHERE change_id = ?",
        ).run(nowMs, change.change_id);
        const replay = this.#replayTrait(db, trait, {
          reason: `change_revoke:${change.change_id}${input.reason ? `:${input.reason}` : ""}`,
          nowMs,
          actor: input.decidedBy ?? null,
        });
        return ok({
          revokedChangeId: change.change_id,
          replay,
          trait: replay.trait,
        });
      }

      if (change.kind === "manual_override") {
        const active = this.#activeOverride(db, trait.persona_id, trait.trait_key);
        const oldEffective = active ? active.value : trait.current;
        if (active) {
          db.prepare(
            "UPDATE persona_manual_overrides SET active = 0, rev = rev + 1, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
          ).run(nowMs, trait.persona_id, trait.trait_key);
        }
        db.prepare(
          "UPDATE persona_changes SET status = 'reversed', updated_at = ? WHERE change_id = ?",
        ).run(nowMs, change.change_id);
        const rev = trait.rev + 1;
        const revert = this.#insertChange(db, {
          personaId: trait.persona_id,
          traitKey: trait.trait_key,
          kind: "override_revoke",
          windowId: null,
          delta: round6(trait.current - oldEffective),
          appliedSpeed: null,
          supportRef: input.decidedBy ?? "manual",
          beforeRev: trait.rev,
          afterRev: rev,
          beforeValue: oldEffective,
          afterValue: trait.current,
          details: {
            revokedChangeId: change.change_id,
            clearedOverride: active ? active.value : null,
            reason: input.reason ?? null,
            decidedBy: input.decidedBy ?? null,
          },
          createdAt: nowMs,
        });
        db.prepare(
          "UPDATE persona_traits SET rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
        ).run(rev, nowMs, trait.persona_id, trait.trait_key);
        const updated = this.#getTraitRow(db, trait.persona_id, trait.trait_key);
        return ok({
          revokedChangeId: change.change_id,
          trait: this.#traitView(db, updated),
          change: this.#changeView(
            db.prepare("SELECT * FROM persona_changes WHERE change_id = ?").get(revert.changeId),
          ),
        });
      }

      if (change.kind === "override_clear") {
        const details = parseJson(change.details_json, {});
        const restoredValue = details.clearedValue;
        if (!isUnitValue(restoredValue)) {
          return fail("CHANGE_NOT_REVERSIBLE", "覆盖清除记录缺少可恢复的原覆盖值");
        }
        if (this.#activeOverride(db, trait.persona_id, trait.trait_key)) {
          return fail("OVERRIDE_EXISTS", "当前已有生效人工覆盖，不能恢复旧覆盖");
        }
        const existing = db
          .prepare(
            "SELECT * FROM persona_manual_overrides WHERE persona_id = ? AND trait_key = ?",
          )
          .get(trait.persona_id, trait.trait_key);
        if (!existing) {
          return fail("CHANGE_NOT_REVERSIBLE", "找不到原人工覆盖行");
        }
        db.prepare(
          "UPDATE persona_manual_overrides SET value = ?, active = 1, rev = rev + 1, operator = ?, reason = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
        ).run(
          restoredValue,
          input.decidedBy ?? existing.operator ?? null,
          input.reason ?? "restore_override",
          nowMs,
          trait.persona_id,
          trait.trait_key,
        );
        db.prepare(
          "UPDATE persona_changes SET status = 'reversed', updated_at = ? WHERE change_id = ?",
        ).run(nowMs, change.change_id);
        const rev = trait.rev + 1;
        const revert = this.#insertChange(db, {
          personaId: trait.persona_id,
          traitKey: trait.trait_key,
          kind: "manual_override",
          windowId: null,
          delta: round6(restoredValue - trait.current),
          appliedSpeed: null,
          supportRef: input.decidedBy ?? "manual",
          beforeRev: trait.rev,
          afterRev: rev,
          beforeValue: trait.current,
          afterValue: restoredValue,
          details: {
            restoredFromClear: change.change_id,
            restoredValue,
            reason: input.reason ?? null,
          },
          createdAt: nowMs,
        });
        db.prepare(
          "UPDATE persona_traits SET rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
        ).run(rev, nowMs, trait.persona_id, trait.trait_key);
        const updated = this.#getTraitRow(db, trait.persona_id, trait.trait_key);
        return ok({
          revokedChangeId: change.change_id,
          trait: this.#traitView(db, updated),
          change: this.#changeView(
            db.prepare("SELECT * FROM persona_changes WHERE change_id = ?").get(revert.changeId),
          ),
        });
      }

      return fail(
        "CHANGE_NOT_REVERSIBLE",
        `变化类型 ${change.kind} 不支持按记录撤销`,
      );
    });
  }

  // ---------------------------------------------------------------------------
  // 包更新基线
  // ---------------------------------------------------------------------------

  previewPackageUpdate(input = {}) {
    if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
    if (!isNonEmptyString(input.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    if (!isNonEmptyString(input.packageRev)) {
      return fail("INVALID_PACKAGE_REV", "packageRev 必须是非空字符串");
    }
    if (!isPlainObject(input.values)) {
      return fail("INVALID_VALUES", "values 必须是维度键到 0..1 基准值的对象");
    }
    const db = this.#db();
    const rows = db
      .prepare(
        "SELECT * FROM persona_traits WHERE persona_id = ? ORDER BY trait_key ASC",
      )
      .all(input.personaId);
    const byKey = new Map(rows.map((row) => [row.trait_key, row]));
    const unmatched = [];
    for (const rawKey of Object.keys(input.values)) {
      const parsed = parseTraitKey(rawKey);
      if (!parsed.ok || !byKey.has(parsed.key)) unmatched.push(rawKey);
    }
    const traits = [];
    for (const row of rows) {
      if (!Object.hasOwn(input.values, row.trait_key)) continue;
      const newBase = input.values[row.trait_key];
      if (!isUnitValue(newBase)) {
        return fail(
          "INVALID_PACKAGE_VALUE",
          `维度 ${row.trait_key} 的包基准必须是 0..1 之间的有限数值`,
        );
      }
      const newValue = round6(newBase);
      const changed = Math.abs(newValue - row.package_value) > EPSILON;
      const override = this.#activeOverride(db, row.persona_id, row.trait_key);
      traits.push({
        traitKey: row.trait_key,
        traitType: row.trait_type,
        oldPackageValue: row.package_value,
        newPackageValue: newValue,
        changed,
        stable: row.stable,
        current: row.current,
        override: override ? override.value : null,
        effective: override ? override.value : row.current,
        automatic: changed ? "manual_decision_required" : "keep_baseline",
        options: changed
          ? {
              adopt: {
                stable: newValue,
                current: clamp01(round6(newValue + (row.current - row.stable))),
                baselineRev: input.packageRev,
                packageValue: newValue,
              },
              keep: {
                stable: row.stable,
                current: row.current,
                baselineRev: input.packageRev,
                packageValue: newValue,
              },
            }
          : null,
      });
    }
    return ok({
      personaId: input.personaId,
      packageRev: input.packageRev,
      pendingDecisions: traits.filter((item) => item.changed).map((item) => item.traitKey),
      unmatched,
      traits,
    });
  }

  async applyPackageUpdate(input = {}) {
    return this.#write((db) => {
      if (!isPlainObject(input)) return fail("INVALID_INPUT", "input 必须是对象");
      if (!isNonEmptyString(input.personaId)) {
        return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
      }
      if (!isNonEmptyString(input.packageRev)) {
        return fail("INVALID_PACKAGE_REV", "packageRev 必须是非空字符串");
      }
      if (!isPlainObject(input.values)) {
        return fail("INVALID_VALUES", "values 必须是维度键到 0..1 基准值的对象");
      }
      const decisions =
        input.decisions === undefined
          ? {}
          : isPlainObject(input.decisions)
            ? input.decisions
            : null;
      if (!decisions) return fail("INVALID_DECISIONS", "decisions 必须是对象");
      const rows = db
        .prepare(
          "SELECT * FROM persona_traits WHERE persona_id = ? ORDER BY trait_key ASC",
        )
        .all(input.personaId);
      const byKey = new Map(rows.map((row) => [row.trait_key, row]));
      const unmatched = [];
      for (const rawKey of Object.keys(input.values)) {
        const parsed = parseTraitKey(rawKey);
        if (!parsed.ok || !byKey.has(parsed.key)) unmatched.push(rawKey);
      }
      const nowMs = this.#nowMillis();
      const adopted = [];
      const kept = [];
      const pending = [];
      for (const row of rows) {
        if (!Object.hasOwn(input.values, row.trait_key)) continue;
        const rawBase = input.values[row.trait_key];
        if (!isUnitValue(rawBase)) {
          return fail(
            "INVALID_PACKAGE_VALUE",
            `维度 ${row.trait_key} 的包基准必须是 0..1 之间的有限数值`,
          );
        }
        const newValue = round6(rawBase);
        const changed = Math.abs(newValue - row.package_value) > EPSILON;
        if (!changed) {
          db.prepare(
            "UPDATE persona_traits SET baseline_rev = ?, package_value = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
          ).run(input.packageRev, newValue, nowMs, row.persona_id, row.trait_key);
          kept.push({
            traitKey: row.trait_key,
            decision: "unchanged",
            baselineRev: input.packageRev,
            packageValue: newValue,
          });
          continue;
        }
        const decision = decisions[row.trait_key];
        if (decision !== "adopt" && decision !== "keep") {
          pending.push({
            traitKey: row.trait_key,
            oldPackageValue: row.package_value,
            newPackageValue: newValue,
          });
          continue;
        }
        const rev = row.rev + 1;
        if (decision === "keep") {
          this.#insertChange(db, {
            personaId: row.persona_id,
            traitKey: row.trait_key,
            kind: "package_keep",
            windowId: null,
            delta: 0,
            appliedSpeed: null,
            supportRef: input.packageRev,
            beforeRev: row.rev,
            afterRev: rev,
            beforeValue: row.current,
            afterValue: row.current,
            details: {
              decision: "keep",
              oldPackageValue: row.package_value,
              newPackageValue: newValue,
              oldBaselineRev: row.baseline_rev,
              newBaselineRev: input.packageRev,
              decidedBy: input.decidedBy ?? null,
            },
            createdAt: nowMs,
          });
          db.prepare(
            "UPDATE persona_traits SET baseline_rev = ?, package_value = ?, rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
          ).run(
            input.packageRev,
            newValue,
            rev,
            nowMs,
            row.persona_id,
            row.trait_key,
          );
          kept.push({
            traitKey: row.trait_key,
            decision: "keep",
            baselineRev: input.packageRev,
            packageValue: newValue,
          });
          continue;
        }
        const offset = round6(row.current - row.stable);
        const newStable = newValue;
        const newCurrent = clamp01(round6(newValue + offset));
        this.#insertChange(db, {
          personaId: row.persona_id,
          traitKey: row.trait_key,
          kind: "package_adopt",
          windowId: null,
          delta: round6(newCurrent - row.current),
          appliedSpeed: null,
          supportRef: input.packageRev,
          beforeRev: row.rev,
          afterRev: rev,
          beforeValue: row.current,
          afterValue: newCurrent,
          details: {
            decision: "adopt",
            oldPackageValue: row.package_value,
            newPackageValue: newValue,
            oldStable: row.stable,
            newStable,
            oldCurrent: row.current,
            newCurrent,
            preservedOffset: offset,
            oldBaselineRev: row.baseline_rev,
            newBaselineRev: input.packageRev,
            decidedBy: input.decidedBy ?? null,
          },
          createdAt: nowMs,
        });
        db.prepare(
          "UPDATE persona_traits SET stable = ?, current = ?, baseline_rev = ?, package_value = ?, rev = ?, updated_at = ? WHERE persona_id = ? AND trait_key = ?",
        ).run(
          newStable,
          newCurrent,
          input.packageRev,
          newValue,
          rev,
          nowMs,
          row.persona_id,
          row.trait_key,
        );
        adopted.push({
          traitKey: row.trait_key,
          decision: "adopt",
          oldStable: row.stable,
          newStable,
          oldCurrent: row.current,
          newCurrent,
          baselineRev: input.packageRev,
        });
      }
      const traitRows = db
        .prepare(
          "SELECT * FROM persona_traits WHERE persona_id = ? ORDER BY trait_key ASC",
        )
        .all(input.personaId);
      return ok({
        packageRev: input.packageRev,
        adopted,
        kept,
        pending,
        unmatched,
        traits: traitRows.map((row) => this.#traitView(db, row)),
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 查询（供控制台/测试）
  // ---------------------------------------------------------------------------

  listEvidence(filters = {}) {
    if (!isPlainObject(filters)) return fail("INVALID_INPUT", "filters 必须是对象");
    const db = this.#db();
    if (!isNonEmptyString(filters.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    let resolvedTrait = null;
    if (filters.traitKey !== undefined) {
      const parsed = parseTraitKey(filters.traitKey);
      if (!parsed.ok) return fail(parsed.code, parsed.message);
      resolvedTrait = parsed.key;
    }
    const clauses = ["persona_id = ?"];
    const params = [filters.personaId];
    if (resolvedTrait) {
      clauses.push("trait_key = ?");
      params.push(resolvedTrait);
    }
    if (filters.decision !== undefined) {
      if (!["pending", "approved", "rejected", "invalidated"].includes(filters.decision)) {
        return fail("INVALID_DECISION", "未知证据状态");
      }
      clauses.push("decision = ?");
      params.push(filters.decision);
    }
    if (filters.windowId !== undefined) {
      clauses.push("window_id = ?");
      params.push(String(filters.windowId));
    }
    if (filters.episodeId !== undefined) {
      clauses.push("episode_id = ?");
      params.push(String(filters.episodeId));
    }
    const limit = normalizeLimit(filters.limit, 100);
    const rows = db
      .prepare(
        `SELECT * FROM persona_evidence WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, evidence_id DESC LIMIT ?`,
      )
      .all(...params, limit);
    return ok(rows.map((row) => this.#evidenceView(row)));
  }

  listWindows(filters = {}) {
    if (!isPlainObject(filters)) return fail("INVALID_INPUT", "filters 必须是对象");
    const db = this.#db();
    if (!isNonEmptyString(filters.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    let resolvedTrait = null;
    if (filters.traitKey !== undefined) {
      const parsed = parseTraitKey(filters.traitKey);
      if (!parsed.ok) return fail(parsed.code, parsed.message);
      resolvedTrait = parsed.key;
    }
    const clauses = ["persona_id = ?"];
    const params = [filters.personaId];
    if (resolvedTrait) {
      clauses.push("trait_key = ?");
      params.push(resolvedTrait);
    }
    const limit = normalizeLimit(filters.limit, 52);
    const rows = db
      .prepare(
        `SELECT * FROM persona_windows WHERE ${clauses.join(" AND ")} ORDER BY window_start DESC, trait_key ASC LIMIT ?`,
      )
      .all(...params, limit);
    return ok(rows.map((row) => this.#windowView(row)));
  }

  listChanges(filters = {}) {
    if (!isPlainObject(filters)) return fail("INVALID_INPUT", "filters 必须是对象");
    const db = this.#db();
    if (!isNonEmptyString(filters.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    let resolvedTrait = null;
    if (filters.traitKey !== undefined) {
      const parsed = parseTraitKey(filters.traitKey);
      if (!parsed.ok) return fail(parsed.code, parsed.message);
      resolvedTrait = parsed.key;
    }
    const clauses = ["persona_id = ?"];
    const params = [filters.personaId];
    if (resolvedTrait) {
      clauses.push("trait_key = ?");
      params.push(resolvedTrait);
    }
    if (filters.kind !== undefined) {
      clauses.push("kind = ?");
      params.push(String(filters.kind));
    }
    if (filters.status !== undefined) {
      clauses.push("status = ?");
      params.push(String(filters.status));
    }
    if (filters.supportRef !== undefined) {
      clauses.push("support_ref = ?");
      params.push(String(filters.supportRef));
    }
    const limit = normalizeLimit(filters.limit, 100);
    const rows = db
      .prepare(
        `SELECT * FROM persona_changes WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, after_rev DESC LIMIT ?`,
      )
      .all(...params, limit);
    return ok(rows.map((row) => this.#changeView(row)));
  }

  listProposals(filters = {}) {
    if (!isPlainObject(filters)) return fail("INVALID_INPUT", "filters 必须是对象");
    const db = this.#db();
    if (!isNonEmptyString(filters.personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    let resolvedTrait = null;
    if (filters.traitKey !== undefined) {
      const parsed = parseTraitKey(filters.traitKey);
      if (!parsed.ok) return fail(parsed.code, parsed.message);
      resolvedTrait = parsed.key;
    }
    const clauses = ["persona_id = ?"];
    const params = [filters.personaId];
    if (resolvedTrait) {
      clauses.push("trait_key = ?");
      params.push(resolvedTrait);
    }
    if (filters.status !== undefined) {
      if (
        !["pending", "accepted", "rejected", "invalidated", "superseded"].includes(
          filters.status,
        )
      ) {
        return fail("INVALID_PROPOSAL_STATUS", "未知提案状态");
      }
      clauses.push("status = ?");
      params.push(filters.status);
    }
    const limit = normalizeLimit(filters.limit, 50);
    const rows = db
      .prepare(
        `SELECT * FROM persona_stabilization_proposals WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, proposal_id DESC LIMIT ?`,
      )
      .all(...params, limit);
    return ok(rows.map((row) => this.#proposalView(row)));
  }

  getPanel(personaId, { limit = 20 } = {}) {
    if (!isNonEmptyString(personaId)) {
      return fail("INVALID_PERSONA_ID", "personaId 必须是非空字符串");
    }
    const traits = this.listTraits(personaId);
    if (!traits.ok) return traits;
    const changes = this.listChanges({ personaId, limit });
    const windows = this.listWindows({ personaId, limit });
    const proposals = this.listProposals({ personaId, limit, status: "pending" });
    const evidence = this.listEvidence({ personaId, decision: "pending", limit });
    return ok(
      deepFreeze({
        personaId,
        traits: traits.value,
        recentChanges: changes.ok ? changes.value : [],
        recentWindows: windows.ok ? windows.value : [],
        pendingProposals: proposals.ok ? proposals.value : [],
        pendingEvidence: evidence.ok ? evidence.value : [],
        runtime: this.getRuntimeConfig(),
      }),
    );
  }
}

/**
 * 工厂入口：便于 05/控制台在不直接依赖类构造细节的情况下接入。
 */
export function createEvolutionService(storage, options = {}) {
  return new EvolutionService(storage, options);
}

export const createTraitService = createEvolutionService;
