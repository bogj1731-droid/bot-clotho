// Clotho 01 MemoryStore 的低层 SQLite 仓库。
// 只通过 SqliteStorage（写屏障 + 同步事务）访问主库；年库不参与记忆正文写入。
// 授权判断使用调用方传入的可信 access 上下文与库中受众列，稳定 ID 本身不含授权信息。
import { normalizeAudience, parseAudienceJson } from "../sources/keys.js";
import { assertWritableAccess } from "../memory-store/access.js";
import { DERIVED_KIND, MEMORY_ACTIONS } from "../memory-store/constants.js";
import { MemoryStoreError } from "../memory-store/errors.js";
import {
  canonicalJson,
  canReadAudience,
  memoryArtifactId,
  memoryAudienceContains,
  opaqueId,
  scopeKeyForAudience,
} from "../memory-store/keys.js";
import {
  memoryRequestDigest,
  validateClaimValue,
} from "../memory-store/validation.js";

const ACTION_SET = new Set(MEMORY_ACTIONS);

export class MemoryStoreRepository {
  #storage;
  #now;
  #idFactory;
  #readyPromise = null;

  constructor(storage, { now = Date.now, idFactory = opaqueId } = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function" || typeof storage.transaction !== "function") {
      throw new TypeError("MemoryStoreRepository 需要 SqliteStorage（含 withWriteBarrier/transaction）");
    }
    this.#storage = storage;
    this.#now = now;
    this.#idFactory = idFactory;
  }

  get storage() {
    return this.#storage;
  }

  async #ready() {
    if (!this.#readyPromise) {
      this.#readyPromise = (async () => {
        if (typeof this.#storage.init === "function") await this.#storage.init();
        if (!this.#storage.main) {
          throw new MemoryStoreError("STORAGE_NOT_READY", "SqliteStorage 尚未初始化，无法访问 main");
        }
      })();
    }
    return this.#readyPromise;
  }

  // ---------------------------------------------------------------------------
  // 写入：幂等键 → epoch → 版本 → 来源/证据 → 父依赖 → 容量 → 落库
  // ---------------------------------------------------------------------------
  async apply(ctx, request) {
    if (!ACTION_SET.has(request.action)) {
      throw new MemoryStoreError("INVALID_REQUEST", `不支持的 action: ${String(request.action)}`);
    }
    assertWritableAccess(ctx);
    await this.#ready();
    const digest = memoryRequestDigest(ctx.personaId, request);
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => this.#applyInTransaction(db, ctx, request, digest)),
    );
  }

  #recordOutcome(db, ctx, request, digest, result) {
    const now = this.#now();
    db.prepare(
      `INSERT INTO mem_write_ops
        (op_id, persona_id, action, input_digest, outcome, result_json, object_id, revision, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      request.opId,
      ctx.personaId,
      request.action,
      digest,
      result.outcome,
      JSON.stringify(result),
      result.id ?? null,
      result.rev ?? null,
      now,
    );
    return result;
  }

  #applyInTransaction(db, ctx, request, digest) {
    const now = this.#now();
    const proposal = request.proposal;

    // 1) 操作幂等：同键同输入返回原结果，同键异输入/异人格报冲突。
    const existing = db.prepare("SELECT * FROM mem_write_ops WHERE op_id = ?").get(request.opId);
    if (existing) {
      if (existing.persona_id !== ctx.personaId || existing.input_digest !== digest) {
        throw new MemoryStoreError("OP_CONFLICT", `操作键 ${request.opId} 已被不同输入使用`);
      }
      const original = JSON.parse(existing.result_json);
      if (existing.outcome === "applied") {
        return {
          outcome: "duplicate",
          id: existing.object_id,
          rev: existing.revision,
          reason: "DUPLICATE",
          original,
        };
      }
      return original;
    }

    // 2) 学习 epoch 预期：任何一项不一致都 hold，不写任何记忆。
    for (const expected of request.expectedEpochs) {
      const row = db.prepare("SELECT epoch FROM learning_epochs WHERE scope_key = ?").get(expected.scopeKey);
      const actual = row ? Number(row.epoch) : 0;
      if (actual !== expected.epoch) {
        return this.#recordOutcome(db, ctx, request, digest, {
          outcome: "held",
          id: request.targetId ?? null,
          rev: null,
          reason: "EPOCH_MISMATCH",
          scopeKey: expected.scopeKey,
          expectedEpoch: expected.epoch,
          actualEpoch: actual,
        });
      }
    }

    // 3) 解析目标对象 / 修订目标。
    let objectRow = null;
    let id = request.targetId;
    let kind;
    let ownerKey;
    let audience;
    let scopeKey;
    let newRev = 1;

    if (request.action === "revise") {
      objectRow = db
        .prepare("SELECT * FROM mem_objects WHERE id = ? AND persona_id = ?")
        .get(id, ctx.personaId);
      if (!objectRow) {
        throw new MemoryStoreError("OBJECT_NOT_FOUND", `记忆对象不存在或不属于当前人格: ${id}`);
      }
      if (Number(objectRow.head_rev) !== request.expectedRev) {
        return this.#recordOutcome(db, ctx, request, digest, {
          outcome: "stale",
          id,
          rev: Number(objectRow.head_rev),
          reason: "VERSION_CONFLICT",
        });
      }
      kind = proposal.kind ?? objectRow.kind;
      if (proposal.kind !== null && proposal.kind !== objectRow.kind) {
        throw new MemoryStoreError("INVALID_REQUEST", "修订不能改变对象的 kind");
      }
      ownerKey = proposal.ownerKey ?? objectRow.owner_key;
      if (proposal.ownerKey !== null && proposal.ownerKey !== objectRow.owner_key) {
        throw new MemoryStoreError("INVALID_REQUEST", "修订不能改变对象的 ownerKey");
      }
      const objectAudience = parseAudienceJson(objectRow.audience_json);
      if (proposal.audience !== null && canonicalJson(proposal.audience) !== canonicalJson(objectAudience)) {
        throw new MemoryStoreError("INVALID_REQUEST", "修订不能改变或扩大对象的受众上限");
      }
      audience = objectAudience;
      scopeKey = objectRow.scope_key;
      newRev = request.expectedRev + 1;
    } else {
      if (proposal.kind === null || proposal.ownerKey === null || proposal.audience === null) {
        throw new MemoryStoreError("INVALID_REQUEST", "create 需要 kind/ownerKey/audience");
      }
      kind = proposal.kind;
      ownerKey = proposal.ownerKey;
      audience = proposal.audience;
      scopeKey = scopeKeyForAudience(audience);
      if (request.targetId === null) {
        let generated;
        do {
          generated = this.#idFactory("mem");
        } while (db.prepare("SELECT 1 FROM mem_objects WHERE id = ?").get(generated));
        id = generated;
      } else {
        id = request.targetId;
        if (db.prepare("SELECT 1 FROM mem_objects WHERE id = ?").get(id)) {
          throw new MemoryStoreError("OBJECT_EXISTS", `记忆对象已存在: ${id}`);
        }
      }
    }

    if (ctx.allowedOwnerKeys !== null && !ctx.allowedOwnerKeys.includes(ownerKey)) {
      throw new MemoryStoreError("ACCESS_DENIED", `当前访问上下文不允许写 ownerKey: ${ownerKey}`);
    }
    if (ctx.allowedScopeKeys !== null && !ctx.allowedScopeKeys.includes(scopeKey)) {
      throw new MemoryStoreError("ACCESS_DENIED", `当前访问上下文不允许写 scopeKey: ${scopeKey}`);
    }

    // 4) 对象形状与 value 解析（边/画像字段缺省时从对象元数据合成稳定值）。
    let value = proposal.hasValue ? proposal.value : null;
    let edge = null;
    let profile = null;

    if (kind === "edge") {
      if (proposal.edge !== null) {
        edge = proposal.edge;
      } else if (objectRow) {
        const prev = db
          .prepare("SELECT from_id, predicate, to_id, weight FROM mem_edges WHERE id = ? AND rev = ?")
          .get(id, request.expectedRev);
        if (!prev) {
          throw new MemoryStoreError("INVALID_REQUEST", "edge 修订需要 proposal.edge 或既有 edge 版本");
        }
        edge = {
          fromId: prev.from_id,
          predicate: prev.predicate,
          toId: prev.to_id,
          weight: Number(prev.weight),
        };
      } else {
        throw new MemoryStoreError("INVALID_REQUEST", "edge 对象需要 proposal.edge");
      }
      for (const endpointId of [edge.fromId, edge.toId]) {
        const endpoint = db
          .prepare("SELECT 1 AS found FROM mem_objects WHERE id = ? AND persona_id = ?")
          .get(endpointId, ctx.personaId);
        if (!endpoint) {
          throw new MemoryStoreError("INVALID_REQUEST", `edge 端点不存在或不属于当前人格: ${endpointId}`);
        }
      }
      if (!proposal.hasValue) {
        value = { fromId: edge.fromId, predicate: edge.predicate, toId: edge.toId, weight: edge.weight };
      }
    } else if (proposal.edge !== null) {
      throw new MemoryStoreError("INVALID_REQUEST", "只有 edge 对象才能携带 proposal.edge");
    }

    if (kind === "profile") {
      const existingProfile = db
        .prepare("SELECT * FROM mem_profile_fields WHERE object_id = ?")
        .get(id);
      if (proposal.profile !== null) {
        profile = proposal.profile;
        if (existingProfile) {
          if (
            existingProfile.persona_id !== ctx.personaId ||
            existingProfile.profile_kind !== profile.profileKind ||
            existingProfile.subject_key !== profile.subjectKey ||
            existingProfile.context_key !== profile.contextKey ||
            existingProfile.field_key !== profile.fieldKey ||
            existingProfile.field_category !== profile.fieldCategory
          ) {
            throw new MemoryStoreError("INVALID_REQUEST", "修订不能改变画像字段身份；请新建另一个字段对象");
          }
        }
      } else if (existingProfile) {
        profile = {
          profileKind: existingProfile.profile_kind,
          subjectKey: existingProfile.subject_key,
          contextKey: existingProfile.context_key,
          fieldKey: existingProfile.field_key,
          fieldCategory: existingProfile.field_category,
        };
      } else {
        throw new MemoryStoreError("INVALID_REQUEST", "profile 对象需要 proposal.profile 或已有画像字段");
      }
      if (!existingProfile) {
        const taken = db
          .prepare(
            `SELECT object_id FROM mem_profile_fields
             WHERE persona_id = ? AND profile_kind = ? AND subject_key = ?
               AND context_key = ? AND field_key = ? AND scope_key = ?`,
          )
          .get(ctx.personaId, profile.profileKind, profile.subjectKey, profile.contextKey, profile.fieldKey, scopeKey);
        if (taken) {
          throw new MemoryStoreError("PROFILE_FIELD_CONFLICT", `画像字段已被对象占用: ${taken.object_id}`);
        }
      }
      if (!proposal.hasValue) {
        value = {
          profileKind: profile.profileKind,
          subjectKey: profile.subjectKey,
          contextKey: profile.contextKey,
          fieldKey: profile.fieldKey,
        };
      }
    } else if (proposal.profile !== null) {
      throw new MemoryStoreError("INVALID_REQUEST", "只有 profile 对象才能携带 proposal.profile");
    }

    if (kind === "claim") {
      if (!proposal.hasValue) throw new MemoryStoreError("INVALID_REQUEST", "claim 需要 proposal.value");
      validateClaimValue(value);
    } else if (kind === "entity" || kind === "anchor") {
      if (!proposal.hasValue) throw new MemoryStoreError("INVALID_REQUEST", `${kind} 需要 proposal.value`);
    }

    // 5) 证据组校验：每个 set 内所有叶来源都必须有效，且父版本齐全有效。
    if (proposal.supportSets.length > 0 && request.sourceSnapshot === null) {
      return this.#recordOutcome(db, ctx, request, digest, {
        outcome: "stale",
        id: request.targetId ?? null,
        rev: null,
        reason: "SOURCE_SNAPSHOT_MISSING",
      });
    }
    const snapshotMap = request.sourceSnapshot
      ? new Map(request.sourceSnapshot.sources.map((entry) => [entry.key, entry.version]))
      : null;
    const normalizedSets = [];

    for (const set of proposal.supportSets) {
      const setAudience = set.audience ?? audience;
      if (!memoryAudienceContains(audience, setAudience)) {
        throw new MemoryStoreError(
          "AUDIENCE_MISMATCH",
          `依据组 ${set.setId} 的受众超过对象受众上限`,
        );
      }
      const locators = [];
      const derived = new Map();
      for (const locator of set.locators) {
        const snapshotVersion = snapshotMap.get(locator.sourceKey);
        if (snapshotVersion === undefined) {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "stale",
            id: request.targetId ?? null,
            rev: null,
            reason: "SOURCE_SNAPSHOT_MISSING",
          });
        }
        if (locator.sourceVersion !== null && locator.sourceVersion !== snapshotVersion) {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "stale",
            id: request.targetId ?? null,
            rev: null,
            reason: "SOURCE_VERSION_MISMATCH",
          });
        }
        const sourceRow = db
          .prepare("SELECT status, version, audience_json FROM source_status WHERE source_key = ?")
          .get(locator.sourceKey);
        if (!sourceRow || sourceRow.status !== "active") {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "stale",
            id: request.targetId ?? null,
            rev: null,
            reason: "SOURCE_NOT_ACTIVE",
          });
        }
        if (snapshotVersion < 1 || Number(sourceRow.version) !== snapshotVersion) {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "stale",
            id: request.targetId ?? null,
            rev: null,
            reason: "SOURCE_VERSION_STALE",
          });
        }
        const sourceAudience = parseAudienceJson(sourceRow.audience_json);
        if (!memoryAudienceContains(sourceAudience, setAudience)) {
          throw new MemoryStoreError(
            "AUDIENCE_MISMATCH",
            `来源受众不覆盖依据组 ${set.setId} 受众: ${locator.sourceKey}`,
          );
        }
        locators.push({ ...locator, sourceVersion: snapshotVersion });
        derived.set(locator.sourceKey, snapshotVersion);
      }

      const parents = [];
      for (const parent of set.parents) {
        if (parent.parentId === id) {
          throw new MemoryStoreError("INVALID_REQUEST", "证据依赖不能指向自身");
        }
        const parentObj = db
          .prepare("SELECT * FROM mem_objects WHERE id = ? AND persona_id = ?")
          .get(parent.parentId, ctx.personaId);
        if (!parentObj) {
          throw new MemoryStoreError(
            "INVALID_PARENT",
            `父对象不存在或不属于当前人格: ${parent.parentId}`,
          );
        }
        if (parent.parentRev > Number(parentObj.head_rev)) {
          throw new MemoryStoreError(
            "INVALID_PARENT",
            `父版本尚未提交: ${parent.parentId}@${parent.parentRev}`,
          );
        }
        const parentRevRow = db
          .prepare("SELECT * FROM mem_revisions WHERE id = ? AND rev = ?")
          .get(parent.parentId, parent.parentRev);
        if (!parentRevRow) {
          throw new MemoryStoreError(
            "INVALID_PARENT",
            `父修订不存在: ${parent.parentId}@${parent.parentRev}`,
          );
        }
        if (this.#hasParentCycle(db, id, parent.parentId, parent.parentRev)) {
          throw new MemoryStoreError("INVALID_PARENT", "记忆派生依赖成环");
        }
        const parentAudience = parseAudienceJson(parentObj.audience_json);
        if (!memoryAudienceContains(parentAudience, setAudience)) {
          throw new MemoryStoreError(
            "AUDIENCE_MISMATCH",
            `父对象受众不覆盖依据组 ${set.setId} 受众: ${parent.parentId}`,
          );
        }
        if (!this.#revisionStateUsable(db, parentObj, parentRevRow, "current", null, now)) {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "stale",
            id: request.targetId ?? null,
            rev: null,
            reason: "PARENT_STALE",
          });
        }
        const parentSupport = this.#findValidSupport(db, {
          personaId: ctx.personaId,
          object: parentObj,
          revision: parentRevRow,
          requirement: { type: "audience", audience: setAudience },
          mode: "current",
          asOf: null,
          now,
          stack: new Set([`${id}:${newRev}`]),
        });
        if (!parentSupport) {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "stale",
            id: request.targetId ?? null,
            rev: null,
            reason: "PARENT_STALE",
          });
        }
        parents.push({ parentId: parent.parentId, parentRev: parent.parentRev });
      }

      const artifactId = memoryArtifactId(id, newRev, set.setId);
      const conflict = db
        .prepare("SELECT artifact_id FROM derived_sources WHERE artifact_id = ? LIMIT 1")
        .get(artifactId);
      if (conflict) {
        throw new MemoryStoreError("ARTIFACT_CONFLICT", `派生产物键已存在: ${artifactId}`);
      }
      normalizedSets.push({
        setId: set.setId,
        artifactId,
        audience: setAudience,
        evidenceKind: set.evidenceKind,
        locators,
        parents,
        derived,
      });
    }

    const status = normalizedSets.length > 0 ? "confirmed" : "candidate";

    // 6) 容量：按映射后的 persona/owner/scope 限制有内容的长期事实数；
    //    淘汰未保护的最低价值项；全部受保护则整体 hold 且不落任何写入。
    if (request.maxPerScope !== null && status === "confirmed" && kind !== "edge") {
      const currentRows = db
        .prepare(
          `SELECT o.id AS id, o.protected AS protected, r.importance AS importance,
                  r.last_confirmed_at AS last_confirmed_at, o.updated_at AS updated_at
           FROM mem_objects o
           JOIN mem_revisions r ON r.id = o.id AND r.rev = o.head_rev
           WHERE o.persona_id = ? AND o.owner_key = ? AND o.scope_key = ?
             AND o.kind != 'edge' AND o.id != ?
             AND r.status = 'confirmed' AND r.disposition = 'active'`,
        )
        .all(ctx.personaId, ownerKey, scopeKey, id);
      const projected = currentRows.length + 1;
      const excess = Math.max(0, projected - request.maxPerScope);
      if (excess > 0) {
        const evictable = currentRows
          .filter((row) => Number(row.protected) === 0)
          .sort((a, b) => {
            const importanceDiff = Number(a.importance) - Number(b.importance);
            if (importanceDiff !== 0) return importanceDiff;
            const aConfirmed = a.last_confirmed_at === null ? -Infinity : Number(a.last_confirmed_at);
            const bConfirmed = b.last_confirmed_at === null ? -Infinity : Number(b.last_confirmed_at);
            if (aConfirmed !== bConfirmed) return aConfirmed - bConfirmed;
            const updatedDiff = Number(a.updated_at) - Number(b.updated_at);
            if (updatedDiff !== 0) return updatedDiff;
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          });
        if (evictable.length < excess) {
          return this.#recordOutcome(db, ctx, request, digest, {
            outcome: "held",
            id: request.targetId ?? null,
            rev: null,
            reason: "CAPACITY_FULL",
          });
        }
        const evictStatement = db.prepare(
          `UPDATE mem_revisions
           SET disposition = 'capacity_evicted', disposition_reason = ?, status = 'blocked'
           WHERE id = ? AND rev = (SELECT head_rev FROM mem_objects WHERE id = ?)`,
        );
        for (const row of evictable.slice(0, excess)) {
          evictStatement.run("capacity_limit", row.id, row.id);
        }
      }
    }

    // 7) 落库：对象/修订/证据组/派生反查/父依赖/边/画像字段。
    if (request.action === "create") {
      db.prepare(
        `INSERT INTO mem_objects
          (id, persona_id, kind, owner_key, scope_key, audience_json, head_rev,
           protected, protection_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        ctx.personaId,
        kind,
        ownerKey,
        scopeKey,
        JSON.stringify(audience),
        proposal.protected ? 1 : 0,
        proposal.protectionReason,
        now,
        now,
      );
    } else {
      const updated = db
        .prepare(
          `UPDATE mem_objects
           SET head_rev = head_rev + 1,
               updated_at = ?,
               protected = CASE WHEN ? = 1 THEN 1 ELSE protected END,
               protection_reason = CASE WHEN ? = 1 THEN ? ELSE protection_reason END
           WHERE id = ? AND persona_id = ? AND head_rev = ?`,
        )
        .run(
          now,
          proposal.protected ? 1 : 0,
          proposal.protected ? 1 : 0,
          proposal.protectionReason,
          id,
          ctx.personaId,
          request.expectedRev,
        );
      if (Number(updated.changes) !== 1) {
        return this.#recordOutcome(db, ctx, request, digest, {
          outcome: "stale",
          id,
          rev: Number(objectRow.head_rev),
          reason: "VERSION_CONFLICT",
        });
      }
      // 旧版本只改处置状态（正文列由触发器保护，永不原地改写）。
      db.prepare(
        `UPDATE mem_revisions
         SET disposition = ?, disposition_reason = ?
         WHERE id = ? AND rev = ? AND disposition = 'active'`,
      ).run(proposal.dispositionOfOld, `superseded_by:${newRev}`, id, request.expectedRev);
    }

    const learnedAt = proposal.learnedAt ?? now;
    const lastConfirmedAt = proposal.lastConfirmedAt ?? (status === "confirmed" ? now : null);
    db.prepare(
      `INSERT INTO mem_revisions
        (id, rev, value_json, fact_state, basis_kind, importance,
         occurred_from, occurred_to, learned_at, valid_from, valid_to,
         last_confirmed_at, disposition, disposition_reason, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
    ).run(
      id,
      newRev,
      canonicalJson(value),
      proposal.factState,
      proposal.basisKind,
      proposal.importance,
      proposal.occurredFrom,
      proposal.occurredTo,
      learnedAt,
      proposal.validFrom,
      proposal.validTo,
      lastConfirmedAt,
      status,
      now,
    );

    for (const set of normalizedSets) {
      db.prepare(
        `INSERT INTO mem_support_sets
          (id, rev, set_id, artifact_id, audience_json, evidence_kind, locators_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        newRev,
        set.setId,
        set.artifactId,
        JSON.stringify(set.audience),
        set.evidenceKind,
        JSON.stringify(set.locators),
        now,
      );
      for (const [sourceKey, version] of set.derived) {
        db.prepare(
          `INSERT INTO derived_sources
            (artifact_id, kind, source_key, source_version, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        ).run(set.artifactId, DERIVED_KIND, sourceKey, version, now);
      }
      for (const parent of set.parents) {
        db.prepare(
          `INSERT INTO mem_parents
            (child_id, child_rev, set_id, parent_id, parent_rev, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        ).run(id, newRev, set.setId, parent.parentId, parent.parentRev, now);
      }
    }

    if (kind === "edge") {
      db.prepare(
        `INSERT INTO mem_edges
          (id, rev, persona_id, from_id, predicate, to_id, weight, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, newRev, ctx.personaId, edge.fromId, edge.predicate, edge.toId, edge.weight, now);
    }

    if (kind === "profile") {
      if (request.action === "create") {
        db.prepare(
          `INSERT INTO mem_profile_fields
            (persona_id, profile_kind, subject_key, context_key, field_key,
             field_category, scope_key, object_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          ctx.personaId,
          profile.profileKind,
          profile.subjectKey,
          profile.contextKey,
          profile.fieldKey,
          profile.fieldCategory,
          scopeKey,
          id,
          now,
          now,
        );
      } else {
        db.prepare("UPDATE mem_profile_fields SET updated_at = ? WHERE object_id = ?").run(now, id);
      }
    }

    return this.#recordOutcome(db, ctx, request, digest, {
      outcome: "applied",
      id,
      rev: newRev,
      status,
      kind,
      ownerKey,
      scopeKey,
    });
  }

  #hasParentCycle(db, childId, startParentId, startParentRev) {
    const visiting = new Set();
    const visited = new Set();
    const visit = (objectId, rev) => {
      if (objectId === childId) return true;
      const key = `${objectId}:${rev}`;
      if (visiting.has(key)) return true;
      if (visited.has(key)) return false;
      visiting.add(key);
      const rows = db
        .prepare("SELECT parent_id, parent_rev FROM mem_parents WHERE child_id = ? AND child_rev = ?")
        .all(objectId, rev);
      for (const row of rows) {
        if (visit(row.parent_id, Number(row.parent_rev))) return true;
      }
      visiting.delete(key);
      visited.add(key);
      return false;
    };
    return visit(startParentId, startParentRev);
  }

  // ---------------------------------------------------------------------------
  // 读取资格：元数据 + 证据组 + 父链 + 来源版本，全部有效才可用
  // ---------------------------------------------------------------------------
  #revisionStateUsable(db, objectRow, revisionRow, mode, asOf, now) {
    if (!revisionRow) return false;
    const rev = Number(revisionRow.rev);
    const head = Number(objectRow.head_rev);
    if (revisionRow.status !== "confirmed") return false;
    if (mode === "current") {
      if (rev !== head) return false;
      if (revisionRow.disposition !== "active") return false;
      if (revisionRow.valid_from !== null && revisionRow.valid_from !== undefined && Number(revisionRow.valid_from) > now) {
        return false;
      }
      if (revisionRow.valid_to !== null && revisionRow.valid_to !== undefined && Number(revisionRow.valid_to) < now) {
        return false;
      }
      const marks = db
        .prepare(
          "SELECT mode, through_rev FROM mem_revision_invalidations WHERE persona_id = ? AND object_id = ?",
        )
        .all(objectRow.persona_id, objectRow.id);
      for (const mark of marks) {
        if (Number(mark.through_rev) >= rev) return false;
      }
      return true;
    }
    // asOf / 历史视图：只允许 active 或 changed 的旧版本；纠错/撤回/忘记不回到历史。
    if (rev > head) return false;
    if (revisionRow.disposition !== "active" && revisionRow.disposition !== "changed") return false;
    const at = Number(asOf);
    if (revisionRow.valid_from !== null && revisionRow.valid_from !== undefined && Number(revisionRow.valid_from) > at) {
      return false;
    }
    if (revisionRow.valid_to !== null && revisionRow.valid_to !== undefined && Number(revisionRow.valid_to) < at) {
      return false;
    }
    const marks = db
      .prepare(
        "SELECT mode, through_rev FROM mem_revision_invalidations WHERE persona_id = ? AND object_id = ?",
      )
      .all(objectRow.persona_id, objectRow.id);
    for (const mark of marks) {
      if (Number(mark.through_rev) >= rev && mark.mode !== "invalidate_current") return false;
    }
    return true;
  }

  #requirementSatisfied(requirement, audience) {
    if (requirement.type === "access") return canReadAudience(requirement.access, audience);
    return memoryAudienceContains(audience, requirement.audience);
  }

  #edgeEndpointsUsable(db, ctx, objectRow, revisionRow, mode) {
    const edge = db
      .prepare("SELECT from_id, to_id FROM mem_edges WHERE id = ? AND rev = ?")
      .get(objectRow.id, revisionRow.rev);
    if (!edge) return false;
    for (const endpointId of [edge.from_id, edge.to_id]) {
      const endpointObj = db
        .prepare("SELECT * FROM mem_objects WHERE id = ? AND persona_id = ?")
        .get(endpointId, objectRow.persona_id);
      if (!endpointObj) return false;
      if (!canReadAudience(ctx, parseAudienceJson(endpointObj.audience_json))) return false;
      const endpointRev = db
        .prepare("SELECT status, disposition FROM mem_revisions WHERE id = ? AND rev = ?")
        .get(endpointId, endpointObj.head_rev);
      if (!endpointRev || endpointRev.status !== "confirmed") return false;
      if (mode === "current" && endpointRev.disposition !== "active") return false;
    }
    return true;
  }

  #findValidSupport(db, { personaId, object, revision, requirement, mode, asOf, now, stack }) {
    const revKey = `${object.id}:${Number(revision.rev)}`;
    if (stack.has(revKey)) return null;
    const nextStack = new Set(stack);
    nextStack.add(revKey);
    const sets = db
      .prepare(
        `SELECT set_id, artifact_id, audience_json, evidence_kind, locators_json
         FROM mem_support_sets WHERE id = ? AND rev = ? ORDER BY set_id ASC`,
      )
      .all(object.id, revision.rev);

    for (const set of sets) {
      const audience = parseAudienceJson(set.audience_json);
      if (!this.#requirementSatisfied(requirement, audience)) continue;
      let locators;
      try {
        locators = JSON.parse(set.locators_json);
      } catch {
        continue;
      }
      if (!Array.isArray(locators) || locators.length === 0) continue;
      const derivedRows = db
        .prepare("SELECT source_key, source_version, kind FROM derived_sources WHERE artifact_id = ?")
        .all(set.artifact_id);
      const derivedMap = new Map(derivedRows.map((row) => [row.source_key, row]));
      const snapshot = new Map();
      let ok = true;
      for (const locator of locators) {
        if (
          !locator ||
          typeof locator.sourceKey !== "string" ||
          !Number.isSafeInteger(locator.sourceVersion)
        ) {
          ok = false;
          break;
        }
        const source = db
          .prepare("SELECT status, version, audience_json FROM source_status WHERE source_key = ?")
          .get(locator.sourceKey);
        if (!source || source.status !== "active" || Number(source.version) !== locator.sourceVersion) {
          ok = false;
          break;
        }
        if (!this.#requirementSatisfied(requirement, parseAudienceJson(source.audience_json))) {
          ok = false;
          break;
        }
        const derived = derivedMap.get(locator.sourceKey);
        if (
          !derived ||
          derived.kind !== DERIVED_KIND ||
          Number(derived.source_version) !== locator.sourceVersion
        ) {
          ok = false;
          break;
        }
        const previous = snapshot.get(locator.sourceKey);
        if (previous !== undefined && previous !== locator.sourceVersion) {
          ok = false;
          break;
        }
        snapshot.set(locator.sourceKey, locator.sourceVersion);
      }
      if (!ok) continue;

      const parents = db
        .prepare(
          `SELECT parent_id, parent_rev FROM mem_parents
           WHERE child_id = ? AND child_rev = ? AND set_id = ?
           ORDER BY parent_id ASC, parent_rev ASC`,
        )
        .all(object.id, revision.rev, set.set_id);
      const parentRefs = [];
      for (const parent of parents) {
        const parentObj = db
          .prepare("SELECT * FROM mem_objects WHERE id = ? AND persona_id = ?")
          .get(parent.parent_id, personaId);
        if (!parentObj) {
          ok = false;
          break;
        }
        const parentAudience = parseAudienceJson(parentObj.audience_json);
        if (!this.#requirementSatisfied(requirement, parentAudience)) {
          ok = false;
          break;
        }
        const parentRevRow = db
          .prepare("SELECT * FROM mem_revisions WHERE id = ? AND rev = ?")
          .get(parent.parent_id, parent.parent_rev);
        if (!parentRevRow) {
          ok = false;
          break;
        }
        if (!this.#revisionStateUsable(db, parentObj, parentRevRow, mode, asOf, now)) {
          ok = false;
          break;
        }
        const parentSupport = this.#findValidSupport(db, {
          personaId,
          object: parentObj,
          revision: parentRevRow,
          requirement,
          mode,
          asOf,
          now,
          stack: nextStack,
        });
        if (!parentSupport) {
          ok = false;
          break;
        }
        for (const [key, version] of parentSupport.snapshot) {
          const previous = snapshot.get(key);
          if (previous !== undefined && previous !== version) {
            ok = false;
            break;
          }
          snapshot.set(key, version);
        }
        if (!ok) break;
        parentRefs.push({ parentId: parent.parent_id, parentRev: Number(parent.parent_rev) });
      }
      if (!ok) continue;
      return {
        set: {
          setId: set.set_id,
          artifactId: set.artifact_id,
          audience,
          evidenceKind: set.evidence_kind,
          locators,
        },
        parentRefs,
        snapshot,
      };
    }
    return null;
  }

  #tryRevision(db, ctx, objectRow, revisionRow, mode, asOf, now) {
    if (!this.#revisionStateUsable(db, objectRow, revisionRow, mode, asOf, now)) return null;
    if (objectRow.kind === "edge" && !this.#edgeEndpointsUsable(db, ctx, objectRow, revisionRow, mode)) {
      return null;
    }
    const support = this.#findValidSupport(db, {
      personaId: ctx.personaId,
      object: objectRow,
      revision: revisionRow,
      requirement: { type: "access", access: ctx },
      mode,
      asOf,
      now,
      stack: new Set(),
    });
    if (!support) return null;
    const sources = [...support.snapshot.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, version]) => ({ key, version }));
    const sourceSnapshot = { sources };
    return {
      id: objectRow.id,
      rev: Number(revisionRow.rev),
      kind: objectRow.kind,
      ownerKey: objectRow.owner_key,
      scopeKey: objectRow.scope_key,
      status: revisionRow.status,
      factState: revisionRow.fact_state,
      importance: Number(revisionRow.importance),
      disposition: revisionRow.disposition,
      protected: Number(objectRow.protected) === 1,
      supportSet: {
        setId: support.set.setId,
        artifactId: support.set.artifactId,
        audience: support.set.audience,
        evidenceKind: support.set.evidenceKind,
        locators: support.set.locators,
        parents: support.parentRefs,
        sourceSnapshot,
      },
      parentRefs: support.parentRefs,
      sourceSnapshot,
    };
  }

  #evaluateObject(db, ctx, objectRow, options, now) {
    if (ctx.allowedOwnerKeys !== null && !ctx.allowedOwnerKeys.includes(objectRow.owner_key)) {
      return null;
    }
    if (ctx.allowedScopeKeys !== null && !ctx.allowedScopeKeys.includes(objectRow.scope_key)) {
      return null;
    }
    const audience = parseAudienceJson(objectRow.audience_json);
    if (!canReadAudience(ctx, audience)) return null;
    if (options.asOf === null) {
      const revision = db
        .prepare("SELECT * FROM mem_revisions WHERE id = ? AND rev = ?")
        .get(objectRow.id, objectRow.head_rev);
      if (!revision) return null;
      return this.#tryRevision(db, ctx, objectRow, revision, "current", null, now);
    }
    const revisions = db
      .prepare("SELECT * FROM mem_revisions WHERE id = ? AND rev <= ? ORDER BY rev DESC")
      .all(objectRow.id, objectRow.head_rev);
    for (const revision of revisions) {
      const meta = this.#tryRevision(db, ctx, objectRow, revision, "asOf", options.asOf, now);
      if (meta) return meta;
    }
    return null;
  }

  async eligible(ctx, options) {
    await this.#ready();
    const db = this.#storage.main;
    const now = this.#now();
    const params = [ctx.personaId];
    let sql = "SELECT * FROM mem_objects WHERE persona_id = ?";
    if (options.kind !== null) {
      sql += " AND kind = ?";
      params.push(options.kind);
    }
    if (options.ownerKeys !== null) {
      if (options.ownerKeys.length === 0) return [];
      sql += ` AND owner_key IN (${options.ownerKeys.map(() => "?").join(", ")})`;
      params.push(...options.ownerKeys);
    }
    sql += " ORDER BY id ASC";
    const rows = db.prepare(sql).all(...params);
    const results = [];
    for (const row of rows) {
      const meta = this.#evaluateObject(db, ctx, row, options, now);
      if (meta) results.push(meta);
    }
    return results;
  }

  async read(ctx, options) {
    await this.#ready();
    const db = this.#storage.main;
    const now = this.#now();
    const objectRow = db
      .prepare("SELECT * FROM mem_objects WHERE id = ? AND persona_id = ?")
      .get(options.id, ctx.personaId);
    if (!objectRow) return null;
    const meta = this.#evaluateObject(
      db,
      ctx,
      objectRow,
      { asOf: options.asOf, ownerKeys: null, kind: null },
      now,
    );
    if (!meta) return null;
    const revision = db
      .prepare("SELECT value_json FROM mem_revisions WHERE id = ? AND rev = ?")
      .get(meta.id, meta.rev);
    if (!revision) return null;
    let value;
    try {
      value = JSON.parse(revision.value_json);
    } catch {
      return null;
    }
    return { ...meta, value };
  }

  // 主库投影入口：独立治理日志由调用方先写，再以同一 operationId 幂等投影到本表。
  async markInvalidation(ctx, request) {
    assertWritableAccess(ctx);
    await this.#ready();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const now = this.#now();
        const existing = db
          .prepare(
            "SELECT object_id, through_rev, mode, persona_id FROM mem_revision_invalidations WHERE operation_id = ?",
          )
          .all(request.operationId);
        if (existing.length > 0) {
          const same =
            existing.length === 1 &&
            existing[0].persona_id === ctx.personaId &&
            existing[0].object_id === request.objectId &&
            Number(existing[0].through_rev) === request.throughRev &&
            existing[0].mode === request.mode;
          if (!same) {
            throw new MemoryStoreError(
              "OP_CONFLICT",
              `失效操作键 ${request.operationId} 已被不同输入使用`,
            );
          }
          return {
            outcome: "duplicate",
            id: request.objectId,
            throughRev: request.throughRev,
            mode: request.mode,
          };
        }
        const objectRow = db
          .prepare("SELECT head_rev FROM mem_objects WHERE id = ? AND persona_id = ?")
          .get(request.objectId, ctx.personaId);
        if (!objectRow) {
          throw new MemoryStoreError("OBJECT_NOT_FOUND", `记忆对象不存在或不属于当前人格: ${request.objectId}`);
        }
        if (request.throughRev > Number(objectRow.head_rev)) {
          throw new MemoryStoreError("INVALID_REQUEST", "throughRev 不能超过对象当前 head_rev");
        }
        db.prepare(
          `INSERT INTO mem_revision_invalidations
            (operation_id, persona_id, object_id, through_rev, mode, reason, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          request.operationId,
          ctx.personaId,
          request.objectId,
          request.throughRev,
          request.mode,
          request.reason,
          now,
        );
        return {
          outcome: "applied",
          id: request.objectId,
          throughRev: request.throughRev,
          mode: request.mode,
        };
      }),
    );
  }

  async resolveLegacyId(ctx, lookup) {
    await this.#ready();
    const db = this.#storage.main;
    const map = db
      .prepare("SELECT * FROM mem_legacy_map WHERE old_source = ? AND old_scope = ? AND old_id = ?")
      .get(lookup.oldSource, lookup.oldScope, lookup.oldId);
    if (!map) return null;
    if (map.persona_id !== null && map.persona_id !== ctx.personaId) return null;
    const targets = db
      .prepare("SELECT object_id FROM mem_legacy_targets WHERE map_id = ? ORDER BY object_id ASC")
      .all(map.map_id)
      .map((row) => row.object_id);
    return {
      mapId: map.map_id,
      disposition: map.disposition,
      reason: map.reason,
      personaId: map.persona_id,
      snapshotRef: map.snapshot_ref,
      targetIds: targets,
    };
  }
}

export function normalizeStoredAudience(json) {
  return parseAudienceJson(json);
}

export function isAudienceWithin(ceiling, candidate) {
  return memoryAudienceContains(normalizeAudience(ceiling), normalizeAudience(candidate));
}
