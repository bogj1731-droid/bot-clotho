/**
 * 离线全库备份 CLI（阶段1 A5）。
 *
 * 用法：node scripts/backup.js <root> <destination> --offline
 *
 * --offline 要求操作者明确确认应用已停止。本命令不提供跨进程写屏障，
 * 只能在停机维护窗口运行；运行期间不采集可能导致缺口，请自行记录。
 * 不包含 NapCat、登录目录、.env、遗留 store.json 或既有备份目录；
 * data/config.json 会剔除秘密并固定 policy.paused=true；
 * data/revocations.jsonl 是独立删除/撤权治理日志，会作为资源一并备份。
 * 被导入时不自动运行（直接执行才进入 main）。
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createBackup } from "../src/storage/backup.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);

// 明确已知的辅助状态与资源；缺失时跳过，不隐式备份整个 root。
const AUXILIARY_INCLUDES = Object.freeze([
  "data/autonomy.json",
  "data/chat-activity.json",
  "data/chat-state.json",
  "data/conversation-state.json",
  "data/qzone-comments.json",
  "data/qzone-outbox.json",
  "data/user-understanding.json",
  "data/revocations.jsonl",
  "data/stickers",
]);

const USAGE = `用法：node scripts/backup.js <root> <destination> --offline

  <root>         项目根目录（其 data/ 为主库、年库与状态所在目录）
  <destination>  必须是不存在的新目录
  --offline      必填，表示应用已停止，允许在维护窗口做一致性快照

说明：
  - 备份主库与 data/events 下全部年库，复制明确列出的辅助状态、治理日志与表情资源；
  - data/config.json 会剔除秘密并固定 policy.paused=true；
  - 不包含 NapCat、登录目录、.env、data/store.json 或既有备份目录；
  - 本命令没有跨进程写屏障，不能在应用运行中保证一致性；采集缺口需自行记录。
  - 完成后会写 manifest.json 与 complete.json；恢复见 scripts/restore.js。`;

function usageError(message) {
  console.error(message);
  console.error("");
  console.error(USAGE);
  return 2;
}

export async function main(argv = process.argv.slice(2)) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const unknownFlag = argv.find(
    (item) => item.startsWith("-") && item !== "--offline",
  );
  if (unknownFlag) return usageError(`未知选项：${unknownFlag}`);
  const offlineCount = argv.filter((item) => item === "--offline").length;
  if (offlineCount !== 1) {
    return usageError(
      "备份必须显式传入 --offline，确认应用已停止后再在维护窗口运行。",
    );
  }
  const positional = argv.filter((item) => item !== "--offline");
  if (positional.length !== 2) {
    return usageError("需要且仅需要 <root> 与 <destination> 两个路径参数。");
  }

  const root = path.resolve(positional[0]);
  const destination = path.resolve(positional[1]);

  let rootStats;
  try {
    rootStats = statSync(root);
  } catch {
    return usageError(`root 不存在：${root}`);
  }
  if (!rootStats.isDirectory()) return usageError(`root 不是目录：${root}`);
  if (!existsSync(path.join(root, "data", "main.sqlite"))) {
    return usageError(`root 下没有 data/main.sqlite，拒绝把空库当成备份来源：${root}`);
  }

  const includePaths = AUXILIARY_INCLUDES.filter((relative) =>
    existsSync(path.join(root, relative)),
  );

  const storage = new SqliteStorage(root);
  try {
    await storage.init();
    const result = await createBackup(storage, {
      destination,
      root,
      includePaths,
    });
    if (!result.ok) {
      console.error(`备份失败[${result.code}] ${result.message}`);
      return 1;
    }
    console.log(`备份完成：${result.value.backupDir}`);
    console.log(`manifest 条目数：${result.value.manifest.entries.length}`);
    console.log(
      "提醒：如需补齐停机期间的采集缺口，请在恢复服务后另行评估，不要重放未知平台事件。",
    );
    return 0;
  } catch (error) {
    console.error(`备份失败：${error.message}`);
    return 1;
  } finally {
    await storage.close().catch(() => {});
  }
}

function isDirectRun() {
  if (!process.argv[1]) return false;
  return path.resolve(process.argv[1]) === SCRIPT_FILE;
}

if (isDirectRun()) {
  main().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`备份失败：${error.message}`);
    process.exitCode = 1;
  });
}
