import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createBackupManager } from "../../src/storage/backup-manager.js";
import { SqliteStorage } from "../../src/storage/sqlite.js";

import { api, createFixture } from "./fixture.js";

function createManager() {
  const requests = [];
  const uploads = [];
  const validates = [];
  return {
    requests,
    uploads,
    validates,
    manager: {
      async status() {
        return {
          enabled: true,
          timezone: "Asia/Shanghai",
          lines: {
            interval: { keep: 5, lastSuccess: null, nextAt: 1760001800000, lastError: null },
            daily: { keep: 7, lastSuccess: null, nextAt: null, lastError: null },
            monthly: { keep: 12, lastSuccess: null, nextAt: null, lastError: null },
          },
          jobs: [],
          snapshots: [],
          offsite: { configured: false, status: "not_configured" },
          lastRestoreValidation: null,
        };
      },
      async request(options) {
        requests.push(options);
        return { jobId: "job-1", state: "queued" };
      },
      async upload(options) {
        uploads.push(options);
        return { resourceId: "resource-1" };
      },
      async validate(options) {
        validates.push(options);
        return { valid: true, backupId: options.resourceId, reason: null };
      },
    },
  };
}

test("备份状态、手动请求、受控上传与资源校验走真实 manager 契约", async (t) => {
  const { manager, requests, uploads, validates } = createManager();
  const app = await createFixture(t, { backupManager: manager });

  const statusResponse = await api(app.base, app.token, "GET", "/api/backups");
  assert.equal(statusResponse.status, 200);
  const status = await statusResponse.json();
  assert.equal(status.ok, true);
  assert.equal(status.enabled, true);
  assert.equal(status.timezone, "Asia/Shanghai");
  assert.equal(status.lines.interval.keep, 5);
  assert.equal(status.lines.daily.keep, 7);
  assert.equal(status.lines.monthly.keep, 12);
  assert.equal(status.offsite.configured, false);

  const manual = await api(app.base, app.token, "POST", "/api/backup", {});
  assert.equal(manual.status, 202);
  const queued = await manual.json();
  assert.equal(queued.ok, true);
  assert.equal(queued.jobId, "job-1");
  assert.equal(queued.state, "queued");
  assert.deepEqual(requests, [{ kind: "manual" }]);

  const invalidKind = await api(app.base, app.token, "POST", "/api/backup", {
    kind: "auto",
  });
  assert.equal(invalidKind.status, 400);
  assert.equal((await invalidKind.json()).code, "VALIDATION_ERROR");
  assert.equal(requests.length, 1);

  const noBody = await fetch(`${app.base}/api/backup`, {
    method: "POST",
    headers: { authorization: `Bearer ${app.token}` },
  });
  assert.equal(noBody.status, 202);
  assert.equal(requests.length, 2);

  const uploaded = await api(app.base, app.token, "POST", "/api/backup/uploads", {
    files: [{ path: "snapshot/db.sqlite", data: "c3FsaXRl" }],
  });
  assert.equal(uploaded.status, 200);
  assert.equal((await uploaded.json()).resourceId, "resource-1");
  assert.deepEqual(uploads, [
    { files: [{ path: "snapshot/db.sqlite", data: "c3FsaXRl" }] },
  ]);

  const emptyUpload = await api(app.base, app.token, "POST", "/api/backup/uploads", {
    files: [],
  });
  assert.equal(emptyUpload.status, 400);
  assert.equal((await emptyUpload.json()).code, "VALIDATION_ERROR");

  const validated = await api(app.base, app.token, "POST", "/api/restore/validate", {
    resourceId: "resource-1",
  });
  assert.equal(validated.status, 200);
  const validation = await validated.json();
  assert.equal(validation.ok, true);
  assert.equal(validation.result.valid, true);
  assert.deepEqual(validates, [{ resourceId: "resource-1" }]);

  const missingId = await api(app.base, app.token, "POST", "/api/restore/validate", {});
  assert.equal(missingId.status, 400);
  assert.equal((await missingId.json()).code, "VALIDATION_ERROR");
});

