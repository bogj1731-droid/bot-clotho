// Store 兼容层：把历史保存为对账本事实/投递单元的引用，记忆与旧历史正文单主写入主库。
// 原入站正文仍只在年库 events 中，出站正文仍只在 delivery_units 中；本迁移不复制这两类正文。
export const mainSql = `
  CREATE TABLE store_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_key TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
    kind TEXT NOT NULL CHECK (kind IN ('event', 'delivery', 'legacy_history')),
    source_event_id TEXT,
    unit_id TEXT,
    route_id TEXT,
    content TEXT,
    at INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    CHECK (
      (kind = 'event' AND source_event_id IS NOT NULL AND unit_id IS NULL AND content IS NULL)
      OR (kind = 'delivery' AND unit_id IS NOT NULL AND source_event_id IS NULL AND content IS NULL)
      OR (kind = 'legacy_history' AND source_event_id IS NULL AND unit_id IS NULL)
    )
  );

  CREATE UNIQUE INDEX store_history_source_event
    ON store_history (source_event_id)
    WHERE source_event_id IS NOT NULL;
  CREATE UNIQUE INDEX store_history_unit
    ON store_history (unit_id)
    WHERE unit_id IS NOT NULL;
  CREATE INDEX store_history_conversation
    ON store_history (conversation_key, id);

  CREATE TABLE store_conversation_scopes (
    key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE store_memory_scopes (
    key TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE store_memories (
    key TEXT NOT NULL,
    id TEXT NOT NULL,
    text TEXT NOT NULL,
    type TEXT NOT NULL,
    importance INTEGER NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    last_accessed_at TEXT NOT NULL,
    PRIMARY KEY (key, id)
  );

  CREATE INDEX store_memories_order
    ON store_memories (key, importance DESC, last_accessed_at DESC, created_at DESC, id);

  CREATE TABLE store_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

// Store 只使用主库；年库不新增表。
export const yearSql = "SELECT 1;";
