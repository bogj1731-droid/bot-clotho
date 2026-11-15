/**
 * 阶段8：三线完整备份管理器/受控上传校验的隔离合成测试。
 *
 * 全部数据只写在 .harness/runs/20261115-stage8-console/T01/tmp 下的临时
 * 目录；注入时钟与临时状态根，不等待真实日/月，不接触真实 data、NapCat、
 * 账号或网络。备份内容、恢复与迁移均复用 src/storage/backup.js 等既有权威。
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createBackupManager } from "../src/storage/backup-manager.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, "..");
// 本任务自己的临时目录是唯一 scratch 根。
const taskDir = path.join(
  projectRoot,
  ".harness/runs/20261115-stage8-console/T01/tmp",
);
await mkdir(taskDir, { recursive: true });

const cliEnv = {
  ...process.env,
  TMPDIR: taskDir,
  TMP: taskDir,
  TEMP: taskDir,
};

async function makeScratch(t, prefix) {
  const directory = await mkdtemp(path.join(taskDir, prefix));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  return directory;
}

function createClock(iso) {
  let current = Date.parse(iso);
  return {
    now: () => current,
    set(nextIso) {
      current = Date.parse(nextIso);
    },
  };
}

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
}

function backupConfig(overrides = {}) {
  return {
    backup: {
      enabled: true,
      timezone: "Asia/Shanghai",
      intervalMinutes: 30,
      intervalKeep: 5,
      dailyKeep: 7,
      monthlyKeep: 12,
      ...overrides,
    },
  };
}

function createManager(fixture, { clock, config, setIntervalImpl, clearIntervalImpl }) {
  return createBackupManager({
    storage: fixture.storage,
    root: fixture.root,
    stateRoot: fixture.root,
    getConfig: () => config,
    logger: silentLogger(),
    now: clock.now,
    setIntervalImpl,
    clearIntervalImpl,
  });
}

async function waitForJob(manager, jobId) {
  for (let attempt = 0; attempt < 1200; attempt += 1) {
    const status = await manager.status();
    const job = status.jobs.find((item) => item.jobId === jobId);
    if (job && (job.state === "succeeded" || job.state === "failed")) {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`任务未在限定时间内结束：${jobId}`);
}

function findSnapshot(status, id) {
  return status.snapshots.find((snapshot) => snapshot.id === id);
}

async function snapshotFiles(directory) {
  const files = [];
  const walk = async (current, prefix) => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(absolute, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      files.push({
        path: relative,
        data: (await readFile(absolute)).toString("base64"),
      });
    }
  };
  await walk(directory, "");
  return files;
}

const SYNTHETIC_LEGACY = {
  version: 2,
  conversations: {
    "onebot:local:user-1": [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ],
  },
  memories: {
    "onebot:user-1": [
      {
        id: "m1",
        text: "喜欢猫",
        type: "fact",
        importance: 5,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  },
};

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
    backup: {
      enabled: true,
      timezone: "Asia/Shanghai",
      intervalMinutes: 30,
      intervalKeep: 5,
      dailyKeep: 7,
      monthlyKeep: 12,
    },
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
    ).run(
      "plan-1",
      "turn-1",
      null,
      "route-1",
      0,
      0,
      "debug-session-1",
      "planned",
      now,
    );
    const insertUnit = db.prepare(
      "INSERT INTO delivery_units (id, plan_id, ordinal, kind, payload_json, status, platform_message_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insertUnit.run("unit-sending", "plan-1", 0, "text", '{"text":"first"}', "sending", null, now);
    insertUnit.run("unit-pending", "plan-1", 1, "text", '{"text":"second"}', "pending", null, now);
    insertUnit.run("unit-sent", "plan-1", 2, "text", '{"text":"third"}', "sent", "pm-1", now);
    const insertAttempt = db.prepare(
      "INSERT INTO delivery_attempts (id, unit_id, attempt_no, started_at, finished_at, status, error_code) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    insertAttempt.run("attempt-sending", "unit-sending", 1, now, null, "sending", null);
    insertAttempt.run("attempt-sent", "unit-sent", 1, now, now, "sent", null);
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
  // 新资源服务管理的媒体文件（不在旧表情库内）。
  await mkdir(path.join(root, "data", "resources", "files"), {
    recursive: true,
    mode: 0o700,
  });
  await writeFile(
    path.join(root, "data", "resources", "files", "res-1.txt"),
    "resource-1\n",
  );
  // 空撤权日志：恢复后仍需显式重放治理。
  await writeFile(path.join(root, "data", "revocations.jsonl"), "", {
    mode: 0o600,
  });
  // 遗留 store.json 明确不应进入完整备份。
  await writeFile(
    path.join(root, "data", "store.json"),
    `${JSON.stringify({ version: 2, legacy: true }, null, 2)}\n`,
  );
  // 旧备份域里的未知文件/目录不属于本管理器，绝不能被递归打包或清理。
  await mkdir(path.join(root, "data", "backups"), { recursive: true });
  await writeFile(
    path.join(root, "data", "backups", "unknown-old.json"),
    "{}\n",
  );

  return { root, storage, close, now };
}

function managedRootOf(root) {
  return path.join(root, "data", "backups", "managed");
}

function stagingRootOf(root) {
  return path.join(root, ".backup-managed-staging");
}

test("三线到期：自然日/月初边界、共享引用与保留清理", async (t) => {
  const fixture = await createFixture(t);
  const clock = createClock("2026-11-16T00:00:00+08:00");
  const config = backupConfig({ intervalKeep: 2, dailyKeep: 2, monthlyKeep: 2 });
  const manager = createManager(fixture, { clock, config });
  t.after(async () => {
    await manager.close();
  });

  // 旧备份域的未知目录必须保留。
  const foreign = path.join(managedRootOf(fixture.root), "legacy-foreign");
  await mkdir(foreign, { recursive: true });
  await writeFile(path.join(foreign, "sentinel.txt"), "keep\n");

  const first = await manager.tick();
  assert.equal(first.snapshots.length, 1);
  assert.equal(first.snapshots[0].kind, "auto");
  assert.deepEqual(first.snapshots[0].lines, ["interval", "daily", "monthly"]);
  assert.equal(first.lines.interval.lastSuccess, clock.now());
  assert.equal(
    first.lines.interval.nextAt,
    Date.parse("2026-11-16T00:30:00+08:00"),
  );
  assert.equal(
    first.lines.daily.nextAt,
    Date.parse("2026-11-17T00:00:00+08:00"),
  );
  assert.equal(
    first.lines.monthly.nextAt,
    Date.parse("2026-12-01T00:00:00+08:00"),
  );
  const firstId = first.snapshots[0].id;

  clock.set("2026-11-16T00:30:00+08:00");
  const second = await manager.tick();
  assert.equal(second.snapshots.length, 2);
  const secondId = second.snapshots[0].id;

  clock.set("2026-11-16T01:00:00+08:00");
  const third = await manager.tick();
  assert.equal(third.snapshots.length, 3);
  const thirdId = third.snapshots[0].id;
  // interval 只保留最新两条成功引用；该快照仍被日/月线引用，不能删除。
  assert.deepEqual(findSnapshot(third, firstId).lines, ["daily", "monthly"]);
  assert.equal(
    existsSync(path.join(managedRootOf(fixture.root), firstId)),
    true,
  );

  // 次日零点：daily 与 interval 同时到期 → 同一快照被两条线共享。
  clock.set("2026-11-17T00:00:00+08:00");
  const fourth = await manager.tick();
  assert.deepEqual(fourth.snapshots[0].lines, ["interval", "daily"]);
  assert.equal(fourth.lines.daily.lastSuccess, clock.now());
  assert.equal(
    fourth.lines.daily.nextAt,
    Date.parse("2026-11-18T00:00:00+08:00"),
  );
  // interval 轮转后第二份快照已无任何引用，随索引一起清理。
  assert.equal(findSnapshot(fourth, secondId), undefined);
  assert.equal(
    existsSync(path.join(managedRootOf(fixture.root), secondId)),
    false,
  );
  assert.equal(existsSync(path.join(managedRootOf(fixture.root), firstId)), true);

  // 月初：自然月边界而不是固定 30 天。
  clock.set("2026-12-01T00:00:00+08:00");
  const fifth = await manager.tick();
  assert.deepEqual(fifth.snapshots[0].lines, [
    "interval",
    "daily",
    "monthly",
  ]);
  assert.equal(fifth.lines.monthly.lastSuccess, clock.now());
  assert.equal(
    fifth.lines.monthly.nextAt,
    Date.parse("2027-01-01T00:00:00+08:00"),
  );
  assert.equal(fifth.snapshots.length, 3);
  // 第一份快照只剩 monthly 引用，保留；第三份已无引用，删除。
  assert.deepEqual(findSnapshot(fifth, firstId).lines, ["monthly"]);
  assert.equal(findSnapshot(fifth, thirdId), undefined);
  assert.equal(
    existsSync(path.join(managedRootOf(fixture.root), thirdId)),
    false,
  );
  assert.equal(existsSync(path.join(foreign, "sentinel.txt")), true);

  // 公开状态不含宿主绝对路径、秘密或 manifest 原文。
  const serialized = JSON.stringify(fifth);
  assert.equal(serialized.includes(fixture.root), false);
  assert.equal(serialized.includes("sk-synthetic"), false);
  assert.equal(serialized.includes("manifest.json"), false);
  assert.deepEqual(fifth.offsite, {
    configured: false,
    status: "not_configured",
  });
  assert.equal(fifth.lastRestoreValidation, null);
  await manager.close();
});

test("生成失败保留旧快照、不计成功、退避重试且成功后才轮转", async (t) => {
  const fixture = await createFixture(t);
  const clock = createClock("2027-02-01T00:00:00+08:00");
  const config = backupConfig({ intervalKeep: 1 });
  const manager = createManager(fixture, { clock, config });
  t.after(async () => {
    await manager.close();
  });

  const first = await manager.tick();
  const firstId = first.snapshots[0].id;
  const managedRoot = managedRootOf(fixture.root);
  assert.equal(existsSync(path.join(managedRoot, firstId)), true);

  // 注入一次性写屏障失败（只在测试进程内替换实例方法，不改生产代码）。
  const originalBarrier = fixture.storage.withWriteBarrier.bind(fixture.storage);
  let failNext = true;
  fixture.storage.withWriteBarrier = (operation) => {
    if (failNext) {
      failNext = false;
      return Promise.reject(new Error("synthetic barrier failure"));
    }
    return originalBarrier(operation);
  };
  t.after(() => {
    fixture.storage.withWriteBarrier = originalBarrier;
  });

  clock.set("2027-02-01T00:30:00+08:00");
  const failed = await manager.tick();
  assert.equal(failed.jobs[0].state, "failed");
  assert.equal(failed.jobs[0].error.code, "BACKUP_FAILED");
  assert.equal(failed.lines.interval.lastError.code, "BACKUP_FAILED");
  assert.equal(failed.lines.interval.lastError.at, clock.now());
  assert.equal(failed.lines.interval.lastSuccess, first.lines.interval.lastSuccess);
  // 失败不删旧、不新增成功快照，暂存目录也清理干净。
  assert.equal(failed.snapshots.length, 1);
  assert.equal(existsSync(path.join(managedRoot, firstId)), true);
  assert.deepEqual(await readdir(stagingRootOf(fixture.root)), []);
  // 状态与错误信息不含宿主绝对路径。
  assert.equal(JSON.stringify(failed).includes(fixture.root), false);

  // 退避：30 分钟内不再重试（不会每个 tick 都重复造任务）。
  clock.set("2027-02-01T00:45:00+08:00");
  const beforeRetry = await manager.tick();
  assert.equal(beforeRetry.jobs.length, failed.jobs.length);

  clock.set("2027-02-01T01:00:00+08:00");
  const retried = await manager.tick();
  assert.equal(retried.jobs[0].state, "succeeded");
  assert.equal(retried.lines.interval.lastError, null);
  assert.equal(retried.lines.interval.lastSuccess, clock.now());
  assert.equal(retried.snapshots.length, 2);
  // 成功引用写入后 interval keep=1：旧快照的 interval 引用被摘掉，但因
  // 仍被 daily/monthly 引用而继续保留。
  assert.deepEqual(findSnapshot(retried, firstId).lines, ["daily", "monthly"]);
  assert.equal(existsSync(path.join(managedRoot, firstId)), true);

  // 受控移动守卫：managed 目录被换成指向状态根外的符号链接时必须失败，
  // 且外部目录不受影响。
  const outside = path.join(path.dirname(fixture.root), "outside-managed");
  await mkdir(outside, { recursive: true });
  await writeFile(path.join(outside, "sentinel.txt"), "outside\n");
  await rename(managedRoot, `${managedRoot}-real`);
  await symlink(outside, managedRoot);
  clock.set("2027-02-02T00:00:00+08:00");
  const blocked = await manager.tick();
  assert.equal(blocked.jobs[0].state, "failed");
  assert.equal(blocked.jobs[0].error.code, "BACKUP_MOVE_FAILED");
  assert.deepEqual(await readdir(outside), ["sentinel.txt"]);
  assert.deepEqual(await readdir(stagingRootOf(fixture.root)), []);
});

test("手动请求串行、start 只建一个 timer、close 等待队列并拒绝新请求", async (t) => {
  const fixture = await createFixture(t);
  const clock = createClock("2027-03-01T00:00:00+08:00");
  const config = backupConfig();
  const timers = [];
  const cleared = [];
  const manager = createManager(fixture, {
    clock,
    config,
    setIntervalImpl: (callback, ms) => {
      const handle = { callback, ms, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearIntervalImpl: (handle) => {
      cleared.push(handle);
    },
  });
  t.after(async () => {
    await manager.close();
  });

  const before = await manager.status();
  assert.equal(before.lines.interval.lastSuccess, null);

  await manager.start();
  await manager.start();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 60_000);

  const requested = await manager.request();
  assert.equal(typeof requested.jobId, "string");
  assert.ok(["queued", "running"].includes(requested.state));
  assert.notEqual(requested.state, "succeeded");

  const afterManual = await waitForJob(manager, requested.jobId);
  const manualJob = afterManual.jobs.find(
    (job) => job.jobId === requested.jobId,
  );
  assert.equal(manualJob.state, "succeeded");
  assert.equal(manualJob.kind, "manual");
  assert.ok(manualJob.snapshotId.startsWith("manual-"));
  const manualSnapshot = afterManual.snapshots.find(
    (snapshot) => snapshot.id === manualJob.snapshotId,
  );
  assert.equal(manualSnapshot.kind, "manual");
  assert.deepEqual(manualSnapshot.lines, []);
  // 手动快照不推进三线成功时间。
  const autoJob = afterManual.jobs.find((job) => job.kind === "auto");
  assert.equal(autoJob.state, "succeeded");
  assert.equal(afterManual.lines.interval.lastSuccess, autoJob.completedAt);

  await assert.rejects(
    () => manager.request({ kind: "auto" }),
    (error) => error.code === "BACKUP_KIND_UNSUPPORTED",
  );

  // close 必须等待已排队的任务完成，再停止 timer。
  const pending = await manager.request();
  await manager.close();
  assert.equal(cleared.length, 1);
  const closedStatus = await manager.status();
  const pendingJob = closedStatus.jobs.find(
    (job) => job.jobId === pending.jobId,
  );
  assert.equal(pendingJob.state, "succeeded");
  await assert.rejects(
    () => manager.request(),
    (error) => error.code === "BACKUP_MANAGER_CLOSED",
  );
  await assert.rejects(
    () => manager.upload({ files: [{ path: "manifest.json", data: "e30=" }] }),
    (error) => error.code === "BACKUP_MANAGER_CLOSED",
  );

  const snapshotCount = closedStatus.snapshots.length;
  const jobCount = closedStatus.jobs.length;
  const afterClosedTick = await manager.tick();
  assert.equal(afterClosedTick.snapshots.length, snapshotCount);
  assert.equal(afterClosedTick.jobs.length, jobCount);
});

test("停用期间不轮转不补造，手动快照永不进入自动保留清理", async (t) => {
  const fixture = await createFixture(t);
  const clock = createClock("2027-05-01T00:00:00+08:00");
  const config = backupConfig({
    enabled: false,
    intervalKeep: 1,
    dailyKeep: 1,
    monthlyKeep: 1,
  });
  const manager = createManager(fixture, { clock, config });
  t.after(async () => {
    await manager.close();
  });

  const disabled = await manager.tick();
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.snapshots.length, 0);
  assert.equal(disabled.jobs.length, 0);
  assert.equal(disabled.lines.interval.lastSuccess, null);
  assert.equal(disabled.lines.interval.nextAt, clock.now());

  // 重新启用后先做一次手动快照，再让自动三线按 keep=1 轮转。
  config.backup.enabled = true;
  const manualRequest = await manager.request();
  const afterManual = await waitForJob(manager, manualRequest.jobId);
  const manualJob = afterManual.jobs.find(
    (job) => job.jobId === manualRequest.jobId,
  );
  assert.equal(manualJob.state, "succeeded");
  const manualId = manualJob.snapshotId;

  clock.set("2027-05-01T00:30:00+08:00");
  await manager.tick();
  clock.set("2027-05-01T01:00:00+08:00");
  const auto2 = await manager.tick();
  const auto2Id = auto2.snapshots[0].id;
  assert.equal(findSnapshot(auto2, manualId).kind, "manual");

  // 次日零点：日线也轮转，旧快照只保留 monthly 引用。
  clock.set("2027-05-02T00:00:00+08:00");
  const day2 = await manager.tick();
  assert.equal(findSnapshot(day2, manualId).kind, "manual");
  assert.equal(findSnapshot(day2, auto2Id), undefined);

  // 自然月初：monthly 引用释放，最早的自动快照才被删除；手动快照保留。
  clock.set("2027-06-01T00:00:00+08:00");
  const month = await manager.tick();
  assert.equal(findSnapshot(month, manualId).kind, "manual");
  assert.equal(existsSync(path.join(managedRootOf(fixture.root), manualId)), true);
  assert.equal(month.snapshots.length, 2);

  // 再次停用：到期也不生成、不删除、不推进成功时间。
  config.backup.enabled = false;
  const beforeDisable = (await manager.status()).lines.interval.lastSuccess;
  clock.set("2027-06-01T00:30:00+08:00");
  const disabledAgain = await manager.tick();
  assert.equal(disabledAgain.enabled, false);
  assert.equal(disabledAgain.jobs.length, month.jobs.length);
  assert.equal(disabledAgain.lines.interval.lastSuccess, beforeDisable);
  assert.equal(disabledAgain.snapshots.length, month.snapshots.length);
});

test("受控上传只接受 files 与资源 ID，校验失败/过期诚实报告", async (t) => {
  const fixture = await createFixture(t);
  const clock = createClock("2027-04-01T00:00:00+08:00");
  const config = backupConfig();
  const manager = createManager(fixture, { clock, config });
  t.after(async () => {
    await manager.close();
  });

  const status = await manager.tick();
  const snapshot = status.snapshots[0];
  const managedRoot = managedRootOf(fixture.root);
  const snapshotDir = path.join(managedRoot, snapshot.id);
  const files = await snapshotFiles(snapshotDir);
  const manifest = JSON.parse(
    await readFile(path.join(snapshotDir, "manifest.json"), "utf8"),
  );
  assert.equal(files.length, manifest.entries.length + 2);
  assert.ok(files.some((file) => file.path === "manifest.json"));
  assert.ok(files.some((file) => file.path === "complete.json"));
  assert.ok(
    files.some((file) => file.path === "data/resources/files/res-1.txt"),
  );

  const uploaded = await manager.upload({ files });
  assert.match(uploaded.resourceId, /^upload-\d{8}T\d{6}Z-[0-9a-f]{8}$/);

  const validated = await manager.validate({
    resourceId: uploaded.resourceId,
  });
  assert.equal(validated.ok, true);
  assert.equal(validated.summary.entries, manifest.entries.length);
  assert.equal(validated.summary.mainDb, 1);
  assert.deepEqual(validated.summary.yearDbs, [2026]);
  assert.equal(validated.summary.resources, 5);
  assert.equal(validated.summary.config, true);
  assert.equal(validated.summary.createdAt, manifest.createdAt);
  assert.deepEqual(validated.errors, []);
  // 校验摘要不含宿主路径、秘密或 manifest 原文。
  const serialized = JSON.stringify(validated);
  assert.equal(serialized.includes(fixture.root), false);
  assert.equal(serialized.includes("sk-synthetic"), false);
  assert.equal(serialized.includes("manifest.json"), false);

  const managerStatus = await manager.status();
  assert.equal(managerStatus.lastRestoreValidation.ok, true);
  assert.equal(
    managerStatus.lastRestoreValidation.resourceId,
    uploaded.resourceId,
  );

  // 拒绝越界/绝对/重复路径、缺完成标记与非 base64 内容；不接受客户端路径。
  const base64Of = (text) => Buffer.from(text).toString("base64");
  const withExtra = (extra) => [...files, extra];
  await assert.rejects(
    () => manager.upload({ files: withExtra({ path: "../escape.txt", data: base64Of("x") }) }),
    (error) => error.code === "UPLOAD_INVALID_PATH",
  );
  await assert.rejects(
    () => manager.upload({ files: withExtra({ path: "/etc/passwd", data: base64Of("x") }) }),
    (error) => error.code === "UPLOAD_INVALID_PATH",
  );
  await assert.rejects(
    () => manager.upload({ files: withExtra(files[0]) }),
    (error) => error.code === "UPLOAD_INVALID_PATH",
  );
  await assert.rejects(
    () =>
      manager.upload({
        files: files.filter((file) => file.path !== "complete.json"),
      }),
    (error) => error.code === "UPLOAD_INCOMPLETE",
  );
  await assert.rejects(
    () =>
      manager.upload({
        files: [
          ...files.filter((file) => file.path !== "manifest.json"),
          { path: "manifest.json", data: "not base64!" },
        ],
      }),
    (error) => error.code === "UPLOAD_INVALID_DATA",
  );
  await assert.rejects(
    () => manager.upload({ files: [] }),
    (error) => error.code === "INVALID_UPLOAD_FILES",
  );

  // 未知 ID 与客户端路径都按过期处理，绝不据此打开宿主路径。
  const unknown = await manager.validate({
    resourceId: "upload-20260101T000000Z-deadbeef",
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.errors[0].code, "UPLOAD_EXPIRED");
  const pathInput = await manager.validate({ resourceId: snapshotDir });
  assert.equal(pathInput.ok, false);
  assert.equal(pathInput.errors[0].code, "UPLOAD_EXPIRED");

  const uploadsRoot = path.join(fixture.root, "data", "backups", "uploads");
  const keeper = path.join(uploadsRoot, "keep-me");
  await mkdir(keeper, { recursive: true });
  await writeFile(path.join(keeper, "sentinel.txt"), "keep\n");

  // 重启（新实例）后上传索引只在内存里，诚实过期并清理受控上传域。
  const second = createManager(fixture, { clock, config });
  t.after(async () => {
    await second.close();
  });
  const afterRestart = await second.validate({
    resourceId: uploaded.resourceId,
  });
  assert.equal(afterRestart.ok, false);
  assert.equal(afterRestart.errors[0].code, "UPLOAD_EXPIRED");
  assert.equal(
    existsSync(path.join(uploadsRoot, uploaded.resourceId)),
    false,
  );
  assert.equal(existsSync(path.join(keeper, "sentinel.txt")), true);

  const gone = await manager.validate({ resourceId: uploaded.resourceId });
  assert.equal(gone.ok, false);
  assert.equal(gone.errors[0].code, "BACKUP_NOT_FOUND");
});

test("CLI 完整清单备份→治理禁发恢复→隔离迁移旧 store.json 幂等", async (t) => {
  const fixture = await createFixture(t);
  await fixture.close();
  const scratch = await makeScratch(t, "cli-");
  const backupCli = path.join(projectRoot, "scripts", "backup.js");
  const restoreCli = path.join(projectRoot, "scripts", "restore.js");
  const migrateCli = path.join(projectRoot, "scripts", "migrate-legacy.js");
  const destination = path.join(scratch, "full-backup");

  const backedUp = spawnSync(
    process.execPath,
    [backupCli, fixture.root, destination, "--offline"],
    { cwd: projectRoot, encoding: "utf8", env: cliEnv },
  );
  assert.equal(backedUp.status, 0, backedUp.stderr);
  assert.match(backedUp.stdout, /备份完成/);
  assert.equal(existsSync(path.join(destination, "complete.json")), true);
  assert.equal(
    existsSync(path.join(destination, "data", "resources", "files", "res-1.txt")),
    true,
  );

  const manifest = JSON.parse(
    await readFile(path.join(destination, "manifest.json"), "utf8"),
  );
  const manifestPaths = manifest.entries.map((entry) => entry.path);
  for (const expected of [
    "data/main.sqlite",
    "data/events/2026.sqlite",
    "data/config.json",
    "data/revocations.jsonl",
    "data/stickers/index.json",
    "data/stickers/files/emoji-1.json",
    "data/resources/files/res-1.txt",
    "data/autonomy.json",
  ]) {
    assert.ok(manifestPaths.includes(expected), `缺少 ${expected}`);
  }
  assert.equal(manifestPaths.includes("data/store.json"), false);
  assert.equal(
    manifestPaths.some((relative) => relative.startsWith("data/backups/")),
    false,
  );

  // 备份里的配置已脱敏且外发暂停。
  const backupConfigText = await readFile(
    path.join(destination, "data", "config.json"),
    "utf8",
  );
  assert.equal(backupConfigText.includes("sk-synthetic"), false);
  const sanitized = JSON.parse(backupConfigText);
  assert.equal(sanitized.policy.paused, true);
  assert.equal(sanitized.ai.maxTokens, 512);

  // 恢复到临时目录 + 重放撤权治理；恢复后默认禁发。
  const target = path.join(scratch, "restored");
  const revocations = path.join(fixture.root, "data", "revocations.jsonl");
  const restoredRun = spawnSync(
    process.execPath,
    [restoreCli, destination, target, "--revocations", revocations],
    { cwd: projectRoot, encoding: "utf8", env: cliEnv },
  );
  assert.equal(restoredRun.status, 0, restoredRun.stderr);
  assert.match(restoredRun.stdout, /恢复完成/);
  const marker = JSON.parse(
    await readFile(path.join(target, "data", "restore-state.json"), "utf8"),
  );
  assert.equal(marker.version, 2);
  assert.equal(marker.outboundDisabled, true);
  assert.equal(marker.governance.status, "complete");
  assert.equal(marker.governance.error, null);

  assert.equal(existsSync(path.join(target, "manifest.json")), false);
  assert.equal(existsSync(path.join(target, "complete.json")), false);
  assert.equal(
    existsSync(path.join(target, "data", "resources", "files", "res-1.txt")),
    true,
  );
  assert.equal(
    await readFile(
      path.join(target, "data", "resources", "files", "res-1.txt"),
      "utf8",
    ),
    "resource-1\n",
  );
  const restoredConfig = JSON.parse(
    await readFile(path.join(target, "data", "config.json"), "utf8"),
  );
  assert.equal(restoredConfig.policy.paused, true);

  // 恢复后的主库：sending→unknown、pending→cancel、debug 会话清空。
  const main = new DatabaseSync(path.join(target, "data", "main.sqlite"), {
    readOnly: true,
  });
  try {
    const units = Object.fromEntries(
      main
        .prepare("SELECT id, status FROM delivery_units")
        .all()
        .map((row) => [row.id, row.status]),
    );
    assert.equal(units["unit-sending"], "unknown");
    assert.equal(units["unit-pending"], "cancelled");
    assert.equal(units["unit-sent"], "sent");
    const plan = main
      .prepare("SELECT debug_session_id FROM delivery_plans WHERE id = 'plan-1'")
      .get();
    assert.equal(plan.debug_session_id, null);
  } finally {
    main.close();
  }

  // 隔离迁移：只在恢复出来的临时根里导入合成旧 store.json。
  await writeFile(
    path.join(target, "data", "store.json"),
    `${JSON.stringify(SYNTHETIC_LEGACY, null, 2)}\n`,
    { mode: 0o600 },
  );
  const importedRun = spawnSync(
    process.execPath,
    [migrateCli, "--offline", "--root", target],
    { cwd: projectRoot, encoding: "utf8", env: cliEnv },
  );
  assert.equal(importedRun.status, 0, importedRun.stderr);
  const imported = JSON.parse(importedRun.stdout);
  assert.equal(imported.ok, true);
  assert.equal(imported.status, "imported");
  assert.equal(imported.history, 2);
  assert.equal(imported.memories, 1);

  const repeatedRun = spawnSync(
    process.execPath,
    [migrateCli, "--offline", "--root", target],
    { cwd: projectRoot, encoding: "utf8", env: cliEnv },
  );
  assert.equal(repeatedRun.status, 0, repeatedRun.stderr);
  const repeated = JSON.parse(repeatedRun.stdout);
  assert.equal(repeated.ok, true);
  assert.equal(repeated.status, "duplicate");
  assert.equal(repeated.history, 0);
  assert.equal(repeated.memories, 0);
});
