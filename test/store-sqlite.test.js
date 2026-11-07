import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { test } from "node:test";

import { Store, validateData } from "../src/store.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { validateBackup, restoreBackup } from "../src/storage/backup.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { LedgerRepository } from "../src/modules/ledger/repository.js";
import { routeKey } from "../src/core/keys.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, "..");
const taskDir = path.join(
  projectRoot,
  ".harness",
  "runs",
  "20261107-compat",
  "T01",
  "tmp",
);
await mkdir(taskDir, { recursive: true });

let counter = 0;

function nextId(prefix) {
  counter += 1;
  return `${prefix}-${counter}`;
}

function makeRoute(overrides = {}) {
  return {
    platform: "onebot",
    namespace: "test",
    botAccountId: "bot-1",
    conversationType: "private",
    conversationId: nextId("conversation"),
    ...overrides,
  };
}

function makeEvent(route, text, { direction = "in", kind = "message" } = {}) {
  counter += 1;
  const now = Date.now();
  return {
    route,
    platformEventId: nextId("platform-event"),
    kind,
    direction,
    senderId: "sender-1",
    text,
    segments: [],
    occurredAt: now,
    receivedAt: now,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "epoch-1",
    sequence: counter,
    metadata: {},
  };
}

async function temporaryRoot(t, prefix = "store-") {
  const root = await mkdtemp(path.join(taskDir, prefix));
  return root;
}

async function openStore(t, { root = null, json = null } = {}) {
  const directory = root ?? (await temporaryRoot(t));
  if (json !== null) {
    await mkdir(path.join(directory, "data"), { recursive: true });
    await writeFile(
      path.join(directory, "data", "store.json"),
      `${JSON.stringify(json, null, 2)}\n`,
    );
  }
  const store = await new Store(directory).init();
  t.after(async () => {
    await store.close().catch(() => {});
    await rm(directory, { recursive: true, force: true });
  });
  return { root: directory, store };
}

async function seedInbound(store, route, text, options) {
  const result = await store.ledger.register(makeEvent(route, text, options));
  assert.equal(result.ok, true, result.message);
  return result.value.eventId;
}

function deliveryFor(store) {
  return new DeliveryRepository(store.storage);
}

async function createUnit(store, routeId, text) {
  const result = await deliveryFor(store).createPlan({
    routeId,
    units: [{ kind: "text", payload: { text } }],
  });
  assert.equal(result.ok, true, result.message);
  return result.value.unitIds[0];
}

async function seedSentUnit(store, routeId, text) {
  const delivery = deliveryFor(store);
  const unitId = await createUnit(store, routeId, text);
  const began = await delivery.begin(unitId);
  assert.equal(began.ok, true, began.message);
  const sent = await delivery.recordSent(unitId, {
    platformMessageId: nextId("platform-out"),
  });
  assert.equal(sent.ok, true, sent.message);
  return unitId;
}

async function exists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

test("append 只写事实/单元引用，history 由原正文投影且重复提交幂等", async (t) => {
  const { root, store } = await openStore(t);
  const route = makeRoute();
  const routeId = routeKey(route);
  const eventId = await seedInbound(store, route, "来自年库的入站正文");
  const unitId = await seedSentUnit(store, routeId, "来自投递单元的出站正文");

  await store.append(
    "opaque-conversation",
    [
      { role: "user", content: "调用方传入的旧正文不应持久化" },
      { role: "assistant", content: "调用方传入的旧回复不应持久化" },
    ],
    { sourceEventIds: [eventId], unitId },
  );

  const history = await store.history("opaque-conversation");
  assert.deepEqual(
    history.map((message) => ({ role: message.role, content: message.content })),
    [
      { role: "user", content: "来自年库的入站正文" },
      { role: "assistant", content: "来自投递单元的出站正文" },
    ],
  );

  const rows = store.storage.main
    .prepare(
      "SELECT role, kind, source_event_id, unit_id, content FROM store_history ORDER BY id",
    )
    .all();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => ({
      role: row.role,
      kind: row.kind,
      event: row.source_event_id,
      unit: row.unit_id,
      content: row.content,
    })),
    [
      {
        role: "user",
        kind: "event",
        event: eventId,
        unit: null,
        content: null,
      },
      {
        role: "assistant",
        kind: "delivery",
        event: null,
        unit: unitId,
        content: null,
      },
    ],
  );

  // 同一事件/单元重复提交不会产生重复历史。
  await store.append(
    "opaque-conversation",
    [{ role: "user" }, { role: "assistant" }],
    { sourceEventIds: [eventId], unitId },
  );
  assert.equal((await store.history("opaque-conversation")).length, 2);

  // 兼容层不再写 store.json。
  assert.equal(await exists(path.join(root, "data", "store.json")), false);

  await assert.rejects(
    store.append("opaque-conversation", [{ role: "user", content: "没有来源" }]),
    /真实入站事件/,
  );
  await assert.rejects(
    store.append("opaque-conversation", [{ role: "assistant", content: "没有单元" }]),
    /真实已发送单元/,
  );
  await assert.rejects(
    store.append(
      "opaque-conversation",
      [{ role: "system", content: "系统消息" }],
      { sourceEventIds: [eventId] },
    ),
    /只接受 user\/assistant/,
  );
});

