import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

function sortForFingerprint(value) {
  if (Array.isArray(value)) return value.map(sortForFingerprint);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortForFingerprint(value[key]);
    }
    return sorted;
  }
  return value;
}

export function fingerprintSnapshot(snapshot) {
  return createHash("sha256")
    .update(JSON.stringify(sortForFingerprint(snapshot)))
    .digest("hex");
}

export function relativeSourceFile(root, file) {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("旧数据文件必须位于显式 root 内");
  }
  return relative.split(path.sep).join("/");
}

export async function readLegacySnapshot(file) {
  const raw = await readFile(file, "utf8");
  try {
    return { raw, parsed: JSON.parse(raw) };
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`数据文件损坏，已停止载入：${file}`);
    }
    throw error;
  }
}

/**
 * 幂等导入一个显式 legacy JSON 文件。重复调用（含中断后重跑）由 source_file + 批次指纹保证。
 * 调用方必须传入 Store 的 validateData；本模块不导入 store.js，避免 ESM 循环依赖。
 */
export async function importLegacyFile({
  root,
  file,
  repository,
  validateData,
  batchId = `legacy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
}) {
  const sourceFile = relativeSourceFile(root, file);
  if (await repository.hasImportSource(sourceFile)) {
    return {
      ok: true,
      status: "duplicate",
      sourceFile,
      batchId: null,
      fingerprint: null,
      history: 0,
      memories: 0,
      snapshot: null,
    };
  }
  const { parsed } = await readLegacySnapshot(file);
  const snapshot = validateData(parsed);
  const fingerprint = fingerprintSnapshot(snapshot);
  const result = await repository.importLegacySnapshot(snapshot, {
    sourceFile,
    batchId,
    fingerprint,
  });
  return {
    ok: true,
    status: result.duplicate ? "duplicate" : "imported",
    sourceFile,
    batchId: result.duplicate ? null : batchId,
    fingerprint,
    history: result.history,
    memories: result.memories,
    snapshot,
  };
}
