function timeValue(value) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareMemories(a, b) {
  return (
    b.importance - a.importance ||
    timeValue(b.lastAccessedAt) - timeValue(a.lastAccessedAt) ||
    timeValue(b.createdAt) - timeValue(a.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

function normalizeMemoryText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("zh-CN");
}

function clone(value) {
  return structuredClone(value);
}

function isoFromInteger(value, fallback = Date.now()) {
  const numeric = Number(value);
  const millis = Number.isFinite(numeric) && numeric > 0 ? numeric : fallback;
  return new Date(millis).toISOString();
}

function legacyMessageTime(message, fallback) {
  const raw = message?.at;
  if (raw instanceof Date && Number.isFinite(raw.getTime())) {
    return raw.getTime();
  }
  if (typeof raw === "string" || typeof raw === "number") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function memoryFromRow(row) {
  return {
    id: row.id,
    text: row.text,
    type: row.type,
    importance: row.importance,
    source: row.source,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at,
  };
}

// Store 的 SQLite 实现。所有写操作共用 SqliteStorage.withWriteBarrier，且只在事务内做同步查询；
// 这里绝不调用 LedgerRepository.get()（它自己会再取写屏障，嵌套会死锁）。
export class StoreRepository {
  constructor(storage) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("StoreRepository 需要一个已初始化的 SqliteStorage");
    }
    this.storage = storage;
  }

  get db() {
    const db = this.storage.main;
    if (!db) throw new Error("SQLite 主库尚未打开");
    return db;
  }

  async hasImportSource(sourceFile) {
    const row = this.db
      .prepare("SELECT 1 AS found FROM import_records WHERE source_file = ? LIMIT 1")
      .get(sourceFile);
    return Boolean(row);
  }

  async getMeta(key) {
    const row = this.db
      .prepare("SELECT value FROM store_meta WHERE key = ?")
      .get(key);
    return row ? row.value : null;
  }

  _setMeta(db, key, value) {
    db.prepare(
      "INSERT INTO store_meta (key, value, updated_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    ).run(key, value, Date.now());
  }

  _ensureConversationScope(db, key) {
    db.prepare(
      "INSERT OR IGNORE INTO store_conversation_scopes (key, created_at) VALUES (?, ?)",
    ).run(key, Date.now());
  }

  _ensureMemoryScope(db, key) {
    db.prepare(
      "INSERT OR IGNORE INTO store_memory_scopes (key, created_at) VALUES (?, ?)",
    ).run(key, Date.now());
  }

  _eventReference(db, eventId) {
    const locator = db
      .prepare(
        "SELECT year, route_id, occurred_at FROM event_locator WHERE event_id = ?",
      )
      .get(eventId);
    if (!locator) {
      throw new Error(`append 引用的入站事件不存在：${eventId}`);
    }
    const yearDb = this.storage.year(Number(locator.year));
    const event = yearDb
      .prepare("SELECT direction FROM events WHERE id = ?")
      .get(eventId);
    if (!event) {
      throw new Error(`append 引用的入站事件正文不存在：${eventId}`);
    }
    if (event.direction !== "in") {
      throw new Error(`append 只能引用入站事件：${eventId}`);
    }
    return {
      eventId,
      routeId: locator.route_id,
      at: Number(locator.occurred_at),
    };
  }

  _deliveryReference(db, unitId) {
    const row = db
      .prepare(
        "SELECT u.id, u.status, u.payload_json, u.updated_at, p.route_id " +
          "FROM delivery_units u JOIN delivery_plans p ON p.id = u.plan_id " +
          "WHERE u.id = ?",
      )
      .get(unitId);
    if (!row) {
      throw new Error(`append 引用的投递单元不存在：${unitId}`);
    }
    if (row.status !== "sent") {
      throw new Error(
        `append 只能引用已发送单元：${unitId}（当前状态 ${row.status}）`,
      );
    }
    let payload;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      throw new Error(`投递单元 payload 损坏：${unitId}`);
    }
    if (typeof payload?.text !== "string") {
      throw new Error(`投递单元缺少文本正文：${unitId}`);
    }
    return {
      unitId,
      routeId: row.route_id,
      at: Number(row.updated_at),
    };
  }

  /**
   * 只保存引用行，不保存 messages 正文。
   * messages 中每条已由 Store 规范化；user 必须带 sourceEventIds，assistant 必须带 unitId。
   */
  async append(conversationKey, messages, { maxHistory = 80 } = {}) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.db;
        const now = Date.now();
        let routeId = null;
        const rows = [];

        for (const message of messages) {
          if (message.role === "user") {
            for (const eventId of message.sourceEventIds) {
              const reference = this._eventReference(db, eventId);
              if (routeId === null) routeId = reference.routeId;
              if (reference.routeId !== routeId) {
                throw new Error("append 引用的事件不属于同一 route");
              }
              rows.push({
                role: "user",
                kind: "event",
                sourceEventId: eventId,
                unitId: null,
                routeId: reference.routeId,
                at: Number.isFinite(reference.at) ? reference.at : now,
              });
            }
          } else if (message.role === "assistant") {
            const reference = this._deliveryReference(db, message.unitId);
            if (routeId === null) routeId = reference.routeId;
            if (reference.routeId !== routeId) {
              throw new Error("append 引用的发送单元与事件不属于同一 route");
            }
            rows.push({
              role: "assistant",
              kind: "delivery",
              sourceEventId: null,
              unitId: message.unitId,
              routeId: reference.routeId,
              at: Number.isFinite(reference.at) ? reference.at : now,
            });
          }
        }

        this._ensureConversationScope(db, conversationKey);
        const existingEvent = db.prepare(
          "SELECT conversation_key FROM store_history WHERE source_event_id = ?",
        );
        const existingUnit = db.prepare(
          "SELECT conversation_key FROM store_history WHERE unit_id = ?",
        );
        const insert = db.prepare(
          "INSERT INTO store_history " +
            "(conversation_key, role, kind, source_event_id, unit_id, route_id, content, at, created_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)",
        );
        let inserted = 0;
        for (const row of rows) {
          if (row.kind === "event") {
            const existing = existingEvent.get(row.sourceEventId);
            if (existing) {
              if (existing.conversation_key !== conversationKey) {
                throw new Error(
                  `入站事件已属于其他会话历史：${row.sourceEventId}`,
                );
              }
              continue;
            }
          } else {
            const existing = existingUnit.get(row.unitId);
            if (existing) {
              if (existing.conversation_key !== conversationKey) {
                throw new Error(`发送单元已属于其他会话历史：${row.unitId}`);
              }
              continue;
            }
          }
          insert.run(
            conversationKey,
            row.role,
            row.kind,
            row.sourceEventId,
            row.unitId,
            row.routeId,
            row.at,
            now,
          );
          inserted += 1;
        }

        db.prepare(
          "DELETE FROM store_history WHERE conversation_key = ? AND id NOT IN (" +
            "SELECT id FROM store_history WHERE conversation_key = ? ORDER BY id DESC LIMIT ?)",
        ).run(conversationKey, conversationKey, maxHistory);
        return inserted;
      }),
    );
  }

  _resolveHistoryRow(row) {
    if (row.kind === "legacy_history") {
      return { role: row.role, content: row.content, at: isoFromInteger(row.at) };
    }
    if (row.kind === "event") {
      const locator = this.db
        .prepare("SELECT year FROM event_locator WHERE event_id = ?")
        .get(row.source_event_id);
      if (!locator) {
        throw new Error(`历史引用的入站事件已不存在：${row.source_event_id}`);
      }
      const event = this.storage
        .year(Number(locator.year))
        .prepare("SELECT segments_json FROM events WHERE id = ?")
        .get(row.source_event_id);
      if (!event) {
        throw new Error(`历史引用的入站事件正文已不存在：${row.source_event_id}`);
      }
      let envelope;
      try {
        envelope = JSON.parse(event.segments_json);
      } catch {
        throw new Error(`历史引用的入站事件正文损坏：${row.source_event_id}`);
      }
      return {
        role: "user",
        content: typeof envelope?.text === "string" ? envelope.text : "",
        at: isoFromInteger(row.at),
      };
    }
    const unit = this.db
      .prepare("SELECT status, payload_json FROM delivery_units WHERE id = ?")
      .get(row.unit_id);
    if (!unit || unit.status !== "sent") {
      throw new Error(`历史引用的发送单元不可用：${row.unit_id}`);
    }
    let payload;
    try {
      payload = JSON.parse(unit.payload_json);
    } catch {
      throw new Error(`历史引用的发送单元正文损坏：${row.unit_id}`);
    }
    if (typeof payload?.text !== "string") {
      throw new Error(`历史引用的发送单元缺少文本正文：${row.unit_id}`);
    }
    return { role: "assistant", content: payload.text, at: isoFromInteger(row.at) };
  }

  /** 只取读取判定需要的列，不加载正文。 */
  async historyMeta(conversationKey, { limit = 80 } = {}) {
    return this.db
      .prepare(
        "SELECT id, role, kind, source_event_id, unit_id, route_id, at " +
          "FROM store_history WHERE conversation_key = ? ORDER BY id DESC LIMIT ?",
      )
      .all(conversationKey, limit)
      .reverse();
  }

  async _resolveHistoryMetaRows(rows) {
    if (!rows.length) return [];
    const legacyIds = rows
      .filter((row) => row.kind === "legacy_history")
      .map((row) => row.id);
    let contents = new Map();
    if (legacyIds.length) {
      const placeholders = legacyIds.map(() => "?").join(",");
      const legacy = this.db
        .prepare(
          `SELECT id, content FROM store_history WHERE id IN (${placeholders})`,
        )
        .all(...legacyIds);
      contents = new Map(legacy.map((row) => [row.id, row.content]));
    }
    const resolved = [];
    for (const row of rows) {
      const item = this._resolveHistoryRow(
        row.kind === "legacy_history"
          ? { ...row, content: contents.get(row.id) ?? "" }
          : row,
      );
      // 快照/交付校验需要的来源定位信息，作为非枚举属性携带，不污染历史正文
      // 的 deepEqual 或模型输入。
      const hidden = {
        __routeId: row.route_id ?? null,
        __sourceEventIds: row.kind === "event" && row.source_event_id
          ? [row.source_event_id]
          : [],
        __unitId: row.kind === "delivery" ? row.unit_id ?? null : null,
      };
      for (const [key, value] of Object.entries(hidden)) {
        Object.defineProperty(item, key, {
          value,
          enumerable: false,
          configurable: true,
          writable: false,
        });
      }
      resolved.push(item);
    }
    return resolved;
  }

  /**
   * 读取历史。传入 access+gate 时先按来源元数据过滤（正文尚未解析），
   * 只解析通过授权的行；未传时保持阶段 1 行为。
   */
  async history(conversationKey, { limit = 80, access = null, gate = null } = {}) {
    if (access && gate) {
      const meta = await this.historyMeta(conversationKey, { limit });
      const allowed = await gate.filterHistoryRows(access, meta);
      return this._resolveHistoryMetaRows(allowed);
    }
    const rows = this.db
      .prepare(
        "SELECT id, role, kind, source_event_id, unit_id, content, at " +
          "FROM store_history WHERE conversation_key = ? ORDER BY id DESC LIMIT ?",
      )
      .all(conversationKey, limit)
      .reverse();
    return rows.map((row) => this._resolveHistoryRow(row));
  }

  async resetHistory(conversationKey) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.db;
        this._ensureConversationScope(db, conversationKey);
        const result = db
          .prepare("DELETE FROM store_history WHERE conversation_key = ?")
          .run(conversationKey);
        return Number(result.changes ?? 0);
      }),
    );
  }

  _memoryRows(keys) {
    const list = [...new Set(keys.filter((key) => typeof key === "string" && key))];
    if (!list.length) return [];
    const placeholders = list.map(() => "?").join(",");
    return this.db
      .prepare(
        "SELECT key, id, text, type, importance, source, created_at, updated_at, " +
          "last_accessed_at, status, version, audience_json " +
          `FROM store_memories WHERE key IN (${placeholders})`,
      )
      .all(...list);
  }

  async memories(
    conversationKeys,
    {
      limit = null,
      touch = false,
      touchIntervalMs = 6 * 60 * 60 * 1000,
      access = null,
      gate = null,
      scopeKeys = [],
    } = {},
  ) {
    const keys = Array.isArray(conversationKeys)
      ? conversationKeys
      : [conversationKeys];
    const db = this.db;
    let raw = this._memoryRows(keys);
    if (access && gate) {
      raw = await gate.filterMemoryRows(access, raw, { scopeKeys: keys });
    }
    let sorted = raw.map(memoryFromRow).sort(compareMemories);
    if (limit !== null) sorted = sorted.slice(0, limit);
    if (!touch || !sorted.length) return clone(sorted);

    const now = Date.now();
    const stale = sorted.filter(
      (memory) => now - timeValue(memory.lastAccessedAt) >= touchIntervalMs,
    );
    if (!stale.length) return clone(sorted);

    const keyById = new Map(raw.map((row) => [row.id, row.key]));
    const updated = await this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const writeDb = this.db;
        const timestamp = new Date(now).toISOString();
        const statement = writeDb.prepare(
          "UPDATE store_memories SET last_accessed_at = ? WHERE key = ? AND id = ?",
        );
        for (const memory of stale) {
          const key = keyById.get(memory.id);
          if (key) statement.run(timestamp, key, memory.id);
        }
        return timestamp;
      }),
    );
    const touched = new Set(stale.map((memory) => memory.id));
    return clone(
      sorted.map((memory) =>
        touched.has(memory.id) ? { ...memory, lastAccessedAt: updated } : memory,
      ),
    );
  }

  async remember(conversationKey, memory, { maxMemories = 50 } = {}) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.db;
        this._ensureMemoryScope(db, conversationKey);
        const rawRows = db
          .prepare(
            "SELECT id, text, type, importance, source, created_at, updated_at, " +
              "last_accessed_at, status, audience_json " +
              "FROM store_memories WHERE key = ?",
          )
          .all(conversationKey);
        const rows = rawRows.map(memoryFromRow);
        const currentById = new Map(rawRows.map((row) => [row.id, row]));
        const targetText = normalizeMemoryText(memory.text);
        const existing = rows.find(
          (row) => normalizeMemoryText(row.text) === targetText,
        );

        if (existing) {
          const current = currentById.get(existing.id);
          const upgrade =
            memory.status === "confirmed" && current?.status !== "confirmed";
          const nextStatus = upgrade ? "confirmed" : current?.status;
          const nextAudience = upgrade
            ? JSON.stringify(memory.audience ?? { kind: "none" })
            : current?.audience_json;
          const merged = {
            ...existing,
            type: memory.importance >= existing.importance ? memory.type : existing.type,
            importance: Math.max(existing.importance, memory.importance),
            source: memory.source === "auto" ? existing.source : memory.source,
            updatedAt: memory.updatedAt,
            lastAccessedAt: memory.lastAccessedAt,
          };
          db.prepare(
            "UPDATE store_memories SET type = ?, importance = ?, source = ?, " +
              "updated_at = ?, last_accessed_at = ?, status = ?, audience_json = ? " +
              "WHERE key = ? AND id = ?",
          ).run(
            merged.type,
            merged.importance,
            merged.source,
            merged.updatedAt,
            merged.lastAccessedAt,
            nextStatus,
            nextAudience,
            conversationKey,
            merged.id,
          );
          return clone(merged);
        }

        db.prepare(
          "INSERT INTO store_memories " +
            "(key, id, text, type, importance, source, created_at, updated_at, " +
            "last_accessed_at, status, version, audience_json) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          conversationKey,
          memory.id,
          memory.text,
          memory.type,
          memory.importance,
          memory.source,
          memory.createdAt,
          memory.updatedAt,
          memory.lastAccessedAt,
          memory.status ?? "confirmed",
          Number.isSafeInteger(memory.version) ? memory.version : 1,
          JSON.stringify(memory.audience ?? { kind: "none" }),
        );

        const next = [...rows, memory].sort(compareMemories);
        if (next.length > maxMemories) {
          const remove = next.slice(maxMemories).map((row) => row.id);
          const statement = db.prepare(
            "DELETE FROM store_memories WHERE key = ? AND id = ?",
          );
          for (const id of remove) statement.run(conversationKey, id);
        }
        return clone(memory);
      }),
    );
  }

  async forget(conversationKey, id) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const result = this.db
          .prepare("DELETE FROM store_memories WHERE key = ? AND id = ?")
          .run(conversationKey, id);
        return Number(result.changes ?? 0) > 0;
      }),
    );
  }

  async clearMemories(conversationKey) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const result = this.db
          .prepare("DELETE FROM store_memories WHERE key = ?")
          .run(conversationKey);
        return Number(result.changes ?? 0);
      }),
    );
  }

  async memoryScopes() {
    return this.db
      .prepare("SELECT key FROM store_memory_scopes ORDER BY rowid")
      .all()
      .map((row) => row.key);
  }

  _allMemories(conversationKey) {
    return this.db
      .prepare(
        "SELECT id, text, type, importance, source, created_at, updated_at, last_accessed_at " +
          "FROM store_memories WHERE key = ? ORDER BY rowid",
      )
      .all(conversationKey)
      .map(memoryFromRow);
  }

  async exportData() {
    const conversations = {};
    const scopes = this.db
      .prepare("SELECT key FROM store_conversation_scopes ORDER BY rowid")
      .all();
    for (const { key } of scopes) {
      const rows = this.db
        .prepare(
          "SELECT id, role, kind, source_event_id, unit_id, content, at " +
            "FROM store_history WHERE conversation_key = ? ORDER BY id",
        )
        .all(key);
      conversations[key] = rows.map((row) => this._resolveHistoryRow(row));
    }

    const memories = {};
    const memoryScopes = await this.memoryScopes();
    for (const key of memoryScopes) {
      memories[key] = clone(this._allMemories(key));
    }
    return { version: 2, conversations, memories };
  }

  _insertLegacyHistory(db, snapshot, fallbackTime) {
    const statement = db.prepare(
      "INSERT INTO store_history " +
        "(conversation_key, role, kind, source_event_id, unit_id, route_id, content, at, created_at) " +
        "VALUES (?, ?, 'legacy_history', NULL, NULL, NULL, ?, ?, ?)",
    );
    for (const [key, messages] of Object.entries(snapshot.conversations)) {
      this._ensureConversationScope(db, key);
      for (const message of messages) {
        statement.run(
          key,
          message.role,
          typeof message.content === "string" ? message.content : null,
          legacyMessageTime(message, fallbackTime),
          fallbackTime,
        );
      }
    }
  }

  _insertMemories(db, snapshot) {
    const statement = db.prepare(
      "INSERT OR REPLACE INTO store_memories " +
        "(key, id, text, type, importance, source, created_at, updated_at, last_accessed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const [key, list] of Object.entries(snapshot.memories)) {
      this._ensureMemoryScope(db, key);
      for (const memory of list) {
        statement.run(
          key,
          memory.id,
          memory.text,
          memory.type,
          memory.importance,
          memory.source,
          memory.createdAt,
          memory.updatedAt,
          memory.lastAccessedAt,
        );
      }
    }
  }

  // 用户主动导入（/api/import 或测试）：整库替换为旧式快照，历史只作为 legacy_history，绝不伪造 sent。
  async replaceSnapshot(snapshot) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.db;
        db.exec("DELETE FROM store_history");
        db.exec("DELETE FROM store_conversation_scopes");
        db.exec("DELETE FROM store_memories");
        db.exec("DELETE FROM store_memory_scopes");
        const fallback = Date.now();
        this._insertLegacyHistory(db, snapshot, fallback);
        this._insertMemories(db, snapshot);
        this._setMeta(db, "authority", "sqlite");
        return { history: Object.values(snapshot.conversations).reduce((sum, list) => sum + list.length, 0) };
      }),
    );
  }

  // 旧 JSON 一次性迁移：只有同一 source_file 从未成功导入过才执行；事务内写历史/记忆/导入记录。
  async importLegacySnapshot(snapshot, { sourceFile, batchId, fingerprint }) {
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction(() => {
        const db = this.db;
        const existing = db
          .prepare("SELECT 1 AS found FROM import_records WHERE source_file = ? LIMIT 1")
          .get(sourceFile);
        if (existing) {
          return { duplicate: true, history: 0, memories: 0 };
        }

        const fallback = Date.now();
        const markerKey = `batch:${fingerprint}`;
        db.prepare(
          "INSERT INTO import_records (batch_id, source_file, record_key, target_id, status, error_code) " +
            "VALUES (?, ?, ?, NULL, 'complete', NULL)",
        ).run(batchId, sourceFile, markerKey);
        this._insertLegacyHistory(db, snapshot, fallback);
        this._insertMemories(db, snapshot);

        const record = db.prepare(
          "INSERT INTO import_records (batch_id, source_file, record_key, target_id, status, error_code) " +
            "VALUES (?, ?, ?, ?, 'imported', NULL)",
        );
        let history = 0;
        for (const [key, messages] of Object.entries(snapshot.conversations)) {
          for (let index = 0; index < messages.length; index += 1) {
            record.run(batchId, sourceFile, `history:${key}:${index}`, null);
            history += 1;
          }
        }
        let memories = 0;
        for (const [key, list] of Object.entries(snapshot.memories)) {
          for (const memory of list) {
            record.run(batchId, sourceFile, `memory:${key}:${memory.id}`, null);
            memories += 1;
          }
        }
        this._setMeta(db, "authority", "sqlite");
        this._setMeta(db, "legacy_json_imported", `${sourceFile}#${fingerprint}`);
        return { duplicate: false, history, memories };
      }),
    );
  }
}

export { clone, compareMemories, normalizeMemoryText, timeValue };
