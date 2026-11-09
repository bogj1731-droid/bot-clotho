import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { rankMatches } from "./search.js";
import { LedgerRepository } from "./modules/ledger/repository.js";
import { SqliteStorage } from "./storage/sqlite.js";
import { StoreRepository } from "./storage/store-repository.js";
import { createBackup } from "./storage/backup.js";
import { fingerprintSnapshot, importLegacyFile } from "./storage/legacy-import.js";
import { normalizeAudience } from "./sources/keys.js";

const MAX_HISTORY = 80;
const DEFAULT_MAX_MEMORIES = 50;
const DATA_VERSION = 2;
const STORE_FILE = path.join("data", "store.json");
const TOUCH_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const MEMORY_TYPES = Object.freeze([
  "personal",
  "preference",
  "event",
  "emotion",
  "fact",
]);
export const MEMORY_SOURCES = Object.freeze(["auto", "tool", "manual"]);

const MEMORY_TYPE_SET = new Set(MEMORY_TYPES);
const MEMORY_SOURCE_SET = new Set(MEMORY_SOURCES);
const MEMORY_STATUSES = Object.freeze([
  "confirmed",
  "candidate",
  "retracted_pending",
  "deleted",
]);
const MEMORY_STATUS_SET = new Set(MEMORY_STATUSES);

function clone(value) {
  return structuredClone(value);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function emptyData() {
  return {
    version: DATA_VERSION,
    conversations: {},
    memories: {},
  };
}

function normalizeKey(key) {
  if (typeof key !== "string" || !key.trim()) {
    throw new TypeError("会话 key 必须是非空字符串");
  }
  return key;
}

function validateMessage(message) {
  if (!isPlainObject(message)) throw new TypeError("消息必须是对象");
  if (!["system", "user", "assistant", "tool"].includes(message.role)) {
    throw new TypeError("消息 role 无效");
  }
  if (
    "content" in message &&
    typeof message.content !== "string" &&
    message.content !== null
  ) {
    throw new TypeError("消息 content 必须是字符串或 null");
  }
}

function isoTime(value, fallback) {
  if (value === undefined) return fallback;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString();
  }
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) {
    throw new TypeError("记忆时间必须是合法的 ISO 时间");
  }
  return new Date(value).toISOString();
}

function normalizeMemoryRecord(raw, now = new Date().toISOString()) {
  if (!isPlainObject(raw)) throw new TypeError("记忆条目必须是对象");
  if (typeof raw.id !== "string" || !raw.id) {
    throw new TypeError("记忆 id 必须是非空字符串");
  }
  if (typeof raw.text !== "string" || !raw.text.trim()) {
    throw new TypeError("记忆内容必须是非空字符串");
  }
  const type = raw.type ?? "fact";
  if (!MEMORY_TYPE_SET.has(type)) throw new TypeError("记忆类型无效");
  const importance = raw.importance ?? 5;
  if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
    throw new TypeError("记忆重要度必须是 1..10 的整数");
  }
  const source = raw.source ?? "manual";
  if (!MEMORY_SOURCE_SET.has(source)) throw new TypeError("记忆来源无效");
  const createdAt = isoTime(raw.createdAt, now);
  const updatedAt = isoTime(raw.updatedAt, createdAt);
  const lastAccessedAt = isoTime(raw.lastAccessedAt, updatedAt);
  return {
    id: raw.id,
    text: raw.text.trim().slice(0, 2000),
    type,
    importance,
    source,
    createdAt,
    updatedAt,
    lastAccessedAt,
  };
}

function validateData(data) {
  if (!isPlainObject(data) || ![1, DATA_VERSION].includes(data.version)) {
    throw new TypeError("导入数据版本不受支持");
  }
  if (!isPlainObject(data.conversations) || !isPlainObject(data.memories)) {
    throw new TypeError("导入数据缺少 conversations 或 memories");
  }
  const conversations = {};
  for (const [key, messages] of Object.entries(data.conversations)) {
    normalizeKey(key);
    if (!Array.isArray(messages)) throw new TypeError(`会话 ${key} 的历史格式无效`);
    messages.forEach(validateMessage);
    conversations[key] = clone(messages);
  }
  const memories = {};
  const now = new Date().toISOString();
  for (const [key, list] of Object.entries(data.memories)) {
    normalizeKey(key);
    if (!Array.isArray(list)) throw new TypeError(`记忆 ${key} 的格式无效`);
    try {
      memories[key] = list.map((memory) => normalizeMemoryRecord(memory, now));
    } catch {
      throw new TypeError(`记忆 ${key} 包含无效条目`);
    }
  }
  return {
    version: DATA_VERSION,
    conversations,
    memories,
  };
}

