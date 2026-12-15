import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
// 合成数据库只写本任务目录，避免触碰真实 data/ 与仓库外路径。
const taskDir = path.resolve(
  testDir,
  "../.harness/runs/20261107-compat/T01",
);
await mkdir(taskDir, { recursive: true });

const MAIN_TABLES = Object.freeze({
  identities: ["id", "created_at", "status", "version"],
  platform_links: [
    "id",
    "platform",
    "namespace",
    "external_id",
    "identity_id",
    "version",
    "status",
  ],
  routes: [
    "id",
    "platform",
    "namespace",
    "bot_account_id",
    "kind",
    "external_id",
    "enabled",
  ],
  event_locator: [
    "event_id",
    "dedupe_key",
    "year",
    "local_seq",
    "route_id",
    "sender_link_id",
    "occurred_at",
    "process_state",
  ],
  turns: [
    "id",
    "route_id",
    "source_ids_json",
    "input_version",
    "access_version",
    "state",
    "created_at",
    "updated_at",
  ],
  delivery_plans: [
    "id",
    "turn_id",
    "candidate_id",
    "route_id",
    "input_version",
    "access_version",
    "debug_session_id",
    "status",
    "created_at",
  ],
  delivery_units: [
    "id",
    "plan_id",
    "ordinal",
    "kind",
    "payload_json",
    "status",
    "platform_message_id",
    "updated_at",
  ],
  delivery_attempts: [
    "id",
    "unit_id",
    "attempt_no",
    "started_at",
    "finished_at",
    "status",
    "error_code",
  ],
  projection_offsets: ["projector", "year", "last_seq", "version"],
  outbox_jobs: [
    "id",
    "kind",
    "source_key",
    "payload_json",
    "state",
    "attempts",
    "next_at",
  ],
  import_records: [
    "batch_id",
    "source_file",
    "record_key",
    "target_id",
    "status",
    "error_code",
  ],
  store_history: [
    "id",
    "conversation_key",
    "role",
    "kind",
    "source_event_id",
    "unit_id",
    "route_id",
    "content",
    "at",
    "created_at",
  ],
  store_conversation_scopes: ["key", "created_at"],
  store_memory_scopes: ["key", "created_at"],
  store_memories: [
    "key",
    "id",
    "text",
    "type",
    "importance",
    "source",
    "created_at",
    "updated_at",
    "last_accessed_at",
  ],
  store_meta: ["key", "value", "updated_at"],
  learning_epochs: ["scope_key", "epoch", "reason", "updated_at"],
  learning_watermarks: [
    "pipeline",
    "scope_key",
    "watermark_json",
    "updated_at",
  ],
  learning_jobs: [
    "job_key",
    "pipeline",
    "scope_key",
    "epoch_json",
    "input_hash",
    "status",
    "result_json",
    "started_at",
    "finished_at",
  ],
  learning_inputs: [
    "id",
    "pipeline",
    "scope_key",
    "day",
    "source_key",
    "source_version",
    "source_event_id",
    "payload_json",
    "status",
    "created_at",
    "updated_at",
  ],
  learning_documents: ["kind", "doc_key", "payload_json", "updated_at"],
  learning_imports: ["source_file", "fingerprint", "imported_at"],
});

const YEAR_TABLES = Object.freeze({
  events: [
    "seq",
    "id",
    "dedupe_key",
    "route_id",
    "sender_link_id",
    "kind",
    "direction",
    "platform_message_id",
    "occurred_at",
    "received_at",
    "segments_json",
    "reply_to_key",
    "audience_json",
  ],
  event_audit: [
    "seq",
    "id",
    "event_id",
    "kind",
    "operation_key",
    "payload_json",
    "created_at",
  ],
});

function quoteLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function tableNames(db) {
  return new Set(
    db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
}

function tableColumns(db, table) {
  return db
    .prepare(`PRAGMA table_info(${quoteLiteral(table)})`)
    .all()
    .map((row) => row.name);
}

function indexList(db, table) {
  return db
    .prepare(`PRAGMA index_list(${quoteLiteral(table)})`)
    .all()
    .map((index) => ({
      name: index.name,
      unique: Boolean(index.unique),
      columns: db
        .prepare(`PRAGMA index_info(${quoteLiteral(index.name)})`)
        .all()
        .map((row) => row.name),
    }));
}

function assertTable(db, table, columns) {
  const names = tableNames(db);
  assert.ok(names.has(table), `缺少表 ${table}`);
  const actual = new Set(tableColumns(db, table));
  for (const column of columns) {
    assert.ok(actual.has(column), `${table} 缺少字段 ${column}`);
  }
}

function assertIndex(db, table, columns, { unique = false } = {}) {
  const found = indexList(db, table).some(
    (index) =>
      index.unique === unique &&
      index.columns.length === columns.length &&
      columns.every((column, offset) => index.columns[offset] === column),
  );
  assert.ok(
    found,
    `${table} 缺少${unique ? "唯一" : ""}索引 (${columns.join(", ")})`,
  );
}

function countRows(db, table) {
  return db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
}

async function modeOf(file) {
  return (await stat(file)).mode & 0o777;
}

async function createContext(t) {
  const root = await mkdtemp(path.join(taskDir, "tmp-storage-"));
  const storages = [];
  t.after(async () => {
    for (const storage of storages.reverse()) {
      try {
        await storage.close();
      } catch {
        // 测试清理不掩盖原始失败。
      }
    }
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    async open(options) {
      const storage = new SqliteStorage(root, options);
      storages.push(storage);
      await storage.init();
      return storage;
    },
  };
}

function assertMainSchema(db) {
  assert.ok(tableNames(db).has("schema_migrations"));
  for (const [table, columns] of Object.entries(MAIN_TABLES)) {
    assertTable(db, table, columns);
  }
  assert.ok(!tableNames(db).has("events"), "主库不应复制events正文表");

  const migrations = db
    .prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version")
    .all();
  assert.deepEqual(
    migrations.map((row) => row.version),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20],
  );
  for (const migration of migrations) {
    assert.ok(Number.isInteger(migration.applied_at));
    assert.ok(migration.applied_at > 0);
  }

  assertIndex(db, "platform_links", ["platform", "namespace", "external_id"], {
    unique: true,
  });
  assertIndex(
    db,
    "routes",
    ["platform", "namespace", "bot_account_id", "kind", "external_id"],
    { unique: true },
  );
  assertIndex(db, "event_locator", ["dedupe_key"], { unique: true });
  assertIndex(db, "event_locator", ["year", "local_seq"]);
  assertIndex(db, "event_locator", ["route_id", "occurred_at"]);
  assertIndex(db, "turns", ["route_id", "state"]);
  assertIndex(db, "delivery_plans", ["route_id", "status"]);
  assertIndex(db, "delivery_units", ["plan_id", "ordinal"], { unique: true });
  assertIndex(db, "delivery_attempts", ["unit_id", "attempt_no"], {
    unique: true,
  });
  assertIndex(db, "projection_offsets", ["projector", "year"], {
    unique: true,
  });
  assertIndex(db, "outbox_jobs", ["kind", "source_key"], { unique: true });
  assertIndex(db, "import_records", ["source_file", "record_key"], {
    unique: true,
  });
  assertIndex(db, "store_history", ["source_event_id"], { unique: true });
  assertIndex(db, "store_history", ["unit_id"], { unique: true });
  assertIndex(db, "store_history", ["conversation_key", "id"]);
  assertIndex(db, "store_memories", ["key", "id"], { unique: true });

  const mainTables = tableNames(db);
  for (const table of Object.keys(MAIN_TABLES)) {
    for (const fk of db
      .prepare(`PRAGMA foreign_key_list(${quoteLiteral(table)})`)
      .all()) {
      assert.ok(
        mainTables.has(fk.table),
        `${table} 引用了主库之外的表 ${fk.table}`,
      );
    }
  }

  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 5000);
}