test("未装配备份模块时备份端点显式 503，不伪造成功", async (t) => {
  const app = await createFixture(t);
  const status = await api(app.base, app.token, "GET", "/api/backups");
  assert.equal(status.status, 503);
  assert.equal((await status.json()).code, "BACKUP_UNAVAILABLE");

  const manual = await api(app.base, app.token, "POST", "/api/backup", {});
  assert.equal(manual.status, 503);

  const validate = await api(app.base, app.token, "POST", "/api/restore/validate", {
    resourceId: "resource-1",
  });
  assert.equal(validate.status, 503);
});

test("备份端点仍受 Bearer 鉴权保护", async (t) => {
  const { manager } = createManager();
  const app = await createFixture(t, { backupManager: manager });
  const anonymous = await fetch(`${app.base}/api/backups`);
  assert.equal(anonymous.status, 401);
  const wrong = await api(app.base, "wrong-token-value", "GET", "/api/backups");
  assert.equal(wrong.status, 401);
});

function silentLogger() {
  return { info() {}, warn() {}, error() {} };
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
      } else if (entry.isFile()) {
        files.push({
          path: relative,
          data: (await readFile(absolute)).toString("base64"),
        });
      }
    }
  };
  await walk(directory, "");
  return files;
}

test("真实备份 manager 的上传与校验经 API 透出内层判定", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "alice-stage8-real-backup-"));
  const storage = new SqliteStorage(root);
  await storage.init();
  const config = {
    backup: {
      enabled: true,
      timezone: "Asia/Shanghai",
      intervalMinutes: 30,
      intervalKeep: 5,
      dailyKeep: 7,
      monthlyKeep: 12,
    },
  };
  const manager = createBackupManager({
    storage,
    root,
    stateRoot: root,
    getConfig: () => config,
    logger: silentLogger(),
  });
  t.after(async () => {
    await manager.close().catch(() => {});
    await storage.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const app = await createFixture(t, { backupManager: manager });

  const requested = await manager.request({ kind: "manual" });
  let status = await manager.status();
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const job = status.jobs.find((item) => item.jobId === requested.jobId);
    if (job && (job.state === "succeeded" || job.state === "failed")) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
    status = await manager.status();
  }
  const job = status.jobs.find((item) => item.jobId === requested.jobId);
  assert.equal(job?.state, "succeeded", JSON.stringify(job));
  const snapshotId = job.snapshotId ?? status.snapshots[0]?.id;
  assert.ok(snapshotId, JSON.stringify(status.snapshots));

  const files = await snapshotFiles(
    path.join(root, "data", "backups", "managed", snapshotId),
  );
  const uploaded = await api(app.base, app.token, "POST", "/api/backup/uploads", {
    files,
  });
  assert.equal(uploaded.status, 200);
  const uploadBody = await uploaded.json();
  assert.match(uploadBody.resourceId, /^upload-/);

  const validated = await api(app.base, app.token, "POST", "/api/restore/validate", {
    resourceId: uploadBody.resourceId,
  });
  assert.equal(validated.status, 200);
  const validation = await validated.json();
  // 外层 ok 只表示 HTTP 成功；真正的通过/失败判定必须在内层 result。
  assert.equal(validation.ok, true);
  assert.equal(validation.result.ok, true);
  assert.ok(validation.result.summary.entries > 0);
  assert.deepEqual(validation.result.errors, []);

  const missing = await api(app.base, app.token, "POST", "/api/restore/validate", {
    resourceId: "upload-20990101T000000Z-deadbeef",
  });
  assert.equal(missing.status, 200);
  const missingBody = await missing.json();
  assert.equal(missingBody.ok, true);
  assert.equal(missingBody.result.ok, false);
  assert.equal(missingBody.result.errors[0].code, "UPLOAD_EXPIRED");
});
