/**
 * 12-Cutover 备份授权清单与恢复前置门。
 *
 * 把“新权威数据类别 + 旧路径退役声明 + 失效水位 + 迁移上限”写入备份
 * manifest（version 2）；恢复前先校验独立撤权日志的存在、连续 seq 与
 * 水位，再允许创建新目标目录。清单与日志只保存元数据，不保存正文/秘密。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

import { fail, ok } from "../core/contracts.js";
import { RevocationJournal } from "../sources/journal.js";
import {
  AUTHORITY_DATA_CLASSES,
  AUTHORITY_FORMAT_VERSION,
  AUTHORITY_MAX_READABLE_SCHEMA_VERSION,
  AUTHORITY_MIN_SCHEMA_VERSION,
  BACKUP_FORMAT_VERSION,
  BACKUP_MIN_FORMAT_VERSION,
  GOVERNANCE_LOG_VERSION,
  MEMORY_AUTHORITY_TABLES,
  REVOCATIONS_REL,
  STORAGE_VERSION_LEGACY,
  STORAGE_VERSION_MEMORY_V1,
} from "./constants.js";
import { isPlainObject, readCutoverStateSync } from "./cutover-state.js";

const WRITER_POLICY_BY_STORAGE = Object.freeze({
  [STORAGE_VERSION_LEGACY]: "legacy-single",
  [STORAGE_VERSION_MEMORY_V1]: "memory-v1-single",
});

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isNonNegativeInt(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return Number.isSafeInteger(value) && value >= 1;
}

function isChecksum(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

/**
 * 读取并严格校验独立撤权日志。只读，不创建文件。
 * @returns {{ok:true,value:{exists:boolean,file:string,size:number,checksum:string|null,count:number,lastSeq:number,byOperation:Map<string,number>}}|object}
 */
export function inspectRevocationsJournal(root) {
  const base = path.resolve(root);
  const file = path.join(base, ...REVOCATIONS_REL.split("/"));
  if (!existsSync(file)) {
    return ok({
      exists: false,
      file,
      size: 0,
      checksum: null,
      count: 0,
      lastSeq: 0,
      byOperation: new Map(),
    });
  }
  let bytes;
  let loaded;
  try {
    bytes = readFileSync(file);
    loaded = new RevocationJournal(file).load();
  } catch (error) {
    return fail(
      "GOVERNANCE_LOG_INVALID",
      `独立撤权日志无效：${String(error?.code ?? error?.message ?? "UNKNOWN")}`,
      { retryable: false },
    );
  }
  const records = loaded.records();
  const byOperation = new Map();
  for (const record of records) {
    if (
      !isNonEmptyString(record.operationId) ||
      !isPositiveInt(record.seq) ||
      byOperation.has(record.operationId)
    ) {
      return fail("GOVERNANCE_LOG_INVALID", "独立撤权日志包含重复或非法操作记录");
    }
    byOperation.set(record.operationId, record.seq);
  }
  if (loaded.lastSeq !== records.length) {
    return fail("GOVERNANCE_LOG_INVALID", "独立撤权日志 seq 不连续");
  }
  return ok({
    exists: true,
    file,
    size: bytes.length,
    checksum: createHash("sha256").update(bytes).digest("hex"),
    count: records.length,
    lastSeq: loaded.lastSeq,
    byOperation,
  });
}

