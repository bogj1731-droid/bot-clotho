import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { mainSql as learningMainSql } from "../src/storage/migrations/009-learning.js";
import { mainSql as backgroundMainSql } from "../src/storage/migrations/020-background-learning.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = process.env.TMPDIR || os.tmpdir();

test("020 rebuilds learning_jobs and backfills legacy pipelines without touching authority tables", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(learningMainSql);
    const now = 1000;
    const insert = db.prepare(
      `INSERT INTO learning_jobs
         (job_key, pipeline, scope_key, epoch_json, input_hash, status, result_json, started_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    insert.run("m1", "memory", "scope-1", "{}", "h1", "committed", '{"ok":true}', now, now + 1);
    insert.run("p1", "profile", "scope-1", "{}", "h2", "started", null, now, null);
    insert.run("pw1", "profile-weekly", "scope-1", "{}", "h3", "unknown", null, now, null);
    insert.run("pa1", "passive", "scope-1", "{}", "h4", "skipped", null, now, now + 2);
    insert.run("x1", "other", "scope-1", "{}", "h5", "committed", null, now, null);

    db.exec(backgroundMainSql);
    const columns = db
      .prepare("PRAGMA table_info(learning_jobs)")
      .all()
      .map((row) => row.name);
    for (const column of [
      "job_type",
      "mode",
      "bucket",
      "next_run_at",
      "attempt_count",
      "last_error",
      "updated_at",
    ]) {
      assert.ok(columns.includes(column), `missing column ${column}`);
    }
    const rows = new Map(
      db
        .prepare("SELECT * FROM learning_jobs ORDER BY job_key")
        .all()
        .map((row) => [row.job_key, row]),
    );
    assert.equal(rows.get("m1").job_type, "memory_extract");
    assert.equal(rows.get("m1").mode, "active");
    assert.equal(rows.get("m1").bucket, "background");
    assert.equal(rows.get("m1").status, "committed");
    assert.equal(rows.get("m1").result_json, '{"ok":true}');
    assert.equal(rows.get("m1").attempt_count, 0);
    assert.equal(rows.get("m1").updated_at, now + 1);
    assert.equal(rows.get("p1").job_type, "profile_daily");
    assert.equal(rows.get("p1").mode, "active");
    assert.equal(rows.get("p1").bucket, "background");
    assert.equal(rows.get("p1").status, "started");
    assert.equal(rows.get("pw1").job_type, "profile_weekly");
    assert.equal(rows.get("pa1").job_type, "passive_extract");
    assert.equal(rows.get("pa1").mode, "off");
    assert.equal(rows.get("pa1").bucket, "passive");
    assert.equal(rows.get("x1").job_type, null);
    assert.equal(rows.get("x1").mode, "off");
    assert.equal(rows.get("x1").bucket, null);
    assert.throws(
      () =>
        db
          .prepare(
            `INSERT INTO learning_jobs
               (job_key, pipeline, scope_key, input_hash, status, mode, updated_at)
             VALUES ('bad', 'memory', 'scope-1', 'h', 'pending', 'bogus', 1)`,
          )
          .run(),
      /CHECK constraint failed/,
    );
    const indexes = db
      .prepare("PRAGMA index_list(learning_jobs)")
      .all()
      .map((row) => row.name);
    assert.ok(indexes.includes("learning_jobs_ready_idx"));
    assert.ok(indexes.includes("learning_jobs_type_idx"));
  } finally {
    db.close();
  }
});

test("fresh storage registers migrations 19 and 20 but never unregistered 018", async (t) => {
  const dir = mkdtempSync(path.join(TMP_ROOT, "t06-mig-"));
  const storage = new SqliteStorage(dir);
  await storage.init();
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const versions = storage.main
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => row.version);
  assert.ok(versions.includes(9));
  assert.ok(versions.includes(20));
  assert.equal(versions.includes(18), false);
  assert.ok(versions.includes(19));
  const columns = storage.main
    .prepare("PRAGMA table_info(learning_jobs)")
    .all()
    .map((row) => row.name);
  assert.ok(columns.includes("job_type"));
  assert.ok(columns.includes("mode"));
  const learningInputs = storage.main
    .prepare("PRAGMA table_info(learning_inputs)")
    .all()
    .map((row) => row.name);
  assert.ok(learningInputs.includes("status"));
});