function assertYearSchema(db) {
  assert.ok(tableNames(db).has("schema_migrations"));
  assert.ok(!tableNames(db).has("event_locator"), "年库不应包含主库定位表");
  for (const [table, columns] of Object.entries(YEAR_TABLES)) {
    assertTable(db, table, columns);
  }

  const migrations = db
    .prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version")
    .all();
  assert.deepEqual(
    migrations.map((row) => row.version),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20],
  );
  for (const migration of migrations) {
    assert.ok(Number.isInteger(migration.applied_at));
    assert.ok(migration.applied_at > 0);
  }

  const seq = db
    .prepare(`PRAGMA table_info(${quoteLiteral("events")})`)
    .all()
    .find((column) => column.name === "seq");
  assert.equal(seq.pk, 1);

  assertIndex(db, "events", ["id"], { unique: true });
  assertIndex(db, "events", ["dedupe_key"], { unique: true });
  assertIndex(db, "events", ["route_id", "occurred_at", "id"]);
  assertIndex(db, "events", ["sender_link_id", "occurred_at", "id"]);
  assertIndex(db, "event_audit", ["operation_key"], { unique: true });

  // 年库与主库分文件：不能声明指向另一文件的跨库外键。
  assert.deepEqual(
    db.prepare(`PRAGMA foreign_key_list(${quoteLiteral("events")})`).all(),
    [],
  );
  assert.deepEqual(
    db.prepare(`PRAGMA foreign_key_list(${quoteLiteral("event_audit")})`).all(),
    [],
  );

  assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 5000);
}

test("空库建立完整主库schema且文件权限正确", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open();

  assert.ok(path.isAbsolute(storage.dataDir));
  assert.equal(storage.dataDir, path.join(ctx.root, "data"));
  assert.equal(storage.mainPath, path.join(storage.dataDir, "main.sqlite"));
  assert.equal(countRows(storage.main, "identities"), 0);
  assertMainSchema(storage.main);

  assert.equal(await modeOf(storage.dataDir), 0o700);
  assert.equal(await modeOf(storage.mainPath), 0o600);
  assert.equal(await modeOf(path.join(storage.dataDir, "events")), 0o700);

  assert.equal(await storage.init(), storage);
});

test("重复打开迁移幂等且数据保留", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open();
  storage.transaction((db) => {
    db.prepare("INSERT INTO identities (id, created_at) VALUES (?, ?)").run(
      "identity-keep",
      1000,
    );
  });
  await storage.close();

  const reopened = await ctx.open();
  assertMainSchema(reopened.main);
  assert.equal(countRows(reopened.main, "schema_migrations"), 19);
  assert.equal(countRows(reopened.main, "identities"), 1);
  assert.equal(
    reopened.main.prepare("SELECT id FROM identities").get().id,
    "identity-keep",
  );
});

test("transaction 提交、回滚并拒绝异步操作", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open();
  const insert = (id) =>
    storage.transaction((db) => {
      db.prepare("INSERT INTO identities (id, created_at) VALUES (?, ?)").run(
        id,
        1000,
      );
      return id;
    });

  assert.equal(insert("identity-1"), "identity-1");
  assert.equal(countRows(storage.main, "identities"), 1);

  assert.throws(
    () =>
      storage.transaction((db) => {
        db.prepare(
          "INSERT INTO identities (id, created_at) VALUES (?, ?)",
        ).run("identity-rollback", 1000);
        throw new Error("rollback-me");
      }),
    /rollback-me/,
  );
  assert.equal(countRows(storage.main, "identities"), 1);

  assert.throws(() => storage.transaction(async () => {}), /异步/);
  assert.throws(
    () => storage.transaction(() => Promise.resolve("later")),
    /Promise/,
  );

  // 回滚/拒绝后连接仍可用，且未残留事务。
  assert.equal(insert("identity-2"), "identity-2");
  assert.equal(countRows(storage.main, "identities"), 2);
});

