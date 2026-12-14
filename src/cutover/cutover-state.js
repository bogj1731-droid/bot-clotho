/**
 * 12-Cutover 切换状态（data/cutover-state.json）。
 *
 * 只记录控制面事实：活动存储版本、单写者声明、迁移计数、治理水位与
 * 只读写入指纹。正文/记忆值/配置秘密永不进入该文件。
 */
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";

import { fail, ok } from "../core/contracts.js";
import {
  CUTOVER_STATE_REL,
  CUTOVER_STATE_VERSION,
  STORAGE_VERSION_MEMORY_V1,
} from "./constants.js";

export function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function validFingerprint(fingerprint) {
  if (!isPlainObject(fingerprint)) {
    return fail("CUTOVER_STATE_INVALID", "写入指纹必须是对象");
  }
  if (!isPlainObject(fingerprint.tables)) {
    return fail("CUTOVER_STATE_INVALID", "写入指纹 tables 必须是对象");
  }
  const entries = Object.entries(fingerprint.tables);
  if (entries.length === 0) {
    return fail("CUTOVER_STATE_INVALID", "写入指纹缺少数据表");
  }
  for (const [table, count] of entries) {
    if (!isNonEmptyString(table) || !isNonNegativeInt(count)) {
      return fail("CUTOVER_STATE_INVALID", "写入指纹表计数不合法");
    }
  }
  const journal = fingerprint.journal;
  if (!isPlainObject(journal)) {
    return fail("CUTOVER_STATE_INVALID", "写入指纹缺少撤权日志摘要");
  }
  if (typeof journal.exists !== "boolean") {
    return fail("CUTOVER_STATE_INVALID", "写入指纹撤权日志存在标记不合法");
  }
  if (!isNonNegativeInt(journal.size) || !isNonNegativeInt(journal.lastSeq)) {
    return fail("CUTOVER_STATE_INVALID", "写入指纹撤权日志水位不合法");
  }
  if (
    journal.checksum !== null &&
    (typeof journal.checksum !== "string" ||
      !/^[0-9a-f]{64}$/.test(journal.checksum))
  ) {
    return fail("CUTOVER_STATE_INVALID", "写入指纹撤权日志摘要不合法");
  }
  return ok();
}

export function validateCutoverState(value) {
  if (!isPlainObject(value)) {
    return fail("CUTOVER_STATE_INVALID", "切换状态必须是对象");
  }
  if (value.version !== CUTOVER_STATE_VERSION) {
    return fail("CUTOVER_STATE_INVALID", "不支持的切换状态版本");
  }
  if (value.status !== "active" && value.status !== "rolled-back") {
    return fail("CUTOVER_STATE_INVALID", "切换状态只能是 active 或 rolled-back");
  }
  if (
    typeof value.cutoverId !== "string" ||
    value.cutoverId.trim() === "" ||
    value.cutoverId.length > 128
  ) {
    return fail("CUTOVER_STATE_INVALID", "切换状态缺少有效 cutoverId");
  }
  if (
    value.storageVersion !== STORAGE_VERSION_MEMORY_V1 ||
    value.memoryStorageVersion !== STORAGE_VERSION_MEMORY_V1
  ) {
    return fail("CUTOVER_STATE_INVALID", "切换状态必须声明 memory-v1 存储");
  }
  if (value.singleWriter !== true) {
    return fail("CUTOVER_STATE_INVALID", "切换状态必须声明单写者");
  }
  if (!isPlainObject(value.oldPaths)) {
    return fail("CUTOVER_STATE_INVALID", "切换状态缺少旧路径声明");
  }
  if (
    value.oldPaths.storeMemories !== "forbidden" ||
    value.oldPaths.legacyWrites !== false
  ) {
    return fail("CUTOVER_STATE_INVALID", "旧路径必须标记为退役且禁止双写");
  }
  if (
    value.previousRoot !== null &&
    !isNonEmptyString(value.previousRoot)
  ) {
    return fail("CUTOVER_STATE_INVALID", "previousRoot 必须是非空路径或 null");
  }
  if (!isPositiveInt(value.cutoverRevision)) {
    return fail("CUTOVER_STATE_INVALID", "cutoverRevision 必须是正整数");
  }
  if (!isPlainObject(value.migration)) {
    return fail("CUTOVER_STATE_INVALID", "切换状态缺少迁移计数");
  }
  const migration = value.migration;
  for (const field of ["imported", "held", "blocked", "total", "legacyWrites", "sends"]) {
    if (!isNonNegativeInt(migration[field])) {
      return fail("CUTOVER_STATE_INVALID", `迁移计数 ${field} 不合法`);
    }
  }
  if (migration.legacyWrites !== 0 || migration.sends !== 0) {
    return fail("CUTOVER_STATE_INVALID", "迁移必须证明无旧路径写入且无外发");
  }
  if (
    migration.total !==
    migration.imported + migration.held + migration.blocked
  ) {
    return fail("CUTOVER_STATE_INVALID", "迁移计数总和不一致");
  }
  if (!isPlainObject(value.governance)) {
    return fail("CUTOVER_STATE_INVALID", "切换状态缺少治理水位");
  }
  for (const field of ["journalLastSeq", "revocationsSeq", "revocationsCount"]) {
    if (!isNonNegativeInt(value.governance[field])) {
      return fail("CUTOVER_STATE_INVALID", `治理水位 ${field} 不合法`);
    }
  }
  const fingerprint = validFingerprint(value.writeFingerprint);
  if (!fingerprint.ok) return fingerprint;
  if (!isNonNegativeInt(value.createdAt)) {
    return fail("CUTOVER_STATE_INVALID", "切换状态缺少有效 createdAt");
  }
  if (value.status === "rolled-back") {
    if (!isNonNegativeInt(value.rolledBackAt)) {
      return fail("CUTOVER_STATE_INVALID", "已回滚状态缺少 rolledBackAt");
    }
    if (!isNonEmptyString(value.rolledBackTo)) {
      return fail("CUTOVER_STATE_INVALID", "已回滚状态缺少 rolledBackTo");
    }
  }
  return ok();
}

export function cutoverStateFile(root) {
  return path.join(path.resolve(root), ...CUTOVER_STATE_REL.split("/"));
}

/**
 * 同步读取切换状态；不存在返回 {exists:false,state:null}。
 * 畸形状态返回失败，不静默当成 legacy。
 */
export function readCutoverStateSync(root) {
  if (!isNonEmptyString(root)) {
    return fail("CUTOVER_STATE_INVALID", "root 必须是非空字符串");
  }
  const file = cutoverStateFile(root);
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return ok({ exists: false, state: null });
    return fail("CUTOVER_STATE_INVALID", `无法读取切换状态：${error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("CUTOVER_STATE_INVALID", "切换状态不是有效 JSON");
  }
  const validated = validateCutoverState(parsed);
  if (!validated.ok) return validated;
  return ok({ exists: true, state: parsed });
}

/**
 * 原子写入切换状态（0600）。写前再次校验。
 */
export function writeCutoverStateSync(root, state) {
  if (!isNonEmptyString(root)) {
    return fail("CUTOVER_STATE_INVALID", "root 必须是非空字符串");
  }
  const validated = validateCutoverState(state);
  if (!validated.ok) return validated;
  const file = cutoverStateFile(root);
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(state, null, 2)}\n`, null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    chmodSync(file, 0o600);
    return ok({ file });
  } catch (error) {
    return fail("CUTOVER_STATE_WRITE_FAILED", `无法写入切换状态：${error.message}`);
  }
}
