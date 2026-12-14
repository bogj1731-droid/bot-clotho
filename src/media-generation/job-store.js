/**
 * 异步媒体生成任务账本（阶段 11-Media）。
 *
 * 现有 media_generation_tasks 只覆盖同步 image/audio；视频等异步生成需要
 * 独立的“受理/轮询/取消/过期”生命周期。本存储使用自己的惰性建表（不修改
 * 既有迁移），语义与既有账本一致：
 * - provider 受理后先落 accepted（宁可崩溃后 unknown，也不重试重复计费）。
 * - budget_state 记录本次任务在宿主预算里的去向；settled/released 只能发生
 *   一次，未知状态保持 submitted/uncertain，不假装费用为 0。
 * - 任务成功只产生资源/产物引用；不记录聊天 sent 或空间 published。
 */

import { randomUUID } from "node:crypto";

const JOB_STATUSES = new Set([
  "pending",
  "accepted",
  "ready",
  "succeeded",
  "failed",
  "unknown",
  "cancelled",
  "expired",
]);
const BUDGET_STATES = new Set([
  "none",
  "reserved",
  "submitted",
  "settled",
  "released",
  "uncertain",
]);
const JOB_KINDS = new Set(["image", "audio", "video"]);
const TARGETS = new Set(["chat", "space"]);

function nowMs(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
  return date.getTime();
}