function dataClassSummary(db) {
  const existing = new Set(
    db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all()
      .map((row) => String(row.name)),
  );
  const classes = [];
  for (const definition of AUTHORITY_DATA_CLASSES) {
    const tables = {};
    let presentCount = 0;
    for (const table of definition.tables) {
      if (!existing.has(table)) continue;
      const counted = db
        .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(table)}`)
        .get();
      tables[table] = Number(counted.count);
      presentCount += 1;
    }
    classes.push({
      id: definition.id,
      version: definition.version,
      present: presentCount > 0,
      tables,
    });
  }
  return classes;
}

/**
 * 在快照写屏障内收集备份授权清单。失败时调用方不得写出备份。
 * @param {object} options
 * @param {import("../storage/sqlite.js").SqliteStorage} options.storage
 * @param {string} options.root
 * @param {string[]} options.includePaths 已校验的相对包含路径
 * @param {object[]} options.entries 已收集的备份条目
 * @param {number} options.mainSchema
 */
export function collectBackupAuthority({
  storage,
  root,
  includePaths,
  entries,
  mainSchema,
}) {
  if (
    !storage?.main ||
    !isNonEmptyString(root) ||
    !Array.isArray(includePaths) ||
    !Array.isArray(entries) ||
    !isPositiveInt(mainSchema)
  ) {
    return fail("INVALID_AUTHORITY_INPUT", "备份授权清单输入不合法");
  }
  const stateRead = readCutoverStateSync(root);
  if (!stateRead.ok) return stateRead;
  const { exists: stateExists, state } = stateRead.value;

  let storageVersion = STORAGE_VERSION_LEGACY;
  let memoryStorageVersion = STORAGE_VERSION_LEGACY;
  let cutover = null;
  if (stateExists) {
    if (state.status === "active" || state.status === "rolled-back") {
      storageVersion = STORAGE_VERSION_MEMORY_V1;
      memoryStorageVersion = STORAGE_VERSION_MEMORY_V1;
      cutover = {
        cutoverId: state.cutoverId,
        revision: state.cutoverRevision,
        status: state.status,
      };
    }
  }
  const writerPolicy = WRITER_POLICY_BY_STORAGE[storageVersion];

  const yearSchemas = entries
    .filter((entry) => entry.role === "year-db")
    .map((entry) => ({ year: entry.year, schemaVersion: entry.schemaVersion }))
    .sort((left, right) => left.year - right.year);
  const schemas = [mainSchema, ...yearSchemas.map((entry) => entry.schemaVersion)];
  const maxSchema = Math.max(...schemas);
  if (maxSchema > AUTHORITY_MAX_READABLE_SCHEMA_VERSION) {
    return fail(
      "BACKUP_SCHEMA_UNSUPPORTED",
      `备份 schema ${maxSchema} 高于本版本可读取上限 ${AUTHORITY_MAX_READABLE_SCHEMA_VERSION}`,
    );
  }

  const dataClasses = dataClassSummary(storage.main);
  const memoryClass = dataClasses.find((entry) => entry.id === "memory");
  if (
    storageVersion === STORAGE_VERSION_MEMORY_V1 &&
    (mainSchema < AUTHORITY_MIN_SCHEMA_VERSION ||
      !memoryClass?.present ||
      Object.keys(memoryClass.tables).length !== MEMORY_AUTHORITY_TABLES.length)
  ) {
    return fail(
      "CUTOVER_STATE_INVALID",
      "切换状态声明的 memory-v1 与数据库 schema/表不一致",
    );
  }

  const journalInfo = inspectRevocationsJournal(root);
  if (!journalInfo.ok) return journalInfo;
  const journal = journalInfo.value;
  const journalIncluded = includePaths.includes(REVOCATIONS_REL);

  const hasRevocations = storage.main
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'revocations'",
    )
    .get();
  let revocationRows = [];
  let revocationsSeq = 0;
  if (hasRevocations) {
    revocationRows = storage.main
      .prepare(
        "SELECT operation_id, journal_seq, projection_state FROM revocations ORDER BY seq ASC",
      )
      .all();
    const maxRow = storage.main
      .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM revocations")
      .get();
    revocationsSeq = Number(maxRow.maxSeq ?? 0);
  }
  let journalSeqMax = 0;
  let pending = 0;
  for (const row of revocationRows) {
    const journalSeq = Number(row.journal_seq);
    if (!isPositiveInt(journalSeq)) {
      return fail(
        "GOVERNANCE_LOG_INVALID",
        "数据库撤权记录缺少有效 journal_seq",
      );
    }
    if (row.projection_state !== "completed") pending += 1;
    const externalSeq = journal.byOperation.get(row.operation_id);
    if (externalSeq !== journalSeq) {
      return fail(
        "GOVERNANCE_LOG_STALE",
        "独立撤权日志未覆盖数据库中的撤权记录",
      );
    }
    journalSeqMax = Math.max(journalSeqMax, journalSeq);
  }
  if (journal.count < revocationRows.length) {
    return fail(
      "GOVERNANCE_LOG_STALE",
      "独立撤权日志记录数少于数据库撤权投影",
    );
  }
  const pendingProjections = pending + (journal.count - revocationRows.length);

  const governance = {
    logVersion: GOVERNANCE_LOG_VERSION,
    journal: {
      path: REVOCATIONS_REL,
      included: journalIncluded,
      exists: journal.exists,
      count: journal.count,
      lastSeq: journal.lastSeq,
      size: journal.size,
      checksum: journal.checksum,
    },
    revocations: {
      count: revocationRows.length,
      maxSeq: revocationsSeq,
      pending,
      journalSeqMax,
    },
    watermark: {
      journalLastSeq: journal.lastSeq,
      revocationsSeq,
      pendingProjections,
    },
  };

  const schema = {
    main: mainSchema,
    years: yearSchemas,
    max: maxSchema,
  };
  const minReader = {
    manifestVersion: BACKUP_FORMAT_VERSION,
    authorityFormatVersion: AUTHORITY_FORMAT_VERSION,
    schemaVersion: mainSchema,
    maxSchemaVersion: maxSchema,
    governanceLogVersion: GOVERNANCE_LOG_VERSION,
    storageVersion,
    memoryStorageVersion,
  };
  const authority = {
    formatVersion: AUTHORITY_FORMAT_VERSION,
    storageVersion,
    memoryStorageVersion,
    writerPolicy,
    singleWriter: true,
    dualWriteAllowed: false,
    cutover,
    schema,
    minReader,
    governance,
    dataClasses,
  };
  const validated = validateAuthority(authority, {
    version: BACKUP_FORMAT_VERSION,
    entries,
  });
  if (!validated.ok) return validated;
  return ok(authority);
}

/**
 * 校验 manifest.authority。manifest 须已通过基础结构校验。
 */
export function validateBackupAuthority(manifest) {
  if (!isPlainObject(manifest)) {
    return fail("INVALID_MANIFEST", "manifest 必须是对象");
  }
  if (manifest.version === 1) {
    if (manifest.authority !== undefined && manifest.authority !== null) {
      return fail("INVALID_MANIFEST", "旧格式备份不应携带授权清单");
    }
    return ok({ legacy: true });
  }
  if (manifest.version !== BACKUP_FORMAT_VERSION) {
    return fail("INVALID_MANIFEST", "不支持的备份格式版本");
  }
  if (!Array.isArray(manifest.entries)) {
    return fail("INVALID_MANIFEST", "manifest 缺少 entries");
  }
  if (!isPlainObject(manifest.authority)) {
    return fail("INVALID_MANIFEST", "备份缺少 authority 授权清单");
  }
  const validated = validateAuthority(manifest.authority, {
    version: manifest.version,
    entries: manifest.entries,
  });
  if (!validated.ok) return validated;
  const authority = manifest.authority;

  const mainEntry = manifest.entries.find((entry) => entry.role === "main-db");
  if (!mainEntry || mainEntry.schemaVersion !== authority.schema.main) {
    return fail("INVALID_MANIFEST", "授权清单主库 schema 与条目不一致");
  }
  const yearEntries = manifest.entries
    .filter((entry) => entry.role === "year-db")
    .map((entry) => ({ year: entry.year, schemaVersion: entry.schemaVersion }))
    .sort((left, right) => left.year - right.year);
  const authorityYears = authority.schema.years;
  if (yearEntries.length !== authorityYears.length) {
    return fail("INVALID_MANIFEST", "授权清单年库列表与条目不一致");
  }
  for (let index = 0; index < yearEntries.length; index += 1) {
    if (
      yearEntries[index].year !== authorityYears[index].year ||
      yearEntries[index].schemaVersion !== authorityYears[index].schemaVersion
    ) {
      return fail("INVALID_MANIFEST", "授权清单年库 schema 与条目不一致");
    }
  }
  return ok();
}

/**
 * 校验 authority 自身字段；导出供测试与写入前自检。
 */
export function validateAuthority(authority, { version, entries } = {}) {
  if (!isPlainObject(authority)) {
    return fail("INVALID_MANIFEST", "授权清单必须是对象");
  }
  if (version !== BACKUP_FORMAT_VERSION) {
    return fail("INVALID_MANIFEST", "授权清单只属于当前备份格式");
  }
  if (!Array.isArray(entries)) {
    return fail("INVALID_MANIFEST", "授权清单校验缺少备份条目");
  }
  if (authority.formatVersion !== AUTHORITY_FORMAT_VERSION) {
    return fail("INVALID_MANIFEST", "不支持的授权清单版本");
  }
  const storageVersion = authority.storageVersion;
  if (
    storageVersion !== STORAGE_VERSION_LEGACY &&
    storageVersion !== STORAGE_VERSION_MEMORY_V1
  ) {
    return fail("INVALID_MANIFEST", "授权清单存储版本不合法");
  }
  if (authority.memoryStorageVersion !== storageVersion) {
    return fail("INVALID_MANIFEST", "授权清单记忆存储版本不一致");
  }
  if (authority.writerPolicy !== WRITER_POLICY_BY_STORAGE[storageVersion]) {
    return fail("INVALID_MANIFEST", "授权清单写者策略与存储版本不一致");
  }
  if (authority.singleWriter !== true || authority.dualWriteAllowed !== false) {
    return fail("INVALID_MANIFEST", "授权清单必须声明单写者并禁止双写");
  }
  if (storageVersion === STORAGE_VERSION_MEMORY_V1) {
    if (
      !isPlainObject(authority.cutover) ||
      !isNonEmptyString(authority.cutover.cutoverId) ||
      !isPositiveInt(authority.cutover.revision) ||
      (authority.cutover.status !== "active" &&
        authority.cutover.status !== "rolled-back")
    ) {
      return fail("INVALID_MANIFEST", "memory-v1 授权清单缺少有效切换记录");
    }
  } else if (authority.cutover !== null) {
    return fail("INVALID_MANIFEST", "legacy 授权清单不应携带切换记录");
  }

  const schema = authority.schema;
  if (
    !isPlainObject(schema) ||
    !isPositiveInt(schema.main) ||
    !isPositiveInt(schema.max) ||
    !Array.isArray(schema.years)
  ) {
    return fail("INVALID_MANIFEST", "授权清单 schema 字段不合法");
  }
  if (schema.max > AUTHORITY_MAX_READABLE_SCHEMA_VERSION) {
    return fail("INVALID_MANIFEST", "授权清单 schema 超出可读取上限");
  }
  if (storageVersion === STORAGE_VERSION_MEMORY_V1) {
    if (schema.main < AUTHORITY_MIN_SCHEMA_VERSION) {
      return fail("INVALID_MANIFEST", "memory-v1 授权清单 schema 过低");
    }
  }
  let previousYear = 0;
  let maxSchema = schema.main;
  for (const year of schema.years) {
    if (
      !isPlainObject(year) ||
      !isPositiveInt(year.year) ||
      year.year > 9999 ||
      year.year <= previousYear ||
      !isPositiveInt(year.schemaVersion)
    ) {
      return fail("INVALID_MANIFEST", "授权清单年库 schema 不合法");
    }
    previousYear = year.year;
    maxSchema = Math.max(maxSchema, year.schemaVersion);
  }
  if (schema.max !== maxSchema) {
    return fail("INVALID_MANIFEST", "授权清单最大 schema 不一致");
  }

  const expectedMinReader = {
    manifestVersion: BACKUP_FORMAT_VERSION,
    authorityFormatVersion: AUTHORITY_FORMAT_VERSION,
    schemaVersion: schema.main,
    maxSchemaVersion: schema.max,
    governanceLogVersion: GOVERNANCE_LOG_VERSION,
    storageVersion,
    memoryStorageVersion: authority.memoryStorageVersion,
  };
  if (
    !isPlainObject(authority.minReader) ||
    Object.keys(expectedMinReader).some(
      (key) => authority.minReader[key] !== expectedMinReader[key],
    )
  ) {
    return fail("INVALID_MANIFEST", "授权清单 minReader 与内容不一致");
  }

  if (
    !Array.isArray(authority.dataClasses) ||
    authority.dataClasses.length !== AUTHORITY_DATA_CLASSES.length
  ) {
    return fail("INVALID_MANIFEST", "授权清单数据类别不完整");
  }
  for (let index = 0; index < AUTHORITY_DATA_CLASSES.length; index += 1) {
    const definition = AUTHORITY_DATA_CLASSES[index];
    const entry = authority.dataClasses[index];
    if (
      !isPlainObject(entry) ||
      entry.id !== definition.id ||
      entry.version !== definition.version ||
      typeof entry.present !== "boolean" ||
      !isPlainObject(entry.tables)
    ) {
      return fail("INVALID_MANIFEST", "授权清单数据类别定义不匹配");
    }
    const allowed = new Set(definition.tables);
    for (const [table, count] of Object.entries(entry.tables)) {
      if (!allowed.has(table) || !isNonNegativeInt(count)) {
        return fail("INVALID_MANIFEST", "授权清单数据类别表计数不合法");
      }
    }
    if (entry.present !== (Object.keys(entry.tables).length > 0)) {
      return fail("INVALID_MANIFEST", "授权清单数据类别 present 标记不一致");
    }
    if (definition.id === "memory" && storageVersion === STORAGE_VERSION_MEMORY_V1) {
      if (
        !entry.present ||
        Object.keys(entry.tables).length !== MEMORY_AUTHORITY_TABLES.length
      ) {
        return fail("INVALID_MANIFEST", "memory-v1 授权清单缺少记忆权威表");
      }
    }
  }

  const governance = authority.governance;
  if (
    !isPlainObject(governance) ||
    governance.logVersion !== GOVERNANCE_LOG_VERSION ||
    !isPlainObject(governance.journal) ||
    !isPlainObject(governance.revocations) ||
    !isPlainObject(governance.watermark)
  ) {
    return fail("INVALID_MANIFEST", "授权清单治理水位结构不合法");
  }
  const journal = governance.journal;
  if (
    journal.path !== REVOCATIONS_REL ||
    typeof journal.included !== "boolean" ||
    typeof journal.exists !== "boolean" ||
    !isNonNegativeInt(journal.count) ||
    !isNonNegativeInt(journal.lastSeq) ||
    !isNonNegativeInt(journal.size) ||
    !(journal.checksum === null || isChecksum(journal.checksum))
  ) {
    return fail("INVALID_MANIFEST", "授权清单撤权日志字段不合法");
  }
  const revocationsEntry = entries.find((entry) => entry.path === REVOCATIONS_REL);
  if (journal.included !== Boolean(revocationsEntry)) {
    return fail("INVALID_MANIFEST", "授权清单日志包含标记与条目不一致");
  }
  if (journal.exists) {
    if (
      !isChecksum(journal.checksum) ||
      journal.count !== journal.lastSeq ||
      journal.included !== true ||
      !revocationsEntry ||
      revocationsEntry.size !== journal.size ||
      revocationsEntry.checksum !== journal.checksum ||
      (journal.count === 0 && journal.size !== 0)
    ) {
      return fail("INVALID_MANIFEST", "授权清单撤权日志内容与条目不一致");
    }
  } else if (
    journal.count !== 0 ||
    journal.lastSeq !== 0 ||
    journal.size !== 0 ||
    journal.checksum !== null ||
    journal.included
  ) {
    return fail("INVALID_MANIFEST", "授权清单缺失日志的字段不一致");
  }

  const revocations = governance.revocations;
  if (
    !isNonNegativeInt(revocations.count) ||
    !isNonNegativeInt(revocations.maxSeq) ||
    !isNonNegativeInt(revocations.pending) ||
    !isNonNegativeInt(revocations.journalSeqMax) ||
    revocations.pending > revocations.count
  ) {
    return fail("INVALID_MANIFEST", "授权清单撤权投影计数不合法");
  }
  if (revocations.count === 0 && revocations.pending !== 0) {
    return fail("INVALID_MANIFEST", "授权清单撤权投影计数不一致");
  }
  if (revocations.count > journal.count) {
    return fail("INVALID_MANIFEST", "授权清单撤权记录多于独立日志");
  }
  if (revocations.count > 0) {
    if (
      !journal.exists ||
      revocations.journalSeqMax > journal.lastSeq ||
      revocations.journalSeqMax <= 0
    ) {
      return fail("INVALID_MANIFEST", "授权清单撤权水位超出独立日志");
    }
  } else if (revocations.journalSeqMax !== 0) {
    return fail("INVALID_MANIFEST", "授权清单空撤权投影水位不合法");
  }

  const watermark = governance.watermark;
  if (
    !isNonNegativeInt(watermark.journalLastSeq) ||
    !isNonNegativeInt(watermark.revocationsSeq) ||
    !isNonNegativeInt(watermark.pendingProjections)
  ) {
    return fail("INVALID_MANIFEST", "授权清单失效水位不合法");
  }
  if (watermark.journalLastSeq !== journal.lastSeq) {
    return fail("INVALID_MANIFEST", "授权清单失效水位与日志不一致");
  }
  if (watermark.revocationsSeq !== revocations.maxSeq) {
    return fail("INVALID_MANIFEST", "授权清单撤权水位不一致");
  }
  if (
    watermark.pendingProjections !==
    revocations.pending + (journal.count - revocations.count)
  ) {
    return fail("INVALID_MANIFEST", "授权清单待投影计数不一致");
  }
  return ok();
}

/**
 * 恢复前置门：在创建新目标目录之前校验独立撤权日志与水位。
 * @param {object} options
 * @param {object} options.manifest 已通过 validateBackup 的 manifest
 * @param {string|null|undefined} options.revocationsPath
 */
export function restoreGovernancePlan({ manifest, revocationsPath } = {}) {
  if (
    !isPlainObject(manifest) ||
    (manifest.version !== 1 && manifest.version !== BACKUP_FORMAT_VERSION) ||
    !Array.isArray(manifest.entries)
  ) {
    return fail("INVALID_MANIFEST", "恢复前置门需要有效 manifest");
  }
  const legacyFormat = manifest.version === 1;
  const authority = legacyFormat ? null : manifest.authority;
  const requiredSeq = authority
    ? authority.governance.watermark.journalLastSeq
    : 0;
  const hasExternal = isNonEmptyString(revocationsPath);
  if (!hasExternal) {
    if (
      legacyFormat ||
      requiredSeq > 0 ||
      authority?.storageVersion === STORAGE_VERSION_MEMORY_V1
    ) {
      return fail(
        "GOVERNANCE_LOG_REQUIRED",
        "恢复内存 v1 或带失效水位的备份必须提供最新独立撤权日志",
      );
    }
    return ok({
      markerVersion: 1,
      requireGovernance: false,
      journalFile: null,
      requiredSeq: 0,
      backupGovernance: authority?.governance ?? null,
    });
  }

  const journalFile = path.resolve(revocationsPath);
  if (!existsSync(journalFile)) {
    return fail(
      "REVOCATIONS_MISSING",
      "提供的独立撤权日志不存在，拒绝创建恢复目标",
    );
  }
  let loaded;
  try {
    loaded = new RevocationJournal(journalFile).load();
  } catch (error) {
    return fail(
      "REVOCATIONS_INVALID",
      `独立撤权日志损坏、缺段或存在重复 operationId：${String(error?.code ?? "JOURNAL_READ_FAILED")}`,
    );
  }
  const records = loaded.records();
  if (loaded.lastSeq !== records.length) {
    return fail("REVOCATIONS_INVALID", "独立撤权日志 seq 不连续");
  }
  if (requiredSeq > loaded.lastSeq) {
    return fail(
      "REVOCATIONS_STALE",
      `独立撤权日志最新水位 ${loaded.lastSeq} 低于备份要求 ${requiredSeq}，拒绝恢复`,
    );
  }
  const seenOperationIds = new Set();
  for (const record of records) {
    if (
      !isNonEmptyString(record.operationId) ||
      seenOperationIds.has(record.operationId)
    ) {
      return fail("REVOCATIONS_INVALID", "独立撤权日志存在重复 operationId");
    }
    seenOperationIds.add(record.operationId);
  }
  return ok({
    markerVersion: 2,
    requireGovernance: true,
    journalFile,
    requiredSeq,
    journalLastSeq: loaded.lastSeq,
    backupGovernance: authority?.governance ?? null,
  });
}

/**
 * 管理面安全摘要：不含路径、校验和、正文或秘密。
 */
export function summarizeAuthority(authority) {
  if (!isPlainObject(authority)) return null;
  const governance = authority.governance;
  return {
    formatVersion: authority.formatVersion,
    storageVersion: authority.storageVersion,
    memoryStorageVersion: authority.memoryStorageVersion,
    writerPolicy: authority.writerPolicy,
    singleWriter: authority.singleWriter,
    dualWriteAllowed: authority.dualWriteAllowed,
    cutover: authority.cutover
      ? { ...authority.cutover }
      : null,
    schema: {
      main: authority.schema.main,
      years: authority.schema.years.map((entry) => ({ ...entry })),
      max: authority.schema.max,
    },
    minReader: { ...authority.minReader },
    governance: {
      logVersion: governance.logVersion,
      journal: {
        included: governance.journal.included,
        exists: governance.journal.exists,
        count: governance.journal.count,
        lastSeq: governance.journal.lastSeq,
        size: governance.journal.size,
      },
      revocations: { ...governance.revocations },
      watermark: { ...governance.watermark },
    },
    dataClasses: (authority.dataClasses ?? []).map((entry) => ({
      id: entry.id,
      version: entry.version,
      present: entry.present,
      tables: Object.keys(entry.tables ?? {}).length,
      totalRows: Object.values(entry.tables ?? {}).reduce(
        (sum, count) => sum + Number(count),
        0,
      ),
    })),
  };
}

