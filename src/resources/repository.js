import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { detectImageMime, downloadBytes } from "./download.js";
import { inspectWav } from "./audio.js";

const RESOURCE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/u;
const VISIBILITIES = new Set(["public", "route", "unknown"]);
const KINDS = new Set(["image", "audio"]);
const FORBIDDEN_METADATA_KEY =
  /^(bytes|buffer|dataurl|data_url|base64|localpath|local_path|path|filepath|file_path|apikey|api_key|apikeyrequired|secret|cookie|cookies|token|authorization)$/iu;

function nowMs(clock) {
  const value = typeof clock === "function" ? clock() : Date.now();
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
  return date.getTime();
}

function toIso(value) {
  return Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function parseIsoMs(value, fallback) {
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (Number.isFinite(value)) return value;
  return fallback;
}

function normalizeKeys(value) {
  if (!Array.isArray(value)) return [];
  const result = [];
  const seen = new Set();
  for (const item of value) {
    const key = String(item ?? "").trim();
    if (!key || seen.has(key)) continue;
    if (key.length > 4096) continue;
    seen.add(key);
    result.push(key);
    if (result.length >= 64) break;
  }
  return result;
}

function sanitizeMetadata(value, depth = 0) {
  if (depth > 5) return undefined;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return value.slice(0, 4000);
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Buffer.isBuffer(value)) return undefined;
  if (Array.isArray(value)) {
    const items = [];
    for (const item of value.slice(0, 64)) {
      const clean = sanitizeMetadata(item, depth + 1);
      if (clean !== undefined) items.push(clean);
    }
    return items;
  }
  if (typeof value === "object") {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_METADATA_KEY.test(key)) continue;
      const clean = sanitizeMetadata(item, depth + 1);
      if (clean !== undefined) result[key] = clean;
    }
    return result;
  }
  return undefined;
}

