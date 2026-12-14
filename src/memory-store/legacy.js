// 旧 store_memories → Clotho 01 记忆对象的可重放迁移。
// 规则：先排除阻断，再判断归属唯一性、单项与证据；每一旧条目恰有一个处置
// （imported/held/blocked），旧 ID 可回查，年库原文不读写、不搬运。
import { normalizeAudience, parseAudienceJson, parseSourceKey } from "../sources/keys.js";
import { DERIVED_KIND, LEGACY_SOURCE, MEMORY_LIMITS } from "./constants.js";
import { MemoryStoreError } from "./errors.js";
import {
  canonicalJson,
  isPlainObject,
  memoryArtifactId,
  memoryAudienceContains,
  normalizeOwnerKey,
  opaqueId,
  scopeKeyForAudience,
} from "./keys.js";
import { validateClaimValue } from "./validation.js";

const DEFAULT_BATCH_SIZE = 100;

function held(reason, personaId = null, extra = {}) {
  return { disposition: "held", reason, personaId, ...extra };
}

function blocked(reason, personaId = null) {
  return { disposition: "blocked", reason, personaId };
}

export function normalizeLegacyOptions(raw = {}) {
  const options = raw === undefined || raw === null ? {} : raw;
  if (!isPlainObject(options)) {
    throw new MemoryStoreError("INVALID_REQUEST", "旧记忆迁移选项必须是对象");
  }
  const callback = (name) => {
    const value = options[name];
    if (value === undefined || value === null) return null;
    if (typeof value !== "function") {
      throw new MemoryStoreError("INVALID_REQUEST", `迁移选项 ${name} 必须是函数`);
    }
    return value;
  };
  let personaId = null;
  if (options.personaId !== undefined && options.personaId !== null) {
    if (typeof options.personaId !== "string" || options.personaId.trim().length === 0) {
      throw new MemoryStoreError("INVALID_REQUEST", "迁移选项 personaId 必须是非空字符串");
    }
    personaId = options.personaId;
  }
  let ownerKey = null;
  if (options.ownerKey !== undefined && options.ownerKey !== null) {
    try {
      ownerKey = normalizeOwnerKey(options.ownerKey);
    } catch (error) {
      throw new MemoryStoreError("INVALID_REQUEST", `迁移选项 ownerKey 无效: ${error.message}`);
    }
  }
  let snapshotRef = null;
  if (options.snapshotRef !== undefined && options.snapshotRef !== null) {
    if (typeof options.snapshotRef !== "string" || options.snapshotRef.trim().length === 0) {
      throw new MemoryStoreError("INVALID_REQUEST", "迁移选项 snapshotRef 必须是非空字符串");
    }
    snapshotRef = options.snapshotRef;
  }
  let batchSize = DEFAULT_BATCH_SIZE;
  if (options.batchSize !== undefined && options.batchSize !== null) {
    if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1) {
      throw new MemoryStoreError("INVALID_REQUEST", "迁移选项 batchSize 必须是正整数");
    }
    batchSize = options.batchSize;
  }
  return {
    personaId,
    ownerKey,
    resolvePersona: callback("resolvePersona"),
    resolveOwner: callback("resolveOwner"),
    resolveAudience: callback("resolveAudience"),
    inspect: callback("inspect"),
    snapshotRef,
    batchSize,
  };
}

function parseTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function defaultValue(record, ownerKey) {
  return {
    subjectRef: ownerKey,
    predicate: "legacy_memory",
    typedValue: { text: record.text, type: record.type },
    speakerRef: null,
    legacy: {
      source: LEGACY_SOURCE,
      key: record.key,
      id: record.id,
      legacySource: record.source,
      legacyType: record.type,
    },
  };
}

function buildSupportSets(evidence, audience) {
  return evidence.map((item, index) => {
    let parsed = { routeId: null, eventId: null };
    try {
      parsed = parseSourceKey(item.sourceKey);
    } catch {
      parsed = { routeId: null, eventId: null };
    }
    return {
      setId: `legacy-${index + 1}`,
      audience,
      evidenceKind: "legacy_evidence",
      locators: [
        {
          sourceKey: item.sourceKey,
          sourceVersion: Number(item.sourceVersion),
          routeId: parsed.routeId,
          speakerRef: null,
          eventRef: parsed.eventId ?? null,
          unitRef: null,
          segmentIndex: null,
          quoteRange: null,
        },
      ],
      parents: [],
    };
  });
}