test("append 拒绝未发送、未知和失败单元", async (t) => {
  const { store } = await openStore(t);
  const route = makeRoute();
  const routeId = routeKey(route);
  const eventId = await seedInbound(store, route, "入站");
  const delivery = deliveryFor(store);

  const pending = await createUnit(store, routeId, "待发送");
  await assert.rejects(
    store.append("k", [{ role: "assistant" }], { unitId: pending }),
    /已发送/,
  );
  assert.equal((await delivery.begin(pending)).ok, true);
  await assert.rejects(
    store.append("k", [{ role: "assistant" }], { unitId: pending }),
    /已发送/,
  );
  const failed = await delivery.recordFailure(pending, {
    code: "NETWORK",
    confirmedNotExecuted: true,
  });
  assert.equal(failed.ok, true, failed.message);
  await assert.rejects(
    store.append("k", [{ role: "assistant" }], { unitId: pending }),
    /已发送/,
  );

  // sending 在恢复时收敛为 unknown，同样不能提交历史。
  const sending = await createUnit(store, routeId, "恢复中的单元");
  assert.equal((await delivery.begin(sending)).ok, true);
  const recovered = await delivery.recover();
  assert.equal(recovered.ok, true, recovered.message);
  await assert.rejects(
    store.append("k", [{ role: "assistant" }], { unitId: sending }),
    /已发送|unknown/,
  );

  // 入站引用正常，证明前面失败没有留下半个引用。
  await store.append("k", [{ role: "user" }], { sourceEventIds: [eventId] });
  assert.equal((await store.history("k")).length, 1);
});

test("append 校验事件方向、同 route 与批量来源逐条提供", async (t) => {
  const { store } = await openStore(t);
  const routeA = makeRoute();
  const routeB = makeRoute();
  const eventA = await seedInbound(store, routeA, "A 的入站");
  const eventA2 = await seedInbound(store, routeA, "A 的第二条");
  const eventOut = await seedInbound(
    store,
    routeA,
    "A 的出站事件",
    { direction: "out" },
  );
  const eventB = await seedInbound(store, routeB, "B 的入站");
  const unitB = await seedSentUnit(store, routeKey(routeB), "B 的回复");

  await assert.rejects(
    store.append("mixed", [{ role: "user" }, { role: "assistant" }], {
      sourceEventIds: [eventA],
      unitId: unitB,
    }),
    /同一 route/,
  );
  await assert.rejects(
    store.append("outbound", [{ role: "user" }], {
      sourceEventIds: [eventOut],
    }),
    /入站/,
  );
  await assert.rejects(
    store.append(
      "batch",
      [{ role: "user" }, { role: "user" }],
      { sourceEventIds: [eventA] },
    ),
    /逐条/,
  );

  await store.append(
    "batch",
    [
      { role: "user", sourceEventIds: [eventA] },
      { role: "user", sourceEventIds: [eventA2] },
    ],
  );
  const history = await store.history("batch");
  assert.deepEqual(
    history.map((message) => message.content),
    ["A 的入站", "A 的第二条"],
  );
});

