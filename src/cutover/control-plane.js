/**
 * 12-Cutover 控制面文件：活动根指针与幂等操作日志。
 *
 * 控制面只保存活动根、CAS revision、操作摘要与结果，不保存正文/秘密。
 * 写入采用临时文件 + fsync + rename，权限 0600；日志按 operationId 去重。
 */
import { createHash, randomBytes } from "node:crypto";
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
import path from "node:path";

import { fail, ok } from "../core/contracts.js";
import {
  ACTIVE_ROOT_FILE,
  CONTROL_POINTER_VERSION,
  CUTOVER_CONTROL_DIR_REL,
  CUTOVER_OPERATIONS_FILE,
  MAX_CONTROL_OPERATIONS,
  RESTORE_OPERATIONS_FILE,
} from "./constants.js";
import { isPlainObject } from "./cutover-state.js";
import { stableStringify } from "../sources/journal.js";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

export function resolveControlDir(root, controlDir = null) {
  if (isNonEmptyString(controlDir)) {
    return path.resolve(controlDir);
  }
  return path.join(path.resolve(root), CUTOVER_CONTROL_DIR_REL);
}

export function controlFiles(controlDir) {
  const base = path.resolve(controlDir);
  return {
    dir: base,
    pointer: path.join(base, ACTIVE_ROOT_FILE),
    cutoverOps: path.join(base, CUTOVER_OPERATIONS_FILE),
    restoreOps: path.join(base, RESTORE_OPERATIONS_FILE),
  };
}

export function operationDigest(value) {
  return createHash("sha256").update(stableStringify(value)).digest("hex");
}

export function validatePointer(value) {
  if (!isPlainObject(value)) {
    return fail("CONTROL_POINTER_INVALID", "活动根指针必须是对象");
  }
  if (value.version !== CONTROL_POINTER_VERSION) {
    return fail("CONTROL_POINTER_INVALID", "不支持的活动根指针版本");
  }
  if (!isPositiveInt(value.revision)) {
    return fail("CONTROL_POINTER_INVALID", "活动根指针 revision 必须是正整数");
  }
  if (!isNonEmptyString(value.activeRoot)) {
    return fail("CONTROL_POINTER_INVALID", "活动根指针缺少 activeRoot");
  }
  if (
    value.previousRoot !== null &&
    !isNonEmptyString(value.previousRoot)
  ) {
    return fail("CONTROL_POINTER_INVALID", "previousRoot 必须是非空路径或 null");
  }
  if (
    value.cutoverId !== null &&
    !isNonEmptyString(value.cutoverId)
  ) {
    return fail("CONTROL_POINTER_INVALID", "cutoverId 必须是非空值或 null");
  }
  if (!isNonNegativeInt(value.updatedAt)) {
    return fail("CONTROL_POINTER_INVALID", "活动根指针缺少有效 updatedAt");
  }
  return ok();
}

function readJsonFileSync(file) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return ok(null);
    return fail("CONTROL_FILE_INVALID", `无法读取控制面文件：${error.message}`);
  }
  try {
    return ok(JSON.parse(text));
  } catch {
    return fail("CONTROL_FILE_INVALID", "控制面文件不是有效 JSON");
  }
}

function writeJsonAtomicSync(file, value) {
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
    const fd = openSync(temp, "w", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(value, null, 2)}\n`, null, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    chmodSync(file, 0o600);
    return ok({ file });
  } catch (error) {
    return fail("CONTROL_WRITE_FAILED", `无法写入控制面文件：${error.message}`);
  }
}

/**
 * 读取活动根指针。不存在返回 {exists:false,pointer:null}。
 */
export function readPointerSync(controlDir) {
  const files = controlFiles(controlDir);
  const read = readJsonFileSync(files.pointer);
  if (!read.ok) return read;
  if (read.value === null) return ok({ exists: false, pointer: null });
  const validated = validatePointer(read.value);
  if (!validated.ok) return validated;
  return ok({ exists: true, pointer: read.value });
}

export function writePointerSync(controlDir, pointer) {
  const validated = validatePointer(pointer);
  if (!validated.ok) return validated;
  return writeJsonAtomicSync(controlFiles(controlDir).pointer, pointer);
}

function validateOperationLog(value) {
  if (!isPlainObject(value) || value.version !== 1 || !isPlainObject(value.operations)) {
    return fail("CONTROL_FILE_INVALID", "操作日志结构不合法");
  }
  for (const [operationId, record] of Object.entries(value.operations)) {
    if (
      !isNonEmptyString(operationId) ||
      operationId.length > 128 ||
      !isPlainObject(record) ||
      typeof record.digest !== "string" ||
      !/^[0-9a-f]{64}$/.test(record.digest) ||
      !isPlainObject(record.result) ||
      !isNonNegativeInt(record.at)
    ) {
      return fail("CONTROL_FILE_INVALID", "操作日志记录不合法");
    }
  }
  if (Object.keys(value.operations).length > MAX_CONTROL_OPERATIONS) {
    return fail("CONTROL_FILE_INVALID", "操作日志超过上限");
  }
  return ok(value);
}

export function readOperationsSync(controlDir, kind = "cutover") {
  const files = controlFiles(controlDir);
  const file = kind === "restore" ? files.restoreOps : files.cutoverOps;
  const read = readJsonFileSync(file);
  if (!read.ok) return read;
  if (read.value === null) return ok({ version: 1, operations: {} });
  const validated = validateOperationLog(read.value);
  if (!validated.ok) return validated;
  return ok(read.value);
}

function pruneOperations(operations) {
  const entries = Object.entries(operations);
  if (entries.length <= MAX_CONTROL_OPERATIONS) return operations;
  entries.sort((left, right) => left[1].at - right[1].at);
  const kept = entries.slice(entries.length - MAX_CONTROL_OPERATIONS);
  return Object.fromEntries(kept);
}

/**
 * 幂等检查 + 追加操作记录。已存在同 operationId 且 digest 相同 → replayed。
 */
export function checkOperationSync(controlDir, kind, operationId, digest) {
  const log = readOperationsSync(controlDir, kind);
  if (!log.ok) return log;
  const existing = log.value.operations[operationId];
  if (!existing) return ok({ exists: false, record: null });
  if (existing.digest !== digest) {
    return fail("CUTOVER_OPERATION_CONFLICT", "同一 operationId 的请求内容不同");
  }
  return ok({ exists: true, record: existing });
}

/**
 * 写入操作结果；写失败不撤销已完成的外部状态，由调用方记录警告。
 */
export function recordOperationSync(
  controlDir,
  kind,
  { operationId, digest, result, at = Date.now() },
) {
  if (
    !isNonEmptyString(operationId) ||
    operationId.length > 128 ||
    !isPlainObject(result) ||
    !isNonEmptyString(digest)
  ) {
    return fail("CONTROL_FILE_INVALID", "操作记录输入不合法");
  }
  const log = readOperationsSync(controlDir, kind);
  if (!log.ok) return log;
  const operations = log.value.operations;
  const existing = operations[operationId];
  if (existing) {
    if (existing.digest !== digest) {
      return fail("CUTOVER_OPERATION_CONFLICT", "同一 operationId 的请求内容不同");
    }
    return ok({ replayed: true, record: existing });
  }
  const record = { digest, result, at };
  operations[operationId] = record;
  const files = controlFiles(controlDir);
  const file = kind === "restore" ? files.restoreOps : files.cutoverOps;
  const written = writeJsonAtomicSync(file, {
    version: 1,
    operations: pruneOperations(operations),
  });
  if (!written.ok) return written;
  return ok({ replayed: false, record });
}