function toIso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function parseJson(text, fallback) {
  try {
    const parsed = JSON.parse(String(text ?? ""));
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function normalizeKeys(value) {
  if (!Array.isArray(value)) return [];
  const keys = [];
  for (const item of value) {
    const key = String(item ?? "").trim();
    if (!key || key.length > 4096 || keys.includes(key)) continue;
    keys.push(key);
    if (keys.length >= 64) break;
  }
  return keys;
}

export class MediaJobStore {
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
        CREATE TABLE IF NOT EXISTS media_jobs (
          job_id TEXT PRIMARY KEY,
          request_id TEXT NOT NULL UNIQUE,
          route_id TEXT NOT NULL,
          turn_id TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('image', 'audio', 'video')),
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          target TEXT NOT NULL DEFAULT 'chat' CHECK (target IN ('chat', 'space')),
          audience_json TEXT,
          prompt_hash TEXT,
          prompt_chars INTEGER,
          source_keys_json TEXT NOT NULL DEFAULT '[]',
          provider_job_id TEXT,
          status TEXT NOT NULL DEFAULT 'pending'
            CHECK (status IN ('pending', 'accepted', 'ready', 'succeeded', 'failed', 'unknown', 'cancelled', 'expired')),
          resource_id TEXT,
          artifact_id TEXT,
          price_micros INTEGER,
          currency TEXT,
          budget_state TEXT NOT NULL DEFAULT 'none'
            CHECK (budget_state IN ('none', 'reserved', 'submitted', 'settled', 'released', 'uncertain')),
          actual_micros INTEGER,
          estimated INTEGER,
          provider_usage_json TEXT,
          output_bytes INTEGER,
          resource_ttl_ms INTEGER,
          error_code TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          expires_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS media_jobs_status_idx
          ON media_jobs (status, updated_at);
        CREATE INDEX IF NOT EXISTS media_jobs_route_idx
          ON media_jobs (route_id, status);
      `);
    });
    this.#schemaReady = true;
  }

  #publicJob(row) {
    if (!row) return null;
    return {
      jobId: row.job_id,
      requestId: row.request_id,
      routeId: row.route_id,
      turnId: row.turn_id ?? null,
      kind: row.kind,
      provider: row.provider,
      model: row.model,
      target: row.target,
      audience: parseJson(row.audience_json, null),
      promptHash: row.prompt_hash ?? null,
      promptChars: row.prompt_chars === null ? null : Number(row.prompt_chars),
      sourceKeys: parseJson(row.source_keys_json, []),
      providerJobId: row.provider_job_id ?? null,
      status: row.status,
      resourceId: row.resource_id ?? null,
      artifactId: row.artifact_id ?? null,
      priceMicros: row.price_micros === null ? null : Number(row.price_micros),
      currency: row.currency ?? null,
      budgetState: row.budget_state,
      actualMicros: row.actual_micros === null ? null : Number(row.actual_micros),
      estimated: row.estimated === null ? null : Boolean(row.estimated),
      providerUsage: parseJson(row.provider_usage_json, null),
      outputBytes: row.output_bytes === null ? null : Number(row.output_bytes),
      resourceTtlMs:
        row.resource_ttl_ms === null ? null : Number(row.resource_ttl_ms),
      errorCode: row.error_code ?? null,
      createdAt: toIso(Number(row.created_at)),
      updatedAt: toIso(Number(row.updated_at)),
      expiresAt: toIso(row.expires_at === null ? null : Number(row.expires_at)),
    };
  }

  createJob({
    jobId = null,
    requestId,
    routeId,
    turnId = null,
    kind = "video",
    provider = "video",
    model,
    target = "chat",
    audience = null,
    promptHash = null,
    promptChars = null,
    sourceKeys = [],
    priceMicros = null,
    currency = null,
    resourceTtlMs = null,
    expiresAt = null,
    now = null,
  } = {}) {
    if (typeof requestId !== "string" || !requestId.trim()) {
      return { ok: false, reason: "invalid_request" };
    }
    if (typeof routeId !== "string" || !routeId.trim()) {
      return { ok: false, reason: "invalid_route" };
    }
    if (!JOB_KINDS.has(kind)) return { ok: false, reason: "invalid_kind" };
    if (!TARGETS.has(target)) return { ok: false, reason: "invalid_target" };
    if (typeof model !== "string" || !model.trim()) {
      return { ok: false, reason: "invalid_model" };
    }
    const id = jobId ?? `mgj_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    const row = {
      job_id: id,
      request_id: requestId.trim(),
      route_id: routeId.trim(),
      turn_id: turnId ? String(turnId).slice(0, 200) : null,
      kind,
      provider: String(provider ?? kind).slice(0, 80),
      model: model.trim().slice(0, 120),
      target,
      audience_json: audience ? JSON.stringify(audience) : null,
      prompt_hash: promptHash,
      prompt_chars: promptChars,
      source_keys_json: JSON.stringify(normalizeKeys(sourceKeys)),
      status: "pending",
      price_micros: priceMicros,
      currency,
      budget_state: "none",
      resource_ttl_ms: resourceTtlMs,
      created_at: at,
      updated_at: at,
      expires_at: expiresAt,
    };
    try {
      this.storage.transaction((db = this.#db()) => {
        db.prepare(
          `INSERT INTO media_jobs
            (job_id, request_id, route_id, turn_id, kind, provider, model, target,
             audience_json, prompt_hash, prompt_chars, source_keys_json, status,
             price_micros, currency, budget_state, resource_ttl_ms, created_at,
             updated_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, 'none', ?, ?, ?, ?)`,
        ).run(
          row.job_id,
          row.request_id,
          row.route_id,
          row.turn_id,
          row.kind,
          row.provider,
          row.model,
          row.target,
          row.audience_json,
          row.prompt_hash,
          row.prompt_chars,
          row.source_keys_json,
          row.price_micros,
          row.currency,
          row.resource_ttl_ms,
          row.created_at,
          row.updated_at,
          row.expires_at,
        );
      });
    } catch {
      return { ok: false, reason: "duplicate_request" };
    }
    return { ok: true, job: this.getJob(id) };
  }

  getJob(jobId) {
    if (typeof jobId !== "string" || !jobId) return null;
    return this.#publicJob(
      this.#db().prepare("SELECT * FROM media_jobs WHERE job_id = ?").get(jobId),
    );
  }

  findByRequest(requestId) {
    if (typeof requestId !== "string" || !requestId) return null;
    return this.#publicJob(
      this.#db().prepare("SELECT * FROM media_jobs WHERE request_id = ?").get(requestId),
    );
  }

  updateJob(jobId, patch = {}, { now = null } = {}) {
    if (!this.getJob(jobId)) return { ok: false, reason: "invalid_job" };
    const columns = [];
    const values = [];
    const mapping = {
      providerJobId: "provider_job_id",
      status: "status",
      resourceId: "resource_id",
      artifactId: "artifact_id",
      budgetState: "budget_state",
      actualMicros: "actual_micros",
      estimated: "estimated",
      providerUsageJson: "provider_usage_json",
      outputBytes: "output_bytes",
      errorCode: "error_code",
      expiresAt: "expires_at",
    };
    for (const [key, column] of Object.entries(mapping)) {
      if (patch[key] === undefined) continue;
      if ((key === "status" && !JOB_STATUSES.has(patch[key])) ||
          (key === "budgetState" && !BUDGET_STATES.has(patch[key]))) {
        return { ok: false, reason: "invalid_patch" };
      }
      columns.push(`${column} = ?`);
      // SQLite 绑定不接受 JS 布尔值：estimated 统一存 0/1。
      values.push(key === "estimated" && typeof patch[key] === "boolean" ? (patch[key] ? 1 : 0) : patch[key]);
    }
    if (columns.length === 0) return { ok: true, job: this.getJob(jobId) };
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    columns.push("updated_at = ?");
    values.push(at, jobId);
    try {
      this.storage.transaction((db = this.#db()) => {
        db.prepare(`UPDATE media_jobs SET ${columns.join(", ")} WHERE job_id = ?`).run(
          ...values,
        );
      });
    } catch {
      return { ok: false, reason: "update_failed" };
    }
    return { ok: true, job: this.getJob(jobId) };
  }

  /**
   * 单次结算闸门：仅当预算仍处于 reserved/submitted/uncertain/none 时允许
   * 写入 settled；重复调用返回 false，不重复计费。
   */
  settleBudget({
    jobId,
    actualMicros,
    estimated = true,
    providerUsage = null,
    outputBytes = null,
    now = null,
  } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let changed = false;
    this.storage.transaction((db = this.#db()) => {
      const info = db
        .prepare(
          `UPDATE media_jobs
              SET budget_state = 'settled', actual_micros = ?, estimated = ?,
                  provider_usage_json = ?, output_bytes = ?, updated_at = ?
            WHERE job_id = ? AND budget_state NOT IN ('settled', 'released')`,
        )
        .run(
          actualMicros,
          estimated ? 1 : 0,
          providerUsage === null ? null : JSON.stringify(providerUsage),
          outputBytes,
          at,
          jobId,
        );
      changed = Number(info.changes ?? 0) === 1;
    });
    return changed;
  }

  releaseBudget(jobId, { now = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let changed = false;
    this.storage.transaction((db = this.#db()) => {
      const info = db
        .prepare(
          `UPDATE media_jobs
              SET budget_state = 'released', actual_micros = NULL, estimated = 1,
                  updated_at = ?
            WHERE job_id = ? AND budget_state NOT IN ('settled', 'released')`,
        )
        .run(at, jobId);
      changed = Number(info.changes ?? 0) === 1;
    });
    return changed;
  }

  markUncertain(jobId, { now = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    this.storage.transaction((db = this.#db()) => {
      db.prepare(
        `UPDATE media_jobs SET budget_state = 'uncertain', updated_at = ?
          WHERE job_id = ? AND budget_state NOT IN ('settled', 'released')`,
      ).run(at, jobId);
    });
    return this.getJob(jobId);
  }

  recover({ now = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    let jobs = 0;
    let pending = [];
    let accepted = [];
    this.storage.transaction((db = this.#db()) => {
      accepted = db
        .prepare("SELECT job_id FROM media_jobs WHERE status = 'accepted'")
        .all()
        .map((row) => row.job_id);
      pending = db
        .prepare("SELECT job_id FROM media_jobs WHERE status = 'pending'")
        .all()
        .map((row) => row.job_id);
      for (const jobId of accepted) {
        db.prepare(
          `UPDATE media_jobs SET status = 'unknown', error_code = 'restart_unknown',
                  updated_at = ? WHERE job_id = ?`,
        ).run(at, jobId);
        jobs += 1;
      }
      for (const jobId of pending) {
        db.prepare(
          `UPDATE media_jobs SET status = 'cancelled', error_code = 'cancelled_on_restart',
                  updated_at = ? WHERE job_id = ?`,
        ).run(at, jobId);
        jobs += 1;
      }
    });
    return { ok: true, jobs, pending, accepted };
  }
}

export function createMediaJobStore(options) {
  return new MediaJobStore(options);
}