test("记忆在 SQLite 单主写：去重、排序、touch、剪枝、清除与 JSON 不回写", async (t) => {
  const { root, store } = await openStore(t);
  const initial = await store.remember("mem-key", "喜欢红茶", {
    type: "preference",
    importance: 3,
    source: "manual",
    now: "2026-01-01T00:00:00.000Z",
  });
  await store.remember("mem-key", "讨厌吵", {
    type: "preference",
    importance: 8,
    source: "manual",
    now: "2026-01-02T00:00:00.000Z",
  });
  const merged = await store.remember("mem-key", " 喜欢红茶 ", {
    type: "personal",
    importance: 6,
    source: "auto",
    now: "2026-01-03T00:00:00.000Z",
  });
  assert.equal(merged.id, initial.id);
  assert.equal(merged.text, "喜欢红茶");
  assert.equal(merged.importance, 6);
  assert.equal(merged.type, "personal");
  assert.equal(merged.source, "manual");

  const listed = await store.memories("mem-key");
  assert.deepEqual(
    listed.map((memory) => memory.text),
    ["讨厌吵", "喜欢红茶"],
  );

  const touched = await store.memories("mem-key", {
    touch: true,
    touchIntervalMs: 0,
  });
  assert.equal(touched.length, 2);
  assert.notEqual(touched[0].lastAccessedAt, listed[0].lastAccessedAt);

  for (let index = 0; index < 5; index += 1) {
    await store.remember("mem-key", `补充记忆 ${index}`, {
      importance: index + 1,
      maxMemories: 3,
    });
  }
  const pruned = await store.memories("mem-key");
  assert.equal(pruned.length, 3);
  assert.deepEqual(
    pruned.map((memory) => memory.text),
    ["讨厌吵", "喜欢红茶", "补充记忆 4"],
  );

  assert.equal(await store.forget("mem-key", initial.id), true);
  assert.equal(await store.forget("mem-key", initial.id), false);
  assert.equal(await store.clearMemories("mem-key"), 2);
  assert.deepEqual(await store.memoryScopes(), ["mem-key"]);
  assert.equal(await exists(path.join(root, "data", "store.json")), false);
});

test("旧 v1/v2 JSON 自动一次性迁移为 legacy_history，store.json 字节不变", async (t) => {
  const v1 = {
    version: 1,
    conversations: {
      "old-key": [
        { role: "user", content: "旧入站", at: "2025-01-01T00:00:00.000Z" },
        { role: "assistant", content: "旧回复", at: "2025-01-01T00:00:01.000Z" },
      ],
    },
    memories: {
      "old-key": [
        {
          id: "old-memory",
          text: "旧记忆",
          type: "fact",
          importance: 4,
          source: "manual",
          createdAt: "2025-01-01T00:00:00.000Z",
          updatedAt: "2025-01-01T00:00:00.000Z",
          lastAccessedAt: "2025-01-01T00:00:00.000Z",
        },
      ],
    },
  };
  const root = await temporaryRoot(t, "legacy-v1-");
  await mkdir(path.join(root, "data"), { recursive: true });
  const file = path.join(root, "data", "store.json");
  const raw = `${JSON.stringify(v1, null, 2)}\n`;
  await writeFile(file, raw);

  const store = await new Store(root).init();
  t.after(async () => {
    await store.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  assert.deepEqual(
    (await store.history("old-key")).map((message) => message.content),
    ["旧入站", "旧回复"],
  );
  assert.equal((await store.memories("old-key"))[0].text, "旧记忆");
  assert.equal(await readFile(file, "utf8"), raw);

  const rows = store.storage.main
    .prepare("SELECT kind, content, source_event_id, unit_id FROM store_history ORDER BY id")
    .all();
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => [row.kind, row.content, row.source_event_id, row.unit_id]),
    [
      ["legacy_history", "旧入站", null, null],
      ["legacy_history", "旧回复", null, null],
    ],
  );
  const imports = store.storage.main
    .prepare("SELECT source_file, record_key, status FROM import_records ORDER BY rowid")
    .all();
  assert.equal(imports[0].source_file, "data/store.json");
  assert.match(imports[0].record_key, /^batch:/);
  assert.equal(imports[0].status, "complete");
  const backups = await import("node:fs/promises").then((fs) =>
    fs.readdir(path.join(root, "data", "backups")),
  );
  assert.ok(backups.some((name) => name.startsWith("store-v1-")));

  await store.close();
  const reopened = await new Store(root).init();
  t.after(async () => reopened.close().catch(() => {}));
  assert.equal((await reopened.history("old-key")).length, 2);
  const markerCount = reopened.storage.main
    .prepare("SELECT COUNT(*) AS count FROM import_records WHERE record_key LIKE 'batch:%'")
    .get().count;
  assert.equal(markerCount, 1);
  assert.equal(await readFile(file, "utf8"), raw);

  // v2 同样一次性导入，且以 store-legacy 前缀归档。
  const v2root = await temporaryRoot(t, "legacy-v2-");
  await mkdir(path.join(v2root, "data"), { recursive: true });
  const v2file = path.join(v2root, "data", "store.json");
  const v2raw = `${JSON.stringify({
    version: 2,
    conversations: { "v2-key": [{ role: "user", content: "v2 旧消息" }] },
    memories: {},
  })}\n`;
  await writeFile(v2file, v2raw);
  const v2store = await new Store(v2root).init();
  t.after(async () => {
    await v2store.close().catch(() => {});
    await rm(v2root, { recursive: true, force: true });
  });
  assert.equal((await v2store.history("v2-key"))[0].content, "v2 旧消息");
  assert.equal(await readFile(v2file, "utf8"), v2raw);
  const v2backups = await import("node:fs/promises").then((fs) =>
    fs.readdir(path.join(v2root, "data", "backups")),
  );
  assert.ok(v2backups.some((name) => name.startsWith("store-legacy-")));
});

