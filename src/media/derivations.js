/**
 * 媒体派生记录账本（阶段 11-Media）。
 *
 * 输入解析（ASR/OCR/视觉/视频理解）与显式 typed 修订分属不同派生记录：
 * - 每条派生存为独立行，绑定原始媒体来源 source_key + source_version +
 *   segment + purpose + provider revision，从不在原记录上覆盖正文。
 * - 迟到解析（解析完成后来源已有更新版本）只保留为 stale 证据，不能
 *   直接用于稳定学习或外发。
 * - 显式 typed 修订是新的 confirmed revision，旧的弱文本被标记
 *   invalidated（原本正文仍在，不删除）；resolve() 只把最新 confirmed
 *   修订视为可供后续使用的内容，unconfirmed/stale/invalidated 明确弱化。
 */

import { randomUUID } from "node:crypto";

const ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/u;
const DERIVABLE_STATUSES = new Set(["unconfirmed", "confirmed", "failed"]);
const TERMINAL_STATUSES = new Set(["stale", "invalidated", "failed"]);
const DERIVATIVE_KINDS = new Set([
  "asr",
  "ocr",
  "vision",
  "video_understanding",
  "typed_correction",
  "summary",
]);
const MAX_TEXT_CHARS = 8000;

function nowMs(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
  return date.getTime();
}

function toIso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function cleanText(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\u0000/gu, "").slice(0, MAX_TEXT_CHARS);
  return text.trim() ? text : null;
}

function cleanNullable(value, max = 200) {
  if (typeof value !== "string") return null;
  const text = value.trim().slice(0, max);
  return text || null;
}

export class MediaDerivationLedger {
  #schemaReady = false;

  constructor({ storage, now = Date.now } = {}) {
    if (!storage || typeof storage.transaction !== "function") {
      throw new TypeError("storage 必须提供 transaction");
    }
    this.storage = storage;
    this.now = now;
    this.#ensureSchema();
  }

