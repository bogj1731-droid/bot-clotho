/**
 * 04-Profiles：场景画像服务（personal / member / group / impression）。
 *
 * 提供字段级修订、纠错、撤回、forget、失效水位与按需重建；读取始终先过
 * 受众/身份版本/来源有效性，再按场景与问题选择并渲染。服务不调用模型，
 * 重建候选由当前合法独立证据与未完成处理计算；模型候选可由调用方通过
 * options.propose 在事务外计算后提交。
 *
 * A01/A03 的记忆对象与通用字段表尚未合入本次写范围，因此本服务自带
 * 幂等建表（src/profiles/schema.js）与受限证据快照；对外 API 与设计一致，
 * 后续可把存储后端替换到 mem_profile_fields / mem_objects 而不改调用方。
 */
import { randomUUID } from "node:crypto";

import { parseAudienceJson, parseSourceKey } from "../sources/keys.js";
import {
  PROFILE_CATEGORIES,
  PROFILE_KINDS,
  renderProfileBlock,
  selectProfileFields,
} from "../profiles/render.js";

const CORRECTION_INTENTS = new Set([
  "confirm",
  "correct",
  "change",
  "wrong",
  "retract",
  "forget",
  "misattributed",
  "ambiguous",
]);
const READ_PURPOSES = new Set(["chat", "recall", "memory", "admin_audit"]);
const WRITE_PURPOSES = new Set(["chat", "memory", "admin_audit"]);
const REQUIRED_INDEPENDENT_EVIDENCE = 2;
const MAX_VALUE_CHARS = 500;
const MAX_EXCERPT_CHARS = 240;
const ARTIFACT_PREFIX = "profile-field:";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireText(value, name) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} 必须是非空字符串`);
  }
  return value.trim();
}

function optionalText(value, max = MAX_VALUE_CHARS) {
  if (value === null || value === undefined) return null;
  const text = String(value)
    .replace(/\u0000/g, "")
    .trim()
    .slice(0, max);
  return text === "" ? null : text;
}

function normalizeVersion(value) {
  return Number.isInteger(value) && value >= 0 ? value : 1;
}

function groupIdFromAccess(access, routeId) {
  const explicit = optionalText(access.groupId ?? null, 200);
  if (explicit) return explicit;
  if (
    isRecord(access.route) &&
    access.route.conversationType === "group"
  ) {
    const fromRoute = optionalText(access.route.conversationId ?? null, 200);
    if (fromRoute) return fromRoute;
  }
  try {
    const tuple = JSON.parse(routeId);
    if (
      Array.isArray(tuple) &&
      tuple.length === 5 &&
      tuple[3] === "group"
    ) {
      return optionalText(tuple[4] ?? null, 200);
    }
  } catch {
    // 非规范 routeId 时只能依赖显式 access.groupId/route。
  }
  return null;
}

function normalizeVersionList(value, name) {
  if (value === null || value === undefined) return [];
  const list = Array.isArray(value) ? value : [value];
  const result = [];
  for (const item of list) {
    const text = requireText(item, `${name}[]`);
    if (!result.includes(text)) result.push(text);
  }
  return result;
}

function parseJson(text, fallback) {
  try {
    const parsed = JSON.parse(text);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function uniqueBy(list, keyFn) {
  const seen = new Set();
  const result = [];
  for (const item of list) {
    const key = keyFn(item);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

function parseArtifactId(artifactId) {
  if (typeof artifactId !== "string") return null;
  if (!artifactId.startsWith(ARTIFACT_PREFIX)) return null;
  const rest = artifactId.slice(ARTIFACT_PREFIX.length);
  const index = rest.lastIndexOf(":");
  if (index <= 0) return null;
  const rev = Number(rest.slice(index + 1));
  if (!Number.isInteger(rev) || rev < 1) return null;
  return { fieldId: rest.slice(0, index), rev };
}

function timestampOf(value) {
  const number = typeof value === "function" ? value() : value;
  if (number instanceof Date) return number.getTime();
  if (typeof number === "number" && Number.isFinite(number)) return number;
  if (typeof number === "string") {
    const parsed = Date.parse(number);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export class ProfileService {
  constructor(storage, { sources = null, learning = null, logger = console, now = Date.now } = {}) {
    if (
      !storage ||
      !storage.main ||
      typeof storage.withWriteBarrier !== "function"
    ) {
      throw new TypeError("ProfileService 需要已初始化的 SqliteStorage（含 main 与写屏障）");
    }
    this.storage = storage;
    this.sources = sources;
    this.learning = learning;
    this.logger = logger;
    this.now = now;
    this._initPromise = null;
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      // 画像表由正式迁移 019-profile-schema 建表；这里只确认迁移已完成。
      const hasSchema = this.storage.main
        ?.prepare(
          "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'profile_fields'",
        )
        .get();
      if (!hasSchema) {
        throw new Error("ProfileService 需要已执行 019-profile-schema 迁移的 SqliteStorage");
      }
      return this;
    })();
    return this._initPromise;
  }

  #db() {
    const db = this.storage.main;
    if (!db) throw new Error("ProfileService 数据库未初始化");
    return db;
  }

  async #write(operation) {
    await this.init();
    return this.storage.withWriteBarrier(() => {
      const db = this.#db();
      return this.storage.transaction((tx) => operation(tx, db));
    });
  }

  #all(sql, ...params) {
    return this.#db().prepare(sql).all(...params);
  }

  #get(sql, ...params) {
    return this.#db().prepare(sql).get(...params);
  }

  #timestamp() {
    return timestampOf(this.now);
  }

  #requireAccess(access, mode) {
    if (!isRecord(access)) throw new TypeError("access 必须是访问上下文对象");
    const purpose = access.purpose ?? "chat";
    const allowed = mode === "read" ? READ_PURPOSES : WRITE_PURPOSES;
    if (!allowed.has(purpose)) {
      throw new TypeError(`画像访问 purpose 不受支持：${purpose}`);
    }
    requireText(access.routeId, "access.routeId");
    requireText(access.actor?.identityId, "access.actor.identityId");
    return {
      access,
      purpose,
      routeId: access.routeId,
      groupId: groupIdFromAccess(access, access.routeId),
      identityId: access.actor.identityId,
      routeRefs: normalizeVersionList(access.sharedRouteIds ?? [], "sharedRouteIds"),
      identityVersion: normalizeVersion(access.identityVersion),
      permissionVersion: normalizeVersion(access.permissionVersion),
    };
  }

  #validateIdentity(acc, kind, subjectKey) {
    if (!PROFILE_KINDS.includes(kind)) {
      throw new TypeError("kind 必须是 personal、member、group 或 impression");
    }
    if (kind === "personal") {
      if (!subjectKey.startsWith("user:") || subjectKey.length <= 5) {
        throw new TypeError("personal 画像主语必须是 user:<id>");
      }
      return;
    }
    if (kind === "member") {
      const parts = subjectKey.split(":");
      if (
        parts.length !== 3 ||
        parts[0] !== "member" ||
        !parts[1] ||
        !parts[2]
      ) {
        throw new TypeError("member 画像主语必须是 member:<group>:<user>");
      }
      if (!acc.groupId) {
        throw new TypeError("member 画像需要可验证的群绑定（access.groupId 或规范群 route）");
      }
      if (parts[1] !== acc.groupId) {
        throw new TypeError("member 画像主语必须属于当前群");
      }
      return;
    }
    if (kind === "group") {
      if (!subjectKey.startsWith("group:") || subjectKey.length <= 6) {
        throw new TypeError("group 画像主语必须是 group:<id>");
      }
      if (!acc.groupId) {
        throw new TypeError("group 画像需要可验证的群绑定（access.groupId 或规范群 route）");
      }
      if (subjectKey.slice(6) !== acc.groupId) {
        throw new TypeError("group 画像主语必须是当前群");
      }
      return;
    }
    if (subjectKey.startsWith("group:")) {
      if (!acc.groupId) {
        throw new TypeError("群印象画像需要可验证的群绑定（access.groupId 或规范群 route）");
      }
      if (subjectKey.slice(6) !== acc.groupId) {
        throw new TypeError("群印象画像主语必须是当前群");
      }
      return;
    }
    if (!subjectKey.startsWith("user:") || subjectKey.length <= 5) {
      throw new TypeError("impression 画像主语必须是 user:<id> 或 group:<id>");
    }
  }

  #sourceRouteAllowed(acc, kind, subjectKey, sourceKey) {
    const routeId = parseSourceKey(sourceKey).routeId;
    const groupScoped =
      kind === "group" ||
      kind === "member" ||
      (kind === "impression" && subjectKey.startsWith("group:"));
    if (groupScoped) return routeId === acc.routeId;
    return routeId === acc.routeId || acc.routeRefs.includes(routeId);
  }

  #audienceFor(acc, kind, subjectKey) {
    if (
      kind === "group" ||
      kind === "member" ||
      (kind === "impression" && subjectKey.startsWith("group:"))
    ) {
      return { kind: "group", routeId: acc.routeId };
    }
    const routeIds = [acc.routeId];
    for (const routeId of acc.routeRefs) {
      if (!routeIds.includes(routeId)) routeIds.push(routeId);
    }
    return { kind: "private", routeIds };
  }

  #ownersFor(acc, kind, subjectKey) {
    const isUserImpression =
      kind === "impression" && subjectKey.startsWith("user:");
    if (
      kind === "personal" ||
      kind === "member" ||
      isUserImpression ||
      (kind === "impression" && !subjectKey.startsWith("group:"))
    ) {
      return {
        ownerIdentityId: acc.identityId,
        ownerRouteId: kind === "member" ? acc.routeId : null,
      };
    }
    return { ownerIdentityId: null, ownerRouteId: acc.routeId };
  }

  #authorizeRead(acc, row) {
    if (
      row.identity_version !== acc.identityVersion ||
      row.permission_version !== acc.permissionVersion
    ) {
      return false;
    }
    const audience = parseAudienceJson(row.audience_json);
    if (audience.kind === "group") {
      if (audience.routeId !== acc.routeId) return false;
    } else if (audience.kind === "private") {
      const allowed =
        audience.routeIds.includes(acc.routeId) ||
        audience.routeIds.some((routeId) => acc.routeRefs.includes(routeId));
      if (!allowed) return false;
    } else {
      return false;
    }
    if (row.kind === "personal") {
      return row.owner_identity_id === acc.identityId;
    }
    if (row.kind === "member") {
      return (
        row.owner_identity_id === acc.identityId &&
        row.owner_route_id === acc.routeId
      );
    }
    if (row.kind === "group") {
      return row.owner_route_id === acc.routeId;
    }
    // impression：对象是用户时仅本人；对象是群时仅本群。
    if (row.owner_identity_id) {
      return row.owner_identity_id === acc.identityId;
    }
    return row.owner_route_id === acc.routeId;
  }

  #mapField(row, version = null) {
    return {
      fieldId: row.field_id,
      kind: row.kind,
      subjectKey: row.subject_key,
      contextKey: row.context_key,
      personaId: row.persona_id,
      fieldKey: row.field_key,
      label: version?.label ?? row.label ?? row.field_key,
      value: version?.value ?? row.value,
      category: version?.category ?? row.category,
      validity: version?.validity ?? row.validity,
      origin: version?.origin ?? "observation",
      status: row.status,
      rev: row.rev,
      evidenceCount: row.evidence_count,
      independentCount: row.independent_count,
      actorCount: row.actor_count,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      audience: parseAudienceJson(row.audience_json),
      ownerIdentityId: row.owner_identity_id,
      ownerRouteId: row.owner_route_id,
      identityVersion: row.identity_version,
      permissionVersion: row.permission_version,
    };
  }

  #getCurrentVersion(db, fieldId, rev) {
    return db
      .prepare(
        "SELECT * FROM profile_field_versions WHERE field_id = ? AND rev = ?",
      )
      .get(fieldId, rev);
  }

  #validEvidence(db, fieldId) {
    return db
      .prepare(
        `SELECT * FROM profile_evidence
         WHERE field_id = ? AND revoked_at IS NULL
         ORDER BY created_at ASC, evidence_id ASC`,
      )
      .all(fieldId);
  }

  #evidenceCounts(rows) {
    const independent = new Set();
    const actors = new Set();
    for (const row of rows) {
      const independentKey =
        row.independent_key ?? row.independentKey ?? row.fragment_key ?? row.fragmentKey;
      if (independentKey) independent.add(independentKey);
      const actorKey = row.actor_key ?? row.actorKey;
      if (actorKey) actors.add(actorKey);
    }
    return {
      evidenceCount: rows.length,
      independentCount: independent.size,
      actorCount: actors.size,
    };
  }

  #manualEvidence(acc) {
    const id = `manual:${randomUUID()}`;
    return {
      evidenceId: id,
      sourceKey: null,
      fragmentKey: id,
      independentKey: id,
      actorKey: acc.identityId,
    };
  }

  #revokeFieldEvidence(db, fieldId, reason, now) {
    db.prepare(
      `UPDATE profile_evidence
          SET revoked_at = ?, revoked_reason = ?
        WHERE field_id = ? AND revoked_at IS NULL`,
    ).run(now, reason, fieldId);
  }

  #requiresDistinctActors(kind, fieldKey, label) {
    return kind === "group" && /habit|习惯/i.test(`${fieldKey} ${label ?? ""}`);
  }

  #evidenceSufficient(kind, category, fieldKey, label, counts, hasValue) {
    if (!hasValue) return false;
    if (category === "self_report") return true;
    if (counts.independentCount < REQUIRED_INDEPENDENT_EVIDENCE) return false;
    if (
      this.#requiresDistinctActors(kind, fieldKey, label) &&
      counts.actorCount < 2
    ) {
      return false;
    }
    return true;
  }

  #evidenceSnapshot(rows, manual = null) {
    const snapshot = rows.map((row) => ({
      evidenceId: row.evidence_id,
      sourceKey: row.source_key,
      version: row.source_version,
      fragmentKey: row.fragment_key,
      independentKey: row.independent_key,
      actorKey: row.actor_key,
      excerpt: row.excerpt,
      manual: false,
    }));
    if (manual) snapshot.push({ ...manual, manual: true });
    return snapshot;
  }

  #normalizeEvidence(acc, input) {
    const raw = input?.evidence ?? input?.evidenceItems ?? input?.evidenceList ?? [];
    if (!Array.isArray(raw)) throw new TypeError("evidence 必须是数组");
    const now = this.#timestamp();
    return raw.map((item, index) => {
      if (!isRecord(item)) throw new TypeError(`evidence[${index}] 必须是对象`);
      const sourceKey =
        optionalText(item.sourceKey ?? item.key ?? null, 1000) ?? null;
      if (sourceKey) {
        try {
          parseSourceKey(sourceKey);
        } catch {
          throw new TypeError(`evidence[${index}].sourceKey 不是合法来源键`);
        }
      }
      const sourceVersion = Number.isInteger(item.sourceVersion)
        ? item.sourceVersion
        : Number.isInteger(item.version)
          ? item.version
          : 1;
      if (sourceKey === null && !item.selfReport && !item.manual) {
        // 观察/印象必须可定位来源；显式自陈可不带来源。
        if (input.category !== "self_report") {
          throw new TypeError(`evidence[${index}] 缺少 sourceKey`);
        }
      }
      if (sourceVersion < 1) throw new TypeError(`evidence[${index}].version 必须 ≥ 1`);
      const fragmentKey =
        optionalText(item.fragmentKey ?? item.fragmentId ?? null, 1000) ??
        (sourceKey ? `${sourceKey}@${sourceVersion}` : `manual:${randomUUID()}`);
      const independentKey =
        optionalText(
          item.independentKey ?? item.ownerSourceKey ?? item.fragmentKey ?? null,
          1000,
        ) ?? fragmentKey;
      const actorKey =
        optionalText(item.actorKey ?? item.speakerKey ?? null, 500) ??
        acc.identityId;
      const excerpt = optionalText(item.excerpt ?? item.text ?? null, MAX_EXCERPT_CHARS);
      const occurredAt = Number.isFinite(item.occurredAt)
        ? item.occurredAt
        : now;
      return {
        evidenceId: `pe_${randomUUID()}`,
        sourceKey,
        sourceVersion,
        fragmentKey,
        independentKey,
        actorKey,
        excerpt,
        occurredAt,
      };
    });
  }

  #isTombstoned(db, sourceKey) {
    if (!sourceKey) return false;
    return Boolean(
      db
        .prepare("SELECT 1 AS hit FROM profile_retraction_tombstones WHERE source_key = ?")
        .get(sourceKey),
    );
  }

  #bumpEpoch(db, scopeKey, reason, now) {
    db.prepare(
      `INSERT INTO profile_epochs (scope_key, epoch, reason, updated_at)
       VALUES (?, 1, ?, ?)
       ON CONFLICT(scope_key) DO UPDATE SET
         epoch = epoch + 1,
         reason = excluded.reason,
         updated_at = excluded.updated_at`,
    ).run(scopeKey, reason, now);
  }

  #markDirty(db, scopeKey, subjectKey, fieldKey, revision, now) {
    db.prepare(
      `INSERT INTO profile_dirty
         (scope_key, subject_key, field_key, revision, created_at, consumed_at)
       VALUES (?, ?, ?, ?, ?, NULL)
       ON CONFLICT(scope_key, subject_key, field_key) DO UPDATE SET
         revision = excluded.revision,
         created_at = excluded.created_at,
         consumed_at = NULL`,
    ).run(scopeKey, subjectKey, fieldKey, revision, now);
  }

  #markSubjectChanged(db, row, revision, reason, now) {
    const scopes = [row.subject_key];
    if (
      (row.kind === "group" || row.kind === "member" || row.kind === "impression") &&
      row.owner_route_id
    ) {
      scopes.push(row.owner_route_id);
    }
    for (const scopeKey of scopes) {
      this.#bumpEpoch(db, scopeKey, reason, now);
      this.#markDirty(db, scopeKey, row.subject_key, row.field_key, revision, now);
    }
  }

  #audit(db, { fieldId, subjectKey, action, fromRev = null, toRev = null, identityId = null, intent = null, reason = null, detail = {} , now }) {
    db.prepare(
      `INSERT INTO profile_audit_events
         (field_id, subject_key, action, from_rev, to_rev, actor_identity_id, intent, reason, detail_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      fieldId ?? null,
      subjectKey ?? null,
      action,
      fromRev,
      toRev,
      identityId,
      intent,
      reason,
      JSON.stringify(detail ?? {}),
      now,
    );
  }

  #forgetWatermark(db, fieldId, subjectKey, fieldKey) {
    const row = db
      .prepare(
        `SELECT MAX(through_rev) AS through_rev FROM profile_forgets
         WHERE field_id = ? OR (subject_key = ? AND (field_key IS NULL OR field_key = ?))`,
      )
      .get(fieldId, subjectKey, fieldKey ?? "");
    return Number.isInteger(row?.through_rev) ? row.through_rev : 0;
  }

  #insertEvidence(db, fieldId, fieldRev, evidence, now) {
    const stmt = db.prepare(
      `INSERT OR IGNORE INTO profile_evidence
         (evidence_id, field_id, field_rev, source_key, source_version,
          fragment_key, independent_key, actor_key, excerpt, occurred_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const inserted = [];
    for (const item of evidence) {
      const result = stmt.run(
        item.evidenceId,
        fieldId,
        fieldRev,
        item.sourceKey,
        item.sourceVersion,
        item.fragmentKey,
        item.independentKey,
        item.actorKey,
        item.excerpt,
        item.occurredAt,
        now,
      );
      if (result?.changes) inserted.push(item);
    }
    return inserted;
  }

  #retireVersion(db, fieldId, rev, status, validity, reason, now) {
    db.prepare(
      `UPDATE profile_field_versions
          SET status = ?, validity = ?, retired_at = ?, retired_reason = ?
        WHERE field_id = ? AND rev = ?`,
    ).run(status, validity, now, reason, fieldId, rev);
  }

  #insertVersion(db, { fieldId, rev, value, label, category, status, validity = "current", origin = "observation", reason = null, evidenceRef = null, evidence = [], now, identityVersion, permissionVersion }) {
    db.prepare(
      `INSERT INTO profile_field_versions
         (field_id, rev, value, label, category, status, validity, origin, reason,
          evidence_ref, evidence_json, created_at, identity_version, permission_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      fieldId,
      rev,
      value,
      label,
      category,
      status,
      validity,
      origin,
      reason,
      evidenceRef,
      JSON.stringify(evidence),
      now,
      identityVersion,
      permissionVersion,
    );
  }

  #updateFieldHead(db, { fieldId, rev, status, value, label, category, validity, counts, now }) {
    db.prepare(
      `UPDATE profile_fields
          SET rev = ?, status = ?, value = ?, label = ?, category = ?, validity = ?,
              evidence_count = ?, independent_count = ?, actor_count = ?, updated_at = ?
        WHERE field_id = ?`,
    ).run(
      rev,
      status,
      value,
      label,
      category,
      validity,
      counts.evidenceCount,
      counts.independentCount,
      counts.actorCount,
      now,
      fieldId,
    );
  }

  async #sourcesCurrentBatch(refs) {
    const unique = uniqueBy(refs, (ref) => `${ref.key}#${ref.version}`);
    if (unique.length === 0) return { ok: true, staleKeys: new Set(), unavailable: false };
    if (this.sources && typeof this.sources.isCurrent === "function") {
      const result = await this.sources.isCurrent({
        sources: unique.map((ref) => ({ key: ref.key, version: ref.version })),
      });
      if (!result?.ok) {
        return { ok: false, staleKeys: new Set(unique.map((ref) => ref.key)), unavailable: true };
      }
      return {
        ok: result.value?.current === true,
        staleKeys: new Set(result.value?.staleKeys ?? []),
        unavailable: false,
      };
    }
    const staleKeys = new Set();
    for (const ref of unique) {
      const row = this.#get(
        "SELECT status, version FROM source_status WHERE source_key = ?",
        ref.key,
      );
      if (!row || row.status !== "active" || row.version !== ref.version) {
        staleKeys.add(ref.key);
      }
    }
    return { ok: staleKeys.size === 0, staleKeys, unavailable: false };
  }

  async #sourcesCurrentForEvidence(rows) {
    const refs = rows
      .filter((row) => row.source_key)
      .map((row) => ({ key: row.source_key, version: row.source_version }));
    return this.#sourcesCurrentBatch(refs);
  }

  async #registerDerived(fieldId, rev, evidenceRows) {
    if (!this.sources || typeof this.sources.registerDerived !== "function") {
      return { registered: false, status: "none" };
    }
    const sourceKeys = uniqueBy(
      evidenceRows.filter((row) => row.source_key),
      (row) => row.source_key,
    ).map((row) => row.source_key);
    if (sourceKeys.length === 0) return { registered: false, status: "none" };
    const artifactId = `${ARTIFACT_PREFIX}${fieldId}:${rev}`;
    const result = await this.sources.registerDerived({
      artifactId,
      kind: "profile_field",
      sourceKeys,
    });
    if (!result?.ok && this.logger?.warn) {
      this.logger.warn("画像派生登记失败", {
        fieldId,
        rev,
        code: result?.code,
        message: result?.message,
      });
    }
    return {
      registered: Boolean(result?.ok),
      status: result?.ok ? result.value?.status ?? "active" : "failed",
    };
  }

  /**
   * 写入一个新观察/自陈，必要时形成或修订字段。观察与印象至少需要 2 条独立
   * 片段；群习惯还需 2 个不同成员的独立支持。与其他值冲突时转为待确认，
   * 不自动覆盖已确认值。
   */
  async ingest(access, input = {}) {
    const acc = this.#requireAccess(access, "write");
    if (!isRecord(input)) throw new TypeError("ingest 参数必须是对象");
    const kind = requireText(input.kind, "kind");
    const subjectKey = requireText(input.subjectKey, "subjectKey");
    this.#validateIdentity(acc, kind, subjectKey);
    const fieldKey = requireText(input.fieldKey, "fieldKey");
    const category = input.category ?? "observation";
    if (!PROFILE_CATEGORIES.includes(category)) {
      throw new TypeError("category 必须是 self_report、observation 或 impression");
    }
    const label = optionalText(input.label ?? fieldKey, 120) ?? fieldKey;
    const contextKey = optionalText(input.contextKey ?? input.scenario ?? "", 120) ?? "";
    const personaId = optionalText(input.personaId ?? "default", 120) ?? "default";
    const value = optionalText(input.value, MAX_VALUE_CHARS);
    const explicitReason = optionalText(input.reason ?? null, 240);
    const evidence = this.#normalizeEvidence(acc, { ...input, category });
    if (
      evidence.some(
        (item) =>
          item.sourceKey &&
          !this.#sourceRouteAllowed(acc, kind, subjectKey, item.sourceKey),
      )
    ) {
      return {
        outcome: "blocked",
        reason: "SOURCE_ROUTE_DENIED",
        fieldId: null,
        rev: null,
      };
    }
    const tombstoned = evidence.filter((item) => this.#isTombstoned(this.#db(), item.sourceKey));
    if (tombstoned.length > 0) {
      return {
        outcome: "blocked",
        reason: "SOURCE_RETRACTED",
        fieldId: null,
        rev: null,
      };
    }
    if (evidence.length > 0) {
      const current = await this.#sourcesCurrentForEvidence(
        evidence.map((item) => ({
          source_key: item.sourceKey,
          source_version: item.sourceVersion,
        })),
      );
      if (!current.ok) {
        return {
          outcome: "blocked",
          reason: "SOURCE_NOT_CURRENT",
          fieldId: null,
          rev: null,
        };
      }
    }
    const now = this.#timestamp();
    const written = await this.#write((tx) => {
      const existing = tx
        .prepare(
          `SELECT * FROM profile_fields
           WHERE kind = ? AND subject_key = ? AND context_key = ? AND persona_id = ? AND field_key = ?`,
        )
        .get(kind, subjectKey, contextKey, personaId, fieldKey);
      let row = existing;
      if (!row) {
        const audience = this.#audienceFor(acc, kind, subjectKey);
        const owners = this.#ownersFor(acc, kind, subjectKey);
        const fieldId = `pf_${randomUUID().replace(/-/g, "")}`;
        const rev = 1;
        const validRows = evidence.map((item) => ({ ...item, source_key: item.sourceKey, source_version: item.sourceVersion }));
        const counts = this.#evidenceCounts(validRows);
        const effectiveValue = value ?? evidence.at(-1)?.excerpt ?? null;
        const sufficient = this.#evidenceSufficient(
          kind,
          category,
          fieldKey,
          label,
          counts,
          Boolean(effectiveValue),
        );
        const status = sufficient ? "active" : "pending_confirmation";
        tx.prepare(
          `INSERT INTO profile_fields
             (field_id, kind, subject_key, context_key, persona_id, field_key, label,
              owner_identity_id, owner_route_id, audience_json,
              identity_version, permission_version, rev, status, value, category, validity,
              evidence_count, independent_count, actor_count, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'current', ?, ?, ?, ?, ?)`,
        ).run(
          fieldId,
          kind,
          subjectKey,
          contextKey,
          personaId,
          fieldKey,
          label,
          owners.ownerIdentityId,
          owners.ownerRouteId,
          JSON.stringify(audience),
          acc.identityVersion,
          acc.permissionVersion,
          rev,
          status,
          sufficient ? effectiveValue : null,
          category,
          counts.evidenceCount,
          counts.independentCount,
          counts.actorCount,
          now,
          now,
        );
        this.#insertEvidence(tx, fieldId, rev, evidence, now);
        const storedEvidence = this.#validEvidence(tx, fieldId);
        const snapshot = this.#evidenceSnapshot(
          storedEvidence,
          category === "self_report" && evidence.length === 0
            ? this.#manualEvidence(acc)
            : null,
        );
        this.#insertVersion(tx, {
          fieldId,
          rev,
          value: sufficient ? effectiveValue : null,
          label,
          category,
          status,
          origin: category === "self_report" ? "self_report" : "observation",
          reason: explicitReason,
          evidenceRef: optionalText(input.evidenceRef ?? null, 1000),
          evidence: snapshot,
          now,
          identityVersion: acc.identityVersion,
          permissionVersion: acc.permissionVersion,
        });
        row = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(fieldId);
        this.#markSubjectChanged(tx, row, rev, "ingest", now);
        this.#audit(tx, {
          fieldId,
          subjectKey,
          action: "ingest",
          fromRev: null,
          toRev: rev,
          identityId: acc.identityId,
          reason: explicitReason,
          detail: { status, category },
          now,
        });
        return {
          outcome: status === "active" ? "created" : "pending_confirmation",
          fieldId,
          rev,
          status,
        };
      }

      if (!this.#authorizeRead(acc, row)) {
        return { outcome: "forbidden", reason: "ACCESS_DENIED", fieldId: row.field_id, rev: row.rev };
      }
      const currentVersion = this.#getCurrentVersion(tx, row.field_id, row.rev);
      const headValue = row.value;
      const inserted = this.#insertEvidence(tx, row.field_id, row.rev, evidence, now);
      const validRows = this.#validEvidence(tx, row.field_id);
      const counts = this.#evidenceCounts(validRows);
      const isSelf = category === "self_report";
      const selfValue = value ?? inserted.at(-1)?.excerpt ?? null;
      const candidateValue = value ?? inserted.at(-1)?.excerpt ?? headValue;
      const conflictPending =
        row.status === "pending_confirmation" &&
        currentVersion?.reason === "conflict_pending";

      if (inserted.length === 0 && value === null && validRows.length === 0) {
        return {
          outcome: "blocked",
          reason: "NO_NEW_EVIDENCE",
          fieldId: row.field_id,
          rev: row.rev,
        };
      }
      if (
        inserted.length === 0 &&
        (value === null || value === headValue) &&
        row.status !== "pending_confirmation"
      ) {
        this.#updateFieldHead(tx, {
          fieldId: row.field_id,
          rev: row.rev,
          status: row.status,
          value: row.value,
          label: row.label,
          category: row.category,
          validity: row.validity,
          counts,
          now,
        });
        this.#markSubjectChanged(tx, row, row.rev, "evidence", now);
        return { outcome: "unchanged", fieldId: row.field_id, rev: row.rev, status: row.status };
      }

      const forgetWatermark = this.#forgetWatermark(
        tx,
        row.field_id,
        row.subject_key,
        row.field_key,
      );
      let nextRev = row.rev + 1;
      if (row.status === "forgotten" && counts.independentCount === 0 && !isSelf) {
        return {
          outcome: "blocked",
          reason: "FORGOTTEN",
          fieldId: row.field_id,
          rev: row.rev,
        };
      }
      if (forgetWatermark >= nextRev && inserted.every((item) => item.sourceKey === null)) {
        return {
          outcome: "blocked",
          reason: "FORGET_WATERMARK",
          fieldId: row.field_id,
          rev: row.rev,
        };
      }

      const effectiveCategory = isSelf ? "self_report" : row.category === "self_report" ? "self_report" : category;
      const sufficient = this.#evidenceSufficient(
        row.kind,
        effectiveCategory,
        row.field_key,
        row.label,
        counts,
        Boolean(candidateValue),
      );
      let nextStatus = row.status;
      let nextValue = headValue;
      let nextCategory = effectiveCategory;
      let nextValidity = row.validity;
      let origin = isSelf ? "self_report" : "observation";
      let retiredStatus = "superseded";
      let retiredValidity = "past";
      let retiredReason = "reobserved";
      let nextReason = explicitReason;

      if (isSelf) {
        if (row.status === "active" && headValue === selfValue) {
          this.#updateFieldHead(tx, {
            fieldId: row.field_id,
            rev: row.rev,
            status: row.status,
            value: row.value,
            label: label,
            category: "self_report",
            validity: "current",
            counts,
            now,
          });
          this.#markSubjectChanged(tx, row, row.rev, "evidence", now);
          return { outcome: "unchanged", fieldId: row.field_id, rev: row.rev, status: row.status };
        }
        nextStatus = selfValue ? "active" : "pending_confirmation";
        nextValue = selfValue;
        nextCategory = "self_report";
        nextValidity = "current";
        origin = "self_report";
        retiredStatus = "superseded";
        retiredValidity = row.status === "active" ? "past" : row.validity;
        retiredReason = "self_report_updated";
      } else if (conflictPending) {
        // 已确认事实与观察冲突后只能由用户确认/纠正解决，后续观察不得
        // 自行把任一方重新激活。
        nextStatus = "pending_confirmation";
        nextValue = null;
        nextCategory = row.category;
        nextValidity = "past";
        nextReason = "conflict_pending";
        retiredStatus = "superseded";
        retiredValidity = "past";
        retiredReason = "conflict_pending";
      } else if (row.status === "active" && candidateValue !== headValue) {
        nextStatus = "pending_confirmation";
        nextValue = null;
        nextCategory = category === "impression" ? "impression" : "observation";
        nextReason = "conflict_pending";
        retiredStatus = "superseded";
        retiredValidity = "past";
        retiredReason = "conflict_pending";
      } else if (sufficient) {
        nextStatus = "active";
        nextValue = candidateValue;
        nextCategory = row.category;
        nextValidity = "current";
        origin = inserted.length > 0 ? "observation" : "rebuild";
      } else if (row.status === "active") {
        nextStatus = "active";
        nextValue = headValue;
        nextCategory = row.category;
        nextValidity = "current";
      } else {
        nextStatus = row.status === "blocked" ? "blocked" : "pending_confirmation";
        nextValue = null;
        nextCategory = row.category;
        nextValidity = row.validity;
      }

      if (
        nextStatus === row.status &&
        nextValue === row.value &&
        nextCategory === row.category &&
        nextValidity === row.validity &&
        label === row.label
      ) {
        this.#updateFieldHead(tx, {
          fieldId: row.field_id,
          rev: row.rev,
          status: row.status,
          value: row.value,
          label: row.label,
          category: row.category,
          validity: row.validity,
          counts,
          now,
        });
        this.#markSubjectChanged(tx, row, row.rev, "evidence", now);
        return { outcome: "unchanged", fieldId: row.field_id, rev: row.rev, status: row.status };
      }

      if (currentVersion) {
        this.#retireVersion(
          tx,
          row.field_id,
          row.rev,
          retiredStatus,
          retiredValidity,
          retiredReason,
          now,
        );
      }
      this.#insertVersion(tx, {
        fieldId: row.field_id,
        rev: nextRev,
        value: nextValue,
        label,
        category: nextCategory,
        status: nextStatus,
        validity: nextValidity,
        origin,
        reason: nextReason,
        evidence: this.#evidenceSnapshot(
          validRows,
          isSelf && validRows.length === 0 ? this.#manualEvidence(acc) : null,
        ),
        now,
        identityVersion: acc.identityVersion,
        permissionVersion: acc.permissionVersion,
      });
      this.#updateFieldHead(tx, {
        fieldId: row.field_id,
        rev: nextRev,
        status: nextStatus,
        value: nextValue,
        label,
        category: nextCategory,
        validity: nextValidity,
        counts,
        now,
      });
      const updatedRow = tx
        .prepare("SELECT * FROM profile_fields WHERE field_id = ?")
        .get(row.field_id);
      this.#markSubjectChanged(tx, updatedRow, nextRev, "ingest", now);
      this.#audit(tx, {
        fieldId: row.field_id,
        subjectKey: row.subject_key,
        action: "ingest",
        fromRev: row.rev,
        toRev: nextRev,
        identityId: acc.identityId,
        reason: explicitReason,
        detail: { status: nextStatus, category: nextCategory, inserted: inserted.length },
        now,
      });
      let outcome;
      if (nextStatus === "active") {
        outcome =
          row.status === "active" && nextValue === headValue ? "unchanged" : "updated";
      } else if (nextStatus === "pending_confirmation") {
        outcome = "pending_confirmation";
      } else {
        outcome = nextStatus;
      }
      return {
        outcome,
        fieldId: row.field_id,
        rev: nextRev,
        status: nextStatus,
      };
    });
    if (written.fieldId && (written.outcome === "created" || written.outcome === "updated")) {
      const evidenceRows = this.#validEvidence(this.#db(), written.fieldId);
      const derived = await this.#registerDerived(written.fieldId, written.rev, evidenceRows);
      return { ...written, derived };
    }
    return written;
  }

  /**
   * 字段级纠错/改口/撤回/遗忘/挂起。expectedRev 不匹配返回 conflict；
   * 未授权返回 forbidden；错误与撤回的值不进入任何可注入版本。
   */
  async correct(access, input = {}) {
    const acc = this.#requireAccess(access, "write");
    if (!isRecord(input)) throw new TypeError("correct 参数必须是对象");
    const fieldId = requireText(input.fieldId, "fieldId");
    const intentRaw = requireText(input.intent, "intent");
    const intent = intentRaw === "withdraw" ? "retract" : intentRaw;
    if (!CORRECTION_INTENTS.has(intent)) {
      throw new TypeError(`不支持的纠错意图：${intentRaw}`);
    }
    const expectedRev = input.expectedRev;
    if (!Number.isInteger(expectedRev) || expectedRev < 1) {
      throw new TypeError("expectedRev 必须是正整数");
    }
    const value = optionalText(input.value, MAX_VALUE_CHARS);
    const reason = optionalText(input.reason ?? null, 240);
    const labelInput = optionalText(input.label ?? null, 120);
    const evidenceRef = optionalText(input.evidenceRef ?? null, 1000);
    const now = this.#timestamp();

    const result = await this.#write((tx) => {
      const row = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(fieldId);
      if (!row) return { outcome: "not_found", reason: "FIELD_NOT_FOUND", fieldId, rev: null };
      if (!this.#authorizeRead(acc, row)) {
        return { outcome: "forbidden", reason: "ACCESS_DENIED", fieldId, rev: null };
      }
      if (row.rev !== expectedRev) {
        return {
          outcome: "conflict",
          reason: "REVISION_MISMATCH",
          fieldId,
          rev: row.rev,
        };
      }
      if (intent === "confirm" && !value && !row.value) {
        return { outcome: "invalid", reason: "VALUE_REQUIRED", fieldId, rev: row.rev };
      }
      if (
        (intent === "change" || intent === "correct" || intent === "wrong") &&
        value === null &&
        (intent === "wrong" || intent === "correct")
      ) {
        // wrong/correct 允许只否定旧值；后续由用户补充新值。
      }
      if (intent === "forget") {
        if (evidenceRef && this.#isTombstoned(tx, evidenceRef)) {
          // 来源已撤回的引用仍允许遗忘，不读取其正文。
        }
        const oldVersion = this.#getCurrentVersion(tx, fieldId, row.rev);
        if (oldVersion) {
          this.#retireVersion(tx, fieldId, row.rev, "forgotten", oldVersion.validity, "forgotten", now);
        }
        tx.prepare(
          `UPDATE profile_evidence
              SET revoked_at = ?, revoked_reason = 'forgotten'
            WHERE field_id = ? AND revoked_at IS NULL`,
        ).run(now, fieldId);
        const nextRev = row.rev + 1;
        const counts = { evidenceCount: 0, independentCount: 0, actorCount: 0 };
        this.#insertVersion(tx, {
          fieldId,
          rev: nextRev,
          value: null,
          label: row.label,
          category: row.category,
          status: "forgotten",
          validity: "past",
          origin: "correction",
          reason: reason ?? "forgotten",
          evidenceRef,
          evidence: [],
          now,
          identityVersion: acc.identityVersion,
          permissionVersion: acc.permissionVersion,
        });
        this.#updateFieldHead(tx, {
          fieldId,
          rev: nextRev,
          status: "forgotten",
          value: null,
          label: row.label,
          category: row.category,
          validity: "past",
          counts,
          now,
        });
        tx.prepare(
          `INSERT INTO profile_forgets
             (forget_id, field_id, subject_key, persona_id, field_key, object_id,
              through_rev, mode, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'field', ?, ?)`,
        ).run(
          `fg_${randomUUID()}`,
          fieldId,
          row.subject_key,
          row.persona_id,
          row.field_key,
          fieldId,
          nextRev,
          acc.identityId,
          now,
        );
        const updated = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(fieldId);
        this.#markSubjectChanged(tx, updated, nextRev, "forget", now);
        this.#audit(tx, {
          fieldId,
          subjectKey: row.subject_key,
          action: "forget",
          fromRev: row.rev,
          toRev: nextRev,
          identityId: acc.identityId,
          intent,
          reason,
          detail: { throughRev: nextRev },
          now,
        });
        return { outcome: "forgotten", fieldId, rev: nextRev, status: "forgotten" };
      }

      const oldVersion = this.#getCurrentVersion(tx, fieldId, row.rev) ?? {
        value: row.value,
        label: row.label,
        category: row.category,
        validity: row.validity,
        evidence_ref: null,
      };
      const nextRev = row.rev + 1;
      let nextStatus = row.status;
      let nextValue = row.value;
      let nextCategory = row.category;
      let nextValidity = row.validity;
      let nextOrigin = "correction";
      let nextReason = reason ?? intent;
      const manualEvidenceRef = evidenceRef ?? oldVersion.evidence_ref ?? null;
      let retire = null;

      if (intent === "confirm") {
        nextStatus = "active";
        nextValue = value ?? row.value;
        nextCategory = "self_report";
        nextValidity = "current";
        retire = { status: "superseded", validity: row.validity, reason: "confirmed" };
      } else if (intent === "change" || intent === "correct") {
        nextCategory = value ? "self_report" : row.category;
        nextStatus = value ? "active" : "pending_confirmation";
        nextValue = value;
        nextValidity = value ? "current" : "past";
        nextOrigin = "correction";
        retire = {
          status: "superseded",
          validity: "past",
          reason: value ? "changed" : "change_pending",
        };
        if (value && !nextReason) nextReason = "changed";
      } else if (intent === "wrong") {
        nextCategory = value ? "self_report" : row.category;
        nextStatus = value ? "active" : "pending_confirmation";
        nextValue = value;
        nextValidity = value ? "current" : "past";
        retire = { status: "wrong", validity: "past", reason: "wrong" };
        nextReason = reason ?? "wrong";
      } else if (intent === "retract") {
        nextStatus = "retracted";
        nextValue = null;
        nextValidity = "past";
        retire = { status: "retracted", validity: "past", reason: "retracted" };
        nextReason = reason ?? "retracted";
      } else if (intent === "misattributed" || intent === "ambiguous") {
        nextStatus = "pending_confirmation";
        nextValue = null;
        nextValidity = "past";
        retire = {
          status: "superseded",
          validity: "past",
          reason: "attribution_pending",
        };
        nextReason = reason ?? "attribution_pending";
      }

      if (retire) {
        this.#retireVersion(tx, fieldId, row.rev, retire.status, retire.validity, retire.reason, now);
      }
      // 纠错/改口/否定/撤回/归因不明后，旧证据不得再支撑重建；只撤销证据，
      // 原字段、版本与证据行保留在账本中。
      const revokeReason = {
        correct: "corrected",
        change: "corrected",
        wrong: "wrong",
        retract: "retracted",
        misattributed: "attribution_pending",
        ambiguous: "attribution_pending",
      }[intent];
      if (revokeReason) {
        this.#revokeFieldEvidence(tx, fieldId, revokeReason, now);
      }
      const validRows = this.#validEvidence(tx, fieldId);
      const counts = this.#evidenceCounts(validRows);
      const snapshot = this.#evidenceSnapshot(
        validRows,
        nextValue && validRows.length === 0 ? this.#manualEvidence(acc) : null,
      );
      const effectiveLabel = labelInput ?? row.label;
      this.#insertVersion(tx, {
        fieldId,
        rev: nextRev,
        value: nextValue,
        label: effectiveLabel,
        category: nextCategory,
        status: nextStatus,
        validity: nextValidity,
        origin: nextOrigin,
        reason: nextReason,
        evidenceRef: manualEvidenceRef,
        evidence: snapshot,
        now,
        identityVersion: acc.identityVersion,
        permissionVersion: acc.permissionVersion,
      });
      this.#updateFieldHead(tx, {
        fieldId,
        rev: nextRev,
        status: nextStatus,
        value: nextValue,
        label: effectiveLabel,
        category: nextCategory,
        validity: nextValidity,
        counts,
        now,
      });
      const updated = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(fieldId);
      this.#markSubjectChanged(tx, updated, nextRev, `correct:${intent}`, now);
      this.#audit(tx, {
        fieldId,
        subjectKey: row.subject_key,
        action: "correct",
        fromRev: row.rev,
        toRev: nextRev,
        identityId: acc.identityId,
        intent,
        reason,
        detail: { status: nextStatus, category: nextCategory, evidenceRef: manualEvidenceRef },
        now,
      });
      const outcomeMap = {
        confirm: "confirmed",
        change: "changed",
        correct: "changed",
        wrong: "wrong",
        retract: "retracted",
        misattributed: "pending_confirmation",
        ambiguous: "pending_confirmation",
      };
      return {
        outcome: outcomeMap[intent] ?? "updated",
        fieldId,
        rev: nextRev,
        status: nextStatus,
      };
    });
    return result;
  }

  async forget(access, input = {}) {
    const acc = this.#requireAccess(access, "write");
    if (!isRecord(input)) throw new TypeError("forget 参数必须是对象");
    const fieldId = requireText(input.fieldId, "fieldId");
    let expectedRev = input.expectedRev;
    const row = this.#get("SELECT * FROM profile_fields WHERE field_id = ?", fieldId);
    if (!row) return { outcome: "not_found", reason: "FIELD_NOT_FOUND", fieldId, rev: null };
    if (!this.#authorizeRead(acc, row)) {
      return { outcome: "forbidden", reason: "ACCESS_DENIED", fieldId, rev: null };
    }
    if (!Number.isInteger(expectedRev)) expectedRev = row.rev;
    return this.correct(access, {
      fieldId,
      expectedRev,
      intent: "forget",
      reason: input.reason ?? "forget",
    });
  }

  async history(access, { fieldId } = {}) {
    const acc = this.#requireAccess(access, "read");
    const id = requireText(fieldId, "fieldId");
    await this.init();
    const row = this.#get("SELECT * FROM profile_fields WHERE field_id = ?", id);
    if (!row) return { field: null, versions: [], evidence: [] };
    if (!this.#authorizeRead(acc, row)) {
      return { field: null, versions: [], evidence: [], reason: "ACCESS_DENIED" };
    }
    const versions = this.#all(
      "SELECT * FROM profile_field_versions WHERE field_id = ? ORDER BY rev ASC",
      id,
    ).map((version) => ({
      rev: version.rev,
      value: version.value,
      label: version.label,
      category: version.category,
      status: version.status,
      validity: version.validity,
      origin: version.origin,
      reason: version.reason,
      evidenceRef: version.evidence_ref,
      evidence: parseJson(version.evidence_json, []),
      createdAt: version.created_at,
      retiredAt: version.retired_at,
      retiredReason: version.retired_reason,
    }));
    const evidence = this.#all(
      "SELECT * FROM profile_evidence WHERE field_id = ? ORDER BY created_at ASC, evidence_id ASC",
      id,
    ).map((item) => ({
      evidenceId: item.evidence_id,
      sourceKey: item.source_key,
      sourceVersion: item.source_version,
      fragmentKey: item.fragment_key,
      independentKey: item.independent_key,
      actorKey: item.actor_key,
      excerpt: item.excerpt,
      revokedAt: item.revoked_at,
      revokedReason: item.revoked_reason,
    }));
    return {
      field: this.#mapField(row),
      versions,
      evidence,
      forgetWatermark: this.#forgetWatermark(this.#db(), row.field_id, row.subject_key, row.field_key),
    };
  }

  async explain(access, { fieldId } = {}) {
    const result = await this.history(access, { fieldId });
    if (!result.field) return { ...result, explanation: null };
    const active = result.versions.find((version) => version.rev === result.field.rev);
    const refs = (active?.evidence ?? []).map((item) => ({
      evidenceId: item.evidenceId,
      sourceKey: item.sourceKey ?? null,
      version: item.version ?? item.sourceVersion ?? 1,
      manual: item.manual === true,
    }));
    return {
      fieldId,
      rev: result.field.rev,
      label: result.field.label,
      value: result.field.value,
      category: result.field.category,
      status: result.field.status,
      basis: active?.evidence?.length
        ? active.evidence.map((item) => item.excerpt).filter(Boolean)
        : [],
      refs,
      explanation:
        result.field.category === "self_report"
          ? "来自本人明确陈述或纠正"
          : "来自当前有效的独立来源证据",
    };
  }

  /**
   * 按当前可见主体读取画像。字段先接受众/身份版本/来源有效性检查，再按场景、
   * 更正优先、独立证据与时间选择，最多 4 个且不超过字符预算。
   */
  async view(access, input = {}) {
    let acc;
    try {
      acc = this.#requireAccess(access, "read");
    } catch {
      return {
        fields: [],
        rendered: "",
        snapshot: { subjectKeys: [], staleFieldIds: [], fieldRevs: {}, reason: "PURPOSE_NOT_ALLOWED" },
      };
    }
    if (!isRecord(input)) throw new TypeError("view 参数必须是对象");
    const subjectKeys = input.subjectKeys !== undefined
      ? normalizeVersionList(input.subjectKeys, "subjectKeys")
      : normalizeVersionList(input.subjectKey, "subjectKey");
    const scenario = optionalText(input.scenario ?? "", 120) ?? "";
    const query = optionalText(input.query ?? "", 500) ?? "";
    const charBudget = Number.isInteger(input.charBudget) && input.charBudget > 0
      ? input.charBudget
      : 800;
    const limit = Number.isInteger(input.limit) && input.limit > 0 ? input.limit : 4;
    if (subjectKeys.length === 0) {
      return {
        fields: [],
        rendered: "",
        snapshot: { subjectKeys: [], staleFieldIds: [], fieldRevs: {}, capturedAt: this.#timestamp() },
      };
    }
    await this.init();
    const db = this.#db();
    const personas = input.personaId ? [input.personaId] : null;
    const kinds = Array.isArray(input.kinds)
      ? input.kinds.filter((kind) => PROFILE_KINDS.includes(kind))
      : null;
    const placeholders = subjectKeys.map(() => "?").join(",");
    let rows = db
      .prepare(
        `SELECT f.*, v.value AS v_value, v.label AS v_label, v.category AS v_category,
                v.validity AS v_validity, v.origin AS v_origin,
                v.status AS v_status, v.evidence_json AS v_evidence_json
           FROM profile_fields f
           JOIN profile_field_versions v ON v.field_id = f.field_id AND v.rev = f.rev
          WHERE f.subject_key IN (${placeholders}) AND f.status = 'active'
            AND f.value IS NOT NULL`,
      )
      .all(...subjectKeys);
    rows = rows.filter((row) => {
      if (kinds && !kinds.includes(row.kind)) return false;
      if (personas && !personas.includes(row.persona_id)) return false;
      if (row.context_key && row.context_key !== scenario) return false;
      if (!this.#authorizeRead(acc, row)) return false;
      if (this.#forgetWatermark(db, row.field_id, row.subject_key, row.field_key) >= row.rev) {
        return false;
      }
      return true;
    });
    const refs = [];
    for (const row of rows) {
      const snapshot = parseJson(row.v_evidence_json, []);
      for (const item of snapshot) {
        if (item && item.sourceKey) {
          refs.push({ key: item.sourceKey, version: item.version ?? 1 });
        }
      }
    }
    const current = await this.#sourcesCurrentBatch(refs);
    const staleFieldIds = [];
    const candidates = [];
    const fieldRevs = {};
    for (const row of rows) {
      const snapshot = parseJson(row.v_evidence_json, []);
      const valid = snapshot.filter((item) => {
        if (!item) return false;
        if (item.manual || !item.sourceKey) return true;
        return !current.staleKeys.has(item.sourceKey);
      });
      const independent = new Set(valid.map((item) => item.independentKey ?? item.sourceKey ?? item.evidenceId));
      const actors = new Set(valid.map((item) => item.actorKey).filter(Boolean));
      const counts = {
        evidenceCount: valid.length,
        independentCount: independent.size,
        actorCount: actors.size,
      };
      let usable = true;
      if (row.v_category !== "self_report" && row.status === "active") {
        usable = this.#evidenceSufficient(
          row.kind,
          row.v_category,
          row.field_key,
          row.v_label ?? row.label,
          counts,
          Boolean(row.v_value ?? row.value),
        );
      } else if (row.v_category === "self_report" && row.v_origin !== "correction") {
        if (snapshot.some((item) => item && item.sourceKey) && valid.length === 0) {
          usable = false;
        }
      }
      if (!usable || !row.v_value) {
        staleFieldIds.push(row.field_id);
        continue;
      }
      fieldRevs[row.field_id] = row.rev;
      const mapped = this.#mapField(
        {
          ...row,
          value: row.v_value,
          label: row.v_label ?? row.label,
          category: row.v_category,
          validity: row.v_validity,
        },
        {
          value: row.v_value,
          label: row.v_label ?? row.label,
          category: row.v_category,
          validity: row.v_validity,
          origin: row.v_origin,
        },
      );
      candidates.push({
        ...mapped,
        evidenceCount: counts.evidenceCount,
        independentCount: counts.independentCount,
        actorCount: counts.actorCount,
      });
    }
    const selected = selectProfileFields(candidates, {
      scenario,
      query,
      limit,
      charBudget,
    });
    const rendered = renderProfileBlock(selected);
    return {
      fields: selected,
      rendered,
      snapshot: {
        subjectKeys,
        scenario,
        epoch: this.#epochSync(db, subjectKeys[0]),
        capturedAt: this.#timestamp(),
        staleFieldIds,
        fieldRevs,
        renderedChars: rendered.length,
      },
    };
  }

  #epochSync(db, scopeKey) {
    const row = db
      .prepare("SELECT epoch FROM profile_epochs WHERE scope_key = ?")
      .get(scopeKey);
    return Number.isInteger(row?.epoch) ? row.epoch : 0;
  }

  async epoch(scopeKey) {
    await this.init();
    return this.#epochSync(this.#db(), requireText(scopeKey, "scopeKey"));
  }

  async dirtyKeys(scopeKey) {
    await this.init();
    const scope = requireText(scopeKey, "scopeKey");
    return this.#all(
      `SELECT subject_key, field_key, revision, created_at
         FROM profile_dirty
        WHERE scope_key = ? AND consumed_at IS NULL
        ORDER BY created_at ASC`,
      scope,
    ).map((row) => ({
      subjectKey: row.subject_key,
      fieldKey: row.field_key,
      revision: row.revision,
      createdAt: row.created_at,
    }));
  }

  /**
   * 按需重建：保存有效人工更正引用和版本，只读当前合法独立证据；候选在
   * 事务外计算；提交前复验字段头、来源、身份版本、遗忘水位和 epoch。
   */
  async rebuild(access, input = {}) {
    const acc = this.#requireAccess(access, "write");
    if (!isRecord(input)) throw new TypeError("rebuild 参数必须是对象");
    const subjectKey = requireText(input.subjectKey, "subjectKey");
    const scopeKey = optionalText(input.scopeKey ?? subjectKey, 200) ?? subjectKey;
    const dirtyKeysInput = input.dirtyKeys;
    if (dirtyKeysInput !== undefined && !Array.isArray(dirtyKeysInput)) {
      throw new TypeError("dirtyKeys 必须是数组");
    }
    const dirtySet = new Set();
    for (const entry of dirtyKeysInput ?? []) {
      if (typeof entry === "string") dirtySet.add(entry);
      else if (isRecord(entry) && typeof entry.fieldKey === "string") dirtySet.add(entry.fieldKey);
      else if (isRecord(entry) && typeof entry.fieldId === "string") dirtySet.add(entry.fieldId);
    }
    await this.init();
    const db = this.#db();
    const allRows = db
      .prepare(
        `SELECT f.*, v.value AS v_value, v.label AS v_label, v.category AS v_category,
                v.validity AS v_validity, v.origin AS v_origin, v.reason AS v_reason,
                v.evidence_ref AS v_evidence_ref, v.evidence_json AS v_evidence_json
           FROM profile_fields f
           JOIN profile_field_versions v ON v.field_id = f.field_id AND v.rev = f.rev
          WHERE f.subject_key = ?`,
      )
      .all(subjectKey);
    let rows = allRows;
    if (dirtySet.size > 0) {
      rows = allRows.filter(
        (row) => dirtySet.has(row.field_key) || dirtySet.has(row.field_id),
      );
    }
    const epochStart = Number.isInteger(input.baseEpoch)
      ? input.baseEpoch
      : this.#epochSync(db, scopeKey);
    const globalEpochStart = this.#epochSync(db, "__global__");
    const now = this.#timestamp();
    const jobId = `prj_${randomUUID()}`;
    const snapshot = rows.map((row) => ({
      fieldId: row.field_id,
      fieldKey: row.field_key,
      rev: row.rev,
      identityVersion: row.identity_version,
      permissionVersion: row.permission_version,
      status: row.status,
      value: row.v_value,
      category: row.v_category,
      origin: row.v_origin,
      evidenceRef: row.v_evidence_ref,
      label: row.v_label ?? row.label,
    }));
    await this.#write((tx) => {
      tx.prepare(
        `INSERT INTO profile_rebuild_jobs
           (job_id, subject_key, scope_key, dirty_keys_json, base_epoch, status, result_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', '{}', ?, ?)`,
      ).run(
        jobId,
        subjectKey,
        scopeKey,
        JSON.stringify([...dirtySet]),
        epochStart,
        now,
        now,
      );
      this.#audit(tx, {
        subjectKey,
        action: "rebuild_started",
        identityId: acc.identityId,
        detail: { jobId, scopeKey, baseEpoch: epochStart, fieldCount: snapshot.length },
        now,
      });
    });
    if (snapshot.length === 0) {
      const result = {
        jobId,
        outcome: "empty",
        applied: [],
        skipped: [],
        preserved: [],
        reason: "NO_FIELDS",
      };
      await this.#finishRebuildJob(jobId, "empty", result);
      return result;
    }

    const proposals = [];
    const skipped = [];
    const preserved = [];
    let staleAny = false;

    for (const item of snapshot) {
      const row = allRows.find((candidate) => candidate.field_id === item.fieldId);
      if (!row) continue;
      if (!this.#authorizeRead(acc, row)) {
        skipped.push({ fieldId: item.fieldId, reason: "ACCESS_DENIED" });
        staleAny = true;
        continue;
      }
      if (item.rev !== row.rev) {
        skipped.push({ fieldId: item.fieldId, reason: "FIELD_CHANGED" });
        staleAny = true;
        continue;
      }
      const forgetWatermark = this.#forgetWatermark(
        db,
        row.field_id,
        row.subject_key,
        row.field_key,
      );
      if (forgetWatermark >= item.rev || row.status === "forgotten") {
        skipped.push({ fieldId: item.fieldId, reason: "FORGOTTEN" });
        continue;
      }
      if (row.status === "retracted") {
        skipped.push({ fieldId: item.fieldId, reason: "RETRACTED" });
        continue;
      }
      if (
        row.status === "pending_confirmation" &&
        row.v_reason === "conflict_pending"
      ) {
        // 冲突只能由用户确认/纠正解决，重建不得自行挑选任一方。
        skipped.push({ fieldId: item.fieldId, reason: "CONFLICT_PENDING" });
        continue;
      }
      const evidenceRows = this.#validEvidence(db, row.field_id);
      const current = await this.#sourcesCurrentForEvidence(evidenceRows);
      const legalEvidence = evidenceRows.filter(
        (evidence) => !evidence.source_key || !current.staleKeys.has(evidence.source_key),
      );
      const previousSnapshot = parseJson(row.v_evidence_json, []);
      const snapshotSources = previousSnapshot.filter(
        (entry) => entry && entry.sourceKey,
      );
      const snapshotHasStaleSource =
        snapshotSources.length > 0 &&
        (current.unavailable ||
          snapshotSources.some((entry) => current.staleKeys.has(entry.sourceKey)));
      // 有效人工更正/本人确认保持优先，重建不得覆盖；自陈若引用的来源已失效，
      // 不得借“本人陈述”保留旧来源内容。
      if (
        row.status === "active" &&
        row.v_value &&
        (row.v_origin === "correction" ||
          (row.v_origin === "self_report" && !snapshotHasStaleSource))
      ) {
        preserved.push({
          fieldId: row.field_id,
          rev: row.rev,
          evidenceRef: row.v_evidence_ref,
          value: row.v_value,
        });
        continue;
      }
      const counts = this.#evidenceCounts(legalEvidence);
      const candidateFromEvidence =
        legalEvidence
          .slice()
          .reverse()
          .find((evidence) => evidence.excerpt)?.excerpt ?? null;
      let proposedValue =
        row.v_value ?? candidateFromEvidence ?? null;
      if (typeof input.propose === "function") {
        const proposed = await input.propose({
          field: this.#mapField(row),
          evidence: legalEvidence.map((evidence) => ({
            evidenceId: evidence.evidence_id,
            sourceKey: evidence.source_key,
            version: evidence.source_version,
            excerpt: evidence.excerpt,
            actorKey: evidence.actor_key,
            occurredAt: evidence.occurred_at,
          })),
          previous: {
            value: row.v_value,
            rev: row.rev,
            category: row.v_category,
          },
        });
        if (proposed !== undefined) proposedValue = optionalText(proposed, MAX_VALUE_CHARS);
      }
      const category = row.v_category === "impression" ? "impression" : row.v_category === "self_report" ? "self_report" : "observation";
      const manualBasis =
        previousSnapshot.some((entry) => entry && entry.manual) ||
        row.v_origin === "correction";
      const hasValueBasis =
        Boolean(proposedValue) &&
        (category !== "self_report" || legalEvidence.length > 0 || manualBasis);
      const sufficient = this.#evidenceSufficient(
        row.kind,
        category,
        row.field_key,
        row.v_label ?? row.label,
        counts,
        hasValueBasis,
      );
      const nextStatus = sufficient ? "active" : "pending_confirmation";
      const nextValue = sufficient ? proposedValue : null;
      const validSnapshot = this.#evidenceSnapshot(legalEvidence);
      if (
        row.status === nextStatus &&
        row.v_value === nextValue &&
        row.rev > 0 &&
        JSON.stringify(previousSnapshot) === JSON.stringify(validSnapshot)
      ) {
        skipped.push({ fieldId: row.field_id, reason: "UNCHANGED" });
        continue;
      }
      if (previousSnapshot.some((entry) => entry && entry.sourceKey) && current.staleKeys.size > 0) {
        // 过期来源不能作为重建依据；证据快照变化需要重新提交。
      }
      proposals.push({
        fieldId: row.field_id,
        baseRev: row.rev,
        fieldKey: row.field_key,
        label: row.v_label ?? row.label,
        category,
        status: nextStatus,
        value: nextValue,
        validity: sufficient ? "current" : "past",
        evidence: validSnapshot,
        counts,
        identityVersion: row.identity_version,
        permissionVersion: row.permission_version,
        forgetWatermark,
        staleEvidence: current.staleKeys.size > 0,
        previousRev: row.rev,
        previousStatus: row.status,
      });
    }

    if (proposals.length === 0) {
      const outcome = staleAny ? "stale" : "empty";
      const result = { jobId, outcome, applied: [], skipped, preserved };
      await this.#finishRebuildJob(jobId, outcome, result);
      return result;
    }

    const applied = [];
    const commitStale = [];
    const nowCommit = this.#timestamp();
    await this.#write((tx) => {
      const epochNow = this.#epochSync(tx, scopeKey);
      const globalEpochNow = this.#epochSync(tx, "__global__");
      if (epochNow !== epochStart || globalEpochNow !== globalEpochStart) {
        for (const proposal of proposals) {
          commitStale.push({ fieldId: proposal.fieldId, reason: "EPOCH_CHANGED" });
        }
        tx.prepare(
          "UPDATE profile_rebuild_jobs SET status = 'stale', result_json = ?, updated_at = ? WHERE job_id = ?",
        ).run(
          JSON.stringify({ outcome: "stale", stale: commitStale, preserved }),
          nowCommit,
          jobId,
        );
        return;
      }
      for (const proposal of proposals) {
        const currentRow = tx
          .prepare("SELECT * FROM profile_fields WHERE field_id = ?")
          .get(proposal.fieldId);
        if (!currentRow) {
          commitStale.push({ fieldId: proposal.fieldId, reason: "FIELD_MISSING" });
          continue;
        }
        if (currentRow.rev !== proposal.baseRev) {
          commitStale.push({ fieldId: proposal.fieldId, reason: "FIELD_CHANGED" });
          continue;
        }
        if (
          currentRow.identity_version !== acc.identityVersion ||
          currentRow.permission_version !== acc.permissionVersion ||
          proposal.identityVersion !== acc.identityVersion ||
          proposal.permissionVersion !== acc.permissionVersion
        ) {
          commitStale.push({ fieldId: proposal.fieldId, reason: "BINDING_CHANGED" });
          continue;
        }
        const watermarkNow = this.#forgetWatermark(
          tx,
          currentRow.field_id,
          currentRow.subject_key,
          currentRow.field_key,
        );
        if (watermarkNow > proposal.forgetWatermark || proposal.baseRev <= watermarkNow) {
          commitStale.push({ fieldId: proposal.fieldId, reason: "FORGET_WATERMARK_CHANGED" });
          continue;
        }
        if (currentRow.status === "forgotten") {
          commitStale.push({ fieldId: proposal.fieldId, reason: "FORGOTTEN" });
          continue;
        }
        if (
          currentRow.status === "active" &&
          (currentRow.updated_at !== undefined) &&
          proposal.previousStatus === "active" &&
          currentRow.value !== proposal.value &&
          currentRow.rev !== proposal.baseRev
        ) {
          commitStale.push({ fieldId: proposal.fieldId, reason: "FIELD_CHANGED" });
          continue;
        }
        const nextRev = currentRow.rev + 1;
        const oldVersion = this.#getCurrentVersion(tx, currentRow.field_id, currentRow.rev);
        if (oldVersion) {
          this.#retireVersion(
            tx,
            currentRow.field_id,
            currentRow.rev,
            oldVersion.status === "active" ? "superseded" : oldVersion.status,
            oldVersion.validity === "current" && proposal.status === "active" ? "past" : oldVersion.validity,
            "rebuilt",
            nowCommit,
          );
        }
        this.#insertVersion(tx, {
          fieldId: currentRow.field_id,
          rev: nextRev,
          value: proposal.value,
          label: proposal.label,
          category: proposal.category,
          status: proposal.status,
          validity: proposal.validity,
          origin: "rebuild",
          reason: proposal.staleEvidence ? "rebuild_with_stale_sources" : "rebuild",
          evidenceRef: null,
          evidence: proposal.evidence,
          now: nowCommit,
          identityVersion: acc.identityVersion,
          permissionVersion: acc.permissionVersion,
        });
        this.#updateFieldHead(tx, {
          fieldId: currentRow.field_id,
          rev: nextRev,
          status: proposal.status,
          value: proposal.value,
          label: proposal.label,
          category: proposal.category,
          validity: proposal.validity,
          counts: proposal.counts,
          now: nowCommit,
        });
        const updated = tx
          .prepare("SELECT * FROM profile_fields WHERE field_id = ?")
          .get(currentRow.field_id);
        this.#markSubjectChanged(tx, updated, nextRev, "rebuild", nowCommit);
        tx.prepare(
          `UPDATE profile_dirty SET consumed_at = ?
            WHERE scope_key = ? AND subject_key = ? AND field_key = ?`,
        ).run(nowCommit, scopeKey, currentRow.subject_key, currentRow.field_key);
        this.#audit(tx, {
          fieldId: currentRow.field_id,
          subjectKey: currentRow.subject_key,
          action: "rebuild",
          fromRev: currentRow.rev,
          toRev: nextRev,
          identityId: acc.identityId,
          reason: proposal.staleEvidence ? "rebuild_with_stale_sources" : "rebuild",
          detail: { status: proposal.status, jobId },
          now: nowCommit,
        });
        applied.push({
          fieldId: currentRow.field_id,
          rev: nextRev,
          status: proposal.status,
          value: proposal.value,
        });
      }
      const outcome = applied.length > 0 ? "committed" : "stale";
      const result = { jobId, outcome, applied, skipped: [...skipped, ...commitStale], preserved };
      tx.prepare(
        "UPDATE profile_rebuild_jobs SET status = ?, result_json = ?, updated_at = ? WHERE job_id = ?",
      ).run(outcome, JSON.stringify(result), nowCommit, jobId);
    });

    const skippedAll = [...skipped, ...commitStale];
    const stale = staleAny || commitStale.length > 0;
    const outcome =
      applied.length > 0 ? "committed" : stale ? "stale" : "empty";
    const result = {
      jobId,
      outcome,
      applied,
      skipped: skippedAll,
      preserved,
    };
    if (applied.length === 0) await this.#finishRebuildJob(jobId, outcome, result);
    for (const entry of applied) {
      const evidenceRows = this.#validEvidence(this.#db(), entry.fieldId);
      await this.#registerDerived(entry.fieldId, entry.rev, evidenceRows);
    }
    return result;
  }

  async #finishRebuildJob(jobId, status, result) {
    await this.#write((tx) => {
      tx.prepare(
        "UPDATE profile_rebuild_jobs SET status = ?, result_json = ?, updated_at = ? WHERE job_id = ?",
      ).run(status, JSON.stringify(result), this.#timestamp(), jobId);
    });
  }

  #revokeEvidenceForFields(db, fields, sourceKeys, now, reason) {
    const revokedFields = [];
    for (const field of fields) {
      if (sourceKeys.length > 0) {
        const placeholders = sourceKeys.map(() => "?").join(",");
        db.prepare(
          `UPDATE profile_evidence
              SET revoked_at = ?, revoked_reason = ?
            WHERE field_id = ? AND revoked_at IS NULL AND source_key IN (${placeholders})`,
        ).run(now, reason, field.field_id, ...sourceKeys);
      } else {
        db.prepare(
          `UPDATE profile_evidence
              SET revoked_at = ?, revoked_reason = ?
            WHERE field_id = ? AND revoked_at IS NULL`,
        ).run(now, reason, field.field_id);
      }
      revokedFields.push(field.field_id);
    }
    return revokedFields;
  }

  /**
   * 来源撤回/删除/撤权或绑定变化后的派生失效。来源仍被独立证据支持时保留
   * 字段并刷新计数；不足则创建待确认版本阻断旧值注入。
   */
  async invalidateDerived({ artifactIds = [], sourceKeys = [], routeIds = [] } = {}) {
    const artifacts = normalizeVersionList(artifactIds, "artifactIds");
    const keys = normalizeVersionList(sourceKeys, "sourceKeys");
    const routes = normalizeVersionList(routeIds, "routeIds");
    await this.init();
    if (artifacts.length === 0 && keys.length === 0 && routes.length === 0) {
      return { affectedFieldIds: [], suspendedFieldIds: [], registeredArtifacts: [] };
    }
    const now = this.#timestamp();
    const result = await this.#write((tx) => {
      for (const key of keys) {
        tx.prepare(
          `INSERT INTO profile_retraction_tombstones (source_key, route_id, kind, created_at)
           VALUES (?, ?, 'recall', ?)
           ON CONFLICT(source_key) DO NOTHING`,
        ).run(key, routes[0] ?? null, now);
      }
      const artifactFieldIds = [];
      for (const artifactId of artifacts) {
        const parsed = parseArtifactId(artifactId);
        if (parsed) artifactFieldIds.push(parsed.fieldId);
      }
      const fieldIds = new Set(artifactFieldIds);
      const revokeKeys = [...keys];
      if (routes.length > 0) {
        const routeSet = new Set(routes);
        const existingEvidence = tx
          .prepare(
            `SELECT source_key FROM profile_evidence
              WHERE revoked_at IS NULL AND source_key IS NOT NULL`,
          )
          .all();
        for (const item of existingEvidence) {
          let routeId = null;
          try {
            routeId = parseSourceKey(item.source_key).routeId;
          } catch {
            continue;
          }
          if (routeSet.has(routeId) && !revokeKeys.includes(item.source_key)) {
            revokeKeys.push(item.source_key);
          }
        }
      }
      if (revokeKeys.length > 0) {
        const placeholders = revokeKeys.map(() => "?").join(",");
        const rows = tx
          .prepare(
            `SELECT DISTINCT field_id FROM profile_evidence
              WHERE source_key IN (${placeholders})`,
          )
          .all(...revokeKeys);
        for (const row of rows) fieldIds.add(row.field_id);
      }
      const affectedFieldIds = [];
      const suspendedFieldIds = [];
      for (const fieldId of fieldIds) {
        const row = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(fieldId);
        if (!row) continue;
        affectedFieldIds.push(fieldId);
        this.#revokeEvidenceForFields(tx, [row], revokeKeys, now, "source_invalidated");
        const validRows = this.#validEvidence(tx, fieldId);
        const counts = this.#evidenceCounts(validRows);
        const headVersion = this.#getCurrentVersion(tx, fieldId, row.rev);
        const category = row.category;
        const snapshot = headVersion ? parseJson(headVersion.evidence_json, []) : [];
        const manualRef =
          headVersion?.origin === "correction" &&
          (snapshot.some((item) => item?.manual === true) || !headVersion.evidence_ref);
        let keepActive = false;
        if (row.status === "active") {
          if (category === "self_report") {
            keepActive = manualRef || snapshot.length === 0;
            if (!keepActive && validRows.length > 0) {
              const before = snapshot.filter((item) => item && item.sourceKey);
              const validKeys = new Set(validRows.map((item) => item.source_key).filter(Boolean));
              keepActive = before.length > 0 && before.every((item) => validKeys.has(item.sourceKey));
            }
          } else {
            keepActive = this.#evidenceSufficient(
              row.kind,
              category,
              row.field_key,
              headVersion?.label ?? row.label,
              counts,
              Boolean(row.value),
            );
          }
        }
        if (row.status === "active" && keepActive) {
          this.#updateFieldHead(tx, {
            fieldId,
            rev: row.rev,
            status: "active",
            value: row.value,
            label: row.label,
            category: row.category,
            validity: row.validity,
            counts,
            now,
          });
          this.#markSubjectChanged(tx, row, row.rev, "source_invalidated", now);
          this.#audit(tx, {
            fieldId,
            subjectKey: row.subject_key,
            action: "invalidate_derived",
            fromRev: row.rev,
            toRev: row.rev,
            detail: { kept: true, counts },
            now,
          });
          continue;
        }
        if (row.status !== "active") {
          this.#updateFieldHead(tx, {
            fieldId,
            rev: row.rev,
            status: row.status,
            value: row.value,
            label: row.label,
            category: row.category,
            validity: row.validity,
            counts,
            now,
          });
          this.#markSubjectChanged(tx, row, row.rev, "source_invalidated", now);
          continue;
        }
        const nextRev = row.rev + 1;
        if (headVersion) {
          this.#retireVersion(
            tx,
            fieldId,
            row.rev,
            "superseded",
            row.validity,
            "source_invalidated",
            now,
          );
        }
        this.#insertVersion(tx, {
          fieldId,
          rev: nextRev,
          value: null,
          label: row.label,
          category: row.category,
          status: "pending_confirmation",
          validity: "past",
          origin: "correction",
          reason: "source_invalidated",
          evidence: [],
          now,
          identityVersion: row.identity_version,
          permissionVersion: row.permission_version,
        });
        this.#updateFieldHead(tx, {
          fieldId,
          rev: nextRev,
          status: "pending_confirmation",
          value: null,
          label: row.label,
          category: row.category,
          validity: "past",
          counts: { ...counts, evidenceCount: 0, independentCount: 0, actorCount: 0 },
          now,
        });
        const updated = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(fieldId);
        this.#markSubjectChanged(tx, updated, nextRev, "source_invalidated", now);
        this.#audit(tx, {
          fieldId,
          subjectKey: row.subject_key,
          action: "invalidate_derived",
          fromRev: row.rev,
          toRev: nextRev,
          reason: "source_invalidated",
          detail: { suspended: true, sourceKeys: revokeKeys, routes, artifactIds: artifacts },
          now,
        });
        suspendedFieldIds.push(fieldId);
      }
      return { affectedFieldIds, suspendedFieldIds, registeredArtifacts: artifacts };
    });
    return result;
  }

  /** 撤回先到：先写墓碑，再失效受影响字段，后续到达的正文不可复活。 */
  async markRetraction({ sourceKeys = [], routeId = null, kind = "recall", metadata = null } = {}) {
    const keys = normalizeVersionList(sourceKeys, "sourceKeys");
    await this.init();
    if (keys.length === 0) return { tombstoned: [], affectedFieldIds: [], suspendedFieldIds: [] };
    const now = this.#timestamp();
    const tombstoned = [];
    await this.#write((tx) => {
      for (const key of keys) {
        const result = tx
          .prepare(
            `INSERT OR IGNORE INTO profile_retraction_tombstones
               (source_key, route_id, kind, created_at)
             VALUES (?, ?, ?, ?)`,
          )
          .run(key, routeId, kind, now);
        if (result?.changes) tombstoned.push(key);
      }
      if (metadata && typeof metadata === "object") {
        tx.prepare(
          `INSERT INTO profile_audit_events
             (field_id, subject_key, action, detail_json, created_at)
           VALUES (NULL, NULL, 'retraction_tombstone', ?, ?)`,
        ).run(
          JSON.stringify({
            metadata,
            sourceKeys: keys,
            personaId: metadata.personaId ?? null,
            objectId: metadata.objectId ?? null,
            throughRev: metadata.throughRev ?? null,
            mode: metadata.mode ?? null,
          }),
          now,
        );
      }
    });
    const invalidated = await this.invalidateDerived({ sourceKeys: keys, routeIds: routeId ? [routeId] : [] });
    return { tombstoned, ...invalidated };
  }

  /**
   * 来源 forget 的兼容入口：journal/metadata 携带 personaId、objectId、
   * throughRev、mode。objectId 为 fieldId 时遗忘对应字段，否则按主语+field key
   * 或 persona 定位；遗忘水位阻止 <=throughRev 的重建。
   */
  async recordForget({ personaId = null, objectId = null, subjectKey = null, fieldKey = null, throughRev = 0, mode = "field", actor = "source-forget", reason = "source_forget" } = {}) {
    await this.init();
    const through = Number.isInteger(throughRev) && throughRev >= 0 ? throughRev : 0;
    const now = this.#timestamp();
    const result = await this.#write((tx) => {
      let rows = [];
      if (objectId) {
        const byId = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(objectId);
        if (byId) rows.push(byId);
      }
      if (rows.length === 0 && subjectKey) {
        const params = [subjectKey];
        let sql = "SELECT * FROM profile_fields WHERE subject_key = ?";
        if (fieldKey) {
          sql += " AND field_key = ?";
          params.push(fieldKey);
        }
        if (personaId) {
          sql += " AND persona_id = ?";
          params.push(personaId);
        }
        rows = tx.prepare(sql).all(...params);
      }
      if (rows.length === 0 && personaId && !subjectKey) {
        rows = tx.prepare("SELECT * FROM profile_fields WHERE persona_id = ?").all(personaId);
      }
      const affected = [];
      const suspended = [];
      for (const row of rows) {
        if (row.status === "forgotten" && row.rev >= through) {
          suspended.push(row.field_id);
          continue;
        }
        const forgetMode = mode === "subject" ? "subject" : mode === "all" ? "all" : mode === "actor" ? "actor" : "field";
        const nextRev = row.rev + 1;
        tx.prepare(
          `INSERT INTO profile_forgets
             (forget_id, field_id, subject_key, persona_id, field_key, object_id,
              through_rev, mode, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          `fg_${randomUUID()}`,
          row.field_id,
          row.subject_key,
          row.persona_id,
          row.field_key,
          objectId ?? row.field_id,
          nextRev,
          forgetMode,
          actor,
          now,
        );
        const headVersion = this.#getCurrentVersion(tx, row.field_id, row.rev);
        if (headVersion) {
          this.#retireVersion(tx, row.field_id, row.rev, "forgotten", "past", reason, now);
        }
        tx.prepare(
          `UPDATE profile_evidence SET revoked_at = ?, revoked_reason = 'forgotten'
            WHERE field_id = ? AND revoked_at IS NULL`,
        ).run(now, row.field_id);
        this.#insertVersion(tx, {
          fieldId: row.field_id,
          rev: nextRev,
          value: null,
          label: row.label,
          category: row.category,
          status: "forgotten",
          validity: "past",
          origin: "correction",
          reason,
          evidence: [],
          now,
          identityVersion: row.identity_version,
          permissionVersion: row.permission_version,
        });
        this.#updateFieldHead(tx, {
          fieldId: row.field_id,
          rev: nextRev,
          status: "forgotten",
          value: null,
          label: row.label,
          category: row.category,
          validity: "past",
          counts: { evidenceCount: 0, independentCount: 0, actorCount: 0 },
          now,
        });
        const updated = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(row.field_id);
        this.#markSubjectChanged(tx, updated, nextRev, "forget", now);
        this.#audit(tx, {
          fieldId: row.field_id,
          subjectKey: row.subject_key,
          action: "forget",
          fromRev: row.rev,
          toRev: nextRev,
          identityId: actor,
          reason,
          detail: { personaId, objectId, throughRev: nextRev, mode: forgetMode },
          now,
        });
        affected.push(row.field_id);
      }
      return { affectedFieldIds: affected, suspendedFieldIds: suspended };
    });
    return result;
  }

  /** 用户清除兼容：遗忘该用户相关的 personal/impression/member 字段。 */
  async forgetForUser(userKey, { reason = "user_cleared" } = {}) {
    const key = requireText(userKey, "userKey");
    await this.init();
    const now = this.#timestamp();
    return this.#write((tx) => {
      // 精确按主语归属筛选，避免 LIKE 通配符或群号与用户键相同造成误清除。
      const rows = tx
        .prepare(
          `SELECT * FROM profile_fields
            WHERE kind IN ('personal', 'impression', 'member')`,
        )
        .all()
        .filter((row) => {
          if (row.kind === "member") {
            if (!row.subject_key.startsWith("member:")) return false;
            const separator = row.subject_key.indexOf(":", "member:".length);
            return separator > 0 && row.subject_key.slice(separator + 1) === key;
          }
          return row.subject_key === `user:${key}`;
        });
      const affected = [];
      for (const row of rows) {
        if (row.status === "forgotten") continue;
        const nextRev = row.rev + 1;
        const headVersion = this.#getCurrentVersion(tx, row.field_id, row.rev);
        if (headVersion) {
          this.#retireVersion(tx, row.field_id, row.rev, "forgotten", "past", reason, now);
        }
        tx.prepare(
          `UPDATE profile_evidence SET revoked_at = ?, revoked_reason = 'forgotten'
            WHERE field_id = ? AND revoked_at IS NULL`,
        ).run(now, row.field_id);
        tx.prepare(
          `INSERT INTO profile_forgets
             (forget_id, field_id, subject_key, persona_id, field_key, object_id, through_rev, mode, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'subject', ?, ?)`,
        ).run(
          `fg_${randomUUID()}`,
          row.field_id,
          row.subject_key,
          row.persona_id,
          row.field_key,
          row.field_id,
          nextRev,
          "user_clear",
          now,
        );
        this.#insertVersion(tx, {
          fieldId: row.field_id,
          rev: nextRev,
          value: null,
          label: row.label,
          category: row.category,
          status: "forgotten",
          validity: "past",
          origin: "correction",
          reason,
          evidence: [],
          now,
          identityVersion: row.identity_version,
          permissionVersion: row.permission_version,
        });
        this.#updateFieldHead(tx, {
          fieldId: row.field_id,
          rev: nextRev,
          status: "forgotten",
          value: null,
          label: row.label,
          category: row.category,
          validity: "past",
          counts: { evidenceCount: 0, independentCount: 0, actorCount: 0 },
          now,
        });
        const updated = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(row.field_id);
        this.#markSubjectChanged(tx, updated, nextRev, "forget", now);
        affected.push(row.field_id);
      }
      return { affectedFieldIds: affected };
    });
  }

  /** 全局重置兼容：全部字段遗忘并推进全局失效水位，旧摘要不可复活。 */
  async resetAll({ reason = "reset_all" } = {}) {
    await this.init();
    const now = this.#timestamp();
    return this.#write((tx) => {
      const rows = tx.prepare("SELECT * FROM profile_fields").all();
      const affected = [];
      for (const row of rows) {
        if (row.status === "forgotten") continue;
        const nextRev = row.rev + 1;
        const headVersion = this.#getCurrentVersion(tx, row.field_id, row.rev);
        if (headVersion) {
          this.#retireVersion(tx, row.field_id, row.rev, "forgotten", "past", reason, now);
        }
        tx.prepare(
          `UPDATE profile_evidence SET revoked_at = ?, revoked_reason = 'forgotten'
            WHERE field_id = ? AND revoked_at IS NULL`,
        ).run(now, row.field_id);
        tx.prepare(
          `INSERT INTO profile_forgets
             (forget_id, field_id, subject_key, persona_id, field_key, object_id, through_rev, mode, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'all', 'reset_all', ?)`,
        ).run(
          `fg_${randomUUID()}`,
          row.field_id,
          row.subject_key,
          row.persona_id,
          row.field_key,
          row.field_id,
          nextRev,
          now,
        );
        this.#insertVersion(tx, {
          fieldId: row.field_id,
          rev: nextRev,
          value: null,
          label: row.label,
          category: row.category,
          status: "forgotten",
          validity: "past",
          origin: "correction",
          reason,
          evidence: [],
          now,
          identityVersion: row.identity_version,
          permissionVersion: row.permission_version,
        });
        this.#updateFieldHead(tx, {
          fieldId: row.field_id,
          rev: nextRev,
          status: "forgotten",
          value: null,
          label: row.label,
          category: row.category,
          validity: "past",
          counts: { evidenceCount: 0, independentCount: 0, actorCount: 0 },
          now,
        });
        const updated = tx.prepare("SELECT * FROM profile_fields WHERE field_id = ?").get(row.field_id);
        this.#markSubjectChanged(tx, updated, nextRev, "forget", now);
        affected.push(row.field_id);
      }
      this.#bumpEpoch(tx, "__global__", reason, now);
      return { affectedFieldIds: affected, epoch: this.#epochSync(tx, "__global__") };
    });
  }

  /** 同步取可见派生 artifact ID，供 UserUnderstanding.artifactIdsFor 兼容。 */
  artifactIdsForSync(subjects) {
    if (!this._initPromise) return [];
    let list;
    try {
      list = normalizeVersionList(subjects, "subjects");
    } catch {
      return [];
    }
    if (list.length === 0) return [];
    try {
      const placeholders = list.map(() => "?").join(",");
      return this.#db()
        .prepare(
          `SELECT field_id, rev FROM profile_fields
            WHERE subject_key IN (${placeholders}) AND status = 'active' AND value IS NOT NULL`,
        )
        .all(...list)
        .map((row) => `${ARTIFACT_PREFIX}${row.field_id}:${row.rev}`);
    } catch {
      return [];
    }
  }

  async artifactIdsFor(subjects) {
    await this.init();
    return this.artifactIdsForSync(subjects);
  }

  /** 供后台学习消费：取出未消费 dirty keys 并返回；不另起模型调用。 */
  async takeDirtyKeys(scopeKey) {
    await this.init();
    const scope = requireText(scopeKey, "scopeKey");
    const rows = this.#all(
      `SELECT subject_key, field_key, revision, created_at FROM profile_dirty
        WHERE scope_key = ? AND consumed_at IS NULL ORDER BY created_at ASC`,
      scope,
    );
    return rows.map((row) => ({
      subjectKey: row.subject_key,
      fieldKey: row.field_key,
      revision: row.revision,
      createdAt: row.created_at,
    }));
  }
}

export { ARTIFACT_PREFIX };
