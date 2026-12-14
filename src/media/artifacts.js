/**
 * 媒体产物存储（阶段 11-Media）。
 *
 * 统一管理 image / audio / video 产物的受控资源引用、来源（origin）与 TTL。
 * - image/audio 继续由 ResourceRepository 作为唯一权威（本存储只保存引用与
 *   来源字段，不复制二进制、不绕过现有资源校验）。
 * - video 目前没有已验证的平台投递协议，也没有可复用的资源 kind；产物字节
 *   只落盘到状态根下的受控目录，并由本存储记录哈希/大小/来源/TTL。它不是
 *   对外公开资源，也不能被聊天直接当成可发送资源。
 *
 * TTL 到期后产物不可再用于投递；未知/失效状态不返回成功。
 */

import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const MEDIA_ARTIFACT_KINDS = Object.freeze(["image", "audio", "video"]);
export const DEFAULT_ARTIFACT_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_MAX_VIDEO_BYTES = 16 * 1024 * 1024;

const ARTIFACT_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/u;
const ORIGIN_STRING_KEYS = new Set([
  "type",
  "jobId",
  "taskId",
  "derivationId",
  "provider",
  "model",
  "providerJobId",
  "providerRequestId",
  "sourceKey",
  "segmentId",
  "purpose",
  "providerRevision",
  "kind",
  "version",
]);
const ORIGIN_KEYS = new Set([...ORIGIN_STRING_KEYS, "audience"]);

function nowMs(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
  return date.getTime();
}

function toIso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function parseExpiry(value, fallback) {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  if (Number.isFinite(value)) return value;
  return fallback;
}

function sanitizeScalar(value) {
  if (typeof value === "string") return value.slice(0, 300);
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "boolean") return value;
  return undefined;
}

