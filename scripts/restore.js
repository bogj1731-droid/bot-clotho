/**
 * 从已校验备份恢复到新目录的 CLI（阶段2 A5）。
 *
 * 用法：node scripts/restore.js <backupDir> <targetRoot> --revocations <file>
 *
 * 只接受通过 complete.json/manifest/摘要/数据库 schema 校验的备份；
 * targetRoot 必须是不存在的新目录，数据保存到 targetRoot/data。
 * 恢复会把 sending 单元与尝试记 unknown、未发送 pending 取消、清空
 * debug_session_id，并写 data/restore-state.json。管理员必须显式提供
 * 当前可信的最新独立 revocations 日志；只有该日志完整重放且所有跨模块
 * 投影成功，marker 才会标为 governance.complete。缺失或失败时普通业务
 * 读与外发都保持关闭。
 * 被导入时不自动运行（直接执行才进入 main）。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { restoreBackup } from "../src/storage/backup.js";
import { applyRestoreGovernance } from "../src/hub/restore-governance.js";

const SCRIPT_FILE = fileURLToPath(import.meta.url);

const USAGE = `用法：node scripts/restore.js <backupDir> <targetRoot> --revocations <file>

  <backupDir>       由 scripts/backup.js 生成的备份目录
  <targetRoot>      必须是不存在的新目录；恢复结果位于 <targetRoot>/data
  --revocations     必填：当前可信的最新独立 revocations 日志（JSONL）

说明：
  - 恢复前完整校验完成标记、manifest、摘要、数据库与资源，校验失败不写入；
  - 恢复默认关闭外发；必须重放最新治理日志后才会完成恢复门；
  - 日志缺失、损坏、比快照旧或投影失败时，marker 保持未完成，普通读与外发关闭；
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
  const args = [...argv];
  const revocationsIndex = args.indexOf("--revocations");
  let revocationsPath = null;
  if (revocationsIndex >= 0) {
    revocationsPath = args[revocationsIndex + 1] ?? null;
    args.splice(revocationsIndex, 2);
    if (!revocationsPath) {
      return usageError("--revocations 需要一个日志文件路径。");
    }
  }
  const unknownFlag = args.find((item) => item.startsWith("-"));
  if (unknownFlag) return usageError(`未知选项：${unknownFlag}`);
  if (args.length !== 2) {
    return usageError("需要 <backupDir>、<targetRoot> 与 --revocations <file>。");
  }
  if (!revocationsPath) {
    return usageError("恢复必须显式提供 --revocations <file>。");
  }

  const backupDir = path.resolve(args[0]);
  const targetRoot = path.resolve(args[1]);
  revocationsPath = path.resolve(revocationsPath);
  try {
    const result = await restoreBackup({
      backupDir,
      targetRoot,
      revocationsPath,
    });
    if (!result.ok) {
      console.error(`恢复失败[${result.code}] ${result.message}`);
      return 1;
    }
    const governance = await applyRestoreGovernance({
      targetRoot: result.value.root,
      revocationsPath,
    });
    if (!governance.ok) {
      console.error(`恢复治理未完成[${governance.code}] ${governance.message}`);
      console.error(
        `普通业务读与外发保持关闭；marker：${path.join(
          result.value.root,
          "data",
          "restore-state.json",
        )}`,
      );
      return 1;
    }
    console.log(`恢复完成：${result.value.root}`);
    console.log(
      `治理日志已重放：applied=${governance.value.applied} lastSeq=${governance.value.lastSeq}`,
    );
    console.log(
      `外发默认关闭；启用前需显式处理 ${path.join(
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