test("损坏的旧 JSON 拒绝载入且不修改原文件", async (t) => {
  const root = await temporaryRoot(t, "legacy-corrupt-");
  await mkdir(path.join(root, "data"), { recursive: true });
  const file = path.join(root, "data", "store.json");
  const raw = "{ 这不是合法 JSON";
  await writeFile(file, raw);
  await assert.rejects(new Store(root).init(), /数据文件损坏，已停止载入/);
  assert.equal(await readFile(file, "utf8"), raw);
  await rm(root, { recursive: true, force: true });
});

test("importData 兼容 v2：备份当前库，导入历史降级 legacy 且不伪造 sent", async (t) => {
  const { store } = await openStore(t);
  const route = makeRoute();
  const eventId = await seedInbound(store, route, "当前库入站");
  const unitId = await seedSentUnit(store, routeKey(route), "当前库回复");
  await store.append("live", [{ role: "user" }, { role: "assistant" }], {
    sourceEventIds: [eventId],
    unitId,
  });
  await store.remember("live", "当前记忆");

  const snapshot = await store.exportData();
  assert.equal(snapshot.version, 2);
  assert.equal(snapshot.conversations.live.length, 2);

  const imported = {
    version: 2,
    conversations: {
      imported: [{ role: "assistant", content: "导入的助手正文" }],
    },
    memories: {
      imported: [
        {
          id: "imported-memory",
          text: "导入的记忆",
          type: "fact",
          importance: 5,
          source: "manual",
          createdAt: "2025-02-01T00:00:00.000Z",
          updatedAt: "2025-02-01T00:00:00.000Z",
          lastAccessedAt: "2025-02-01T00:00:00.000Z",
        },
      ],
    },
  };
  const result = await store.importData(validateData(imported));
  assert.match(result.backupPath, /data[\\/]backups[\\/]store-/);
  assert.equal(await exists(result.backupPath), true);

  assert.deepEqual(await store.history("live"), []);
  assert.deepEqual(
    (await store.history("imported")).map((message) => ({
      role: message.role,
      content: message.content,
    })),
    [{ role: "assistant", content: "导入的助手正文" }],
  );
  const rows = store.storage.main
    .prepare("SELECT kind, source_event_id, unit_id FROM store_history")
    .all();
  assert.deepEqual(
    rows.map((row) => [row.kind, row.source_event_id, row.unit_id]),
    [["legacy_history", null, null]],
  );
  assert.deepEqual(
    (await store.memories("imported")).map((memory) => memory.text),
    ["导入的记忆"],
  );
});