test("年库懒开、已有年库发现与schema幂等", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open();
  const first2026 = storage.year(2026);
  assert.equal(storage.year(2026), first2026);

  const year2025 = storage.year(2025);
  assertYearSchema(year2025);
  assertYearSchema(first2026);
  assert.deepEqual(storage.listYears(), [2025, 2026]);

  const insertEvent = first2026.prepare(`
    INSERT INTO events (
      id, dedupe_key, route_id, sender_link_id, kind, direction,
      platform_message_id, occurred_at, received_at, segments_json,
      reply_to_key, audience_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertEvent.run(
    "event-2026-a",
    "dedupe-2026-a",
    "route-1",
    "link-1",
    "message",
    "in",
    "platform-1",
    1700000000000,
    1700000000001,
    "[]",
    null,
    "{}",
  );
  insertEvent.run(
    "event-2026-b",
    "dedupe-2026-b",
    "route-1",
    "link-1",
    "message",
    "in",
    "platform-2",
    1700000000002,
    1700000000003,
    "[]",
    null,
    "{}",
  );
  assert.deepEqual(
    first2026.prepare("SELECT seq FROM events ORDER BY seq").all().map((row) => row.seq),
    [1, 2],
  );

  const yearPath = path.join(storage.dataDir, "events", "2026.sqlite");
  assert.equal(await modeOf(path.join(storage.dataDir, "events")), 0o700);
  assert.equal(await modeOf(yearPath), 0o600);
  await storage.close();

  const reopened = await ctx.open();
  assert.deepEqual(reopened.listYears(), [2025, 2026]);
  assertYearSchema(reopened.year(2025));
  assertYearSchema(reopened.year(2026));
  assert.equal(
    reopened.year(2026).prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()
      .count,
    19,
  );
  assert.equal(
    reopened.year(2026).prepare("SELECT COUNT(*) AS count FROM events").get().count,
    2,
  );
});

test("year 只接受有效公历整数年份", async (t) => {
  const ctx = await createContext(t);
  const uninitialized = new SqliteStorage(ctx.root);
  assert.throws(() => uninitialized.year(2026), /init/);
  await uninitialized.close();

  const storage = await ctx.open();
  for (const invalid of [0, -1, 10000, 2026.5, Number.NaN, "2026", null]) {
    assert.throws(() => storage.year(invalid), RangeError);
  }
  assert.equal(storage.year(2026).constructor.name, "DatabaseSync");
  assert.deepEqual(storage.listYears(), [2026]);
});

test("dataDir 解析为绝对路径", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open({ dataDir: "runtime-data" });
  assert.ok(path.isAbsolute(storage.dataDir));
  assert.equal(storage.dataDir, path.join(ctx.root, "runtime-data"));
  assert.equal(storage.mainPath, path.join(storage.dataDir, "main.sqlite"));
  assert.ok((await stat(path.join(storage.dataDir, "events"))).isDirectory());
});

test("withWriteBarrier 串行执行且失败不毒化后续队列", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open();
  const order = [];
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const first = storage.withWriteBarrier(async () => {
    order.push("first:start");
    await delay(25);
    order.push("first:end");
    return 1;
  });
  const second = storage.withWriteBarrier(() => {
    order.push("second");
    return 2;
  });
  assert.deepEqual(await Promise.all([first, second]), [1, 2]);
  assert.deepEqual(order, ["first:start", "first:end", "second"]);

  const failed = storage.withWriteBarrier(async () => {
    order.push("failed");
    throw new Error("boom");
  });
  const failure = assert.rejects(failed, /boom/);
  const after = storage.withWriteBarrier(() => {
    order.push("after");
    return "after";
  });
  await failure;
  assert.equal(await after, "after");
  assert.deepEqual(order.slice(-2), ["failed", "after"]);
});

test("close 等待写队列、可重复调用并拒绝关闭后的写入", async (t) => {
  const ctx = await createContext(t);
  const storage = await ctx.open();
  let finished = false;
  const write = storage.withWriteBarrier(async () => {
    await new Promise((resolve) => setTimeout(resolve, 25));
    finished = true;
    return "done";
  });

  await storage.close();
  assert.equal(finished, true);
  assert.equal(await write, "done");
  await storage.close();
  await assert.rejects(storage.withWriteBarrier(() => 1), /已关闭/);
  assert.throws(() => storage.year(2026), /已关闭/);
  assert.throws(() => storage.main.prepare("SELECT 1").get(), /not open/);

  const neverInitialized = new SqliteStorage(ctx.root);
  await neverInitialized.close();
  await neverInitialized.close();
});
