/**
 * 一致性备份与禁发恢复（阶段1 A5）。
 *
 * 边界（PRD A5）：
 * - 备份由 SqliteStorage 写屏障协调主库与全部年库，调用 node:sqlite
 *   备份API；辅助状态/非秘密配置在屏障内复制稳定副本。
 * - includePaths 只接受 root 内显式授权路径，不跟随 symlink，绝不隐式
 *   备份整个 root；NapCat/.env/遗留 store.json/既有备份目录不进入普通备份。
 * - config.json 特殊处理：复用 publicConfig 剔除 secret/apiKey/token，并
 *   额外剔除 accessToken/password/cookie 等精确秘密字段；policy.paused
 *   固定 true。manifest 只记录相对路径/角色/大小/摘要/schema/年份。
 * - 先写 manifest，校验通过后最后写完成标记；validateBackup 校验标记、
 *   manifest 摘要、文件摘要、数据库可打开与 schema 版本。
 * - 恢复到新目录；校验通过后才写入。主库 sending 记 unknown、未发送
 *   pending 取消、debug_session_id 清空，并写 restore-state.json 标记
 *   outboundDisabled。marker 的运行时消费属于后续接线任务，本服务不
 *   启动或修改任何运行中的业务流程。
 * - CLI 只能声明“应用已停止的离线窗口”，不提供跨进程写屏障，也不保证
 *   在线一致性；可能产生采集缺口，由调用方记录。
 */
import { createHash } from "node:crypto";
import { createReadStream, existsSync, rmSync } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";

import { publicConfig } from "../config.js";
import { fail, ok } from "../core/contracts.js";
import {
  collectBackupAuthority,
  restoreGovernancePlan,
  validateBackupAuthority,
} from "../cutover/backup-authority.js";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_MIN_FORMAT_VERSION,
} from "../cutover/constants.js";
import { writeRestoreMarker } from "../hub/restore-state.js";

export { BACKUP_FORMAT_VERSION };
const COMPLETE_FILE = "complete.json";
const COMPLETE_ALGORITHM = "sha256";
const MANIFEST_FILE = "manifest.json";
const MAIN_DB_REL = "data/main.sqlite";
const CONFIG_REL = "data/config.json";
const EVENTS_DIR_REL = "data/events";
const LEGACY_STORE_REL = "data/store.json";
const BACKUPS_DIR_REL = "data/backups";

const ROLES = Object.freeze(["main-db", "year-db", "config", "resource"]);
const ROLE_SET = new Set(ROLES);
const REQUIRED_MAIN_TABLES = Object.freeze([
  "routes",
  "delivery_plans",
  "delivery_units",
  "delivery_attempts",
]);
const REQUIRED_YEAR_TABLES = Object.freeze(["events", "event_audit"]);

// Web 备份管理器与离线 CLI 共用的完整辅助资源清单（阶段8 A3）。
// 只列显式已知的状态/资源路径：不隐式扫描 root、不跟随链接，也不包含
// 备份目录自身、遗留 store.json、NapCat/login/.env 或任何登录态。
// data/config.json 由 createBackup 作为特殊条目脱敏后包含，故不在此列。
export const FULL_BACKUP_INCLUDES = Object.freeze([
  "data/autonomy.json",
  "data/chat-activity.json",
  "data/chat-state.json",
  "data/conversation-state.json",
  "data/qzone-comments.json",
  "data/qzone-outbox.json",
  "data/user-understanding.json",
  "data/revocations.jsonl",
  "data/stickers",
  "data/resources",
]);

/**
 * 返回 root 下实际存在的完整辅助资源清单；缺失项跳过，交由
 * createBackup 的授权扫描再次校验（拒绝越界/符号链接/保留路径）。
 */
export function resolveBackupIncludes(root, { exists = existsSync } = {}) {
  const base = path.resolve(root);
  return FULL_BACKUP_INCLUDES.filter((relative) =>
    exists(path.join(base, ...relative.split("/"))),
  );
}

