/**
 * 从已校验备份恢复到新目录的 CLI（阶段1 A5）。
 *
 * 用法：node scripts/restore.js <backupDir> <targetRoot>
 *
 * 只接受通过 complete.json/manifest/摘要/数据库 schema 校验的备份；
 * targetRoot 必须是不存在的新目录，数据保存到 targetRoot/data。
 * 恢复会把 sending 单元与尝试记 unknown、未发送 pending 取消、清空
 * debug_session_id，并写 data/restore-state.json 标记外发关闭。
 * 本命令不启动任何业务；marker 的运行时消费由后续接线任务实施。
 * 被导入时不自动运行（直接执行才进入 main）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { restoreBackup } from "../src/storage/backup.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);

const USAGE = `用法：node scripts/restore.js <backupDir> <targetRoot>

  <backupDir>   由 scripts/backup.js 生成的备份目录
  <targetRoot>  必须是不存在的新目录；恢复结果位于 <targetRoot>/data

说明：
  - 恢复前完整校验完成标记、manifest、摘要、数据库与资源，校验失败不写入；
  - 恢复默认关闭外发并写 data/restore-state.json；需要后续接线显式启用；
  - 不启动机器人或任何服务，也不覆盖当前正在使用的数据目录；
  - 恢复时 sending→unknown、未发送 pending 取消，不会自动补发旧消息。`;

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
  const unknownFlag = argv.find((item) => item.startsWith("-"));
  if (unknownFlag) return usageError(`未知选项：${unknownFlag}`);
  if (argv.length !== 2) {
    return usageError("需要且仅需要 <backupDir> 与 <targetRoot> 两个路径参数。");
  }

  const backupDir = path.resolve(argv[0]);
  const targetRoot = path.resolve(argv[1]);
  try {
    const result = await restoreBackup({ backupDir, targetRoot });
    if (!result.ok) {
      console.error(`恢复失败[${result.code}] ${result.message}`);
      return 1;
    }
    console.log(`恢复完成：${result.value.root}`);
    console.log(
      `外发默认关闭；启用前需由接线流程处理 ${path.join(
        result.value.root,
        "data",
        "restore-state.json",
      )}`,
    );
    const recovered = result.value.recovered;
    if (recovered) {
      console.log(
        `恢复态：sending→unknown ${recovered.unknownUnits}，pending→cancelled ${recovered.cancelledUnits}，attempts→unknown ${recovered.unknownAttempts}，清空debug ${recovered.clearedDebugSessions}`,
      );
    }
    return 0;
  } catch (error) {
    console.error(`恢复失败：${error.message}`);
    return 1;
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
    console.error(`恢复失败：${error.message}`);
    process.exitCode = 1;
  });
}