function usableEvidence(evidence, audience) {
  return evidence.filter(
    (item) =>
      item.sourceStatus === "active" &&
      item.currentVersion !== null &&
      Number(item.currentVersion) === Number(item.sourceVersion) &&
      memoryAudienceContains(item.sourceAudience, audience),
  );
}

// 单条旧记录的分类。options 是 normalizeLegacyOptions 的结果。
export function classifyLegacyRecord(record, options) {
  if (record.status === "deleted") return blocked("legacy_deleted");
  if (record.status === "retracted_pending") return blocked("legacy_retracted_pending");

  let personaId = null;
  if (options.resolvePersona) {
    const resolved = options.resolvePersona(record);
    if (typeof resolved === "string" && resolved.trim().length > 0) personaId = resolved;
  }
  if (!personaId && typeof options.personaId === "string" && options.personaId.length > 0) {
    personaId = options.personaId;
  }
  if (!personaId) return held("persona_unknown");

  let ownerRaw = null;
  if (options.resolveOwner) {
    const resolved = options.resolveOwner(record);
    if (typeof resolved === "string") ownerRaw = resolved;
    else if (isPlainObject(resolved) && typeof resolved.ownerKey === "string") ownerRaw = resolved.ownerKey;
  }
  if (ownerRaw === null) ownerRaw = options.ownerKey;
  if (!ownerRaw) return held("owner_unknown", personaId);
  let ownerKey;
  try {
    ownerKey = normalizeOwnerKey(ownerRaw);
  } catch {
    return held("owner_invalid", personaId);
  }

  let audience = null;
  if (options.resolveAudience) {
    const resolved = options.resolveAudience(record);
    if (resolved !== undefined && resolved !== null) {
      try {
        audience = normalizeAudience(resolved);
      } catch {
        return held("audience_invalid", personaId);
      }
    }
  }
  if (audience === null) {
    if (record.audience && record.audience.kind && record.audience.kind !== "none") {
      audience = record.audience;
    }
  }
  if (audience === null || audience.kind === "none") return held("audience_unknown", personaId);

  let inspection = null;
  if (options.inspect) {
    const resolved = options.inspect(record);
    if (resolved !== undefined && resolved !== null) {
      if (!isPlainObject(resolved)) return held("invalid_inspection", personaId);
      inspection = resolved;
    }
  }
  if (inspection && (inspection.blocked === true || typeof inspection.blocked === "string")) {
    return blocked(
      typeof inspection.blocked === "string" ? inspection.blocked : "inspection_blocked",
      personaId,
    );
  }
  if (inspection && inspection.mixed === true) return held("mixed_item", personaId);

  const evidence = Array.isArray(record.evidence) ? record.evidence : [];
  if (evidence.length === 0) return held("no_evidence", personaId);
  const baseUsable = usableEvidence(evidence, audience);
  if (baseUsable.length === 0) {
    const anyActive = evidence.some((item) => item.sourceStatus === "active");
    return blocked(anyActive ? "evidence_stale" : "evidence_revoked", personaId);
  }

  const fallbackImportance =
    Number.isSafeInteger(record.importance) &&
    record.importance >= 1 &&
    record.importance <= 10
      ? record.importance
      : MEMORY_LIMITS.defaultImportance;
  const fallbackLearnedAt = parseTimestamp(record.createdAt);

  const rawTargets =
    inspection && inspection.targets !== undefined && inspection.targets !== null
      ? inspection.targets
      : [null];
  if (!Array.isArray(rawTargets) || rawTargets.length === 0) {
    return held("invalid_inspection", personaId);
  }

  const targets = [];
  for (const spec of rawTargets) {
    if (spec !== null && !isPlainObject(spec)) return held("invalid_inspection", personaId);
    let targetOwner;
    try {
      targetOwner = normalizeOwnerKey(spec?.ownerKey ?? ownerKey);
    } catch {
      return held("owner_invalid", personaId);
    }
    let targetAudience;
    try {
      targetAudience = normalizeAudience(spec?.audience ?? audience);
    } catch {
      return held("audience_invalid", personaId);
    }
    if (targetAudience.kind === "none") return held("audience_unknown", personaId);
    const targetEvidence = usableEvidence(evidence, targetAudience);
    if (targetEvidence.length === 0) return held("evidence_not_sufficient", personaId);
    const targetValue =
      spec && Object.hasOwn(spec, "value") && spec.value !== undefined
        ? spec.value
        : defaultValue(record, targetOwner);
    try {
      validateClaimValue(targetValue, "legacy.target.value");
    } catch {
      return held("invalid_inspection", personaId);
    }
    try {
      canonicalJson(targetValue);
    } catch {
      return held("invalid_inspection", personaId);
    }
    let targetImportance = fallbackImportance;
    if (spec && spec.importance !== undefined && spec.importance !== null) {
      if (!Number.isSafeInteger(spec.importance) || spec.importance < 1 || spec.importance > 10) {
        return held("invalid_inspection", personaId);
      }
      targetImportance = spec.importance;
    }
    let targetLearnedAt = fallbackLearnedAt;
    if (spec && spec.learnedAt !== undefined && spec.learnedAt !== null) {
      if (!Number.isSafeInteger(spec.learnedAt)) return held("invalid_inspection", personaId);
      targetLearnedAt = spec.learnedAt;
    }
    targets.push({
      ownerKey: targetOwner,
      audience: targetAudience,
      value: targetValue,
      importance: targetImportance,
      learnedAt: targetLearnedAt,
      supportSets: buildSupportSets(targetEvidence, targetAudience),
    });
  }
  return { disposition: "imported", reason: null, personaId, targets };
}

