/**
 * 独立撤权日志（append-only JSONL）。
 *
 * 日志只保存治理元数据：seq、operationId、kind、来源键、route 与 opaque
 * metadata；不得写入正文、绑定码或凭证。追加时同步落盘并在 fsync 成功后才
 * 更新内存水位；读取时严格要求 seq 从 1 连续单调递增，缺号、重复或内容冲突
 * 不会被静默略过。
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";

import { normalizeSourceKeys, normalizeStringList } from "./keys.js";

const INVALIDATION_KINDS = new Set(["recall", "delete", "revoke"]);
const MAX_METADATA_BYTES = 4096;
const MAX_METADATA_STRING = 512;
const MAX_METADATA_DEPTH = 3;
const MAX_METADATA_KEYS = 16;
const MAX_METADATA_ITEMS = 32;

export class JournalError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value, pathName) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${pathName} 必须是非空字符串`);
  }
  return value;
}

/**
 * 稳定序列化，用于 operationId 内容的幂等比较（键排序，不依赖插入顺序）。
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function validateMetadataValue(value, depth, pathName) {
  if (value === null) return;
  const type = typeof value;
  if (type === "boolean") return;
  if (type === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${pathName} 必须是有限数值`);
    }
    return;
  }
  if (type === "string") {
    if (value.length > MAX_METADATA_STRING) {
      throw new TypeError(`${pathName} 字符串过长；日志只允许治理元数据`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (depth >= MAX_METADATA_DEPTH) {
      throw new TypeError(`${pathName} 嵌套过深`);
    }
    if (value.length > MAX_METADATA_ITEMS) {
      throw new TypeError(`${pathName} 数组项过多`);
    }
    value.forEach((item, index) =>
      validateMetadataValue(item, depth + 1, `${pathName}[${index}]`),
    );
    return;
  }
  if (type === "object") {
    if (depth >= MAX_METADATA_DEPTH) {
      throw new TypeError(`${pathName} 嵌套过深`);
    }
    const keys = Object.keys(value);
    if (keys.length > MAX_METADATA_KEYS) {
      throw new TypeError(`${pathName} 字段过多`);
    }
    for (const key of keys) {
      validateMetadataValue(value[key], depth + 1, `${pathName}.${key}`);
    }
    return;
  }
  throw new TypeError(`${pathName} 只允许 JSON 标量、数组或普通对象`);
}

/**
 * 校验并深拷贝 opaque 治理元数据（有界，避免把正文塞进日志）。
 *
 * @param {unknown} value
 * @returns {Record<string, unknown>}
 */
export function normalizeMetadata(value) {
  if (!isPlainRecord(value)) throw new TypeError("metadata 必须是普通对象");
  validateMetadataValue(value, 0, "metadata");
  const text = JSON.stringify(value);
  if (typeof text !== "string") {
    throw new TypeError("metadata 必须可序列化为 JSON");
  }
  if (Buffer.byteLength(text, "utf8") > MAX_METADATA_BYTES) {
    throw new TypeError("metadata 序列化后超出治理元数据上限");
  }
  return JSON.parse(text);
}

function normalizeEntry(raw) {
  if (!isPlainRecord(raw)) throw new TypeError("日志记录必须是普通对象");
  const seq = raw.seq;
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw new TypeError("日志 seq 必须是正整数");
  }
  const operationId = requireNonEmptyString(raw.operationId, "operationId");
  const kind = raw.kind;
  if (!INVALIDATION_KINDS.has(kind)) {
    throw new TypeError("日志 kind 必须是 recall、delete 或 revoke");
  }
  const sourceKeys = normalizeSourceKeys(raw.sourceKeys ?? [], "sourceKeys", {
    allowEmpty: true,
  });
  const routeIds = normalizeStringList(raw.routeIds ?? [], "routeIds", {
    allowEmpty: true,
  });
  const metadata = normalizeMetadata(raw.metadata ?? {});
  const createdAt = raw.createdAt;
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
    throw new TypeError("日志 createdAt 必须是 UTC 毫秒非负安全整数");
  }
  return { seq, operationId, kind, sourceKeys, routeIds, metadata, createdAt };
}

function cloneEntry(entry) {
  return {
    seq: entry.seq,
    operationId: entry.operationId,
    kind: entry.kind,
    sourceKeys: [...entry.sourceKeys],
    routeIds: [...entry.routeIds],
    metadata: JSON.parse(JSON.stringify(entry.metadata)),
    createdAt: entry.createdAt,
  };
}