test("CLI 强制 --offline/显式 root：首次导入、重复幂等、用法错误退出 2", async (t) => {
  const root = await temporaryRoot(t, "cli-");
  await mkdir(path.join(root, "data"), { recursive: true });
  const file = path.join(root, "data", "store.json");
  const raw = `${JSON.stringify({
    version: 2,
    conversations: { cli: [{ role: "user", content: "CLI 旧消息" }] },
    memories: {},
  })}\n`;
  await writeFile(file, raw);
  const script = path.join(projectRoot, "scripts", "migrate-legacy.js");
  const run = (...args) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd: projectRoot,
      encoding: "utf8",
    });

  const first = run("--offline", "--root", root);
  assert.equal(first.status, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.status, "imported");
  assert.equal(firstJson.history, 1);
  assert.equal(firstJson.sourceFile, "data/store.json");

  const second = run("--offline", "--root", root);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).status, "duplicate");

  assert.equal(await readFile(file, "utf8"), raw);
  assert.equal(run("--root", root).status, 2);
  assert.equal(run("--offline").status, 2);
  assert.equal(run("--offline", "--root", root, "--unknown").status, 2);

  await rm(root, { recursive: true, force: true });
});

test("backup 是全库快照，可校验并恢复到新根读取历史与记忆", async (t) => {
  const { root, store } = await openStore(t);
  const route = makeRoute();
  const eventId = await seedInbound(store, route, "备份里的入站");
  const unitId = await seedSentUnit(store, routeKey(route), "备份里的回复");
  await store.append("backup-key", [{ role: "user" }, { role: "assistant" }], {
    sourceEventIds: [eventId],
    unitId,
  });
  await store.remember("backup-key", "备份里的记忆");

  const backupDir = await store.backup();
  assert.equal(await exists(backupDir), true);
  const validated = await validateBackup(backupDir);
  assert.equal(validated.ok, true, validated.message);
  assert.equal(
    validated.value.manifest.entries.every((entry) => entry.schemaVersion >= 1),
    true,
  );
  assert.equal(
    validated.value.manifest.entries.some((entry) => entry.schemaVersion >= 2),
    true,
  );
  const manifest = JSON.parse(
    await readFile(path.join(backupDir, "manifest.json"), "utf8"),
  );
  assert.equal(
    manifest.entries.some((entry) => entry.schemaVersion >= 2),
    true,
  );
  assert.ok(manifest.entries.some((entry) => entry.role === "main-db"));
  assert.ok(manifest.entries.some((entry) => entry.role === "year-db"));

  await store.close();
  const restoredRoot = path.join(
    taskDir,
    `restored-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  const restored = await restoreBackup({ backupDir, targetRoot: restoredRoot });
  assert.equal(restored.ok, true, restored.message);
  assert.equal(restored.value.requiresOutboundEnable, true);
  const restoreState = JSON.parse(
    await readFile(path.join(restoredRoot, "data", "restore-state.json"), "utf8"),
  );
  assert.equal(restoreState.outboundDisabled, true);

  const reopened = await new Store(restoredRoot).init();
  t.after(async () => {
    await reopened.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
    await rm(restoredRoot, { recursive: true, force: true });
  });
  assert.deepEqual(
    (await reopened.history("backup-key")).map((message) => message.content),
    ["备份里的入站", "备份里的回复"],
  );
  assert.equal((await reopened.memories("backup-key"))[0].text, "备份里的记忆");
});

test("close 只关闭自己拥有的 storage，注入库由外部调用方管理", async (t) => {
  const root = await temporaryRoot(t, "inject-");
  const storage = new SqliteStorage(root);
  await storage.init();
  const ledger = new LedgerRepository(storage);
  const store = await new Store(root, { storage, ledger }).init();
  t.after(async () => {
    await storage.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  await store.close();
  assert.equal(storage.main.prepare("SELECT 1 AS ok").get().ok, 1);
  assert.equal(storage.year(2026).prepare("SELECT 1 AS ok").get().ok, 1);
  await assert.rejects(store.append("k", [{ role: "user" }], {}), /入站事件/);
});

test("每个会话只保留最近 80 条引用历史", async (t) => {
  const { store } = await openStore(t);
  const route = makeRoute();
  for (let index = 0; index < 85; index += 1) {
    const eventId = await seedInbound(store, route, `msg-${index}`);
    await store.append("bounded", [{ role: "user" }], {
      sourceEventIds: [eventId],
    });
  }
  const history = await store.history("bounded");
  assert.equal(history.length, 80);
  assert.equal(history[0].content, "msg-5");
  assert.equal(history[79].content, "msg-84");
  assert.equal(
    store.storage.main
      .prepare(
        "SELECT COUNT(*) AS count FROM store_history WHERE conversation_key = 'bounded'",
      )
      .get().count,
    80,
  );
});