function parseMetadata(text) {
  try {
    const parsed = JSON.parse(String(text ?? "{}"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 资源唯一权威：SQLite 行描述元数据/可见性/来源版本/受控文件引用；
 * 文件只允许落在状态根下的 resources/files 或只读遗留 stickers/files。
 */
export class ResourceRepository {
  constructor({
    storage,
    root,
    sourceRecords = null,
    verifySources = null,
    fetchImpl = globalThis.fetch,
    lookupImpl = null,
    now = Date.now,
    maxBytes = 8 * 1024 * 1024,
    defaultTtlMs = 10 * 60 * 1000,
    logger = null,
  } = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function") {
      throw new TypeError("storage 必须提供 withWriteBarrier");
    }
    if (typeof root !== "string" || !root.trim()) throw new TypeError("root 必须是非空路径");
    if (sourceRecords !== null && typeof sourceRecords !== "function") {
      throw new TypeError("sourceRecords 必须是函数或 null");
    }
    if (verifySources !== null && typeof verifySources !== "function") {
      throw new TypeError("verifySources 必须是函数或 null");
    }
    this.storage = storage;
    this.root = path.resolve(root);
    this.sourceRecords = sourceRecords;
    this.verifySources = verifySources;
    this.fetchImpl = fetchImpl;
    this.lookupImpl = lookupImpl;
    this.now = now;
    this.maxBytes = maxBytes;
    this.defaultTtlMs = defaultTtlMs;
    this.logger = logger;
    this.resourcesDir = path.join(this.root, "data", "resources");
    this.filesDir = path.join(this.resourcesDir, "files");
    this.initialized = false;
    this.initPromise = null;
  }

  async init() {
    if (this.initialized) return this;
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await mkdir(this.filesDir, { recursive: true, mode: 0o700 });
      await chmod(this.filesDir, 0o700).catch(() => {});
      this.initialized = true;
      return this;
    })();
    try {
      return await this.initPromise;
    } catch (error) {
      this.initPromise = null;
      throw error;
    }
  }

  #database() {
    const db = this.storage.main;
    if (!db) throw new Error("SqliteStorage.init() 尚未完成");
    return db;
  }

  #sourceSnapshot(keys) {
    const unique = normalizeKeys(keys);
    if (!unique.length) return Promise.resolve({ ok: true, records: new Map() });
    if (typeof this.sourceRecords === "function") {
      return Promise.resolve()
        .then(() => this.sourceRecords(unique))
        .then((raw) => {
          if (!raw || raw.ok === false) return { ok: false, reason: "source_unavailable" };
          const list = Array.isArray(raw.sources)
            ? raw.sources
            : Array.isArray(raw.value?.sources)
              ? raw.value.sources
              : null;
          if (!list) return { ok: false, reason: "source_unavailable" };
          const records = new Map();
          for (const record of list) {
            const key = typeof record?.key === "string" ? record.key : "";
            if (!key) continue;
            records.set(key, {
              status: record.status,
              version: Number(record.version ?? 0),
            });
          }
          return { ok: true, records };
        })
        .catch(() => ({ ok: false, reason: "source_unavailable" }));
    }
    if (typeof this.verifySources === "function") {
      return Promise.resolve()
        .then(() => this.verifySources(unique))
        .then((raw) => {
          if (!raw || raw.ok !== true) return { ok: false, reason: "source_unavailable" };
          const active = raw.activeKeys instanceof Set ? raw.activeKeys : null;
          if (!active) return { ok: false, reason: "source_unavailable" };
          const records = new Map();
          for (const key of unique) {
            if (active.has(key)) records.set(key, { status: "active", version: 1 });
          }
          return { ok: true, records };
        })
        .catch(() => ({ ok: false, reason: "source_unavailable" }));
    }
    return Promise.resolve({ ok: false, reason: "source_unavailable" });
  }

  async #sourcesCurrent(keys, versions) {
    if (!keys.length) return true;
    const snapshot = await this.#sourceSnapshot(keys);
    if (!snapshot.ok) return false;
    for (const key of keys) {
      const stored = Number(versions?.[key] ?? 0);
      const record = snapshot.records.get(key);
      if (!record || stored <= 0) return false;
      if (record.status !== "active") return false;
      if (Number(record.version) !== stored) return false;
    }
    return true;
  }

  #visibility(visibility, routeId) {
    if (!VISIBILITIES.has(visibility)) return null;
    if (visibility === "route") {
      if (typeof routeId !== "string" || !routeId.trim()) return "route_requires_route";
      return { visibility, routeId: routeId.trim() };
    }
    return { visibility, routeId: null };
  }

  #fileRelFor(fileName) {
    return ["data", "resources", "files", fileName].join("/");
  }

  #resolveControlledFile(rel) {
    if (typeof rel !== "string" || rel.includes("\0") || path.isAbsolute(rel)) return null;
    const normalized = rel.split("/").join(path.sep);
    if (normalized.split(path.sep).includes("..")) return null;
    const full = path.resolve(this.root, normalized);
    const managedPrefix = `${this.filesDir}${path.sep}`;
    return full.startsWith(managedPrefix) ? full : null;
  }

  async #writeManagedFile(id, bytes, ext) {
    await this.init();
    const fileName = `${id}.${ext}`;
    const finalPath = path.join(this.filesDir, fileName);
    const tempPath = path.join(this.filesDir, `.tmp-${randomUUID()}`);
    try {
      await writeFile(tempPath, bytes, { mode: 0o600, flag: "wx" });
      await rename(tempPath, finalPath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {});
      throw error;
    }
    return { fileName, rel: this.#fileRelFor(fileName) };
  }

  async #readControlledBytes(row) {
    const fullPath = this.#resolveControlledFile(row.file_rel);
    if (!fullPath) return { ok: false, reason: "invalid_file" };
    try {
      const stats = await lstat(fullPath);
      if (!stats.isFile() || stats.isSymbolicLink()) {
        return { ok: false, reason: "invalid_file" };
      }
      if (stats.size > this.maxBytes) return { ok: false, reason: "too_large" };
      return { ok: true, bytes: await readFile(fullPath), path: fullPath };
    } catch {
      return { ok: false, reason: "missing_file" };
    }
  }

  async #removeFile(row) {
    const fullPath = this.#resolveControlledFile(row.file_rel);
    if (!fullPath) return false;
    await rm(fullPath, { force: true }).catch(() => {});
    return true;
  }

  #sourceVersionsFor(ids) {
    if (!ids.length) return new Map();
    const db = this.#database();
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT resource_id, source_key, source_version
           FROM resource_sources
          WHERE resource_id IN (${placeholders})`,
      )
      .all(...ids);
    const map = new Map();
    for (const row of rows) {
      if (!map.has(row.resource_id)) map.set(row.resource_id, {});
      map.get(row.resource_id)[row.source_key] = Number(row.source_version);
    }
    return map;
  }

  #visibleTo(row, access) {
    if (row.visibility === "public") return true;
    if (row.visibility !== "route") return false;
    return Boolean(access?.routeId) && row.route_id === access.routeId;
  }

  #baseActive(row, at) {
    if (!row || row.status !== "active") return false;
    if (row.expires_at !== null && Number(row.expires_at) <= at) return false;
    return true;
  }

  #authorize(row, access, at, versions) {
    if (!this.#baseActive(row, at)) {
      if (row && row.status === "expired") {
        return { ok: false, reason: "resource_expired" };
      }
      if (row && row.status === "active") {
        return { ok: false, reason: "resource_expired" };
      }
      return {
        ok: false,
        reason: row ? "resource_revoked" : "resource_not_visible",
      };
    }
    if (!this.#visibleTo(row, access)) return { ok: false, reason: "resource_not_visible" };
    return { ok: true, versions };
  }

  #publicResource(row, sourceKeys) {
    const metadata = parseMetadata(row.metadata_json);
    return Object.freeze({
      id: row.id,
      kind: row.kind,
      owner: row.owner,
      visibility: row.visibility,
      routeId: row.route_id ?? null,
      mime: row.mime,
      size: row.size,
      sha256: row.sha256 ?? null,
      status: row.status,
      createdAt: toIso(row.created_at),
      expiresAt: row.expires_at === null ? null : toIso(row.expires_at),
      updatedAt: toIso(row.updated_at),
      sourceKeys: [...sourceKeys],
      metadata,
    });
  }

  #internalResource(row, versions) {
    const sourceKeys = Object.keys(versions ?? {});
    return {
      ...this.#publicResource(row, sourceKeys),
      fileName: path.basename(row.file_rel),
      fileRel: row.file_rel,
    };
  }

  async #selectRow(id) {
    if (typeof id !== "string" || !RESOURCE_ID_PATTERN.test(id)) return null;
    return this.#database().prepare("SELECT * FROM resources WHERE id = ?").get(id) ?? null;
  }

  async getInternal(id) {
    await this.init();
    const row = await this.#selectRow(id);
    if (!row) return null;
    return this.#internalResource(row, this.#sourceVersionsFor([row.id]).get(row.id) ?? {});
  }

  async getMetadata({ id, access = null } = {}) {
    await this.init();
    const row = await this.#selectRow(id);
    if (!row) return { ok: false, reason: "invalid_resource" };
    const versions = this.#sourceVersionsFor([row.id]).get(row.id) ?? {};
    const authorized = this.#authorize(row, access, nowMs(this.now), versions);
    if (!authorized.ok) return authorized;
    if (!(await this.#sourcesCurrent(Object.keys(versions), versions))) {
      return { ok: false, reason: "source_stale" };
    }
    return { ok: true, resource: this.#publicResource(row, Object.keys(versions)) };
  }

  async verifyResource({ id, access = null } = {}) {
    const result = await this.getMetadata({ id, access });
    if (!result.ok) return result;
    const resource = result.resource;
    return {
      ok: true,
      item: {
        id: resource.id,
        kind: resource.kind,
        visibility: resource.visibility === "public" ? "public" : "route",
        routeId: resource.visibility === "route" ? resource.routeId : null,
      },
    };
  }

  async readBytes({ id, access = null } = {}) {
    return this.#readAuthorized(id, access);
  }

  async #readAuthorized(id, access) {
    await this.init();
    const row = await this.#selectRow(id);
    if (!row) return { ok: false, reason: "invalid_resource" };
    const versions = this.#sourceVersionsFor([row.id]).get(row.id) ?? {};
    const authorized = this.#authorize(row, access, nowMs(this.now), versions);
    if (!authorized.ok) return authorized;
    if (!(await this.#sourcesCurrent(Object.keys(versions), versions))) {
      return { ok: false, reason: "source_stale" };
    }
    return this.#readControlledBytes(row);
  }

  async hydrate({ id, access = null } = {}) {
    const bytesResult = await this.#readAuthorized(id, access);
    if (!bytesResult.ok) return bytesResult;
    const row = await this.#selectRow(id);
    if (!row) return { ok: false, reason: "invalid_resource" };
    return {
      ok: true,
      dataUrl: `data:${row.mime};base64,${bytesResult.bytes.toString("base64")}`,
      mime: row.mime,
      size: bytesResult.bytes.length,
    };
  }

  async resolveFile(id) {
    await this.init();
    const row = await this.#selectRow(id);
    if (!row || !this.#baseActive(row, nowMs(this.now))) return null;
    const fullPath = this.#resolveControlledFile(row.file_rel);
    if (!fullPath) return null;
    const versions = this.#sourceVersionsFor([row.id]).get(row.id) ?? {};
    return {
      entry: this.#internalResource(row, versions),
      filePath: fullPath,
      contentType: row.mime,
    };
  }

  async listInternal({ access = null, visibility = null } = {}) {
    await this.init();
    const at = nowMs(this.now);
    const clauses = ["status = 'active'", "(expires_at IS NULL OR expires_at > ?)"];
    const params = [at];
    if (visibility !== null) {
      if (!VISIBILITIES.has(visibility)) return [];
      clauses.push("visibility = ?");
      params.push(visibility);
    }
    const rows = this.#database()
      .prepare(`SELECT * FROM resources WHERE ${clauses.join(" AND ")} ORDER BY created_at ASC`)
      .all(...params);
    if (!rows.length) return [];
    const versionsById = this.#sourceVersionsFor(rows.map((row) => row.id));
    const keys = new Set();
    for (const versions of versionsById.values()) {
      for (const key of Object.keys(versions)) keys.add(key);
    }
    const snapshot = await this.#sourceSnapshot([...keys]);
    const records = snapshot.ok ? snapshot.records : new Map();
    const result = [];
    for (const row of rows) {
      if (access !== null && !this.#visibleTo(row, access)) continue;
      const versions = versionsById.get(row.id) ?? {};
      let sourcesOk = true;
      for (const [key, version] of Object.entries(versions)) {
        const record = records.get(key);
        if (!record || Number(version) <= 0 || record.status !== "active" || Number(record.version) !== Number(version)) {
          sourcesOk = false;
          break;
        }
      }
      if (!sourcesOk) continue;
      result.push(this.#internalResource(row, versions));
    }
    return result;
  }

  async listVisible({ access = null } = {}) {
    const rows = await this.listInternal({ access });
    return rows.map(({ fileName, fileRel, ...resource }) => resource);
  }

  async findBySourceKey(sourceKey) {
    await this.init();
    const key = String(sourceKey ?? "").trim();
    if (!key) return null;
    const row = this.#database()
      .prepare(
        `SELECT r.* FROM resources r
           JOIN resource_sources s ON s.resource_id = r.id
          WHERE s.source_key = ? AND r.status = 'active'
          ORDER BY r.created_at ASC LIMIT 1`,
      )
      .get(key);
    if (!row) return null;
    if (!this.#baseActive(row, nowMs(this.now))) return null;
    return this.#internalResource(row, this.#sourceVersionsFor([row.id]).get(row.id) ?? {});
  }

  async findBySha256(sha256) {
    await this.init();
    const value = String(sha256 ?? "").trim();
    if (!value) return null;
    const row = this.#database()
      .prepare("SELECT * FROM resources WHERE sha256 = ? AND status = 'active' LIMIT 1")
      .get(value);
    if (!row || !this.#baseActive(row, nowMs(this.now))) return null;
    return this.#internalResource(row, this.#sourceVersionsFor([row.id]).get(row.id) ?? {});
  }

  #insert(record) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.#database();
        const info = db
          .prepare(
            `INSERT OR IGNORE INTO resources
              (id, kind, owner, visibility, route_id, mime, size, sha256, file_rel,
               status, created_at, expires_at, updated_at, metadata_json)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
          )
          .run(
            record.id,
            record.kind,
            record.owner,
            record.visibility,
            record.routeId,
            record.mime,
            record.size,
            record.sha256,
            record.fileRel,
            record.createdAt,
            record.expiresAt,
            record.updatedAt,
            JSON.stringify(record.metadata ?? {}),
          );
        if (Number(info.changes) === 0) return { ok: true, inserted: false };
        const insertSource = db.prepare(
          `INSERT INTO resource_sources (resource_id, source_key, source_version)
           VALUES (?, ?, ?)`,
        );
        for (const [key, version] of Object.entries(record.sourceVersions ?? {})) {
          insertSource.run(record.id, key, version);
        }
        return { ok: true, inserted: true };
      }),
    );
  }

  async register(input = {}) {
    await this.init();
    const bytes = input.bytes;
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      return { ok: false, reason: "empty_file" };
    }
    if (bytes.length > this.maxBytes) return { ok: false, reason: "too_large" };
    const kind = input.kind ?? "image";
    if (!KINDS.has(kind)) return { ok: false, reason: "unsupported_kind" };
    const detected = kind === "audio" ? inspectWav(bytes) : detectImageMime(bytes);
    if (!detected) return { ok: false, reason: "unsupported_type" };
    if (input.mime && input.mime !== detected.mime) {
      return { ok: false, reason: "mime_mismatch" };
    }
    const id = input.id ?? `res_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    if (typeof id !== "string" || !RESOURCE_ID_PATTERN.test(id)) {
      return { ok: false, reason: "invalid_id" };
    }
    if (await this.#selectRow(id)) return { ok: false, reason: "duplicate_id" };
    const scope = this.#visibility(input.visibility ?? "unknown", input.routeId);
    if (!scope || typeof scope === "string") {
      return { ok: false, reason: scope ?? "invalid_visibility" };
    }
    const sourceKeys = normalizeKeys(input.sourceKeys);
    if (scope.visibility === "route" && sourceKeys.length === 0) {
      return { ok: false, reason: "route_requires_source" };
    }
    const snapshot = await this.#sourceSnapshot(sourceKeys);
    if (!snapshot.ok) return { ok: false, reason: snapshot.reason };
    const sourceVersions = {};
    for (const key of sourceKeys) {
      const record = snapshot.records.get(key);
      if (!record || record.status !== "active" || Number(record.version) <= 0) {
        return { ok: false, reason: "source_stale" };
      }
      sourceVersions[key] = Number(record.version);
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const existingSha = await this.findBySha256(sha256);
    if (existingSha) return { ok: false, reason: "duplicate", sha256 };
    const now = nowMs(this.now);
    const ttlMs = input.ttlMs === undefined ? this.defaultTtlMs : input.ttlMs;
    const expiresAt =
      input.expiresAt !== undefined
        ? parseIsoMs(input.expiresAt, null)
        : ttlMs === null
          ? null
          : now + Math.max(0, Number(ttlMs));
    if (input.expiresAt !== undefined && expiresAt === null) {
      return { ok: false, reason: "invalid_expiry" };
    }
    let written;
    try {
      written = await this.#writeManagedFile(id, bytes, detected.extension ?? detected.ext);
    } catch {
      return { ok: false, reason: "save_failed" };
    }
    const record = {
      id,
      kind,
      owner: String(input.owner ?? "host").slice(0, 80) || "host",
      visibility: scope.visibility,
      routeId: scope.routeId,
      mime: detected.mime,
      size: bytes.length,
      sha256,
      fileRel: written.rel,
      createdAt: now,
      expiresAt,
      updatedAt: now,
      metadata: sanitizeMetadata({
        ...(input.metadata ?? {}),
        size: bytes.length,
        mime: detected.mime,
        ...(kind === "audio"
          ? {
              durationMs: detected.durationMs,
              sampleRate: detected.sampleRate,
              channels: detected.channels,
              bitsPerSample: detected.bitsPerSample,
            }
          : {}),
      }),
      sourceVersions,
    };
    let inserted;
    try {
      inserted = await this.#insert(record);
    } catch {
      await this.#removeFile({ file_rel: record.fileRel });
      return { ok: false, reason: "save_failed" };
    }
    if (!inserted.inserted) {
      await this.#removeFile({ file_rel: record.fileRel });
      return { ok: false, reason: "duplicate_id" };
    }
    return {
      ok: true,
      id,
      resource: this.#publicResource(
        {
          ...record,
          route_id: record.routeId,
          file_rel: record.fileRel,
          sha256,
          metadata_json: JSON.stringify(record.metadata),
        },
        Object.keys(sourceVersions),
      ),
    };
  }

  async registerDownload(input = {}) {
    const url = String(input.url ?? "");
    const downloaded = await downloadBytes(url, {
      fetchImpl: this.fetchImpl,
      lookupImpl: this.lookupImpl ?? undefined,
      maxBytes: Math.min(Number(input.maxBytes ?? this.maxBytes), this.maxBytes),
      timeoutMs: input.timeoutMs,
      signal: input.signal ?? null,
      accept:
        input.accept ?? (input.kind === "audio" ? "audio/*" : "image/*"),
    });
    if (!downloaded.ok) return downloaded;
    return this.register({
      ...input,
      bytes: downloaded.bytes,
      metadata: { ...(input.metadata ?? {}), sourceUrl: downloaded.url },
    });
  }

  async updateMetadata({ id, metadata = {} } = {}) {
    await this.init();
    const row = await this.#selectRow(id);
    if (!row) return { ok: false, reason: "invalid_resource" };
    const next = sanitizeMetadata({ ...parseMetadata(row.metadata_json), ...metadata });
    const updated = await this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.#database();
        db.prepare("UPDATE resources SET metadata_json = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(next ?? {}),
          nowMs(this.now),
          id,
        );
        return db.prepare("SELECT * FROM resources WHERE id = ?").get(id);
      }),
    );
    return { ok: true, resource: this.#publicResource(updated, Object.keys(this.#sourceVersionsFor([id]).get(id) ?? {})) };
  }

  async recordUsage({ id, at = null } = {}) {
    await this.init();
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.#database();
        const row = db.prepare("SELECT * FROM resources WHERE id = ? AND status = 'active'").get(id);
        if (!row) return { ok: false, reason: "invalid_resource" };
        const metadata = parseMetadata(row.metadata_json);
        const usedAt = toIso(parseIsoMs(at, nowMs(this.now)));
        metadata.useCount = Number(metadata.useCount ?? 0) + 1;
        metadata.lastUsedAt = usedAt;
        db.prepare("UPDATE resources SET metadata_json = ?, updated_at = ? WHERE id = ?").run(
          JSON.stringify(metadata),
          nowMs(this.now),
          id,
        );
        return { ok: true, id, useCount: metadata.useCount, lastUsedAt: usedAt };
      }),
    );
  }

  async remove(id) {
    await this.init();
    const row = await this.#selectRow(id);
    if (!row) return false;
    await this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        this.#database().prepare("DELETE FROM resources WHERE id = ?").run(id);
      }),
    );
    await this.#removeFile(row);
    return true;
  }

  async deleteBySourceKeys(sourceKeys = []) {
    const keys = normalizeKeys(sourceKeys);
    if (!keys.length) return { ok: true, removed: 0 };
    await this.init();
    const placeholders = keys.map(() => "?").join(",");
    const rows = this.#database()
      .prepare(
        `SELECT DISTINCT resource_id FROM resource_sources
          WHERE source_key IN (${placeholders})`,
      )
      .all(...keys);
    let removed = 0;
    for (const row of rows) {
      if (await this.remove(row.resource_id)) removed += 1;
    }
    return { ok: true, removed };
  }

  async cleanupExpired({ now = null } = {}) {
    await this.init();
    const at = Number.isFinite(now) ? now : nowMs(this.now);
    const rows = this.#database()
      .prepare(
        `SELECT * FROM resources
          WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(at);
    let cleaned = 0;
    for (const row of rows) {
      await this.#removeFile(row);
      await this.storage.withWriteBarrier(() =>
        this.storage.transaction(() => {
          this.#database()
            .prepare("UPDATE resources SET status = 'expired', updated_at = ? WHERE id = ? AND status = 'active'")
            .run(at, row.id);
        }),
      );
      cleaned += 1;
    }
    return { ok: true, cleaned };
  }

  async cleanupTemporaryFiles() {
    await this.init();
    let removed = 0;
    let entries;
    try {
      entries = await readdir(this.filesDir, { withFileTypes: true });
    } catch {
      return { ok: true, removed: 0 };
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.startsWith(".tmp-")) continue;
      await rm(path.join(this.filesDir, entry.name), { force: true }).catch(() => {});
      removed += 1;
    }
    return { ok: true, removed };
  }

  async cleanup() {
    const temporary = await this.cleanupTemporaryFiles();
    const expired = await this.cleanupExpired();
    return { ok: true, temporary, expired };
  }

  async count({ visibility = null } = {}) {
    await this.init();
    const at = nowMs(this.now);
    const clauses = ["status = 'active'", "(expires_at IS NULL OR expires_at > ?)"];
    const params = [at];
    if (visibility !== null) {
      clauses.push("visibility = ?");
      params.push(visibility);
    }
    const row = this.#database()
      .prepare(`SELECT COUNT(*) AS count FROM resources WHERE ${clauses.join(" AND ")}`)
      .get(...params);
    return Number(row?.count ?? 0);
  }

  countSync() {
    const db = this.storage.main;
    if (!db) return 0;
    try {
      const row = db.prepare("SELECT COUNT(*) AS count FROM resources WHERE status = 'active'").get();
      return Number(row?.count ?? 0);
    } catch {
      return 0;
    }
  }
}
