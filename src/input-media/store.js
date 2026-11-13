/**
 * 输入媒体派生的最小持久状态。
 *
 * 只保存有界文本、来源键与任务状态；不保存二进制、URL 凭据、本地路径或
 * 消息正文。所有多行变化（纠正 revision、来源失效）都在一个事务里完成。
 */
const STATUSES = new Set([
  "unconfirmed",
  "confirmed",
  "invalidated",
  "stale",
  "failed",
]);
const JOB_STATES = new Set(["pending", "accepted", "cancelled", "late", "failed"]);

function parseJson(value, fallback) {
  if (typeof value !== "string" || !value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed ?? fallback;
  } catch {
    return fallback;
  }
}

function toDerivation(row) {
  if (!row) return null;
  return {
    id: row.id,
    baseId: row.base_id,
    revision: Number(row.revision),
    mediaKind: row.media_kind,
    derivativeKind: row.derivative_kind,
    routeId: row.route_id,
    actorId: row.actor_id,
    actorPlatformId: row.actor_platform_id,
    platformMessageId: row.platform_message_id,
    resourceId: row.resource_id,
    status: row.status,
    text: row.text,
    provenance: row.provenance,
    provider: row.provider,
    model: row.model,
    sourceKeys: parseJson(row.source_keys_json, []),
    confirmationEventId: row.confirmation_event_id,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at,
    invalidatedBy: row.invalidated_by,
    invalidatedAt: row.invalidated_at,
    staleReason: row.stale_reason,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function toJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    derivationId: row.derivation_id,
    baseId: row.base_id,
    revision: Number(row.revision),
    state: row.state,
    requestId: row.request_id,
    routeId: row.route_id,
    actorId: row.actor_id,
    actorPlatformId: row.actor_platform_id,
    platformMessageId: row.platform_message_id,
    provider: row.provider,
    model: row.model,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class InputMediaStore {
  #storage;
  #now;

  constructor(storage, { now = Date.now } = {}) {
    if (!storage || !storage.main || typeof storage.transaction !== "function") {
      throw new TypeError("InputMediaStore 需要已打开的 SqliteStorage");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.#storage = storage;
    this.#now = now;
  }

  get db() {
    return this.#storage.main;
  }

  #nowMs() {
    const value = Number(this.#now());
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("now() 必须返回非负安全整数 UTC 毫秒");
    }
    return value;
  }

  #write(operation) {
    // 派生/任务状态都必须同步可见（同一条 SQLite 连接上的同步事务），
    // 否则调用方会在事务提交前读取到 null。
    return this.#storage.transaction(() => operation(this.db));
  }

  createDerivation(input) {
    const {
      id,
      baseId = id,
      revision = 1,
      mediaKind,
      derivativeKind,
      routeId,
      actorId,
      actorPlatformId = null,
      platformMessageId = null,
      resourceId = null,
      status = "unconfirmed",
      text = null,
      provenance,
      provider = null,
      model = null,
      sourceKeys = [],
    } = input ?? {};
    if (!id || !baseId || !mediaKind || !derivativeKind || !routeId || !actorId) {
      throw new TypeError("派生记录缺少必要字段");
    }
    if (!STATUSES.has(status)) throw new TypeError("非法派生状态");
    if (!Array.isArray(sourceKeys)) throw new TypeError("sourceKeys 必须是数组");
    const now = this.#nowMs();
    this.#write((db) =>
      db
        .prepare(
          `INSERT INTO input_media_derivations
            (id, base_id, revision, media_kind, derivative_kind, route_id, actor_id,
             actor_platform_id, platform_message_id, resource_id, status, text,
             provenance, provider, model, source_keys_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          baseId,
          revision,
          mediaKind,
          derivativeKind,
          routeId,
          actorId,
          actorPlatformId,
          platformMessageId,
          resourceId,
          status,
          text,
          provenance,
          provider,
          model,
          JSON.stringify(sourceKeys),
          now,
          now,
        ),
    );
    return this.get(id);
  }

  get(id) {
    return toDerivation(
      this.db.prepare("SELECT * FROM input_media_derivations WHERE id = ?").get(id),
    );
  }

  latestForBase(baseId) {
    return toDerivation(
      this.db
        .prepare(
          `SELECT * FROM input_media_derivations
           WHERE base_id = ? ORDER BY revision DESC LIMIT 1`,
        )
        .get(baseId),
    );
  }

  listByMedia({ routeId, platformMessageId, actorPlatformId = null } = {}) {
    if (!routeId || !platformMessageId) return [];
    const rows = actorPlatformId
      ? this.db
          .prepare(
            `SELECT * FROM input_media_derivations
             WHERE route_id = ? AND platform_message_id = ? AND actor_platform_id = ?
             ORDER BY created_at ASC, revision ASC`,
          )
          .all(routeId, platformMessageId, actorPlatformId)
      : this.db
          .prepare(
            `SELECT * FROM input_media_derivations
             WHERE route_id = ? AND platform_message_id = ?
             ORDER BY created_at ASC, revision ASC`,
          )
          .all(routeId, platformMessageId);
    return rows;
  }

  listLatestByMedia({ routeId, platformMessageId } = {}) {
    return latestPerBase(this.listByMedia({ routeId, platformMessageId }));
  }

  listRecent({ routeId, actorId, since = 0, limit = 3 } = {}) {
    if (!routeId || !actorId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM input_media_derivations
         WHERE route_id = ? AND actor_id = ? AND created_at >= ?
           AND status IN ('unconfirmed', 'confirmed')
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(routeId, actorId, since, Math.max(1, Math.min(10, Number(limit) || 3)));
    return latestPerBase(rows).slice(0, limit);
  }

  setText({ id, text, status = "unconfirmed" } = {}) {
    if (!STATUSES.has(status)) throw new TypeError("非法派生状态");
    const now = this.#nowMs();
    const changes = this.#write((db) =>
      db
        .prepare(
          `UPDATE input_media_derivations
           SET text = ?, status = ?, updated_at = ?
           WHERE id = ? AND status IN ('unconfirmed', 'failed')`,
        )
        .run(text, status, now, id).changes,
    );
    return changes === 1;
  }

  confirm({ id, eventId, actorId, sourceKeys = [], at = null } = {}) {
    const now = at ?? this.#nowMs();
    const changes = this.#write((db) =>
      db
        .prepare(
          `UPDATE input_media_derivations
           SET status = 'confirmed', confirmation_event_id = ?, confirmed_by = ?,
               confirmed_at = ?, source_keys_json = ?, updated_at = ?
           WHERE id = ? AND status IN ('unconfirmed', 'confirmed')`,
        )
        .run(eventId ?? null, actorId ?? null, now, JSON.stringify(sourceKeys), now, id)
        .changes,
    );
    return changes === 1;
  }

  /**
   * 纠正：旧 revision -> invalidated，新 revision 直接 confirmed。两步同事务。
   */
  replaceWithRevision({ oldId, next } = {}) {
    const old = this.get(oldId);
    if (!old) return null;
    const revision = old.revision + 1;
    const id = next?.id ?? `${old.baseId}:r${revision}`;
    const now = this.#nowMs();
    this.#write((db) => {
      db.prepare(
        `UPDATE input_media_derivations
         SET status = 'invalidated', invalidated_by = ?, invalidated_at = ?, updated_at = ?
         WHERE id = ?`,
      ).run(next?.actorId ?? null, now, now, old.id);
      db.prepare(
        `INSERT INTO input_media_derivations
          (id, base_id, revision, media_kind, derivative_kind, route_id, actor_id,
           actor_platform_id, platform_message_id, resource_id, status, text,
           provenance, provider, model, source_keys_json, confirmation_event_id,
           confirmed_by, confirmed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        old.baseId,
        revision,
        old.mediaKind,
        old.derivativeKind,
        old.routeId,
        old.actorId,
        old.actorPlatformId,
        old.platformMessageId,
        old.resourceId,
        next?.text ?? null,
        "typed_correction",
        old.provider,
        old.model,
        JSON.stringify(next?.sourceKeys ?? []),
        next?.eventId ?? null,
        next?.actorId ?? null,
        now,
        now,
        now,
      );
      db.prepare(
        `UPDATE input_media_jobs SET state = 'cancelled', updated_at = ?
         WHERE derivation_id = ? AND state = 'pending'`,
      ).run(now, old.id);
    });
    return this.get(id);
  }

  invalidate({ id, by = "typed_correction" } = {}) {
    const now = this.#nowMs();
    return (
      this.#write((db) =>
        db
          .prepare(
            `UPDATE input_media_derivations
             SET status = 'invalidated', invalidated_by = ?, invalidated_at = ?, updated_at = ?
             WHERE id = ? AND status IN ('unconfirmed', 'confirmed')`,
          )
          .run(by, now, now, id).changes,
      ) === 1
    );
  }

  markStale({ artifactIds = [], sourceKeys = [], routeIds = [], reason = "source_changed" } = {}) {
    const ids = Array.isArray(artifactIds) ? artifactIds.filter(Boolean) : [];
    const keys = Array.isArray(sourceKeys) ? sourceKeys.filter(Boolean) : [];
    const routes = Array.isArray(routeIds) ? routeIds.filter(Boolean) : [];
    if (!ids.length && !keys.length && !routes.length) return 0;
    const clauses = [];
    const params = [];
    if (ids.length) {
      clauses.push(`id IN (${ids.map(() => "?").join(", ")})`);
      params.push(...ids);
    }
    if (routes.length) {
      clauses.push(`route_id IN (${routes.map(() => "?").join(", ")})`);
      params.push(...routes);
    }
    const keyClauses = keys.map(() => "source_keys_json LIKE ?");
    if (keyClauses.length) {
      clauses.push(`(${keyClauses.join(" OR ")})`);
      for (const key of keys) params.push(`%${JSON.stringify(key)}%`);
    }
    const now = this.#nowMs();
    const rows = this.#write((db) => {
      const affected = db
        .prepare(
          `SELECT id FROM input_media_derivations
           WHERE status IN ('unconfirmed', 'confirmed') AND (${clauses.join(" OR ")})`,
        )
        .all(...params);
      if (affected.length) {
        db.prepare(
          `UPDATE input_media_derivations
           SET status = 'stale', stale_reason = ?, updated_at = ?
           WHERE status IN ('unconfirmed', 'confirmed') AND (${clauses.join(" OR ")})`,
        ).run(reason, now, ...params);
        const placeholders = affected.map(() => "?").join(", ");
        db.prepare(
          `UPDATE input_media_jobs SET state = 'cancelled', updated_at = ?
           WHERE state = 'pending' AND derivation_id IN (${placeholders})`,
        ).run(now, ...affected.map((row) => row.id));
      }
      return affected.length;
    });
    return rows;
  }

  createJob(input = {}) {
    const {
      id,
      derivationId,
      baseId,
      revision,
      requestId,
      routeId,
      actorId,
      actorPlatformId = null,
      platformMessageId = null,
      provider = null,
      model = null,
    } = input;
    if (!id || !derivationId || !baseId || !requestId || !routeId || !actorId) {
      throw new TypeError("任务缺少必要字段");
    }
    const now = this.#nowMs();
    this.#write((db) =>
      db
        .prepare(
          `INSERT INTO input_media_jobs
            (id, derivation_id, base_id, revision, state, request_id, route_id,
             actor_id, actor_platform_id, platform_message_id, provider, model,
             created_at, updated_at)
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          derivationId,
          baseId,
          revision ?? 1,
          requestId,
          routeId,
          actorId,
          actorPlatformId,
          platformMessageId,
          provider,
          model,
          now,
          now,
        ),
    );
    return this.getJob(id);
  }

  getJob(id) {
    return toJob(this.db.prepare("SELECT * FROM input_media_jobs WHERE id = ?").get(id));
  }

  listJobsForDerivation(derivationId) {
    return this.db
      .prepare(
        `SELECT * FROM input_media_jobs WHERE derivation_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(derivationId)
      .map(toJob);
  }

  latestJobForDerivation(derivationId) {
    const row = this.db
      .prepare(
        `SELECT * FROM input_media_jobs WHERE derivation_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(derivationId);
    return toJob(row);
  }

  setJobState({ id, state } = {}) {
    if (!JOB_STATES.has(state)) throw new TypeError("非法任务状态");
    const changes = this.#write((db) =>
      db
        .prepare("UPDATE input_media_jobs SET state = ?, updated_at = ? WHERE id = ?")
        .run(state, this.#nowMs(), id).changes,
    );
    return changes === 1;
  }

  /** 新文字纠正一到就取消同媒体同发送者的 pending 任务（不等 provider 槽）。 */
  cancelPendingJobs({ routeId, platformMessageId, actorPlatformId = null } = {}) {
    if (!routeId || !platformMessageId) return 0;
    const now = this.#nowMs();
    const sql = actorPlatformId
      ? `UPDATE input_media_jobs SET state = 'cancelled', updated_at = ?
         WHERE state = 'pending' AND route_id = ? AND platform_message_id = ?
           AND actor_platform_id = ?`
      : `UPDATE input_media_jobs SET state = 'cancelled', updated_at = ?
         WHERE state = 'pending' AND route_id = ? AND platform_message_id = ?`;
    const params = actorPlatformId
      ? [now, routeId, platformMessageId, actorPlatformId]
      : [now, routeId, platformMessageId];
    return this.#write((db) => db.prepare(sql).run(...params).changes);
  }

  jobIsCurrent({ derivationId, revision } = {}) {
    const row = this.db
      .prepare(
        `SELECT d.revision AS current_revision, d.status AS status
         FROM input_media_derivations d WHERE d.id = ?`,
      )
      .get(derivationId);
    if (!row) return false;
    return (
      Number(row.current_revision) === Number(revision) &&
      (row.status === "unconfirmed" || row.status === "failed")
    );
  }
}

function latestPerBase(rows) {
  const byBase = new Map();
  for (const row of rows) {
    const current = byBase.get(row.base_id);
    if (!current || Number(row.revision) > Number(current.revision)) {
      byBase.set(row.base_id, row);
    }
  }
  return [...byBase.values()].map(toDerivation);
}
