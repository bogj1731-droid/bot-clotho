import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ActionService } from "../src/hub/actions.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage3-runtime/RUNTIME/tmp", import.meta.url),
);
mkdirSync(TMP_ROOT, { recursive: true });

const ROUTE = {
  platform: "qq",
  namespace: "onebot",
  botAccountId: "10001",
  conversationType: "private",
  conversationId: "20002",
};

async function harness(t) {
  const root = mkdtempSync(path.join(TMP_ROOT, "migrations-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  t.after(async () => {
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage };
}

test("006/007/008/009/010/011/012/013/014/015/016/017 由 SqliteStorage.init 注册且可重复初始化", async (t) => {
  const { root, storage } = await harness(t);
  const versions = storage.main
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => row.version);
  assert.deepEqual(versions, [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20,
  ]);

  for (const table of [
    "budget_requests",
    "relationships",
    "rhythm_days",
    "action_candidates",
    "learning_inputs",
    "learning_documents",
    "first_contact_lifecycle",
    "goodnight_claims",
    "group_participation_state",
    "qzone_intents",
    "qzone_attempts",
    "qzone_handoffs",
    "qzone_schedule",
  ]) {
    const exists = storage.main
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
    assert.ok(exists, `缺少表 ${table}`);
  }

  await storage.close();
  const reopened = new SqliteStorage(root, { dataDir: "data" });
  await reopened.init();
  const again = reopened.main
    .prepare("SELECT version FROM schema_migrations ORDER BY version")
    .all()
    .map((row) => row.version);
  assert.deepEqual(again, [
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 19, 20,
  ]);
  await reopened.close();
});

test("动作恢复只终止旧执行，不重放且不清 pending", async (t) => {
  const { storage } = await harness(t);
  const now = Date.parse("2026-01-05T04:00:00.000Z");
  const actions = new ActionService({
    storage,
    now: () => now,
    getConfig: () => ({ generation: { maxConcurrent: 2 } }),
  });
  t.after(() => actions.close());

  const offered = await actions.offer({
    route: ROUTE,
    kind: "direct",
    dedupeKey: "restart-pending",
    input: { text: "hello" },
    notBefore: now,
  });
  assert.equal(offered.ok, true, offered.message);
  const id = offered.value.candidate.candidateId;

  storage.transaction((db) => {
    db.prepare(
      `INSERT INTO action_candidates (
         candidate_id, dedupe_key, kind, route_id, bucket, priority, status,
         source_keys_json, input_json, input_version, access_version,
         permission_version, not_before, expires_at, created_at, updated_at,
         started_at
       ) VALUES (?, ?, 'direct', ?, 'passive', 80, 'running', '[]', '{}', 1, 0, 0, ?, ?, ?, ?, ?)`,
    ).run(
      "act_restart_running",
      "restart-running",
      JSON.stringify(ROUTE),
      now,
      now + 60_000,
      now,
      now,
      now,
    );
    db.prepare(
      `INSERT INTO action_candidates (
         candidate_id, dedupe_key, kind, route_id, bucket, priority, status,
         source_keys_json, input_json, input_version, access_version,
         permission_version, not_before, expires_at, created_at, updated_at
       ) VALUES (?, ?, 'direct', ?, 'passive', 80, 'selected', '[]', '{}', 1, 0, 0, ?, ?, ?, ?)`,
    ).run(
      "act_restart_selected",
      "restart-selected",
      JSON.stringify(ROUTE),
      now,
      now + 60_000,
      now,
      now,
    );
  });

  const recovered = await actions.recover();
  assert.equal(recovered.ok, true, recovered.message);
  assert.equal(recovered.value.replayed, 0);
  assert.equal(recovered.value.cancelled, 1);
  assert.equal(recovered.value.unknown, 1);

  const pending = await actions.get(id);
  assert.equal(pending.value.status, "pending");
  const running = await actions.get("act_restart_running");
  assert.equal(running.value.status, "unknown");
  const selected = await actions.get("act_restart_selected");
  assert.equal(selected.value.status, "cancelled");
});