/**
 * 单文件撤权日志。只负责持久化与结构校验，不接触数据库。
 */
export class RevocationJournal {
  #filePath;
  #records = [];
  #byOperation = new Map();
  #lastSeq = 0;

  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    requireNonEmptyString(filePath, "journalPath");
    this.#filePath = path.resolve(filePath);
  }

  get filePath() {
    return this.#filePath;
  }

  get lastSeq() {
    return this.#lastSeq;
  }

  /**
   * 从磁盘加载；返回 this。文件不存在视为空日志。
   * 无效内容抛 JournalError，调用方必须把治理视为未完成。
   */
  load() {
    this.#records = [];
    this.#byOperation = new Map();
    this.#lastSeq = 0;
    if (!existsSync(this.#filePath)) return this;

    let text;
    try {
      text = readFileSync(this.#filePath, "utf8");
    } catch (error) {
      throw new JournalError(
        "JOURNAL_READ_FAILED",
        `撤权日志读取失败：${error.message}`,
      );
    }

    const lines = text.split("\n");
    const records = [];
    const byOperation = new Map();
    let expected = 1;
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      if (line.trim() === "") {
        if (index === lines.length - 1) continue;
        throw new JournalError(
          "JOURNAL_CORRUPT",
          `撤权日志第 ${index + 1} 行为空行`,
        );
      }
      let raw;
      try {
        raw = JSON.parse(line);
      } catch {
        throw new JournalError(
          "JOURNAL_CORRUPT",
          `撤权日志第 ${index + 1} 行不是合法 JSON`,
        );
      }
      let entry;
      try {
        entry = normalizeEntry(raw);
      } catch (error) {
        if (error instanceof TypeError) {
          throw new JournalError(
            "JOURNAL_CORRUPT",
            `撤权日志第 ${index + 1} 行无效：${error.message}`,
          );
        }
        throw error;
      }
      if (entry.seq !== expected) {
        throw new JournalError(
          "JOURNAL_GAP",
          `撤权日志 seq 缺号：期望 ${expected}，实际 ${entry.seq}`,
        );
      }
      if (byOperation.has(entry.operationId)) {
        throw new JournalError(
          "JOURNAL_CONFLICT",
          `撤权日志 operationId 重复：${entry.operationId}`,
        );
      }
      records.push(entry);
      byOperation.set(entry.operationId, entry);
      expected += 1;
    }

    this.#records = records;
    this.#byOperation = byOperation;
    this.#lastSeq = expected - 1;
    return this;
  }

  /**
   * 追加一条治理记录并同步落盘；成功后返回记录副本。
   * 追加失败抛 JournalError；内存水位只在成功后推进。
   *
   * @param {{operationId: string, kind: string, sourceKeys?: string[], routeIds?: string[], metadata?: object, createdAt: number}} input
   */
  append({ operationId, kind, sourceKeys = [], routeIds = [], metadata = {}, createdAt }) {
    const entry = normalizeEntry({
      seq: this.#lastSeq + 1,
      operationId,
      kind,
      sourceKeys,
      routeIds,
      metadata,
      createdAt,
    });
    const line = `${JSON.stringify(entry)}\n`;
    try {
      mkdirSync(path.dirname(this.#filePath), { recursive: true, mode: 0o700 });
      const fd = openSync(this.#filePath, "a", 0o600);
      try {
        writeSync(fd, line, null, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      // 写入可能部分落盘；重新加载磁盘状态，避免内存 seq 与文件不一致。
      try {
        this.load();
      } catch {
        // 保留原始追加错误；调用方会看到治理未完成。
      }
      throw new JournalError(
        "JOURNAL_APPEND_FAILED",
        `撤权日志追加失败：${error.message}`,
      );
    }
    this.#records.push(entry);
    this.#byOperation.set(entry.operationId, entry);
    this.#lastSeq = entry.seq;
    return cloneEntry(entry);
  }

  /**
   * @param {string} operationId
   * @returns {ReturnType<typeof cloneEntry> | null}
   */
  get(operationId) {
    const entry = this.#byOperation.get(operationId);
    return entry ? cloneEntry(entry) : null;
  }

  /**
   * @returns {Array<ReturnType<typeof cloneEntry>>}
   */
  records() {
    return this.#records.map((entry) => cloneEntry(entry));
  }
}
