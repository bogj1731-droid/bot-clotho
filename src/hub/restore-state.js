/**
 * 恢复 marker 的读写与校验。
 *
 * marker v1 只记录外发关闭，不携带删除/撤权日志水位；阶段2 起这种 marker
 * 视为治理未完成（普通业务读与外发都关闭）。v2 显式记录治理日志重放状态，
 * 只有 status=complete 才允许普通业务读。
 */
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const RESTORE_STATE_REL = path.join("data", "restore-state.json");
export const RESTORE_MARKER_VERSION = 2;
const GOVERNANCE_STATUSES = new Set(["pending", "complete"]);

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function validTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function validGovernance(value) {
  if (!isPlainObject(value)) return false;
  if (!GOVERNANCE_STATUSES.has(value.status)) return false;
  if (value.journalPath !== null && typeof value.journalPath !== "string") {
    return false;
  }
  if (
    !Number.isSafeInteger(value.lastSeq) ||
    value.lastSeq < 0
  ) {
    return false;
  }
  if (value.appliedAt !== null && !validTimestamp(value.appliedAt)) return false;
  if (value.error !== null && typeof value.error !== "string") return false;
  return true;
}

export function assertRestoreMarker(marker, label = "restore marker") {
  if (!isPlainObject(marker)) {
    throw new Error(`${label} 必须是对象`);
  }
  if (marker.version !== 1 && marker.version !== RESTORE_MARKER_VERSION) {
    throw new Error(`${label} 版本不受支持`);
  }
  if (typeof marker.outboundDisabled !== "boolean") {
    throw new Error(`${label} outboundDisabled 必须是布尔值`);
  }
  if (!validTimestamp(marker.restoredAt)) {
    throw new Error(`${label} restoredAt 必须是有效时间`);
  }
  if (marker.version === RESTORE_MARKER_VERSION) {
    if (!validGovernance(marker.governance)) {
      throw new Error(`${label} governance 结构无效`);
    }
  }
  return marker;
}

/**
 * 读取 marker；不存在返回 null。畸形 marker 抛错，由启动入口阻止运行。
 * @param {string} stateRoot
 */
export async function readRestoreMarker(stateRoot) {
  if (typeof stateRoot !== "string" || stateRoot.trim() === "") {
    throw new TypeError("stateRoot 必须是非空字符串");
  }
  const file = path.join(path.resolve(stateRoot), RESTORE_STATE_REL);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    throw new Error(`restore marker 不是合法 JSON：${file}`);
  }
  return assertRestoreMarker(marker, `restore marker：${file}`);
}

/**
 * 原子写入 marker（0600）。写前再次校验，避免把畸形治理状态落盘。
 * @param {string} stateRoot
 * @param {object} marker
 */
export async function writeRestoreMarker(stateRoot, marker) {
  if (typeof stateRoot !== "string" || stateRoot.trim() === "") {
    throw new TypeError("stateRoot 必须是非空字符串");
  }
  assertRestoreMarker(marker);
  const root = path.resolve(stateRoot);
  const file = path.join(root, RESTORE_STATE_REL);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}-${Date.now()}-${Math.random()
    .toString(16)
    .slice(2)}.tmp`;
  await writeFile(temp, `${JSON.stringify(marker, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await chmod(temp, 0o600);
    await rename(temp, file);
  } catch (error) {
    try {
      await chmod(file, 0o600);
    } catch {
      // 目标文件不存在时无需处理。
    }
    throw error;
  }
}

/**
 * marker 推导的启动事实：
 * - v1 或 v2 pending：治理未完成，普通业务读关闭。
 * - v2 complete：允许普通业务读。
 * - 无 marker：非恢复场景，允许普通业务读。
 */
export function restoreGateFacts(marker) {
  const restored = marker !== null;
  const governanceComplete =
    !restored ||
    (marker.version === RESTORE_MARKER_VERSION &&
      marker.governance.status === "complete");
  return {
    restored,
    restoredOutboundDisabled: restored && marker.outboundDisabled === true,
    governanceComplete,
  };
}