export class LegacyMemoryMigrator {
  #storage;
  #now;
  #idFactory;
  #readyPromise = null;

  constructor(storage, { now = Date.now, idFactory = opaqueId } = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function" || typeof storage.transaction !== "function") {
      throw new TypeError("LegacyMemoryMigrator 需要 SqliteStorage（含 withWriteBarrier/transaction）");
    }
    this.#storage = storage;
    this.#now = now;
    this.#idFactory = idFactory;
  }

  async #ready() {
    if (!this.#readyPromise) {
      this.#readyPromise = (async () => {
        if (typeof this.#storage.init === "function") await this.#storage.init();
        if (!this.#storage.main) {
          throw new MemoryStoreError("STORAGE_NOT_READY", "SqliteStorage 尚未初始化，无法迁移旧记忆");
        }
      })();
    }
    return this.#readyPromise;
  }

  #selectOldRows(db) {
    return db
      .prepare(
        `SELECT key, id, text, type, importance, source, created_at, updated_at, status, audience_json
         FROM store_memories ORDER BY key ASC, id ASC`,
      )
      .all();
  }

  #evidenceFor(db, row) {
    const rows = db
      .prepare(
        `SELECT me.source_key, me.source_version,
                ss.status AS source_status, ss.version AS current_version, ss.audience_json
         FROM memory_evidence me
         LEFT JOIN source_status ss ON ss.source_key = me.source_key
         WHERE me.memory_key = ? AND me.memory_id = ?
         ORDER BY me.source_key ASC`,
      )
      .all(row.key, row.id);
    return rows.map((item) => ({
      sourceKey: item.source_key,
      sourceVersion: Number(item.source_version),
      sourceStatus: item.source_status ?? null,
      currentVersion:
        item.current_version === null || item.current_version === undefined
          ? null
          : Number(item.current_version),
      sourceAudience: item.audience_json
        ? parseAudienceJson(item.audience_json)
        : { kind: "none" },
    }));
  }

  #recordFromRow(row, evidence) {
    let audience = null;
    try {
      audience = normalizeAudience(parseAudienceJson(row.audience_json));
    } catch {
      audience = null;
    }
    return {
      key: row.key,
      id: row.id,
      text: row.text,
      type: row.type,
      importance: row.importance,
      source: row.source,
      status: row.status,
      audience,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      evidence,
    };
  }

  #writeImportedTargets(tx, plan, now) {
    const objectIds = [];
    for (const target of plan.targets) {
      let objectId;
      do {
        objectId = this.#idFactory("mem");
      } while (tx.prepare("SELECT 1 FROM mem_objects WHERE id = ?").get(objectId));
      const audience = target.audience;
      const scopeKey = scopeKeyForAudience(audience);
      const learnedAt = target.learnedAt ?? now;
      tx.prepare(
        `INSERT INTO mem_objects
          (id, persona_id, kind, owner_key, scope_key, audience_json, head_rev,
           protected, protection_reason, created_at, updated_at)
         VALUES (?, ?, 'claim', ?, ?, ?, 1, 0, NULL, ?, ?)`,
      ).run(
        objectId,
        plan.personaId,
        target.ownerKey,
        scopeKey,
        JSON.stringify(audience),
        now,
        now,
      );
      tx.prepare(
        `INSERT INTO mem_revisions
          (id, rev, value_json, fact_state, basis_kind, importance,
           occurred_from, occurred_to, learned_at, valid_from, valid_to,
           last_confirmed_at, disposition, disposition_reason, status, created_at)
         VALUES (?, 1, ?, 'reported', 'legacy_unknown', ?, NULL, NULL, ?, NULL, NULL,
                 NULL, 'active', NULL, 'confirmed', ?)`,
      ).run(objectId, canonicalJson(target.value), target.importance, learnedAt, now);
      for (const set of target.supportSets) {
        const artifactId = memoryArtifactId(objectId, 1, set.setId);
        tx.prepare(
          `INSERT INTO mem_support_sets
            (id, rev, set_id, artifact_id, audience_json, evidence_kind, locators_json, created_at)
           VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
        ).run(
          objectId,
          set.setId,
          artifactId,
          JSON.stringify(set.audience),
          set.evidenceKind,
          JSON.stringify(set.locators),
          now,
        );
        const derived = new Map();
        for (const locator of set.locators) {
          derived.set(locator.sourceKey, locator.sourceVersion);
        }
        for (const [sourceKey, version] of derived) {
          tx.prepare(
            `INSERT INTO derived_sources
              (artifact_id, kind, source_key, source_version, created_at)
             VALUES (?, ?, ?, ?, ?)`,
          ).run(artifactId, DERIVED_KIND, sourceKey, version, now);
        }
      }
      objectIds.push(objectId);
    }
    return objectIds;
  }

  async preview(rawOptions = {}) {
    const options = normalizeLegacyOptions(rawOptions);
    await this.#ready();
    return this.#storage.withWriteBarrier(() => {
      const db = this.#storage.main;
      const state = db
        .prepare("SELECT * FROM mem_migration_state WHERE source = ?")
        .get(LEGACY_SOURCE);
      const snapshotConflict = Boolean(
        state &&
          state.snapshot_ref &&
          options.snapshotRef &&
          state.snapshot_ref !== options.snapshotRef,
      );
      const rows = this.#selectOldRows(db);
      const report = {
        oldSource: LEGACY_SOURCE,
        snapshotRef: state?.snapshot_ref ?? options.snapshotRef ?? null,
        snapshotConflict,
        oldRows: rows.length,
        alreadyMapped: 0,
        imported: 0,
        held: 0,
        blocked: 0,
        newObjects: 0,
        items: [],
        nextCursor: state?.cursor ?? null,
      };
      for (const row of rows) {
        const existing = db
          .prepare("SELECT disposition FROM mem_legacy_map WHERE old_source = ? AND old_scope = ? AND old_id = ?")
          .get(LEGACY_SOURCE, row.key, row.id);
        if (existing) {
          report.alreadyMapped += 1;
          continue;
        }
        const plan = classifyLegacyRecord(
          this.#recordFromRow(row, this.#evidenceFor(db, row)),
          options,
        );
        report[plan.disposition] += 1;
        if (plan.disposition === "imported") report.newObjects += plan.targets.length;
        report.items.push({
          oldScope: row.key,
          oldId: row.id,
          disposition: plan.disposition,
          reason: plan.reason ?? null,
          mapId: null,
          objectIds: [],
        });
      }
      if (rows.length > 0) {
        const last = rows[rows.length - 1];
        report.nextCursor = canonicalJson({ key: last.key, id: last.id });
      }
      return report;
    });
  }

  async apply(rawOptions = {}) {
    const options = normalizeLegacyOptions(rawOptions);
    await this.#ready();
    return this.#storage.withWriteBarrier(async () => {
      const db = this.#storage.main;
      const state = db
        .prepare("SELECT * FROM mem_migration_state WHERE source = ?")
        .get(LEGACY_SOURCE);
      if (
        state &&
        state.snapshot_ref &&
        options.snapshotRef &&
        state.snapshot_ref !== options.snapshotRef
      ) {
        throw new MemoryStoreError(
          "MIGRATION_SNAPSHOT_CHANGED",
          `旧记忆迁移已绑定源快照 ${state.snapshot_ref}，不能直接换为 ${options.snapshotRef}；需重新核对增量和删除项`,
        );
      }
      const effectiveSnapshotRef = state?.snapshot_ref ?? options.snapshotRef ?? null;
      const rows = this.#selectOldRows(db);
      const report = {
        oldSource: LEGACY_SOURCE,
        snapshotRef: effectiveSnapshotRef,
        oldRows: rows.length,
        alreadyMapped: 0,
        imported: 0,
        held: 0,
        blocked: 0,
        newObjects: 0,
        items: [],
        nextCursor: state?.cursor ?? null,
      };
      for (let start = 0; start < rows.length; start += options.batchSize) {
        const chunk = rows.slice(start, start + options.batchSize);
        const batch = this.#storage.transaction((tx) => {
          const now = this.#now();
          const batchResult = {
            alreadyMapped: 0,
            imported: 0,
            held: 0,
            blocked: 0,
            newObjects: 0,
            items: [],
            cursor: report.nextCursor,
          };
          for (const row of chunk) {
            const existing = tx
              .prepare("SELECT disposition FROM mem_legacy_map WHERE old_source = ? AND old_scope = ? AND old_id = ?")
              .get(LEGACY_SOURCE, row.key, row.id);
            if (existing) {
              batchResult.alreadyMapped += 1;
              continue;
            }
            const plan = classifyLegacyRecord(
              this.#recordFromRow(row, this.#evidenceFor(tx, row)),
              options,
            );
            const mapId = this.#idFactory("legmap");
            if (plan.disposition === "imported") {
              const objectIds = this.#writeImportedTargets(tx, plan, now);
              tx.prepare(
                `INSERT INTO mem_legacy_map
                  (map_id, old_source, old_scope, old_id, disposition, reason, persona_id,
                   snapshot_ref, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 'imported', NULL, ?, ?, ?, ?)`,
              ).run(
                mapId,
                LEGACY_SOURCE,
                row.key,
                row.id,
                plan.personaId,
                effectiveSnapshotRef,
                now,
                now,
              );
              for (const objectId of objectIds) {
                tx.prepare("INSERT INTO mem_legacy_targets (map_id, object_id) VALUES (?, ?)").run(
                  mapId,
                  objectId,
                );
              }
              batchResult.imported += 1;
              batchResult.newObjects += objectIds.length;
              batchResult.items.push({
                oldScope: row.key,
                oldId: row.id,
                disposition: "imported",
                reason: null,
                mapId,
                objectIds,
              });
            } else {
              tx.prepare(
                `INSERT INTO mem_legacy_map
                  (map_id, old_source, old_scope, old_id, disposition, reason, persona_id,
                   snapshot_ref, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              ).run(
                mapId,
                LEGACY_SOURCE,
                row.key,
                row.id,
                plan.disposition,
                plan.reason ?? null,
                plan.personaId ?? null,
                effectiveSnapshotRef,
                now,
                now,
              );
              batchResult[plan.disposition] += 1;
              batchResult.items.push({
                oldScope: row.key,
                oldId: row.id,
                disposition: plan.disposition,
                reason: plan.reason ?? null,
                mapId,
                objectIds: [],
              });
            }
          }
          const last = chunk[chunk.length - 1];
          const nextCursor = canonicalJson({ key: last.key, id: last.id });
          const stateRow = tx
            .prepare("SELECT snapshot_ref FROM mem_migration_state WHERE source = ?")
            .get(LEGACY_SOURCE);
          if (stateRow) {
            tx.prepare(
              `UPDATE mem_migration_state
               SET snapshot_ref = COALESCE(snapshot_ref, ?), cursor = ?, updated_at = ?
               WHERE source = ?`,
            ).run(effectiveSnapshotRef, nextCursor, now, LEGACY_SOURCE);
          } else {
            tx.prepare(
              "INSERT INTO mem_migration_state (source, snapshot_ref, cursor, updated_at) VALUES (?, ?, ?, ?)",
            ).run(LEGACY_SOURCE, effectiveSnapshotRef, nextCursor, now);
          }
          batchResult.cursor = nextCursor;
          return batchResult;
        });
        report.alreadyMapped += batch.alreadyMapped;
        report.imported += batch.imported;
        report.held += batch.held;
        report.blocked += batch.blocked;
        report.newObjects += batch.newObjects;
        report.items.push(...batch.items);
        report.nextCursor = batch.cursor;
      }
      return report;
    });
  }
}
