import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { mainSql, yearSql } from "./migrations/001-initial.js";
import { mainSql as storeMainSql, yearSql as storeYearSql } from "./migrations/002-store.js";
import {
  mainSql as identityMainSql,
  yearSql as identityYearSql,
} from "./migrations/003-identity.js";
import {
  mainSql as sourcesMainSql,
  yearSql as sourcesYearSql,
} from "./migrations/004-sources.js";
import {
  mainSql as listsMainSql,
  yearSql as listsYearSql,
} from "./migrations/005-lists.js";
import {
  mainSql as budgetMainSql,
  yearSql as budgetYearSql,
} from "./migrations/006-budget.js";
import {
  mainSql as rhythmMainSql,
  yearSql as rhythmYearSql,
} from "./migrations/007-rhythm-relationships.js";
import {
  mainSql as actionsMainSql,
  yearSql as actionsYearSql,
} from "./migrations/008-actions.js";
import {
  mainSql as learningMainSql,
  yearSql as learningYearSql,
} from "./migrations/009-learning.js";
import {
  mainSql as firstContactMainSql,
  yearSql as firstContactYearSql,
} from "./migrations/010-first-contact.js";
import {
  mainSql as goodnightMainSql,
  yearSql as goodnightYearSql,
} from "./migrations/011-goodnight.js";
import {
  mainSql as groupParticipationMainSql,
  yearSql as groupParticipationYearSql,
} from "./migrations/012-group-participation.js";
import {
  mainSql as qzoneScenarioMainSql,
  yearSql as qzoneScenarioYearSql,
} from "./migrations/013-qzone-scenario.js";
import {
  mainSql as resourcesMainSql,
  yearSql as resourcesYearSql,
} from "./migrations/014-resources.js";
import {
  mainSql as inputMediaMainSql,
  yearSql as inputMediaYearSql,
} from "./migrations/015-input-media.js";
import {
  mainSql as mediaGenerationMainSql,
  yearSql as mediaGenerationYearSql,
} from "./migrations/016-media-generation.js";
import {
  mainSql as memoryV1MainSql,
  yearSql as memoryV1YearSql,
} from "./migrations/017-memory-v1.js";
import {
  mainSql as profileSchemaMainSql,
  yearSql as profileSchemaYearSql,
} from "./migrations/019-profile-schema.js";
import {
  mainSql as backgroundLearningMainSql,
  yearSql as backgroundLearningYearSql,
} from "./migrations/020-background-learning.js";

const BUSY_TIMEOUT_MS = 5000;
const DATA_DIR_MODE = 0o700;
const DATABASE_FILE_MODE = 0o600;
const MIN_YEAR = 1;
const MAX_YEAR = 9999;
const YEAR_FILE_PATTERN = /^(\d{4})\.sqlite$/;

// 后续Store兼容新增迁移时在此追加；每个条目必须同时提供主库与年库SQL。
const MIGRATIONS = Object.freeze([
  Object.freeze({ version: 1, mainSql, yearSql }),
  Object.freeze({ version: 2, mainSql: storeMainSql, yearSql: storeYearSql }),
  Object.freeze({
    version: 3,
    mainSql: identityMainSql,
    yearSql: identityYearSql,
  }),
  Object.freeze({
    version: 4,
    mainSql: sourcesMainSql,
    yearSql: sourcesYearSql,
  }),
  Object.freeze({
    version: 5,
    mainSql: listsMainSql,
    yearSql: listsYearSql,
  }),
  Object.freeze({
    version: 6,
    mainSql: budgetMainSql,
    yearSql: budgetYearSql,
  }),
  Object.freeze({
    version: 7,
    mainSql: rhythmMainSql,
    yearSql: rhythmYearSql,
  }),
  Object.freeze({
    version: 8,
    mainSql: actionsMainSql,
    yearSql: actionsYearSql,
  }),
  Object.freeze({
    version: 9,
    mainSql: learningMainSql,
    yearSql: learningYearSql,
  }),
  Object.freeze({
    version: 10,
    mainSql: firstContactMainSql,
    yearSql: firstContactYearSql,
  }),
  Object.freeze({
    version: 11,
    mainSql: goodnightMainSql,
    yearSql: goodnightYearSql,
  }),
  Object.freeze({
    version: 12,
    mainSql: groupParticipationMainSql,
    yearSql: groupParticipationYearSql,
  }),
  Object.freeze({
    version: 13,
    mainSql: qzoneScenarioMainSql,
    yearSql: qzoneScenarioYearSql,
  }),
  Object.freeze({
    version: 14,
    mainSql: resourcesMainSql,
    yearSql: resourcesYearSql,
  }),
  Object.freeze({
    version: 15,
    mainSql: inputMediaMainSql,
    yearSql: inputMediaYearSql,
  }),
  Object.freeze({
    version: 16,
    mainSql: mediaGenerationMainSql,
    yearSql: mediaGenerationYearSql,
  }),
  Object.freeze({
    version: 17,
    mainSql: memoryV1MainSql,
    yearSql: memoryV1YearSql,
  }),
  // 018-evolution.js 预留给后续阶段，不在此注册。
  Object.freeze({
    version: 19,
    mainSql: profileSchemaMainSql,
    yearSql: profileSchemaYearSql,
  }),
  Object.freeze({
    version: 20,
    mainSql: backgroundLearningMainSql,
    yearSql: backgroundLearningYearSql,
  }),
]);

function ensurePrivateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: DATA_DIR_MODE });
  chmodSync(directory, DATA_DIR_MODE);
}

function ensurePrivateDatabaseFile(file) {
  const handle = openSync(file, "a", DATABASE_FILE_MODE);
  closeSync(handle);
  chmodSync(file, DATABASE_FILE_MODE);
}

function secureDatabaseSidecars(file) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = `${file}${suffix}`;
    try {
      chmodSync(sidecar, DATABASE_FILE_MODE);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

function configureConnection(db) {
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
}

function applyMigrations(db, selectSql) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `);
  for (const migration of MIGRATIONS) {
    // 在同一个写事务里复查版本，避免并发打开时重复应用。
    db.exec("BEGIN IMMEDIATE");
    try {
      const applied = db
        .prepare("SELECT 1 AS applied FROM schema_migrations WHERE version = ?")
        .get(migration.version);
      if (!applied) {
        db.exec(selectSql(migration));
        db
          .prepare(
            "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
          )
          .run(migration.version, Date.now());
      }
      db.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(db);
      throw error;
    }
  }
}

function rollbackQuietly(db) {
  try {
    db.exec("ROLLBACK");
  } catch {
    // 保留原始错误；回滚失败通常意味着连接已不可用。
  }
}

function isThenable(value) {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof value.then === "function"
  );
}

function isAsyncFunction(operation) {
  return operation.constructor?.name === "AsyncFunction";
}

function openDatabase(file, selectSql) {
  ensurePrivateDatabaseFile(file);
  const db = new DatabaseSync(file);
  try {
    configureConnection(db);
    applyMigrations(db, selectSql);
    secureDatabaseSidecars(file);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // 打开失败时尽力释放连接。
    }
    throw error;
  }
}

/**
 * 主库 + 按年分库的SQLite连接生命周期。
 *
 * 只负责连接、schema迁移与基础事务边界；事件登记、查询、备份等
 * 由后续repository/服务在写屏障内实现。
 */
export class SqliteStorage {
  #yearDbs = new Map();
  #writeQueue = Promise.resolve();
  #initialized = false;
  #closed = false;
  #closePromise = null;

  constructor(root, { dataDir } = {}) {
    if (typeof root !== "string" || !root.trim()) {
      throw new TypeError("root 必须是非空字符串");
    }
    if (
      dataDir !== undefined &&
      (typeof dataDir !== "string" || !dataDir.trim())
    ) {
      throw new TypeError("dataDir 必须是非空字符串");
    }
    const absoluteRoot = path.resolve(root);
    this.root = absoluteRoot;
    this.dataDir =
      dataDir === undefined
        ? path.join(absoluteRoot, "data")
        : path.resolve(absoluteRoot, dataDir);
    this.mainPath = path.join(this.dataDir, "main.sqlite");
    this.eventsDir = path.join(this.dataDir, "events");
    this.main = null;
  }

  async init() {
    if (this.#closed) throw new Error("SqliteStorage 已关闭");
    if (this.#initialized) return this;

    ensurePrivateDirectory(this.dataDir);
    ensurePrivateDirectory(this.eventsDir);

    let main;
    try {
      main = openDatabase(this.mainPath, (migration) => migration.mainSql);
      this.main = main;
      this.#discoverYearDatabases();
    } catch (error) {
      for (const db of this.#yearDbs.values()) {
        try {
          db.close();
        } catch {
          // 初始化失败时尽力清理已打开的连接。
        }
      }
      this.#yearDbs.clear();
      if (main) {
        try {
          main.close();
        } catch {
          // 初始化失败时尽力清理主库连接。
        }
      }
      this.main = null;
      throw error;
    }

    this.#initialized = true;
    return this;
  }

  year(yearNumber) {
    if (this.#closed) throw new Error("SqliteStorage 已关闭");
    if (!this.#initialized) {
      throw new Error("SqliteStorage.init() 尚未完成");
    }
    if (
      !Number.isInteger(yearNumber) ||
      yearNumber < MIN_YEAR ||
      yearNumber > MAX_YEAR
    ) {
      throw new RangeError(
        `year 必须是 ${MIN_YEAR}-${MAX_YEAR} 之间的公历整数年份`,
      );
    }
    return this.#openYearDatabase(yearNumber);
  }

  listYears() {
    return [...this.#yearDbs.keys()].sort((a, b) => a - b);
  }

  async withWriteBarrier(operation) {
    if (typeof operation !== "function") {
      throw new TypeError("operation 必须是函数");
    }
    if (this.#closed) throw new Error("SqliteStorage 已关闭");
    const run = this.#writeQueue.then(() => operation());
    // 队列自身吞掉失败，单个写操作失败不能毒化后续操作。
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  transaction(operation, db = this.main) {
    if (typeof operation !== "function") {
      throw new TypeError("operation 必须是函数");
    }
    const connection = db ?? this.main;
    if (!connection) throw new Error("SqliteStorage.init() 尚未完成");
    if (isAsyncFunction(operation)) {
      throw new TypeError("transaction 不支持异步函数");
    }

    connection.exec("BEGIN IMMEDIATE");
    let result;
    try {
      result = operation(connection);
    } catch (error) {
      rollbackQuietly(connection);
      throw error;
    }
    if (isThenable(result)) {
      rollbackQuietly(connection);
      throw new TypeError("transaction 不支持返回 Promise 的操作");
    }

    try {
      connection.exec("COMMIT");
    } catch (error) {
      rollbackQuietly(connection);
      throw error;
    }
    return result;
  }

  async close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closed = true;
    this.#closePromise = this.#closeConnections();
    return this.#closePromise;
  }

  async #closeConnections() {
    try {
      await this.#writeQueue;
    } catch {
      // 队列已由withWriteBarrier转为成功态；这里只是防御。
    }
    const databases = [...this.#yearDbs.values()];
    this.#yearDbs.clear();
    if (this.main) databases.push(this.main);
    for (const db of databases) {
      try {
        db.close();
      } catch {
        // 可重复close：已被别处关闭的连接忽略。
      }
    }
  }

  #discoverYearDatabases() {
    const entries = readdirSync(this.eventsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = YEAR_FILE_PATTERN.exec(entry.name);
      if (!match) continue;
      const yearNumber = Number(match[1]);
      if (
        !Number.isInteger(yearNumber) ||
        yearNumber < MIN_YEAR ||
        yearNumber > MAX_YEAR
      ) {
        continue;
      }
      this.#openYearDatabase(yearNumber);
    }
  }

  #openYearDatabase(yearNumber) {
    const existing = this.#yearDbs.get(yearNumber);
    if (existing) return existing;
    const file = path.join(
      this.eventsDir,
      `${String(yearNumber).padStart(4, "0")}.sqlite`,
    );
    const db = openDatabase(file, (migration) => migration.yearSql);
    this.#yearDbs.set(yearNumber, db);
    return db;
  }
}