  #db() {
    return this.storage.main;
  }

  #ensureSchema() {
    if (this.#schemaReady) return;
    this.storage.transaction((db = this.#db()) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media_derivations (
          id TEXT PRIMARY KEY,
          base_id TEXT NOT NULL,
          revision INTEGER NOT NULL,
          media_kind TEXT NOT NULL CHECK (media_kind IN ('image', 'audio', 'video', 'text')),
          derivative_kind TEXT NOT NULL,
          provenance TEXT NOT NULL,
          source_key TEXT NOT NULL,
          source_version INTEGER NOT NULL,
          segment_id TEXT,
          purpose TEXT NOT NULL,
          provider TEXT,
          provider_revision TEXT NOT NULL DEFAULT '1',
          status TEXT NOT NULL DEFAULT 'unconfirmed'
            CHECK (status IN ('unconfirmed', 'confirmed', 'invalidated', 'stale', 'failed')),
          text TEXT,
          confidence REAL,
          resource_id TEXT,
          stale_reason TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          UNIQUE (base_id, revision)
        );
        CREATE INDEX IF NOT EXISTS media_derivations_base_idx
          ON media_derivations (base_id, revision);
        CREATE INDEX IF NOT EXISTS media_derivations_source_idx
          ON media_derivations (source_key, source_version, status);

        CREATE TABLE IF NOT EXISTS media_source_epochs (
          source_key TEXT PRIMARY KEY,
          version INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    });
    this.#schemaReady = true;
  }

  #publicDerivation(row) {
    if (!row) return null;
    return {
      id: row.id,
      baseId: row.base_id,
      revision: Number(row.revision),
      mediaKind: row.media_kind,
      derivativeKind: row.derivative_kind,
      provenance: row.provenance,
      sourceKey: row.source_key,
      sourceVersion: Number(row.source_version),
      segmentId: row.segment_id ?? null,
      purpose: row.purpose,
      provider: row.provider ?? null,
      providerRevision: row.provider_revision,
      status: row.status,
      text: row.text ?? null,
      confidence: row.confidence === null ? null : Number(row.confidence),
      resourceId: row.resource_id ?? null,
      staleReason: row.stale_reason ?? null,
      createdAt: toIso(Number(row.created_at)),
      updatedAt: toIso(Number(row.updated_at)),
    };
  }

  #latestRow(baseId) {
    return this.#db()
      .prepare(
        "SELECT * FROM media_derivations WHERE base_id = ? ORDER BY revision DESC LIMIT 1",
      )
      .get(baseId);
  }

  /**
   * 来源版本前进：同一 source_key 下更旧版本的活跃派生记录全部转 stale。
   * 版本不会回退，避免旧解析在版本抖动时重新变成 current。
   */
  observeSourceVersion({ sourceKey, version, now = null } = {}) {
    const key = cleanNullable(sourceKey, 400);
    if (!key || !Number.isSafeInteger(version) || version < 0) {
      return { ok: false, reason: "invalid_source" };
    }
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let result;
    this.storage.transaction((db = this.#db()) => {
      const existing = db
        .prepare("SELECT version FROM media_source_epochs WHERE source_key = ?")
        .get(key);
      const nextVersion = Math.max(Number(existing?.version ?? 0), version);
      if (!existing) {
        db.prepare(
          "INSERT INTO media_source_epochs (source_key, version, updated_at) VALUES (?, ?, ?)",
        ).run(key, nextVersion, at);
      } else if (nextVersion > Number(existing.version)) {
        db.prepare(
          "UPDATE media_source_epochs SET version = ?, updated_at = ? WHERE source_key = ?",
        ).run(nextVersion, at, key);
      }
      const affected = db
        .prepare(
          `UPDATE media_derivations
              SET status = 'stale', stale_reason = 'source_version_changed', updated_at = ?
            WHERE source_key = ? AND source_version < ? AND status IN ('unconfirmed', 'confirmed')`,
        )
        .run(at, key, nextVersion);
      result = {
        ok: true,
        sourceKey: key,
        version: nextVersion,
        stale: Number(affected.changes ?? 0),
      };
    });
    return result;
  }

  registerDerived({
    baseId = null,
    mediaKind = "audio",
    derivativeKind,
    provenance = "asr",
    sourceKey,
    sourceVersion,
    segmentId = null,
    purpose = "input",
    provider = null,
    providerRevision = "1",
    status = "unconfirmed",
    text = null,
    confidence = null,
    resourceId = null,
    now = null,
  } = {}) {
    const key = cleanNullable(sourceKey, 400);
    if (!key || !Number.isSafeInteger(sourceVersion) || sourceVersion < 0) {
      return { ok: false, reason: "invalid_source" };
    }
    if (!DERIVATIVE_KINDS.has(derivativeKind)) {
      return { ok: false, reason: "invalid_derivative_kind" };
    }
    if (!["image", "audio", "video", "text"].includes(mediaKind)) {
      return { ok: false, reason: "invalid_media_kind" };
    }
    if (!DERIVABLE_STATUSES.has(status)) {
      return { ok: false, reason: "invalid_status" };
    }
    const cleanBase =
      baseId === null || baseId === undefined ? `base_${randomUUID().slice(0, 12)}` : baseId;
    if (typeof cleanBase !== "string" || !ID_PATTERN.test(cleanBase)) {
      return { ok: false, reason: "invalid_base" };
    }
    const cleanPurpose = cleanNullable(purpose, 80) ?? "input";
    const cleanSegment = cleanNullable(segmentId, 120);
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let result;
    this.storage.transaction((db = this.#db()) => {
      const epoch = db
        .prepare("SELECT version FROM media_source_epochs WHERE source_key = ?")
        .get(key);
      const epochVersion = Number(epoch?.version ?? 0);
      const late = epochVersion > sourceVersion;
      if (sourceVersion > epochVersion) {
        if (epoch) {
          db.prepare(
            "UPDATE media_source_epochs SET version = ?, updated_at = ? WHERE source_key = ?",
          ).run(sourceVersion, at, key);
        } else {
          db.prepare(
            "INSERT INTO media_source_epochs (source_key, version, updated_at) VALUES (?, ?, ?)",
          ).run(key, sourceVersion, at);
        }
      }
      const maxRow = db
        .prepare("SELECT MAX(revision) AS revision FROM media_derivations WHERE base_id = ?")
        .get(cleanBase);
      const revision = Number(maxRow?.revision ?? 0) + 1;
      const id = `mdr_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const finalStatus = late ? "stale" : status;
      const staleReason = late ? "late_after_source_change" : null;
      const score =
        typeof confidence === "number" && Number.isFinite(confidence)
          ? Math.min(1, Math.max(0, confidence))
          : null;
      db.prepare(
        `INSERT INTO media_derivations
          (id, base_id, revision, media_kind, derivative_kind, provenance, source_key,
           source_version, segment_id, purpose, provider, provider_revision, status, text,
           confidence, resource_id, stale_reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        cleanBase,
        revision,
        mediaKind,
        derivativeKind,
        cleanNullable(provenance, 60) ?? "asr",
        key,
        sourceVersion,
        cleanSegment,
        cleanPurpose,
        cleanNullable(provider, 120),
        cleanNullable(providerRevision, 60) ?? "1",
        finalStatus,
        cleanText(text),
        score,
        cleanNullable(resourceId, 80),
        staleReason,
        at,
        at,
      );
      const row = db.prepare("SELECT * FROM media_derivations WHERE id = ?").get(id);
      result = {
        ok: true,
        stale: late,
        reused: false,
        derivation: this.#publicDerivation(row),
      };
    });
    return result;
  }

  /**
   * 精确复用：来源版本、分段、用途、派生类型和 provider revision 必须一致，
   * stale/invalidated/failed 永不复用；confirmed 优先于 unconfirmed。
   */
  findReusable({
    sourceKey,
    sourceVersion,
    segmentId = null,
    purpose = "input",
    derivativeKind,
    provider = null,
    providerRevision = "1",
  } = {}) {
    const key = cleanNullable(sourceKey, 400);
    if (!key || !Number.isSafeInteger(sourceVersion)) {
      return { ok: false, reuse: false, reason: "invalid_source" };
    }
    const row = this.#db()
      .prepare(
        `SELECT * FROM media_derivations
          WHERE source_key = ? AND source_version = ? AND purpose = ?
            AND derivative_kind = ? AND provider_revision = ?
            AND ((segment_id = ?) OR (segment_id IS NULL AND ? IS NULL))
            AND ((provider = ?) OR (provider IS NULL AND ? IS NULL))
            AND status NOT IN ('stale', 'invalidated', 'failed')
          ORDER BY CASE status WHEN 'confirmed' THEN 0 ELSE 1 END, revision DESC
          LIMIT 1`,
      )
      .get(
        key,
        sourceVersion,
        cleanNullable(purpose, 80) ?? "input",
        derivativeKind,
        cleanNullable(providerRevision, 60) ?? "1",
        cleanNullable(segmentId, 120),
        cleanNullable(segmentId, 120),
        cleanNullable(provider, 120),
        cleanNullable(provider, 120),
      );
    if (!row) return { ok: true, reuse: false, reason: "no_reusable" };
    return { ok: true, reuse: true, derivation: this.#publicDerivation(row) };
  }

  /**
   * 显式 typed 修订：创建新的 confirmed revision（derivative_kind/provenance
   * 均为 typed_correction），旧的活跃弱解析记录标记 invalidated，但不删除
   * 原始记录正文。
   */
  registerCorrection({
    baseId,
    text,
    sourceKey = null,
    sourceVersion = null,
    segmentId = null,
    purpose = "correction",
    provider = null,
    providerRevision = "1",
    resourceId = null,
    now = null,
  } = {}) {
    if (typeof baseId !== "string" || !ID_PATTERN.test(baseId)) {
      return { ok: false, reason: "invalid_base" };
    }
    const previous = this.#latestRow(baseId);
    if (!previous) return { ok: false, reason: "invalid_base" };
    if (!cleanText(text)) return { ok: false, reason: "empty_text" };
    const result = this.registerDerived({
      baseId,
      mediaKind: previous.media_kind,
      derivativeKind: "typed_correction",
      provenance: "typed_correction",
      sourceKey: sourceKey ?? previous.source_key,
      sourceVersion: sourceVersion ?? Number(previous.source_version),
      segmentId: segmentId ?? previous.segment_id,
      purpose,
      provider,
      providerRevision,
      status: "confirmed",
      text,
      resourceId: resourceId ?? previous.resource_id,
      now,
    });
    if (!result.ok) return result;
    if (result.stale) {
      return { ok: false, reason: "late_correction", stale: true, derivation: result.derivation };
    }
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let invalidated = 0;
    this.storage.transaction((db = this.#db()) => {
      const info = db
        .prepare(
          `UPDATE media_derivations
              SET status = 'invalidated', stale_reason = 'superseded_by_typed_correction',
                  updated_at = ?
            WHERE base_id = ? AND revision < ? AND status IN ('unconfirmed', 'confirmed')`,
        )
        .run(at, baseId, result.derivation.revision);
      invalidated = Number(info.changes ?? 0);
    });
    return { ok: true, derivation: result.derivation, invalidated };
  }

  /**
   * 当前有效内容：只有最新 revision 为 confirmed 才是 strong；unconfirmed
   * 标记 weak 不能用于外发/稳定学习；stale/invalidated/failed 明确拒绝。
   */
  resolve({ baseId, purpose = null } = {}) {
    if (typeof baseId !== "string" || !ID_PATTERN.test(baseId)) {
      return { ok: false, reason: "invalid_base" };
    }
    const row = this.#latestRow(baseId);
    if (!row) return { ok: false, reason: "invalid_base" };
    if (purpose !== null && row.purpose !== purpose) {
      return { ok: false, reason: "purpose_mismatch" };
    }
    if (row.status === "confirmed") {
      return {
        ok: true,
        confirmed: true,
        weak: false,
        derivation: this.#publicDerivation(row),
      };
    }
    if (row.status === "unconfirmed") {
      return {
        ok: true,
        confirmed: false,
        weak: true,
        derivation: this.#publicDerivation(row),
      };
    }
    return {
      ok: false,
      confirmed: false,
      weak: true,
      reason: row.status,
      derivation: this.#publicDerivation(row),
    };
  }

  getDerivation(id) {
    if (typeof id !== "string" || !ID_PATTERN.test(id)) return null;
    const row = this.#db().prepare("SELECT * FROM media_derivations WHERE id = ?").get(id);
    return this.#publicDerivation(row);
  }

  listBase(baseId) {
    if (typeof baseId !== "string" || !ID_PATTERN.test(baseId)) return [];
    return this.#db()
      .prepare("SELECT * FROM media_derivations WHERE base_id = ? ORDER BY revision ASC")
      .all(baseId)
      .map((row) => this.#publicDerivation(row));
  }

  isTerminalStatus(status) {
    return TERMINAL_STATUSES.has(status);
  }
}

export function createMediaDerivationLedger(options) {
  return new MediaDerivationLedger(options);
}
