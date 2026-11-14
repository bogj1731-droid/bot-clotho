import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  createBackup,
  restoreBackup,
  validateBackup,
} from "../src/storage/backup.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, "..");
// 合成数据库/资源/CLI 输出只写本任务目录。
const taskDir = path.join(
  projectRoot,
  ".harness/runs/20261107-services/T03",
);
await mkdir(taskDir, { recursive: true });

const SYNTHETIC_SECRETS = Object.freeze([
  "sk-synthetic-secret",
  "qq-synthetic-secret",
  "onebot-synthetic-token",
  "console-synthetic-token",
  "synthetic-password",
  "synthetic-cookie",
]);

async function makeScratch(t, prefix) {
  const directory = await mkdtemp(path.join(taskDir, prefix));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function writeSyntheticConfig(root) {
  const config = {
    ai: {
      model: "deepseek-flash",
      apiKey: "sk-synthetic-secret",
      maxTokens: 512,
    },
    qq: { secret: "qq-synthetic-secret", appId: "10001" },
    onebot: {
      token: "onebot-synthetic-token",
      url: "ws://127.0.0.1:3001",
    },
    webSearch: { apiKey: "", maxResults: 5 },
    accessToken: "console-synthetic-token",
    password: "synthetic-password",
    cookie: "synthetic-cookie",
    policy: { paused: false, maxTokens: 42 },
    memory: { enabled: true },
    identityLinks: {},
  };
  return writeFile(
    path.join(root, "data", "config.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    { mode: 0o600 },
  );
}

async function createFixture(t) {
  const root = await makeScratch(t, "fixture-");
  const storage = new SqliteStorage(root);
  await storage.init();
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await storage.close();
  };
  t.after(async () => {
    try {
      await close();
    } catch {
      // 清理失败不掩盖测试结论。
    }
    await rm(root, { recursive: true, force: true });
  });

  const now = Date.now();
  storage.transaction((db) => {
    db.prepare(
      "INSERT INTO routes (id, platform, namespace, bot_account_id, kind, external_id, enabled) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("route-1", "onebot", "test", "bot-1", "private", "conv-1", 1);
    db.prepare(
      "INSERT INTO turns (id, route_id, source_ids_json, input_version, access_version, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("turn-1", "route-1", "[]", 0, 0, "planned", now, now);
    db.prepare(
      "INSERT INTO delivery_plans (id, turn_id, candidate_id, route_id, input_version, access_version, debug_session_id, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("plan-1", "turn-1", null, "route-1", 0, 0, "debug-session-1", "planned", now);
    db.prepare(
      "INSERT INTO delivery_units (id, plan_id, ordinal, kind, payload_json, status, platform_message_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("unit-sending", "plan-1", 0, "text", '{"text":"first"}', "sending", null, now);
    db.prepare(
      "INSERT INTO delivery_units (id, plan_id, ordinal, kind, payload_json, status, platform_message_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("unit-pending", "plan-1", 1, "text", '{"text":"second"}', "pending", null, now);
    db.prepare(
      "INSERT INTO delivery_units (id, plan_id, ordinal, kind, payload_json, status, platform_message_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run("unit-sent", "plan-1", 2, "text", '{"text":"third"}', "sent", "pm-1", now);
    db.prepare(
      "INSERT INTO delivery_attempts (id, unit_id, attempt_no, started_at, finished_at, status, error_code) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("attempt-sending", "unit-sending", 1, now, null, "sending", null);
    db.prepare(
      "INSERT INTO delivery_attempts (id, unit_id, attempt_no, started_at, finished_at, status, error_code) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("attempt-sent", "unit-sent", 1, now, now, "sent", null);
  });

  const insertEvent = (db, id, dedupe, text, occurredAt) => {
    db.prepare(
      "INSERT INTO events (id, dedupe_key, route_id, sender_link_id, kind, direction, platform_message_id, occurred_at, received_at, segments_json, reply_to_key, audience_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      id,
      dedupe,
      "route-1",
      null,
      "message",
      "in",
      id,
      occurredAt,
      occurredAt + 1,
      JSON.stringify({ text, segments: [], metadata: {} }),
      null,
      JSON.stringify({ routeId: "route-1", conversationType: "private" }),
    );
  };
  insertEvent(storage.year(2025), "event-2025", "dedupe-2025", "hello 2025", 1700000000000);
  insertEvent(storage.year(2026), "event-2026", "dedupe-2026", "hello 2026", 1800000000000);

  await writeSyntheticConfig(root);
  await mkdir(path.join(root, "data", "stickers", "files"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    path.join(root, "data", "stickers", "index.json"),
    `${JSON.stringify({ stickers: [{ id: "emoji-1" }] }, null, 2)}\n`,
  );
  await writeFile(
    path.join(root, "data", "stickers", "files", "emoji-1.json"),
    `${JSON.stringify({ id: "emoji-1", file: "emoji-1.png" }, null, 2)}\n`,
  );
  await writeFile(
    path.join(root, "data", "autonomy.json"),
    `${JSON.stringify({ nextAt: 123 }, null, 2)}\n`,
  );
  // 遗留 store.json 明确不应进入新主库备份。
  await writeFile(
    path.join(root, "data", "store.json"),
    `${JSON.stringify({ version: 2, legacy: true }, null, 2)}\n`,
  );

  return { root, storage, close, now };
}

async function createSyntheticBackup(t, fixture, prefix = "backup-") {
  const scratch = await makeScratch(t, prefix);
  const destination = path.join(scratch, "backup");
  const result = await createBackup(fixture.storage, {
    destination,
    includePaths: ["data/stickers", "data/autonomy.json"],
  });
  return { scratch, destination, result };
}

function assertOk(result, label) {
  assert.equal(
    result.ok,
    true,
    `${label}失败：${result.ok ? "" : `${result.code} ${result.message}`}`,
  );
}

async function backupText(destination) {
  const manifest = JSON.parse(
    await readFile(path.join(destination, "manifest.json"), "utf8"),
  );
  const parts = [
    await readFile(path.join(destination, "manifest.json"), "utf8"),
    await readFile(path.join(destination, "data", "config.json"), "utf8"),
  ];
  for (const entry of manifest.entries) {
    if (entry.role !== "resource") continue;
    parts.push(
      await readFile(
        path.join(destination, ...entry.path.split("/")),
        "utf8",
      ),
    );
  }
  return parts.join("\n");
}

test("备份主库、两年库、资源与安全配置并通过完整校验", async (t) => {
  const fixture = await createFixture(t);
  const { destination, result } = await createSyntheticBackup(t, fixture);
  assertOk(result, "备份");

  const manifest = result.value.manifest;
  const entries = new Map(manifest.entries.map((entry) => [entry.path, entry]));
  assert.deepEqual(
    [...entries.keys()].sort(),
    [
      "data/main.sqlite",
      "data/events/2025.sqlite",
      "data/events/2026.sqlite",
      "data/config.json",
      "data/autonomy.json",
      "data/stickers/index.json",
      "data/stickers/files/emoji-1.json",
    ].sort(),
  );
  assert.equal(entries.get("data/main.sqlite").role, "main-db");
  assert.equal(entries.get("data/main.sqlite").schemaVersion, 16);
  assert.equal(entries.get("data/events/2025.sqlite").role, "year-db");
  assert.equal(entries.get("data/events/2025.sqlite").year, 2025);
  assert.equal(entries.get("data/config.json").role, "config");
  assert.equal(entries.get("data/autonomy.json").role, "resource");
  assert.equal(entries.get("data/stickers/index.json").role, "resource");

  const manifestBytes = await readFile(
    path.join(destination, "manifest.json"),
  );
  const marker = JSON.parse(
    await readFile(path.join(destination, "complete.json"), "utf8"),
  );
  assert.equal(marker.manifestChecksum, sha256(manifestBytes));
  assert.equal(marker.algorithm, "sha256");

  const validated = await validateBackup(destination);
  assertOk(validated, "校验");
  assert.deepEqual(validated.value.manifest.entries, manifest.entries);

  const config = JSON.parse(
    await readFile(path.join(destination, "data", "config.json"), "utf8"),
  );
  assert.equal(config.policy.paused, true);
  assert.equal(config.ai.maxTokens, 512);
  assert.equal(config.policy.maxTokens, 42);
  assert.equal(config.ai.model, "deepseek-flash");
  assert.equal(config.qq.appId, "10001");
  assert.ok(!("apiKey" in config.ai));
  assert.ok(!("secret" in config.qq));
  assert.ok(!("token" in config.onebot));
  assert.ok(!("apiKey" in config.webSearch));
  assert.ok(!("accessToken" in config));
  assert.ok(!("password" in config));
  assert.ok(!("cookie" in config));

  const text = await backupText(destination);
  for (const secret of SYNTHETIC_SECRETS) {
    assert.ok(!text.includes(secret), `备份不应包含秘密 ${secret}`);
  }

  assert.equal(existsSync(path.join(destination, "data", "store.json")), false);
  for (const relative of [
    "data/main.sqlite",
    "data/events/2025.sqlite",
    "data/events/2026.sqlite",
  ]) {
    assert.equal(existsSync(path.join(destination, relative)), true);
    assert.equal(existsSync(path.join(destination, `${relative}-wal`)), false);
    assert.equal(existsSync(path.join(destination, `${relative}-shm`)), false);
  }
});

test("校验拒绝缺失完成标记与内容篡改", async (t) => {
  const fixture = await createFixture(t);
  const { destination } = await createSyntheticBackup(t, fixture);
  assertOk(await validateBackup(destination), "初始校验");

  const markerPath = path.join(destination, "complete.json");
  const markerText = await readFile(markerPath, "utf8");
  await rm(markerPath);
  const incomplete = await validateBackup(destination);
  assert.equal(incomplete.ok, false);
  assert.equal(incomplete.code, "BACKUP_INCOMPLETE");

  await writeFile(markerPath, markerText, { mode: 0o600 });
  assertOk(await validateBackup(destination), "标记恢复后校验");

  await appendFile(
    path.join(destination, "data", "stickers", "index.json"),
    "tampered\n",
  );
  const tampered = await validateBackup(destination);
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, "BACKUP_CHECKSUM_MISMATCH");
});

test("恢复到新目录：数据库读回、sending→unknown、pending取消、禁发标记", async (t) => {
  const fixture = await createFixture(t);
  const { scratch, destination } = await createSyntheticBackup(t, fixture);
  const target = path.join(scratch, "restored");

  const restored = await restoreBackup({ backupDir: destination, targetRoot: target });
  assertOk(restored, "恢复");
  assert.equal(restored.value.root, path.resolve(target));
  assert.equal(restored.value.requiresOutboundEnable, true);
  assert.equal(restored.value.recovered.unknownUnits, 1);
  assert.equal(restored.value.recovered.cancelledUnits, 1);
  assert.equal(restored.value.recovered.unknownAttempts, 1);
  assert.equal(restored.value.recovered.clearedDebugSessions, 1);

  const state = JSON.parse(
    await readFile(path.join(target, "data", "restore-state.json"), "utf8"),
  );
  assert.equal(state.version, 1);
  assert.equal(state.outboundDisabled, true);
  assert.ok(!Number.isNaN(Date.parse(state.restoredAt)), "restoredAt 应为 ISO 时间");
  assert.equal(existsSync(path.join(target, "manifest.json")), false);
  assert.equal(existsSync(path.join(target, "complete.json")), false);
  for (const relative of [
    "data/main.sqlite",
    "data/events/2025.sqlite",
    "data/events/2026.sqlite",
  ]) {
    assert.equal(existsSync(path.join(target, `${relative}-wal`)), false);
    assert.equal(existsSync(path.join(target, `${relative}-shm`)), false);
  }

  const main = new DatabaseSync(path.join(target, "data", "main.sqlite"), {
    readOnly: true,
  });
  try {
    const units = Object.fromEntries(
      main
        .prepare("SELECT id, status, platform_message_id FROM delivery_units")
        .all()
        .map((row) => [row.id, row]),
    );
    assert.equal(units["unit-sending"].status, "unknown");
    assert.equal(units["unit-pending"].status, "cancelled");
    assert.equal(units["unit-sent"].status, "sent");
    assert.equal(units["unit-sent"].platform_message_id, "pm-1");

    const attempts = Object.fromEntries(
      main
        .prepare("SELECT id, status, finished_at, error_code FROM delivery_attempts")
        .all()
        .map((row) => [row.id, row]),
    );
    assert.equal(attempts["attempt-sending"].status, "unknown");
    assert.equal(attempts["attempt-sending"].error_code, "RESTORED_UNKNOWN");
    assert.ok(Number.isInteger(attempts["attempt-sending"].finished_at));
    assert.equal(attempts["attempt-sent"].status, "sent");

    const plan = main
      .prepare("SELECT debug_session_id FROM delivery_plans WHERE id = 'plan-1'")
      .get();
    assert.equal(plan.debug_session_id, null);
  } finally {
    main.close();
  }

  for (const year of [2025, 2026]) {
    const db = new DatabaseSync(
      path.join(target, "data", "events", `${year}.sqlite`),
      { readOnly: true },
    );
    try {
      assert.equal(
        db.prepare("SELECT COUNT(*) AS count FROM events").get().count,
        1,
      );
    } finally {
      db.close();
    }
  }

  const config = JSON.parse(
    await readFile(path.join(target, "data", "config.json"), "utf8"),
  );
  assert.equal(config.policy.paused, true);
  assert.equal(config.ai.maxTokens, 512);

  assert.deepEqual(
    JSON.parse(
      await readFile(path.join(target, "data", "stickers", "index.json"), "utf8"),
    ),
    JSON.parse(
      await readFile(
        path.join(fixture.root, "data", "stickers", "index.json"),
        "utf8",
      ),
    ),
  );
});

test("拒绝覆盖现有目标、越界/遗留路径与超出root的符号链接", async (t) => {
  const fixture = await createFixture(t);
  const scratch = await makeScratch(t, "reject-");

  const existing = path.join(scratch, "existing");
  await mkdir(existing);
  const overwrite = await createBackup(fixture.storage, {
    destination: existing,
    includePaths: [],
  });
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.code, "DESTINATION_EXISTS");
  assert.ok(existsSync(existing), "拒绝时不能删除已存在目标");

  const insideData = await createBackup(fixture.storage, {
    destination: path.join(fixture.root, "data", "nested-backup"),
    includePaths: [],
  });
  assert.equal(insideData.ok, false);
  assert.equal(insideData.code, "INVALID_DESTINATION");

  const outsideInclude = await createBackup(fixture.storage, {
    destination: path.join(scratch, "outside-include"),
    includePaths: ["../escape.txt"],
  });
  assert.equal(outsideInclude.ok, false);
  assert.equal(outsideInclude.code, "INVALID_INCLUDE");

  const legacyInclude = await createBackup(fixture.storage, {
    destination: path.join(scratch, "legacy-include"),
    includePaths: ["data/store.json"],
  });
  assert.equal(legacyInclude.ok, false);
  assert.equal(legacyInclude.code, "INVALID_INCLUDE");

  const outsideFile = path.join(scratch, "outside.txt");
  await writeFile(outsideFile, "outside\n");
  await symlink(outsideFile, path.join(fixture.root, "data", "stickers", "escape.json"));
  const symlinked = await createBackup(fixture.storage, {
    destination: path.join(scratch, "symlink-include"),
    includePaths: ["data/stickers"],
  });
  assert.equal(symlinked.ok, false);
  assert.equal(symlinked.code, "UNSAFE_SYMLINK");
  await rm(path.join(fixture.root, "data", "stickers", "escape.json"));

  const { destination } = await createSyntheticBackup(t, fixture);
  const existingTarget = path.join(scratch, "existing-target");
  await mkdir(existingTarget);
  const targetExists = await restoreBackup({
    backupDir: destination,
    targetRoot: existingTarget,
  });
  assert.equal(targetExists.ok, false);
  assert.equal(targetExists.code, "TARGET_EXISTS");

  const missing = await restoreBackup({
    backupDir: path.join(scratch, "no-such-backup"),
    targetRoot: path.join(scratch, "missing-restore"),
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "BACKUP_NOT_FOUND");
});

test("快照在共享写屏障内执行且目标在屏障开始前不存在", async (t) => {
  const fixture = await createFixture(t);
  const scratch = await makeScratch(t, "barrier-");
  const destination = path.join(scratch, "backup");
  const events = [];
  const original = fixture.storage.withWriteBarrier.bind(fixture.storage);
  fixture.storage.withWriteBarrier = (operation) => {
    events.push("queued");
    return original(async () => {
      events.push("start");
      const value = await operation();
      events.push("end");
      return value;
    });
  };

  const pending = createBackup(fixture.storage, {
    destination,
    includePaths: ["data/autonomy.json"],
  });
  assert.equal(
    existsSync(destination),
    false,
    "屏障运行前不应创建备份目标",
  );
  const result = await pending;
  assertOk(result, "备份");
  assert.deepEqual(events, ["queued", "start", "end"]);
  assert.ok(existsSync(path.join(destination, "complete.json")));
});

test("offline CLI 要求 --offline，备份/恢复成功且不覆盖现有目标", async (t) => {
  const fixture = await createFixture(t);
  await fixture.close();
  const scratch = await makeScratch(t, "cli-");
  const backupCli = path.join(projectRoot, "scripts", "backup.js");
  const restoreCli = path.join(projectRoot, "scripts", "restore.js");
  const destination = path.join(scratch, "cli-backup");

  const refused = spawnSync(
    process.execPath,
    [backupCli, fixture.root, destination],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /--offline/);
  assert.equal(existsSync(destination), false);

  const emptyRoot = path.join(scratch, "empty-root");
  await mkdir(path.join(emptyRoot, "data"), { recursive: true });
  const noDatabase = spawnSync(
    process.execPath,
    [backupCli, emptyRoot, path.join(scratch, "no-db-backup"), "--offline"],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.equal(noDatabase.status, 2);
  assert.match(noDatabase.stderr, /main\.sqlite/);
  assert.equal(
    existsSync(path.join(emptyRoot, "data", "main.sqlite")),
    false,
    "CLI 不应在缺少主库时创建新库",
  );

  const backedUp = spawnSync(
    process.execPath,
    [backupCli, fixture.root, destination, "--offline"],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.equal(backedUp.status, 0, backedUp.stderr);
  assert.match(backedUp.stdout, /备份完成/);
  assert.ok(existsSync(path.join(destination, "complete.json")));
  assert.ok(existsSync(path.join(destination, "data", "config.json")));
  assert.equal(existsSync(path.join(destination, "data", "store.json")), false);

  const target = path.join(scratch, "cli-restored");
  const revocations = path.join(scratch, "revocations.jsonl");
  await writeFile(revocations, "", { mode: 0o600 });
  const restored = spawnSync(
    process.execPath,
    [restoreCli, destination, target, "--revocations", revocations],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.equal(restored.status, 0, restored.stderr);
  assert.match(restored.stdout, /恢复完成/);
  const state = JSON.parse(
    await readFile(path.join(target, "data", "restore-state.json"), "utf8"),
  );
  assert.equal(state.version, 2);
  assert.equal(state.outboundDisabled, true);
  assert.equal(state.governance.status, "complete");
  assert.equal(state.governance.error, null);

  const overwritten = spawnSync(
    process.execPath,
    [restoreCli, destination, target, "--revocations", revocations],
    { cwd: projectRoot, encoding: "utf8" },
  );
  assert.equal(overwritten.status, 1);
  assert.match(overwritten.stderr, /TARGET_EXISTS/);
});