// publicConfig 已处理 secret/apiKey/token；这里补齐明确属于秘密的精确字段。
// 只按完整字段名匹配，避免误删 maxTokens 之类普通配置。
const EXTRA_SECRET_KEYS = new Set([
  "accesstoken",
  "access_token",
  "refreshtoken",
  "refresh_token",
  "password",
  "passwd",
  "cookie",
  "cookies",
  "authorization",
  "credential",
  "credentials",
  "sessionkey",
  "session_key",
  "privatekey",
  "private_key",
  "appsecret",
  "app_secret",
  "clientsecret",
  "client_secret",
]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPosix(relative) {
  return relative.split(path.sep).join("/");
}

function isInside(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

function isSafeRelativePath(relative) {
  if (
    typeof relative !== "string" ||
    relative === "" ||
    relative.includes("\\") ||
    relative.includes("\0") ||
    relative.endsWith("/")
  ) {
    return false;
  }
  if (path.posix.isAbsolute(relative)) return false;
  const normalized = path.posix.normalize(relative);
  if (normalized !== relative || normalized === ".") return false;
  return relative.split("/").every((segment) => segment !== "." && segment !== "..");
}

function isReservedRelative(relative) {
  return (
    relative === MANIFEST_FILE ||
    relative === COMPLETE_FILE ||
    relative === MAIN_DB_REL ||
    relative === EVENTS_DIR_REL ||
    relative.startsWith(`${EVENTS_DIR_REL}/`) ||
    relative === CONFIG_REL ||
    relative === LEGACY_STORE_REL ||
    relative === BACKUPS_DIR_REL ||
    relative.startsWith(`${BACKUPS_DIR_REL}/`)
  );
}

function hashBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function schemaVersionOf(db) {
  try {
    const row = db
      .prepare("SELECT MAX(version) AS version FROM schema_migrations")
      .get();
    return row && Number.isInteger(row.version) ? row.version : null;
  } catch {
    return null;
  }
}

function yearFileRelative(year) {
  return `${EVENTS_DIR_REL}/${String(year).padStart(4, "0")}.sqlite`;
}

function findSecretKey(value, trail = "") {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = findSecretKey(value[index], `${trail}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (
      lower === "secret" ||
      lower === "apikey" ||
      lower === "token" ||
      EXTRA_SECRET_KEYS.has(lower)
    ) {
      return trail ? `${trail}.${key}` : key;
    }
    const found = findSecretKey(item, trail ? `${trail}.${key}` : key);
    if (found) return found;
  }
  return null;
}

function scrubExtraSecrets(value) {
  if (Array.isArray(value)) return value.map(scrubExtraSecrets);
  if (!isPlainObject(value)) return value;
  const result = {};
  for (const [key, item] of Object.entries(value)) {
    if (EXTRA_SECRET_KEYS.has(key.toLowerCase())) continue;
    result[key] = scrubExtraSecrets(item);
  }
  return result;
}

/**
 * 生成可入备份的安全配置：剔除秘密、固定暂停外发。
 * 不修改调用方对象。
 */
function sanitizeConfig(config) {
  const scoped = publicConfig(config);
  const result = scrubExtraSecrets(scoped);
  const policy = isPlainObject(result.policy) ? result.policy : {};
  policy.paused = true;
  result.policy = policy;
  return result;
}

async function realPathInside(root, candidate) {
  const rootReal = await realpath(root);
  const candidateReal = await realpath(candidate);
  if (!isInside(rootReal, candidateReal)) {
    return fail("UNSAFE_PATH", "授权路径解析后落在 root 之外");
  }
  return ok();
}

async function walkResourceDirectory(root, directory) {
  const files = [];
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((left, right) => left.name.localeCompare(right.name));
  for (const entry of entries) {
    const absolute = path.join(directory, entry.name);
    const stats = await lstat(absolute);
    if (stats.isSymbolicLink()) {
      return fail("UNSAFE_SYMLINK", `不跟随符号链接：${entry.name}`);
    }
    const inside = await realPathInside(root, absolute);
    if (!inside.ok) return inside;
    if (stats.isDirectory()) {
      const nested = await walkResourceDirectory(root, absolute);
      if (!nested.ok) return nested;
      files.push(...nested.value);
    } else if (stats.isFile()) {
      files.push({ rel: toPosix(path.relative(root, absolute)), source: absolute });
    } else {
      return fail("UNSAFE_PATH", `不支持的资源类型：${entry.name}`);
    }
  }
  return ok(files);
}

function includeFile(relative) {
  if (relative === CONFIG_REL) return { configRequested: true };
  if (relative === MAIN_DB_REL || relative.startsWith(`${EVENTS_DIR_REL}/`)) {
    return fail("INVALID_INCLUDE", "数据库文件由备份快照处理，不能作为普通资源加入");
  }
  if (relative === LEGACY_STORE_REL) {
    return fail(
      "INVALID_INCLUDE",
      "遗留 store.json 不作为新主库备份来源；请由后续导入流程处理",
    );
  }
  if (
    relative === BACKUPS_DIR_REL ||
    relative.startsWith(`${BACKUPS_DIR_REL}/`)
  ) {
    return fail("INVALID_INCLUDE", "既有备份目录不进入普通备份");
  }
  if (relative === MANIFEST_FILE || relative === COMPLETE_FILE) {
    return fail("INVALID_INCLUDE", "备份控制文件使用保留路径");
  }
  return ok();
}

/**
 * 预扫描 includePaths：确认都在 root 内、非 symlink，并把目录展开成文件。
 * 数据库/遗留根目录等保留路径在这里被拒绝。
 */
async function planAuthorizedIncludes(root, includePaths) {
  const files = new Map();
  let configRequested = false;

  for (const raw of includePaths) {
    if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) {
      return fail("INVALID_INCLUDE", "includePaths 只能是非空字符串");
    }
    if (path.isAbsolute(raw)) {
      return fail("INVALID_INCLUDE", `includePaths 必须是 root 相对路径：${raw}`);
    }
    const absolute = path.resolve(root, raw);
    if (!isInside(root, absolute)) {
      return fail("INVALID_INCLUDE", `includePaths 越出 root：${raw}`);
    }
    const relative = toPosix(path.relative(root, absolute));
    if (!isSafeRelativePath(relative)) {
      return fail("INVALID_INCLUDE", `includePaths 路径不合法：${raw}`);
    }
    const segments = relative.split("/");
    const topLevel = segments[0].toLowerCase();
    if (
      topLevel === "napcat" ||
      topLevel === "login" ||
      segments.some((segment) => segment === ".env" || segment.startsWith(".env."))
    ) {
      return fail("INVALID_INCLUDE", "NapCat/login/.env 不进入普通备份");
    }

    let stats;
    try {
      stats = await lstat(absolute);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return fail("INCLUDE_MISSING", `授权路径不存在：${relative}`);
      }
      throw error;
    }
    if (stats.isSymbolicLink()) {
      return fail("UNSAFE_SYMLINK", `不跟随符号链接：${relative}`);
    }
    const inside = await realPathInside(root, absolute);
    if (!inside.ok) return inside;

    if (stats.isDirectory()) {
      const walked = await walkResourceDirectory(root, absolute);
      if (!walked.ok) return walked;
      for (const file of walked.value) {
        const allowed = includeFile(file.rel);
        if (!allowed.ok) return allowed;
        if (allowed.value?.configRequested) {
          configRequested = true;
          continue;
        }
        files.set(file.rel, { rel: file.rel, source: file.source });
      }
      continue;
    }

    if (!stats.isFile()) {
      return fail("UNSAFE_PATH", `不支持的授权路径类型：${relative}`);
    }
    const allowed = includeFile(relative);
    if (!allowed.ok) return allowed;
    if (allowed.value?.configRequested) {
      configRequested = true;
      continue;
    }
    files.set(relative, { rel: relative, source: absolute });
  }

  return ok({
    files: [...files.values()].sort((left, right) =>
      left.rel.localeCompare(right.rel),
    ),
    configRequested,
  });
}

async function planConfigFile(root, configRequested) {
  const file = path.join(root, CONFIG_REL);
  let stats;
  try {
    stats = await lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT") {
      if (configRequested) {
        return fail("INCLUDE_MISSING", "显式要求的 config.json 不存在");
      }
      return ok({ exists: false });
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    return fail("UNSAFE_SYMLINK", "不跟随 config.json 符号链接");
  }
  if (!stats.isFile()) {
    return fail("UNSAFE_PATH", "config.json 必须是普通文件");
  }
  const inside = await realPathInside(root, file);
  if (!inside.ok) return inside;
  return ok({ exists: true, file });
}

async function readSanitizedConfig(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch {
    return fail("CONFIG_INVALID", "无法读取 config.json");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return fail("CONFIG_INVALID", "config.json 不是有效 JSON");
  }
  if (!isPlainObject(parsed)) {
    return fail("CONFIG_INVALID", "config.json 必须是 JSON 对象");
  }
  return ok(sanitizeConfig(parsed));
}

async function fileEntry(file, relative, details) {
  const stats = await lstat(file);
  return {
    path: relative,
    role: details.role,
    size: stats.size,
    checksum: await hashFile(file),
    ...(details.schemaVersion === undefined
      ? {}
      : { schemaVersion: details.schemaVersion }),
    ...(details.year === undefined ? {} : { year: details.year }),
  };
}

async function cleanupDirectory(directory, created) {
  if (!created) return;
  try {
    await rm(directory, { recursive: true, force: true });
  } catch {
    // 清理失败不掩盖原始错误；损坏目录不会被当成有效备份。
  }
}

export async function createBackup(storage, options = {}) {
  if (
    !storage ||
    typeof storage.withWriteBarrier !== "function" ||
    typeof storage.listYears !== "function" ||
    typeof storage.year !== "function"
  ) {
    return fail("INVALID_STORAGE", "需要已初始化的 SqliteStorage");
  }
  if (!isPlainObject(options)) {
    return fail("INVALID_OPTIONS", "options 必须是对象");
  }
  const { destination, root: rootOption } = options;
  const includePaths = options.includePaths ?? [];
  if (typeof destination !== "string" || destination.trim() === "") {
    return fail("INVALID_DESTINATION", "destination 必须是非空路径");
  }
  if (
    !Array.isArray(includePaths) ||
    includePaths.some((item) => typeof item !== "string")
  ) {
    return fail("INVALID_INCLUDE", "includePaths 必须是字符串数组");
  }
  if (!storage.main) {
    return fail("STORAGE_NOT_INITIALIZED", "SqliteStorage.init() 尚未完成");
  }

  let root;
  let dataDir;
  let backupDir;
  try {
    root = path.resolve(rootOption ?? path.dirname(storage.dataDir));
    dataDir = path.resolve(storage.dataDir);
    backupDir = path.resolve(destination);
  } catch {
    return fail("INVALID_DESTINATION", "路径无法解析");
  }

  if (path.relative(root, dataDir) !== "data") {
    return fail(
      "INVALID_ROOT",
      "root 必须是 data 目录的父目录；恢复布局固定为 <root>/data",
    );
  }
  if (
    backupDir === dataDir ||
    isInside(dataDir, backupDir) ||
    isInside(backupDir, dataDir)
  ) {
    return fail("INVALID_DESTINATION", "备份目标不能与数据目录重叠");
  }
  if (backupDir === root) {
    return fail("INVALID_DESTINATION", "备份目标不能是 root 本身");
  }

  try {
    const existing = await lstat(backupDir);
    if (existing) {
      return fail("DESTINATION_EXISTS", "备份目标必须是新目录");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  let includePlan;
  let configPlan;
  try {
    const planned = await planAuthorizedIncludes(root, includePaths);
    if (!planned.ok) return planned;
    includePlan = planned.value;
    const config = await planConfigFile(root, includePlan.configRequested);
    if (!config.ok) return config;
    configPlan = config.value;
  } catch (error) {
    return fail("INVALID_INCLUDE", `无法检查授权路径：${error.message}`);
  }

  const state = { created: false };
  let outcome;
  try {
    outcome = await storage.withWriteBarrier(async () => {
      await mkdir(backupDir, { mode: 0o700 });
      state.created = true;
      await chmod(backupDir, 0o700);
      const dataTarget = path.join(backupDir, "data");
      const eventsTarget = path.join(backupDir, EVENTS_DIR_REL);
      await mkdir(dataTarget, { recursive: true, mode: 0o700 });
      await mkdir(eventsTarget, { recursive: true, mode: 0o700 });
      await chmod(dataTarget, 0o700);
      await chmod(eventsTarget, 0o700);

      const entries = [];

      const mainSchema = schemaVersionOf(storage.main);
      if (!Number.isInteger(mainSchema)) {
        return fail("BACKUP_SCHEMA", "主库缺少 schema_migrations 版本记录");
      }
      const mainTarget = path.join(backupDir, MAIN_DB_REL);
      await backup(storage.main, mainTarget);
      await chmod(mainTarget, 0o600);
      entries.push(
        await fileEntry(mainTarget, MAIN_DB_REL, {
          role: "main-db",
          schemaVersion: mainSchema,
        }),
      );

      const years = [...storage.listYears()].sort((left, right) => left - right);
      for (const year of years) {
        const yearDb = storage.year(year);
        const schema = schemaVersionOf(yearDb);
        if (!Number.isInteger(schema)) {
          return fail("BACKUP_SCHEMA", `年库 ${year} 缺少 schema_migrations 记录`);
        }
        const relative = yearFileRelative(year);
        const target = path.join(backupDir, relative);
        await backup(yearDb, target);
        await chmod(target, 0o600);
        entries.push(
          await fileEntry(target, relative, {
            role: "year-db",
            schemaVersion: schema,
            year,
          }),
        );
      }

      if (configPlan.exists) {
        const sanitized = await readSanitizedConfig(configPlan.file);
        if (!sanitized.ok) return sanitized;
        const bytes = Buffer.from(
          `${JSON.stringify(sanitized.value, null, 2)}\n`,
          "utf8",
        );
        const target = path.join(backupDir, CONFIG_REL);
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, bytes, { mode: 0o600 });
        await chmod(target, 0o600);
        entries.push({
          path: CONFIG_REL,
          role: "config",
          size: bytes.length,
          checksum: hashBytes(bytes),
        });
      }

      for (const file of includePlan.files) {
        const target = path.join(backupDir, ...file.rel.split("/"));
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        await copyFile(file.source, target);
        await chmod(target, 0o600);
        entries.push(
          await fileEntry(target, file.rel, { role: "resource" }),
        );
      }

      const authority = collectBackupAuthority({
        storage,
        root,
        includePaths: includePlan.files.map((file) => file.rel),
        entries,
        mainSchema,
      });
      if (!authority.ok) return authority;
      const manifest = {
        version: BACKUP_FORMAT_VERSION,
        createdAt: Date.now(),
        authority: authority.value,
        entries,
      };
      const manifestBytes = Buffer.from(
        `${JSON.stringify(manifest, null, 2)}\n`,
        "utf8",
      );
      await writeFile(path.join(backupDir, MANIFEST_FILE), manifestBytes, {
        mode: 0o600,
      });
      await chmod(path.join(backupDir, MANIFEST_FILE), 0o600);
      return ok({ manifest, manifestBytes });
    });
  } catch (error) {
    await cleanupDirectory(backupDir, state.created);
    throw error;
  }

  if (!outcome.ok) {
    await cleanupDirectory(backupDir, state.created);
    return outcome;
  }

  let inspected;
  try {
    inspected = await inspectBackup(backupDir, { requireComplete: false });
  } catch (error) {
    await cleanupDirectory(backupDir, state.created);
    throw error;
  }
  if (!inspected.ok) {
    await cleanupDirectory(backupDir, state.created);
    return inspected;
  }

  const marker = {
    version: BACKUP_FORMAT_VERSION,
    algorithm: COMPLETE_ALGORITHM,
    manifestChecksum: inspected.value.manifestChecksum,
    createdAt: Date.now(),
  };
  const markerPath = path.join(backupDir, COMPLETE_FILE);
  try {
    await writeFile(markerPath, `${JSON.stringify(marker, null, 2)}\n`, {
      mode: 0o600,
    });
    await chmod(markerPath, 0o600);
  } catch (error) {
    await cleanupDirectory(backupDir, state.created);
    throw error;
  }

  return ok({
    backupDir,
    manifest: inspected.value.manifest,
  });
}

function validateEntryShape(entry) {
  if (!isPlainObject(entry)) return fail("INVALID_MANIFEST", "manifest 条目必须是对象");
  if (!isSafeRelativePath(entry.path)) {
    return fail("INVALID_MANIFEST", "manifest 条目包含不合法相对路径");
  }
  if (!ROLE_SET.has(entry.role)) {
    return fail("INVALID_MANIFEST", `未知条目角色：${entry.role}`);
  }
  if (
    !Number.isSafeInteger(entry.size) ||
    entry.size < 0 ||
    typeof entry.checksum !== "string" ||
    !/^[0-9a-f]{64}$/.test(entry.checksum)
  ) {
    return fail("INVALID_MANIFEST", `条目摘要格式不合法：${entry.path}`);
  }
  if (entry.role === "main-db") {
    if (entry.path !== MAIN_DB_REL) {
      return fail("INVALID_MANIFEST", "主库路径必须是 data/main.sqlite");
    }
    if (!Number.isInteger(entry.schemaVersion) || entry.schemaVersion < 1) {
      return fail("INVALID_MANIFEST", "主库缺少有效 schemaVersion");
    }
  }
  if (entry.role === "year-db") {
    if (
      !Number.isInteger(entry.year) ||
      entry.year < 1 ||
      entry.year > 9999
    ) {
      return fail("INVALID_MANIFEST", "年库缺少有效年份");
    }
    if (entry.path !== yearFileRelative(entry.year)) {
      return fail("INVALID_MANIFEST", "年库路径与年份不一致");
    }
    if (!Number.isInteger(entry.schemaVersion) || entry.schemaVersion < 1) {
      return fail("INVALID_MANIFEST", "年库缺少有效 schemaVersion");
    }
  }
  if (entry.role === "config" && entry.path !== CONFIG_REL) {
    return fail("INVALID_MANIFEST", "安全配置路径必须是 data/config.json");
  }
  if (entry.role === "resource" && isReservedRelative(entry.path)) {
    return fail("INVALID_MANIFEST", "资源条目不能占用保留路径");
  }
  return ok();
}

function validateManifest(manifest) {
  if (!isPlainObject(manifest)) {
    return fail("INVALID_MANIFEST", "manifest 必须是对象");
  }
  if (
    !Number.isInteger(manifest.version) ||
    manifest.version < BACKUP_MIN_FORMAT_VERSION ||
    manifest.version > BACKUP_FORMAT_VERSION
  ) {
    return fail("INVALID_MANIFEST", "不支持的备份格式版本");
  }
  if (!Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    return fail("INVALID_MANIFEST", "manifest 缺少条目");
  }
  const seen = new Set();
  let mainCount = 0;
  let configCount = 0;
  const years = new Set();
  for (const entry of manifest.entries) {
    const shape = validateEntryShape(entry);
    if (!shape.ok) return shape;
    if (seen.has(entry.path)) {
      return fail("INVALID_MANIFEST", `manifest 重复路径：${entry.path}`);
    }
    seen.add(entry.path);
    if (entry.role === "main-db") mainCount += 1;
    if (entry.role === "config") configCount += 1;
    if (entry.role === "year-db") {
      if (years.has(entry.year)) {
        return fail("INVALID_MANIFEST", `manifest 重复年库：${entry.year}`);
      }
      years.add(entry.year);
    }
  }
  if (mainCount !== 1) {
    return fail("INVALID_MANIFEST", "manifest 必须恰好包含一个主库");
  }
  if (configCount > 1) {
    return fail("INVALID_MANIFEST", "manifest 最多包含一个安全配置");
  }
  const authority = validateBackupAuthority(manifest);
  if (!authority.ok) return authority;
  return ok();
}

function sidecarPaths(file) {
  return [`${file}-wal`, `${file}-shm`];
}

function inspectDatabaseFile(file, entry) {
  const sidecars = sidecarPaths(file);
  const preexisting = sidecars.map((sidecar) => existsSync(sidecar));
  if (preexisting.some(Boolean)) {
    return fail("INVALID_BACKUP", `备份数据库旁出现 WAL 文件：${entry.path}`);
  }

  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    return fail("INVALID_BACKUP", `备份数据库无法打开：${entry.path}`);
  }

  try {
    const versions = db
      .prepare("SELECT version FROM schema_migrations ORDER BY version")
      .all()
      .map((row) => row.version);
    if (versions.length === 0 || !versions.includes(1)) {
      return fail("INVALID_BACKUP", `备份数据库缺少迁移记录：${entry.path}`);
    }
    const maxVersion = Math.max(...versions);
    if (maxVersion !== entry.schemaVersion) {
      return fail("INVALID_BACKUP", `备份数据库 schema 版本不符：${entry.path}`);
    }
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((row) => row.name),
    );
    const required =
      entry.role === "main-db" ? REQUIRED_MAIN_TABLES : REQUIRED_YEAR_TABLES;
    for (const table of required) {
      if (!tables.has(table)) {
        return fail("INVALID_BACKUP", `备份数据库缺少表 ${table}：${entry.path}`);
      }
    }
    return ok();
  } catch {
    return fail("INVALID_BACKUP", `备份数据库校验失败：${entry.path}`);
  } finally {
    try {
      db.close();
    } catch {
      // 校验阶段无法关闭也不影响摘要结论，继续清理旁文件。
    }
    sidecars.forEach((sidecar, index) => {
      if (preexisting[index]) return;
      try {
        rmSync(sidecar, { force: true });
      } catch {
        // 只读连接可能已自行清理；清理失败不改变校验结论。
      }
    });
  }
}

async function readMarker(directory) {
  const markerPath = path.join(directory, COMPLETE_FILE);
  let stats;
  try {
    stats = await lstat(markerPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return fail("BACKUP_INCOMPLETE", "缺少备份完成标记");
    }
    throw error;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) {
    return fail("BACKUP_INCOMPLETE", "备份完成标记不是普通文件");
  }
  let marker;
  try {
    marker = JSON.parse(await readFile(markerPath, "utf8"));
  } catch {
    return fail("BACKUP_INCOMPLETE", "备份完成标记不是有效 JSON");
  }
  if (
    !isPlainObject(marker) ||
    !Number.isInteger(marker.version) ||
    marker.version < BACKUP_MIN_FORMAT_VERSION ||
    marker.version > BACKUP_FORMAT_VERSION ||
    marker.algorithm !== COMPLETE_ALGORITHM ||
    typeof marker.manifestChecksum !== "string" ||
    !/^[0-9a-f]{64}$/.test(marker.manifestChecksum)
  ) {
    return fail("BACKUP_INCOMPLETE", "备份完成标记结构不合法");
  }
  return ok(marker);
}

async function inspectBackup(backupDir, { requireComplete }) {
  if (typeof backupDir !== "string" || backupDir.trim() === "") {
    return fail("BACKUP_NOT_FOUND", "backupDir 必须是非空路径");
  }
  const directory = path.resolve(backupDir);
  let dirStats;
  try {
    dirStats = await lstat(directory);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return fail("BACKUP_NOT_FOUND", "备份目录不存在");
    }
    throw error;
  }
  if (!dirStats.isDirectory()) {
    return fail("INVALID_BACKUP", "备份路径不是目录");
  }

  let marker = null;
  if (requireComplete) {
    const markerResult = await readMarker(directory);
    if (!markerResult.ok) return markerResult;
    marker = markerResult.value;
  }

  const manifestPath = path.join(directory, MANIFEST_FILE);
  let manifestBytes;
  try {
    const stats = await lstat(manifestPath);
    if (!stats.isFile() || stats.isSymbolicLink()) {
      return fail("INVALID_BACKUP", "manifest 不是普通文件");
    }
    manifestBytes = await readFile(manifestPath);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return fail("INVALID_BACKUP", "备份缺少 manifest.json");
    }
    throw error;
  }

  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    return fail("INVALID_BACKUP", "manifest 不是有效 JSON");
  }
  const manifestChecksum = hashBytes(manifestBytes);
  if (marker && marker.manifestChecksum !== manifestChecksum) {
    return fail("BACKUP_CHECKSUM_MISMATCH", "完成标记与 manifest 摘要不一致");
  }
  const structure = validateManifest(manifest);
  if (!structure.ok) return structure;
  if (marker && marker.version !== manifest.version) {
    return fail("INVALID_MANIFEST", "完成标记版本与 manifest 不一致");
  }

  for (const entry of manifest.entries) {
    const absolute = path.join(directory, ...entry.path.split("/"));
    if (!isInside(directory, absolute)) {
      return fail("INVALID_MANIFEST", `manifest 路径越出备份目录：${entry.path}`);
    }
    let stats;
    try {
      stats = await lstat(absolute);
    } catch (error) {
      if (error?.code === "ENOENT") {
        return fail("BACKUP_MISSING_FILE", `备份缺少文件：${entry.path}`);
      }
      throw error;
    }
    if (!stats.isFile() || stats.isSymbolicLink()) {
      return fail("INVALID_BACKUP", `备份条目不是普通文件：${entry.path}`);
    }
    if (stats.size !== entry.size) {
      return fail("BACKUP_CHECKSUM_MISMATCH", `备份文件大小不符：${entry.path}`);
    }
    if ((await hashFile(absolute)) !== entry.checksum) {
      return fail("BACKUP_CHECKSUM_MISMATCH", `备份文件摘要不符：${entry.path}`);
    }
  }

  for (const entry of manifest.entries) {
    if (entry.role !== "main-db" && entry.role !== "year-db") continue;
    const absolute = path.join(directory, ...entry.path.split("/"));
    const databaseCheck = inspectDatabaseFile(absolute, entry);
    if (!databaseCheck.ok) return databaseCheck;
  }

  const configEntry = manifest.entries.find((entry) => entry.role === "config");
  const configFile = path.join(directory, CONFIG_REL);
  if (configEntry) {
    let config;
    try {
      config = JSON.parse(await readFile(configFile, "utf8"));
    } catch {
      return fail("INVALID_BACKUP", "备份中的安全配置不是有效 JSON");
    }
    if (!isPlainObject(config)) {
      return fail("INVALID_BACKUP", "备份中的安全配置必须是对象");
    }
    if (findSecretKey(config)) {
      return fail("INVALID_BACKUP", "备份中的安全配置仍包含秘密字段");
    }
    if (!isPlainObject(config.policy) || config.policy.paused !== true) {
      return fail("INVALID_BACKUP", "备份中的安全配置必须固定 policy.paused=true");
    }
  }

  return ok({ manifest, manifestChecksum });
}

/**
 * 校验备份目录：完成标记、manifest、SHA-256、数据库 schema 与资源存在。
 */
export async function validateBackup(backupDir) {
  return inspectBackup(backupDir, { requireComplete: true });
}

function recoverDeliveryState(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec("BEGIN IMMEDIATE");
    let counts;
    try {
      const now = Date.now();
      const unknownUnits = db
        .prepare(
          "UPDATE delivery_units SET status = 'unknown', updated_at = ? WHERE status = 'sending'",
        )
        .run(now).changes;
      const cancelledUnits = db
        .prepare(
          "UPDATE delivery_units SET status = 'cancelled', updated_at = ? WHERE status = 'pending'",
        )
        .run(now).changes;
      const unknownAttempts = db
        .prepare(
          "UPDATE delivery_attempts SET status = 'unknown', finished_at = COALESCE(finished_at, ?), error_code = COALESCE(error_code, 'RESTORED_UNKNOWN') WHERE status = 'sending'",
        )
        .run(now).changes;
      const clearedDebugSessions = db
        .prepare(
          "UPDATE delivery_plans SET debug_session_id = NULL WHERE debug_session_id IS NOT NULL",
        )
        .run().changes;
      db.exec("COMMIT");
      counts = {
        unknownUnits: Number(unknownUnits),
        cancelledUnits: Number(cancelledUnits),
        unknownAttempts: Number(unknownAttempts),
        clearedDebugSessions: Number(clearedDebugSessions),
      };
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // 保留原始错误。
      }
      throw error;
    }
    return counts;
  } finally {
    db.close();
  }
}

async function secureRestoredConfig(targetRoot) {
  const file = path.join(targetRoot, CONFIG_REL);
  let stats;
  try {
    stats = await lstat(file);
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) return;
  const parsed = JSON.parse(await readFile(file, "utf8"));
  if (!isPlainObject(parsed)) return;
  await writeFile(
    file,
    `${JSON.stringify(sanitizeConfig(parsed), null, 2)}\n`,
    { mode: 0o600 },
  );
  await chmod(file, 0o600);
}

/* 把已校验备份恢复到新的 targetRoot/data；不启动业务，外发默认关闭。
 * 提供 revocationsPath 时写 v2 pending marker，普通业务读也保持关闭，
 * 直到 applyRestoreGovernance 重放该日志并写入 complete。
 */
export async function restoreBackup({
  backupDir,
  targetRoot,
  revocationsPath = null,
} = {}) {
  if (
    typeof backupDir !== "string" ||
    backupDir.trim() === "" ||
    typeof targetRoot !== "string" ||
    targetRoot.trim() === ""
  ) {
    return fail("INVALID_RESTORE_INPUT", "需要 backupDir 与 targetRoot 两个路径");
  }
  if (
    revocationsPath !== null &&
    (typeof revocationsPath !== "string" || revocationsPath.trim() === "")
  ) {
    return fail(
      "INVALID_RESTORE_INPUT",
      "revocationsPath 必须是非空路径或 null",
    );
  }
  const sourceDir = path.resolve(backupDir);
  const targetRootPath = path.resolve(targetRoot);

  const validation = await validateBackup(sourceDir);
  if (!validation.ok) return validation;
  const manifest = validation.value.manifest;

  if (isInside(sourceDir, targetRootPath)) {
    return fail("INVALID_TARGET", "恢复目标不能位于备份目录内");
  }
  try {
    const existing = await lstat(targetRootPath);
    if (existing) {
      return fail("TARGET_EXISTS", "恢复目标必须是不存在的新目录");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }

  const governancePlan = restoreGovernancePlan({ manifest, revocationsPath });
  if (!governancePlan.ok) return governancePlan;
  const restorePlan = governancePlan.value;

  const state = { created: false };
  try {
    await mkdir(targetRootPath, { mode: 0o700 });
    state.created = true;
    await chmod(targetRootPath, 0o700);

    for (const entry of manifest.entries) {
      const source = path.join(sourceDir, ...entry.path.split("/"));
      const target = path.join(targetRootPath, ...entry.path.split("/"));
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await copyFile(source, target);
      await chmod(target, 0o600);
    }

    const dataDir = path.join(targetRootPath, "data");
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700);
    await chmod(path.join(dataDir, "events"), 0o700).catch(() => {});

    const counts = recoverDeliveryState(path.join(dataDir, "main.sqlite"));
    await secureRestoredConfig(targetRootPath);

    let marker;
    if (restorePlan.markerVersion === 2) {
      marker = {
        version: 2,
        outboundDisabled: true,
        restoredAt: new Date().toISOString(),
        governance: {
          status: "pending",
          journalPath: restorePlan.journalFile,
          lastSeq: 0,
          appliedAt: null,
          error: null,
          backupWatermark: restorePlan.requiredSeq,
          storageVersion: manifest.authority?.storageVersion ?? "legacy",
          backupFormatVersion: manifest.version,
        },
      };
    } else {
      // 兼容阶段1 API：v1 marker 由阶段2 启动门视为治理未完成。
      marker = {
        version: 1,
        outboundDisabled: true,
        restoredAt: new Date().toISOString(),
      };
    }
    await writeRestoreMarker(targetRootPath, marker);

    return ok({
      root: targetRootPath,
      requiresOutboundEnable: true,
      recovered: counts,
      governance: {
        status: marker.version === 2 ? "pending" : "legacy-incomplete",
        journalPath: marker.version === 2 ? marker.governance.journalPath : null,
        backupWatermark: restorePlan.requiredSeq,
        storageVersion: manifest.authority?.storageVersion ?? "legacy",
        backupFormatVersion: manifest.version,
      },
    });
  } catch (error) {
    await cleanupDirectory(targetRootPath, state.created);
    throw error;
  }
}