function sanitizeAudience(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  if (typeof value.kind === "string") result.kind = value.kind.slice(0, 40);
  if (Array.isArray(value.routeIds)) {
    result.routeIds = value.routeIds
      .filter((item) => typeof item === "string" && item.trim())
      .map((item) => item.trim().slice(0, 200))
      .slice(0, 32);
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * 来源字段白名单：只保留可审计的来源坐标，不保存二进制、凭据或任意嵌套对象。
 */
export function sanitizeOrigin(origin) {
  const result = {};
  if (!origin || typeof origin !== "object" || Array.isArray(origin)) return result;
  for (const [key, value] of Object.entries(origin)) {
    if (!ORIGIN_KEYS.has(key)) continue;
    if (key === "audience") {
      const audience = sanitizeAudience(value);
      if (audience) result.audience = audience;
      continue;
    }
    const clean = sanitizeScalar(value);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}

export function sniffVideoMime(bytes) {
  if (!Buffer.isBuffer(bytes)) return null;
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("latin1") === "ftyp") {
    return "video/mp4";
  }
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    return "video/webm";
  }
  return null;
}

function parseJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? "{}"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export class MediaArtifactStore {
  #schemaReady = false;

  constructor({
    storage,
    resources = null,
    root = null,
    now = Date.now,
    defaultTtlMs = DEFAULT_ARTIFACT_TTL_MS,
    maxVideoBytes = DEFAULT_MAX_VIDEO_BYTES,
    logger = null,
  } = {}) {
    if (!storage || typeof storage.transaction !== "function") {
      throw new TypeError("storage 必须提供 transaction");
    }
    const baseRoot = root ?? resources?.root ?? null;
    if (typeof baseRoot !== "string" || !baseRoot.trim()) {
      throw new TypeError("root 或 resources.root 必须存在");
    }
    this.storage = storage;
    this.resources = resources;
    this.root = path.resolve(baseRoot);
    this.now = now;
    this.defaultTtlMs = defaultTtlMs;
    this.maxVideoBytes = maxVideoBytes;
    this.logger = logger;
    this.filesDir = path.join(this.root, "data", "media-artifacts", "files");
    this.#ensureSchema();
  }

  #db() {
    return this.storage.main;
  }

  #ensureSchema() {
    if (this.#schemaReady) return;
    this.storage.transaction((db = this.#db()) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS media_artifacts (
          artifact_id TEXT PRIMARY KEY,
          resource_id TEXT,
          kind TEXT NOT NULL CHECK (kind IN ('image', 'audio', 'video')),
          mime TEXT NOT NULL,
          size INTEGER NOT NULL DEFAULT 0,
          sha256 TEXT NOT NULL,
          file_rel TEXT,
          route_id TEXT,
          audience_json TEXT,
          origin_type TEXT,
          origin_json TEXT NOT NULL DEFAULT '{}',
          status TEXT NOT NULL DEFAULT 'active'
            CHECK (status IN ('active', 'expired', 'deleted')),
          expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS media_artifacts_route_idx
          ON media_artifacts (route_id, status, expires_at);
        CREATE INDEX IF NOT EXISTS media_artifacts_expiry_idx
          ON media_artifacts (status, expires_at);
      `);
    });
    this.#schemaReady = true;
  }

  async #initFiles() {
    await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
    await chmod(this.filesDir, 0o700).catch(() => {});
  }

  #selectRow(id) {
    if (typeof id !== "string" || !ARTIFACT_ID_PATTERN.test(id)) return null;
    return this.#db()
      .prepare("SELECT * FROM media_artifacts WHERE artifact_id = ?")
      .get(id);
  }

  #publicArtifact(row) {
    if (!row) return null;
    let audience = null;
    if (row.audience_json) {
      try {
        audience = JSON.parse(row.audience_json);
      } catch {
        audience = null;
      }
    }
    return {
      id: row.artifact_id,
      resourceId: row.resource_id ?? null,
      kind: row.kind,
      mime: row.mime,
      size: Number(row.size ?? 0),
      sha256: row.sha256,
      routeId: row.route_id ?? null,
      audience,
      originType: row.origin_type ?? null,
      origin: parseJson(row.origin_json),
      status: row.status,
      createdAt: toIso(Number(row.created_at)),
      updatedAt: toIso(Number(row.updated_at)),
      expiresAt: toIso(row.expires_at === null ? null : Number(row.expires_at)),
    };
  }

  async saveGenerated({
    kind,
    mime: declaredMime = null,
    bytes,
    routeId = null,
    sourceKeys = [],
    owner = "generation",
    visibility = "route",
    origin = {},
    metadata = {},
    ttlMs = undefined,
    expiresAt = undefined,
    audience = null,
  } = {}) {
    if (!MEDIA_ARTIFACT_KINDS.includes(kind)) {
      return { ok: false, reason: "unsupported_kind" };
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      return { ok: false, reason: "empty_file" };
    }
    const now = nowMs(this.now);
    const expiryInput =
      expiresAt !== undefined
        ? parseExpiry(expiresAt, null)
        : ttlMs === null
          ? null
          : now + Math.max(0, Number(ttlMs === undefined ? this.defaultTtlMs : ttlMs));
    if (expiresAt !== undefined && expiryInput === null) {
      return { ok: false, reason: "invalid_expiry" };
    }
    const cleanOrigin = sanitizeOrigin(origin);
    const originType =
      typeof cleanOrigin.type === "string" ? cleanOrigin.type.slice(0, 40) : "generation";
    const cleanAudience = sanitizeAudience(audience ?? cleanOrigin.audience ?? null);
    const artifactId = `art_${randomUUID().replaceAll("-", "").slice(0, 16)}`;

    if (kind === "video") {
      return this.#saveVideo({
        artifactId,
        declaredMime,
        bytes,
        routeId,
        sourceKeys,
        cleanOrigin,
        originType,
        metadata,
        now,
        expiresAt: expiryInput,
        audience: cleanAudience,
      });
    }
    if (!this.resources || typeof this.resources.register !== "function") {
      return { ok: false, reason: "resource_store_unavailable" };
    }
    const registered = await this.resources.register({
      bytes,
      kind,
      mime: declaredMime ?? undefined,
      owner,
      visibility,
      routeId,
      sourceKeys,
      ttlMs,
      expiresAt: expiryInput,
      metadata: {
        ...metadata,
        originType,
        origin: cleanOrigin,
      },
    });
    if (!registered.ok) {
      return {
        ok: false,
        reason: registered.reason ?? "resource_rejected",
        resourceReason: registered.reason ?? null,
      };
    }
    const resource = registered.resource;
    const row = {
      artifact_id: artifactId,
      resource_id: resource.id,
      kind,
      mime: resource.mime,
      size: resource.size,
      sha256: resource.sha256,
      file_rel: null,
      route_id: resource.routeId ?? routeId,
      audience_json: cleanAudience ? JSON.stringify(cleanAudience) : null,
      origin_type: originType,
      origin_json: JSON.stringify(cleanOrigin),
      status: "active",
      expires_at: parseExpiry(resource.expiresAt, expiryInput),
      created_at: now,
      updated_at: now,
    };
    try {
      this.storage.transaction((db = this.#db()) => {
        db.prepare(
          `INSERT INTO media_artifacts
            (artifact_id, resource_id, kind, mime, size, sha256, file_rel, route_id,
             audience_json, origin_type, origin_json, status, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        ).run(
          row.artifact_id,
          row.resource_id,
          row.kind,
          row.mime,
          row.size,
          row.sha256,
          row.file_rel,
          row.route_id,
          row.audience_json,
          row.origin_type,
          row.origin_json,
          row.expires_at,
          row.created_at,
          row.updated_at,
        );
      });
    } catch {
      await this.resources.remove?.(resource.id)?.catch?.(() => {});
      return { ok: false, reason: "save_failed" };
    }
    return {
      ok: true,
      artifactId,
      resourceId: resource.id,
      kind,
      mime: resource.mime,
      size: resource.size,
      sha256: resource.sha256,
      expiresAt: toIso(row.expires_at),
      storedBytes: true,
      origin: cleanOrigin,
    };
  }

  async #saveVideo({
    artifactId,
    declaredMime,
    bytes,
    routeId,
    sourceKeys,
    cleanOrigin,
    originType,
    metadata,
    now,
    expiresAt,
    audience,
  }) {
    if (bytes.length > this.maxVideoBytes) return { ok: false, reason: "too_large" };
    const detected = sniffVideoMime(bytes);
    if (!detected) return { ok: false, reason: "unsupported_type" };
    if (declaredMime && String(declaredMime).toLowerCase() !== detected) {
      return { ok: false, reason: "mime_mismatch" };
    }
    const cleanKeys = (Array.isArray(sourceKeys) ? sourceKeys : [])
      .map((key) => String(key ?? "").trim())
      .filter(Boolean);
    if (cleanKeys.length === 0) return { ok: false, reason: "route_requires_source" };
    if (!routeId) return { ok: false, reason: "route_required" };
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await this.#initFiles();
    const extension = detected === "video/mp4" ? "mp4" : "webm";
    const fileName = `${artifactId}.${extension}`;
    const target = path.join(this.filesDir, fileName);
    const temporary = path.join(
      this.filesDir,
      `.tmp-${artifactId}-${randomUUID().slice(0, 8)}`,
    );
    try {
      await writeFile(temporary, bytes, { mode: 0o600 });
      await rename(temporary, target);
      await chmod(target, 0o600).catch(() => {});
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      return { ok: false, reason: "save_failed" };
    }
    const row = {
      artifact_id: artifactId,
      resource_id: null,
      kind: "video",
      mime: detected,
      size: bytes.length,
      sha256,
      file_rel: fileName,
      route_id: routeId,
      audience_json: audience ? JSON.stringify(audience) : null,
      origin_type: originType,
      origin_json: JSON.stringify({
        ...cleanOrigin,
        ...(metadata?.format ? { format: String(metadata.format).slice(0, 20) } : {}),
      }),
      status: "active",
      expires_at: expiresAt,
      created_at: now,
      updated_at: now,
    };
    try {
      this.storage.transaction((db = this.#db()) => {
        db.prepare(
          `INSERT INTO media_artifacts
            (artifact_id, resource_id, kind, mime, size, sha256, file_rel, route_id,
             audience_json, origin_type, origin_json, status, expires_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        ).run(
          row.artifact_id,
          row.resource_id,
          row.kind,
          row.mime,
          row.size,
          row.sha256,
          row.file_rel,
          row.route_id,
          row.audience_json,
          row.origin_type,
          row.origin_json,
          row.expires_at,
          row.created_at,
          row.updated_at,
        );
      });
    } catch {
      await rm(target, { force: true }).catch(() => {});
      return { ok: false, reason: "save_failed" };
    }
    return {
      ok: true,
      artifactId,
      resourceId: null,
      kind: "video",
      mime: detected,
      size: bytes.length,
      sha256,
      expiresAt: toIso(row.expires_at),
      storedBytes: true,
      origin: parseJson(row.origin_json),
    };
  }

  async getArtifact(id) {
    return this.#publicArtifact(this.#selectRow(id));
  }

  async verifyArtifact({ id, access = {}, now = null } = {}) {
    const row = this.#selectRow(id);
    if (!row) return { ok: false, reason: "invalid_artifact" };
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    if (row.status !== "active") {
      return { ok: false, reason: row.status === "expired" ? "expired" : "invalid_artifact" };
    }
    if (row.expires_at !== null && Number(row.expires_at) <= at) {
      return { ok: false, reason: "expired" };
    }
    const accessRoute = typeof access?.routeId === "string" ? access.routeId : null;
    if (row.route_id && accessRoute && row.route_id !== accessRoute) {
      return { ok: false, reason: "route_mismatch" };
    }
    if (row.audience_json && accessRoute) {
      const audience = parseJson(row.audience_json);
      if (
        Array.isArray(audience.routeIds) &&
        audience.routeIds.length > 0 &&
        !audience.routeIds.includes(accessRoute)
      ) {
        return { ok: false, reason: "route_mismatch" };
      }
    }
    if (row.kind !== "video" && this.resources?.verifyResource) {
      const checked = await this.resources.verifyResource({
        id: row.resource_id,
        access: { ...access, ...(accessRoute ? {} : row.route_id ? { routeId: row.route_id } : {}) },
      });
      if (!checked?.ok) {
        return { ok: false, reason: checked?.reason ?? "source_unavailable" };
      }
    }
    return { ok: true, artifact: this.#publicArtifact(row) };
  }

  async expireDue({ now = null } = {}) {
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    const rows = this.#db()
      .prepare(
        `SELECT * FROM media_artifacts
          WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(at);
    let expired = 0;
    for (const row of rows) {
      if (row.kind === "video" && row.file_rel) {
        await rm(path.join(this.filesDir, row.file_rel), { force: true }).catch(() => {});
      }
      this.storage.transaction((db = this.#db()) => {
        db.prepare(
          "UPDATE media_artifacts SET status = 'expired', updated_at = ? WHERE artifact_id = ? AND status = 'active'",
        ).run(at, row.artifact_id);
      });
      expired += 1;
    }
    return { ok: true, expired };
  }

  async readVideoBytes(id) {
    const row = this.#selectRow(id);
    if (!row || row.kind !== "video" || !row.file_rel || row.status !== "active") {
      return { ok: false, reason: "invalid_artifact" };
    }
    const { readFile } = await import("node:fs/promises");
    try {
      return { ok: true, bytes: await readFile(path.join(this.filesDir, row.file_rel)) };
    } catch {
      return { ok: false, reason: "file_missing" };
    }
  }
}

export function createMediaArtifactStore(options) {
  return new MediaArtifactStore(options);
}
