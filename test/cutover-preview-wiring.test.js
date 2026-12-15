// T12 12-Cutover 最小接线测试：仅使用 T12 临时根与合成旧记忆行；
// 不启动服务、不读取真实 data/napcat/凭据、不联网、不执行真实切换或恢复。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { createMigrationPreviewProvider } from "../src/index.js";
import { CutoverService } from "../src/cutover/service.js";
import { MemoryService } from "../src/memory/service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "20261215-clotho-v2-impl",
  "T12",
  "tmp",
);
const NOW = Date.UTC(2026, 11, 15, 0, 0, 0);
const GROUP_AUDIENCE = Object.freeze({ kind: "group", routeId: "route-group-t12" });

function makeTempDir(prefix = "cutover-preview-") {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, prefix));
}

async function createCase(t) {
  const dir = makeTempDir();
  const storage = new SqliteStorage(dir);
  await storage.init();
  const memoryService = new MemoryService({ storage, now: () => NOW });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, storage, memoryService };
}

test("T12 迁移预览提供者复用 MemoryStore 只读统计，经 CutoverService 返回真实预览", async (t) => {
  const { dir, storage, memoryService } = await createCase(t);
  storage.main
    .prepare(
      `INSERT INTO store_memories
        (key, id, text, type, importance, source, created_at, updated_at,
         last_accessed_at, status, version, audience_json)
       VALUES (?, ?, ?, 'fact', 6, 'auto', ?, ?, ?, ?, 1, ?)`,
    )
    .run(
      "legacy-scope",
      "legacy-deleted-t12",
      "已删除旧内容",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
      "deleted",
      JSON.stringify(GROUP_AUDIENCE),
    );

  const provider = createMigrationPreviewProvider(memoryService);
  assert.equal(typeof provider, "function");
  const preview = await provider({});
  assert.equal(preview.oldSource, "store_memories");
  assert.equal(preview.oldRows, 1);
  assert.equal(preview.alreadyMapped, 0);
  assert.equal(preview.imported, 0);
  assert.equal(preview.held, 0);
  assert.equal(preview.blocked, 1);
  assert.equal(preview.items.length, 1);
  assert.equal(preview.items[0].oldId, "legacy-deleted-t12");
  assert.equal(preview.items[0].disposition, "blocked");
  assert.equal(preview.items[0].reason, "legacy_deleted");
  assert.equal(
    preview.imported + preview.held + preview.blocked + preview.alreadyMapped,
    preview.oldRows,
  );

  const service = new CutoverService({
    root: dir,
    controlDir: path.join(dir, "control"),
    providers: { previewMigration: provider },
    now: () => NOW,
  });
  const result = await service.previewMigration({});
  assert.equal(result.ok, true);
  assert.equal(result.value.preview.oldRows, 1);
  assert.equal(result.value.preview.blocked, 1);
  assert.equal(result.value.preview.items[0].reason, "legacy_deleted");

  const mapped = Number(
    storage.main.prepare("SELECT COUNT(*) AS n FROM mem_legacy_map").get().n,
  );
  const objects = Number(
    storage.main.prepare("SELECT COUNT(*) AS n FROM mem_objects").get().n,
  );
  assert.equal(mapped, 0);
  assert.equal(objects, 0);
});

test("T12 缺少预览接口时保持明确的不可用结果，不伪造空预览", async (t) => {
  const dir = makeTempDir("cutover-preview-missing-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(createMigrationPreviewProvider(null), null);
  assert.equal(createMigrationPreviewProvider({ store: {} }), null);

  const service = new CutoverService({
    root: dir,
    controlDir: path.join(dir, "control"),
    now: () => NOW,
  });
  const result = await service.previewMigration({});
  assert.equal(result.ok, false);
  assert.equal(result.code, "MIGRATION_PREVIEW_UNAVAILABLE");
});

test("T12 index.js 主装配已切到 gateway 导入并接入迁移预览提供者", () => {
  const source = readFileSync(path.join(REPO_ROOT, "src", "index.js"), "utf8");
  assert.match(source, /from "\.\/gateway\/delivery\.js";/);
  assert.match(source, /from "\.\/gateway\/typing\.js";/);
  assert.equal(source.includes('from "./compat/delivery.js"'), false);
  assert.equal(source.includes('from "./compat/typing.js"'), false);
  assert.equal(source.includes('from "./compat/conversation.js"'), true);
  assert.equal(source.includes('from "./compat/memory.js"'), true);
  assert.equal(source.includes('from "./compat/profile.js"'), true);
  assert.equal(source.includes("createMigrationPreviewProvider(memoryService)"), true);
  assert.equal(source.includes("previewMigration: migrationPreview"), true);
  const memoryIndex = source.indexOf("const memoryService = createMemoryService(");
  const cutoverIndex = source.indexOf("new CutoverService({");
  assert.equal(memoryIndex >= 0, true);
  assert.equal(cutoverIndex > memoryIndex, true);
});