function normalizeMemoryText(text) {
  return String(text ?? "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("zh-CN");
}

function timeValue(value) {
  const parsed = Date.parse(value ?? "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function compareMemories(a, b) {
  return (
    b.importance - a.importance ||
    timeValue(b.lastAccessedAt) - timeValue(a.lastAccessedAt) ||
    timeValue(b.createdAt) - timeValue(a.createdAt) ||
    a.id.localeCompare(b.id)
  );
}

function pruneList(list, maxMemories) {
  if (list.length <= maxMemories) return list;
  const remove = new Set(
    [...list]
      .sort(compareMemories)
      .reverse()
      .slice(0, list.length - maxMemories)
      .map((memory) => memory.id),
  );
  return list.filter((memory) => !remove.has(memory.id));
}

function parseStoreData(raw, file) {
  try {
    return JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error(`数据文件损坏，已停止载入：${file}`);
    }
    throw error;
  }
}

function normalizeEventIds(value, label = "sourceEventIds") {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError(`${label} 必须是数组`);
  const ids = [];
  for (const id of value) {
    if (typeof id !== "string" || !id.trim()) {
      throw new TypeError(`${label} 只能包含非空字符串`);
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

function normalizeUnitId(value, label = "unitId") {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${label} 必须是非空字符串`);
  }
  return value;
}

function normalizeAppendMessages(messages, options) {
  if (options === null || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("append options 必须是对象");
  }
  const topEventIds = normalizeEventIds(options.sourceEventIds);
  const topUnitId = normalizeUnitId(options.unitId);
  messages.forEach(validateMessage);
  for (const message of messages) {
    if (!["user", "assistant"].includes(message.role)) {
      throw new TypeError(
        "append 只接受 user/assistant 消息；system/tool 不能关联账本事实",
      );
    }
  }
  const userCount = messages.filter((message) => message.role === "user").length;
  const assistantCount = messages.filter(
    (message) => message.role === "assistant",
  ).length;

  return messages.map((message) => {
    if (message.role === "user") {
      const hasOwn = Object.prototype.hasOwnProperty.call(
        message,
        "sourceEventIds",
      );
      if (hasOwn && topEventIds.length) {
        throw new TypeError(
          "sourceEventIds 不能同时在 append 参数和 user 消息上指定",
        );
      }
      if (!hasOwn && userCount > 1) {
        throw new TypeError("多条 user 消息必须逐条提供 sourceEventIds");
      }
      const ids = hasOwn
        ? normalizeEventIds(message.sourceEventIds)
        : topEventIds;
      if (!ids.length) {
        throw new TypeError("append 的 user 消息必须引用至少一个真实入站事件");
      }
      if (Object.prototype.hasOwnProperty.call(message, "unitId")) {
        throw new TypeError("user 消息不能引用投递单元");
      }
      return { role: "user", sourceEventIds: [...ids], unitId: null };
    }

    const hasOwn = Object.prototype.hasOwnProperty.call(message, "unitId");
    if (hasOwn && topUnitId) {
      throw new TypeError(
        "unitId 不能同时在 append 参数和 assistant 消息上指定",
      );
    }
    if (!hasOwn && assistantCount > 1) {
      throw new TypeError("多条 assistant 消息必须逐条提供 unitId");
    }
    const unitId = hasOwn ? normalizeUnitId(message.unitId) : topUnitId;
    if (!unitId) {
      throw new TypeError("append 的 assistant 消息必须引用真实已发送单元");
    }
    if (Object.prototype.hasOwnProperty.call(message, "sourceEventIds")) {
      throw new TypeError("assistant 消息不能引用入站事件");
    }
    return { role: "assistant", sourceEventIds: [], unitId };
  });
}

export class Store {
  constructor(root, { storage = null, ledger = null } = {}) {
    if (typeof root !== "string" || !root.trim()) {
      throw new TypeError("root 必须是非空路径");
    }
    this.root = path.resolve(root);
    this.file = path.join(this.root, STORE_FILE);
    this.backupDir = path.join(this.root, "data", "backups");
    this.storage = storage ?? new SqliteStorage(this.root);
    this.ledger = ledger ?? new LedgerRepository(this.storage);
    this._ownsStorage = storage === null;
    this.repository = new StoreRepository(this.storage);
    this.data = emptyData();
    this._initialized = false;
    this._closed = false;
    this._queue = Promise.resolve();
  }

  _locked(operation) {
    const result = this._queue.then(operation, operation);
    this._queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async init() {
    return this._locked(async () => {
      if (this._initialized) return this;
      await this.storage.init();
      if (this.ledger && typeof this.ledger.init === "function") {
        await this.ledger.init();
      }
      await this._importLegacyJsonUnlocked();
      this._initialized = true;
      return this;
    });
  }

  // 旧 JSON 只迁移一次：SQLite 成为唯一主写，store.json 保持原样作为只读归档。
  async _importLegacyJsonUnlocked() {
    const sourceFile = path
      .relative(this.root, this.file)
      .split(path.sep)
      .join("/");
    if (await this.repository.hasImportSource(sourceFile)) return;

    let raw;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    const parsed = parseStoreData(raw, this.file);
    const valid = validateData(parsed);
    const fingerprint = fingerprintSnapshot(valid);
    const prefix = parsed?.version === 1 ? "store-v1" : "store-legacy";
    await this._archiveRawUnlocked(raw, prefix);
    const result = await importLegacyFile({
      root: this.root,
      file: this.file,
      repository: this.repository,
      validateData,
      batchId: `auto-${Date.now().toString(36)}-${fingerprint.slice(0, 12)}`,
    });
    if (result.status === "imported") this.data = valid;
  }

  async _archiveRawUnlocked(raw, prefix) {
    await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const file = path.join(
      this.backupDir,
      `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 8)}.json`,
    );
    await writeFile(file, raw.endsWith("\n") ? raw : `${raw}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    return file;
  }

  async close() {
    return this._locked(async () => {
      if (this._closed) return;
      if (this._ownsStorage && typeof this.storage.close === "function") {
        await this.storage.close();
      }
      this._closed = true;
    });
  }

  async history(key, { access = null, gate = null } = {}) {
    return this._locked(() =>
      this.repository.history(normalizeKey(key), {
        limit: MAX_HISTORY,
        access,
        gate,
      }),
    );
  }

  async append(key, messages, options = {}) {
    return this._locked(async () => {
      const normalized = normalizeKey(key);
      if (!Array.isArray(messages)) throw new TypeError("messages 必须是数组");
      const prepared = normalizeAppendMessages(messages, options);
      await this.repository.append(normalized, prepared, {
        maxHistory: MAX_HISTORY,
      });
    });
  }

  async resetHistory(key) {
    return this._locked(() => this.repository.resetHistory(normalizeKey(key)));
  }

  async memories(
    key,
    {
      limit = null,
      touch = false,
      touchIntervalMs = TOUCH_INTERVAL_MS,
      access = null,
      gate = null,
      extraKeys = [],
    } = {},
  ) {
    return this._locked(async () => {
      const normalized = normalizeKey(key);
      if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
        throw new TypeError("记忆 limit 必须是正整数");
      }
      const keys = [normalized];
      if (Array.isArray(extraKeys)) {
        for (const extra of extraKeys) {
          if (typeof extra !== "string" || !extra.trim()) continue;
          if (!keys.includes(extra)) keys.push(extra);
        }
      }
      return this.repository.memories(keys, {
        limit,
        touch,
        touchIntervalMs,
        access,
        gate,
        scopeKeys: keys,
      });
    });
  }

  async searchMemories(
    key,
    query,
    { limit = 10, access = null, gate = null, extraKeys = [] } = {},
  ) {
    return this._locked(async () => {
      const normalized = normalizeKey(key);
      const keys = [normalized];
      if (Array.isArray(extraKeys)) {
        for (const extra of extraKeys) {
          if (typeof extra !== "string" || !extra.trim()) continue;
          if (!keys.includes(extra)) keys.push(extra);
        }
      }
      const list = await this.repository.memories(keys, {
        access,
        gate,
        scopeKeys: keys,
      });
      return rankMatches(list, query, {
        limit,
        textOf: (memory) => memory.text,
        compare: compareMemories,
      });
    });
  }

  async searchHistory(key, query, { limit = 10, access = null, gate = null } = {}) {
    return this._locked(async () => {
      const normalized = normalizeKey(key);
      const messages = (await this.repository.history(normalized, {
        limit: MAX_HISTORY,
        access,
        gate,
      })).filter(
        (message) =>
          ["user", "assistant"].includes(message.role) &&
          typeof message.content === "string" &&
          message.content.trim(),
      );
      return rankMatches(messages, query, {
        limit,
        textOf: (message) => message.content,
      });
    });
  }

  async memoryScopes() {
    return this._locked(() => this.repository.memoryScopes());
  }

  async remember(
    key,
    text,
    {
      type = "fact",
      importance = 5,
      source = "manual",
      maxMemories = DEFAULT_MAX_MEMORIES,
      now = new Date().toISOString(),
      status = "confirmed",
      audience = { kind: "none" },
      version = 1,
    } = {},
  ) {
    return this._locked(async () => {
      const normalized = normalizeKey(key);
      if (typeof text !== "string" || !text.trim()) {
        throw new TypeError("记忆内容必须是非空字符串");
      }
      if (!MEMORY_TYPE_SET.has(type)) throw new TypeError("记忆类型无效");
      if (!Number.isInteger(importance) || importance < 1 || importance > 10) {
        throw new TypeError("记忆重要度必须是 1..10 的整数");
      }
      if (!MEMORY_SOURCE_SET.has(source)) throw new TypeError("记忆来源无效");
      if (!Number.isInteger(maxMemories) || maxMemories < 1) {
        throw new TypeError("maxMemories 必须是正整数");
      }
      if (!MEMORY_STATUS_SET.has(status)) throw new TypeError("记忆状态无效");
      if (!Number.isSafeInteger(version) || version < 1) {
        throw new TypeError("记忆版本必须是正整数");
      }
      const normalizedAudience = normalizeAudience(audience);
      const timestamp = isoTime(now, new Date().toISOString());
      const memory = {
        id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        text: text.trim().slice(0, 2000),
        type,
        importance,
        source,
        createdAt: timestamp,
        updatedAt: timestamp,
        lastAccessedAt: timestamp,
        status,
        audience: normalizedAudience,
        version,
      };
      return this.repository.remember(normalized, memory, { maxMemories });
    });
  }

  async forget(key, id) {
    return this._locked(async () => {
      const normalized = normalizeKey(key);
      if (typeof id !== "string" || !id) {
        throw new TypeError("记忆 id 必须是非空字符串");
      }
      return this.repository.forget(normalized, id);
    });
  }

  async clearMemories(key) {
    return this._locked(() =>
      this.repository.clearMemories(normalizeKey(key)),
    );
  }

  async exportData() {
    return this._locked(() => this.repository.exportData());
  }

  async _backupDataUnlocked(data, prefix = "store") {
    await mkdir(this.backupDir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replaceAll(":", "-");
    const file = path.join(
      this.backupDir,
      `${prefix}-${stamp}-${Math.random().toString(36).slice(2, 8)}.json`,
    );
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
    return file;
  }

  async _backupUnlocked() {
    return this._backupDataUnlocked(await this.repository.exportData());
  }

  async importData(data) {
    const valid = validateData(data);
    return this._locked(async () => {
      const backupPath = await this._backupUnlocked();
      await this.repository.replaceSnapshot(valid);
      this.data = clone(valid);
      return { backupPath };
    });
  }

  async backup() {
    return this._locked(async () => {
      const stamp = new Date().toISOString().replaceAll(":", "-");
      const destination = path.join(
        this.root,
        "backups",
        `store-${stamp}-${Math.random().toString(36).slice(2, 8)}`,
      );
      await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      const result = await createBackup(this.storage, {
        destination,
        root: this.root,
      });
      if (!result?.ok) {
        throw new Error(
          `完整备份失败（${result?.code ?? "UNKNOWN"}）：${result?.message ?? "未知错误"}`,
        );
      }
      return result.value.backupDir;
    });
  }
}

export { validateData };
