#!/usr/bin/env node
import { stat } from "node:fs/promises";
import path from "node:path";

import { validateData } from "../src/store.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { StoreRepository } from "../src/storage/store-repository.js";
import { importLegacyFile, relativeSourceFile } from "../src/storage/legacy-import.js";

const USAGE = `用法: node scripts/migrate-legacy.js --offline --root <项目根> [--file <旧 store.json>] [--batch <批次ID>]

只允许停机维护窗口运行：
  --offline      必填，确认不会访问网络或启动任何服务
  --root <目录>  必填，显式的项目根（其下 data/ 为数据库目录）
  --file <文件>  可选，默认 <root>/data/store.json，必须位于 root 内
  --batch <ID>   可选，导入批次 ID
退出码：0=导入成功或已导入过；1=导入失败；2=用法错误`;

function parseArgs(argv) {
  const options = { offline: false, root: null, file: null, batch: null, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") {
      options.help = true;
      continue;
    }
    if (argument === "--offline") {
      options.offline = true;
      continue;
    }
    const [flag, inlineValue] = argument.includes("=")
      ? argument.split("=", 2)
      : [argument, null];
    if (!["--root", "--file", "--batch"].includes(flag)) {
      throw new Error(`未知参数：${argument}`);
    }
    const value = inlineValue ?? argv[index + 1];
    if (inlineValue === null) index += 1;
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${flag} 需要一个非空路径/值`);
    }
    options[flag.slice(2)] = value;
  }
  return options;
}

function usageError(message) {
  console.error(JSON.stringify({ ok: false, code: "USAGE", message }));
  console.error(USAGE);
  return 2;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    return usageError(error.message);
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (!options.offline) {
    return usageError("必须显式传入 --offline（停网维护）");
  }
  if (!options.root) {
    return usageError("必须显式传入 --root，禁止猜测项目根");
  }

  let root;
  let file;
  try {
    root = path.resolve(options.root);
    const rootStat = await stat(root);
    if (!rootStat.isDirectory()) throw new Error("--root 必须是已存在的目录");
    file = path.resolve(options.file ?? path.join(root, "data", "store.json"));
    relativeSourceFile(root, file);
  } catch (error) {
    return usageError(error.message);
  }

  const storage = new SqliteStorage(root);
  try {
    await storage.init();
    const repository = new StoreRepository(storage);
    const result = await importLegacyFile({
      root,
      file,
      repository,
      validateData,
      batchId: options.batch ?? undefined,
    });
    console.log(
      JSON.stringify({
        ok: true,
        status: result.status,
        root,
        file,
        sourceFile: result.sourceFile,
        batchId: result.batchId,
        fingerprint: result.fingerprint,
        history: result.history,
        memories: result.memories,
      }),
    );
    return 0;
  } catch (error) {
    console.error(
      JSON.stringify({
        ok: false,
        code: error?.code ?? "IMPORT_FAILED",
        message: error?.message ?? String(error),
      }),
    );
    return 1;
  } finally {
    await storage.close();
  }
}

process.exitCode = await main();
