/**
 * 阶段8 备份管理器（A3/A4）：三线自动快照、受控上传校验与保留清理。
 *
 * 边界（PRD §3/§5 A3/A4、contract §2）：
 * - 复用 src/storage/backup.js 的 createBackup 写屏障/完成标记/config 脱敏
 *   与 validateBackup 校验；不另造备份格式、恢复器或第二套校验。
 * - 自动快照归 stateRoot/data/backups/managed/<snapshotId>。createBackup
 *   拒绝把目标放在数据目录内，因此先在 <stateRoot>/.backup-managed-staging
 *   的受控隐藏目录生成完整快照，成功后再 rename 进 managed；不修改
 *   createBackup 的既有安全门。rename 失败即清理并如实记失败，不伪造成功。
 * - 三线（interval/daily/monthly）各自按“成功引用”保留；同一快照可同时
 *   被多条线引用。只有所有线都不再引用、且不是 manual 的本管理器快照才
 *   删除，并永久保留最新一个完整快照。失败/进行中不占用成功保留；失败
 *   不先删旧，成功后才做轮转清理。
 * - 上传只接受受控相对路径与普通文件（不解压、不跟随链接、不接受客户端
 *   给的宿主路径），索引仅在内存；进程重启后资源诚实过期。
 * - status/validate 只返回 ID、时间、计数与稳定错误码，不返回绝对宿主
 *   路径、manifest 原文、配置或秘密。
 */

import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { summarizeAuthority } from "../cutover/backup-authority.js";
import {
  createBackup,
  resolveBackupIncludes,
  validateBackup,
} from "./backup.js";

const MANAGED_DIR_REL = "data/backups/managed";
const UPLOADS_DIR_REL = "data/backups/uploads";
const STAGING_DIR_REL = ".backup-managed-staging";
const INDEX_FILE = "index.json";
const INDEX_VERSION = 1;

const LINE_KINDS = Object.freeze(["interval", "daily", "monthly"]);
const LINE_KEEP_KEY = Object.freeze({
  interval: "intervalKeep",
  daily: "dailyKeep",
  monthly: "monthlyKeep",
});
const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  timezone: "Asia/Shanghai",
  intervalMinutes: 30,
  intervalKeep: 5,
  dailyKeep: 7,
  monthlyKeep: 12,
});

const TIMER_INTERVAL_MS = 60_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_JOBS = 50;
const MAX_STATUS_SNAPSHOTS = 100;

const MAX_UPLOAD_FILES = 4096;
const MAX_UPLOAD_FILE_BYTES = 64 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_UPLOADS = 16;
const MAX_UPLOAD_DEPTH = 16;

const SNAPSHOT_ID_RE = /^(?:auto|manual)-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const RESOURCE_ID_RE = /^upload-\d{8}T\d{6}Z-[0-9a-f]{8}$/;
const TEMPORARY_INDEX_RE = /^\.index\.json\.[0-9a-z]+\.tmp$/i;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,40}$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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

function positiveInteger(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function errorWithCode(code, message) {
  const error = new Error(message);
  error.code = code;
  error.expose = true;
  return error;
}

function safeErrorCode(error) {
  const code = error?.code;
  return typeof code === "string" && ERROR_CODE_RE.test(code)
    ? code
    : "BACKUP_FAILED";
}

function describeError(error) {
  if (!error) return "unknown";
  const code = typeof error.code === "string" ? `${error.code}: ` : "";
  return `${code}${error.message ?? String(error)}`;
}

function cloneError(error) {
  if (!isPlainObject(error) || !Number.isInteger(error.at)) return null;
  return {
    at: error.at,
    code: typeof error.code === "string" ? error.code : "BACKUP_FAILED",
    message:
      typeof error.message === "string" ? error.message : "备份任务失败",
  };
}

function compactStamp(epochMs) {
  return new Date(epochMs)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

function compareSnapshots(left, right) {
  if (left.completedAt !== right.completedAt) {
    return right.completedAt - left.completedAt;
  }
  if (left.createdAt !== right.createdAt) {
    return right.createdAt - left.createdAt;
  }
  return right.id.localeCompare(left.id);
}

function sortSnapshots(snapshots) {
  return [...snapshots].sort(compareSnapshots);
}

// 时区墙钟：只依赖 Intl，不引入新的时区依赖。
function createZoneClock(timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  return {
    timeZone,
    parts(epochMs) {
      const values = {};
      for (const part of formatter.formatToParts(new Date(epochMs))) {
        if (part.type !== "literal") values[part.type] = Number(part.value);
      }
      const { year, month, day, hour, minute, second } = values;
      if (
        ![year, month, day, hour, minute, second].every(Number.isFinite)
      ) {
        throw errorWithCode(
          "BACKUP_CLOCK_FAILED",
          "无法读取备份时区的本地时间",
        );
      }
      return { year, month, day, hour, minute, second };
    },
    offsetMs(epochMs) {
      const wall = this.parts(epochMs);
      const asUtc = Date.UTC(
        wall.year,
        wall.month - 1,
        wall.day,
        wall.hour,
        wall.minute,
        wall.second,
      );
      return asUtc - (epochMs - (epochMs % 1000));
    },
  };
}

function nextMidnightAfter(clock, epochMs) {
  let guess = epochMs + DAY_MS;
  let candidate = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const wall = clock.parts(guess);
    candidate = Date.UTC(wall.year, wall.month - 1, wall.day) - clock.offsetMs(guess);
    if (candidate <= epochMs) {
      guess = epochMs + (attempt + 2) * DAY_MS;
      continue;
    }
    const verify = clock.parts(candidate);
    if (verify.hour === 0 && verify.minute === 0 && verify.second === 0) {
      return candidate;
    }
    guess = candidate + DAY_MS;
  }
  if (candidate === null || candidate <= epochMs) {
    throw errorWithCode("BACKUP_CLOCK_FAILED", "无法计算下一个本地零点");
  }
  return candidate;
}

function nextMonthStartAfter(clock, epochMs) {
  const wall = clock.parts(epochMs);
  for (let extra = 1; extra <= 2; extra += 1) {
    const candidate =
      Date.UTC(wall.year, wall.month - 1 + extra, 1) - clock.offsetMs(epochMs);
    if (candidate > epochMs) return candidate;
  }
  throw errorWithCode("BACKUP_CLOCK_FAILED", "无法计算下一个月初");
}

function isSafeUploadPath(relative) {
  if (typeof relative !== "string") return false;
  if (relative.length === 0 || relative.length > 1024) return false;
  if (relative.includes("\u0000") || relative.includes("\\")) return false;
  if (relative.endsWith("/") || relative.startsWith("/")) return false;
  if (path.posix.normalize(relative) !== relative) return false;
  if (relative === "." || relative === "..") return false;
  const segments = relative.split("/");
  if (segments.length > MAX_UPLOAD_DEPTH) return false;
  return segments.every(
    (segment) => segment !== "" && segment !== "." && segment !== "..",
  );
}

function decodeUploadPayload(data) {
  if (typeof data !== "string") {
    throw errorWithCode("UPLOAD_INVALID_DATA", "文件内容必须是 base64 字符串");
  }
  // 空文件是合法备份内容（如空撤权日志），编码为空字符串。
  if (data.length === 0) return Buffer.alloc(0);
  if (data.length % 4 !== 0 || !BASE64_RE.test(data)) {
    throw errorWithCode("UPLOAD_INVALID_DATA", "文件内容不是合法 base64");
  }
  const bytes = Buffer.from(data, "base64");
  if (bytes.toString("base64") !== data) {
    throw errorWithCode("UPLOAD_INVALID_DATA", "文件内容不是规范 base64");
  }
  return bytes;
}

function planUpload(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw errorWithCode("INVALID_UPLOAD_FILES", "files 必须是非空数组");
  }
  if (files.length > MAX_UPLOAD_FILES) {
    throw errorWithCode(
      "UPLOAD_TOO_MANY_FILES",
      `一次最多上传 ${MAX_UPLOAD_FILES} 个文件`,
    );
  }
  const seen = new Set();
  const entries = [];
  let totalBytes = 0;
  for (const item of files) {
    if (!isPlainObject(item)) {
      throw errorWithCode("UPLOAD_INVALID_DATA", "每个文件必须是 {path,data}");
    }
    const relative = item.path;
    if (!isSafeUploadPath(relative)) {
      throw errorWithCode(
        "UPLOAD_INVALID_PATH",
        "上传路径必须是备份内的安全相对路径",
      );
    }
    if (seen.has(relative)) {
      throw errorWithCode("UPLOAD_INVALID_PATH", "上传路径重复");
    }
    seen.add(relative);
    const bytes = decodeUploadPayload(item.data);
    if (bytes.length > MAX_UPLOAD_FILE_BYTES) {
      throw errorWithCode("UPLOAD_TOO_LARGE", "单个文件超过大小上限");
    }
    totalBytes += bytes.length;
    if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      throw errorWithCode("UPLOAD_TOO_LARGE", "上传内容超过总大小上限");
    }
    entries.push({ rel: relative, bytes });
  }
  if (!seen.has("manifest.json") || !seen.has("complete.json")) {
    throw errorWithCode(
      "UPLOAD_INCOMPLETE",
      "上传目录必须包含 manifest.json 与 complete.json",
    );
  }
  return { entries, totalBytes };
}

function summarizeManifest(manifest) {
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  let mainDbs = 0;
  let resources = 0;
  let config = false;
  const yearDbs = [];
  for (const entry of entries) {
    if (!isPlainObject(entry)) continue;
    if (entry.role === "main-db") mainDbs += 1;
    if (entry.role === "config") config = true;
    if (entry.role === "resource") resources += 1;
    if (entry.role === "year-db" && Number.isInteger(entry.year)) {
      yearDbs.push(entry.year);
    }
  }
  yearDbs.sort((left, right) => left - right);
  return {
    entries: entries.length,
    mainDb: mainDbs,
    yearDbs,
    resources,
    config,
    createdAt: Number.isInteger(manifest?.createdAt) ? manifest.createdAt : null,
    formatVersion: Number.isInteger(manifest?.version) ? manifest.version : null,
    authority: summarizeAuthority(manifest?.authority),
  };
}

function normalizeError(raw) {
  if (!isPlainObject(raw) || !Number.isInteger(raw.at) || raw.at <= 0) {
    return null;
  }
  return {
    at: raw.at,
    code:
      typeof raw.code === "string" && raw.code !== ""
        ? raw.code
        : "BACKUP_FAILED",
    message:
      typeof raw.message === "string" && raw.message !== ""
        ? raw.message
        : "备份任务失败",
  };
}

function normalizeIndex(raw) {
  if (!isPlainObject(raw) || raw.version !== INDEX_VERSION) return null;
  const lines = {};
  for (const kind of LINE_KINDS) {
    const source =
      isPlainObject(raw.lines) && isPlainObject(raw.lines[kind])
        ? raw.lines[kind]
        : {};
    lines[kind] = {
      lastSuccess:
        Number.isInteger(source.lastSuccess) && source.lastSuccess > 0
          ? source.lastSuccess
          : null,
      lastError: normalizeError(source.lastError),
    };
  }
  const snapshots = [];
  const seen = new Set();
  if (Array.isArray(raw.snapshots)) {
    for (const item of raw.snapshots) {
      if (!isPlainObject(item) || typeof item.id !== "string") continue;
      if (!SNAPSHOT_ID_RE.test(item.id) || seen.has(item.id)) continue;
      const kind = item.kind === "manual" ? "manual" : "auto";
      const refs = Array.isArray(item.lines)
        ? LINE_KINDS.filter((line) => item.lines.includes(line))
        : [];
      if (kind === "auto" && refs.length === 0) continue;
      if (kind === "manual" && refs.length > 0) continue;
      if (!Number.isInteger(item.createdAt) || item.createdAt <= 0) continue;
      const completedAt = Number.isInteger(item.completedAt)
        ? item.completedAt
        : item.createdAt;
      seen.add(item.id);
      snapshots.push({
        id: item.id,
        kind,
        lines: refs,
        createdAt: item.createdAt,
        completedAt,
        state: "complete",
      });
    }
  }
  return { lines, snapshots };
}

function publicJob(job) {
  return {
    jobId: job.jobId,
    kind: job.kind,
    state: job.state,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    error: cloneError(job.error),
    snapshotId: job.snapshotId,
  };
}

function publicSnapshot(snapshot) {
  return {
    id: snapshot.id,
    kind: snapshot.kind,
    lines: [...snapshot.lines],
    createdAt: snapshot.createdAt,
    completedAt: snapshot.completedAt,
    state: "complete",
  };
}

/**
 * 创建备份管理器。所有方法返回 Promise，调用方统一 await。
 * root 与 stateRoot 分别表示代码根与状态根；状态读写一律使用 stateRoot，
 * 不把两者猜测为同一路径。
 */
export function createBackupManager({
  storage,
  root,
  stateRoot = root,
  getConfig,
  logger = console,
  now = Date.now,
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
} = {}) {
  if (
    !storage ||
    typeof storage.withWriteBarrier !== "function" ||
    typeof storage.listYears !== "function" ||
    typeof storage.year !== "function"
  ) {
    throw new TypeError(
      "createBackupManager 需要已初始化的 SqliteStorage（withWriteBarrier/listYears/year）",
    );
  }
  if (typeof getConfig !== "function") {
    throw new TypeError("createBackupManager 需要 getConfig 函数");
  }
  if (typeof stateRoot !== "string" || stateRoot.trim() === "") {
    throw new TypeError("createBackupManager 需要 stateRoot 路径");
  }
  return new BackupManager({
    storage,
    stateRoot: path.resolve(stateRoot),
    getConfig,
    logger: logger ?? console,
    now: typeof now === "function" ? now : Date.now,
    setIntervalImpl,
    clearIntervalImpl,
  });
}

class BackupManager {
  #storage;
  #stateRoot;
  #getConfig;
  #logger;
  #clock;
  #setInterval;
  #clearInterval;

  #initializedAt;
  #zones = new Map();
  #state = null;
  #initPromise = null;

  #timer = null;
  #closing = false;
  #closed = false;
  #tickPromise = null;

  #jobs = [];
  #queue = [];
  #running = null;
  #jobSequence = 0;

  #uploads = new Map();
  #lastValidation = null;

  #persistChain = Promise.resolve();

  constructor({
    storage,
    stateRoot,
    getConfig,
    logger,
    now,
    setIntervalImpl,
    clearIntervalImpl,
  }) {
    this.#storage = storage;
    this.#stateRoot = stateRoot;
    this.#getConfig = getConfig;
    this.#logger = logger;
    this.#clock = now;
    this.#setInterval = setIntervalImpl;
    this.#clearInterval = clearIntervalImpl;
    this.#initializedAt = this.#now();
  }

  async start() {
    await this.#ensureInit();
    if (this.#closing || this.#closed) return this.status();
    if (!this.#timer) {
      const timer = this.#setInterval(() => {
        void this.tick().catch((error) => {
          this.#log("warn", `[backup] 定时检查失败：${describeError(error)}`);
        });
      }, TIMER_INTERVAL_MS);
      this.#timer = timer ?? null;
      if (this.#timer && typeof this.#timer.unref === "function") {
        this.#timer.unref();
      }
    }
    void this.tick().catch((error) => {
      this.#log("warn", `[backup] 启动到期检查失败：${describeError(error)}`);
    });
    return this.status();
  }

  async tick() {
    await this.#ensureInit();
    if (this.#closed) return this.status();
    if (this.#tickPromise) return this.#tickPromise;
    const task = this.#runDueBackups()
      .catch((error) => {
        this.#log("error", `[backup] 到期检查异常：${describeError(error)}`);
      })
      .then(() => this.status());
    this.#tickPromise = task.finally(() => {
      this.#tickPromise = null;
    });
    return this.#tickPromise;
  }

  async request({ kind = "manual" } = {}) {
    await this.#ensureInit();
    if (kind !== "manual") {
      throw errorWithCode("BACKUP_KIND_UNSUPPORTED", "只支持手动备份请求");
    }
    if (this.#closing || this.#closed) {
      throw errorWithCode("BACKUP_MANAGER_CLOSED", "备份管理器已关闭");
    }
    const job = this.#createJob({ kind: "manual", lines: [] });
    void this.#enqueue(job).catch(() => {});
    return { jobId: job.jobId, state: job.state };
  }

  async status() {
    await this.#ensureInit();
    const settings = this.#readSettings();
    const lines = {};
    for (const kind of LINE_KINDS) {
      const line = this.#state.lines[kind];
      lines[kind] = {
        keep: settings.keep[kind],
        lastSuccess: line.lastSuccess,
        nextAt: this.#nextAttemptAt(kind, settings, line),
        lastError: cloneError(line.lastError),
      };
    }
    return {
      enabled: settings.enabled,
      timezone: settings.timeZone,
      lines,
      jobs: this.#jobs.map(publicJob),
      snapshots: sortSnapshots(this.#state.snapshots)
        .slice(0, MAX_STATUS_SNAPSHOTS)
        .map(publicSnapshot),
      offsite: { configured: false, status: "not_configured" },
      lastRestoreValidation: this.#publicValidation(),
    };
  }

  async upload({ files } = {}) {
    await this.#ensureInit();
    if (this.#closing || this.#closed) {
      throw errorWithCode("BACKUP_MANAGER_CLOSED", "备份管理器已关闭");
    }
    const plan = planUpload(files);
    const uploadsRoot = this.#uploadsRoot();
    await mkdir(uploadsRoot, { recursive: true, mode: 0o700 });
    await this.#controlledBase(uploadsRoot, { mustExist: true });

    let resourceId = null;
    let target = null;
    for (let attempt = 0; attempt < 5 && target === null; attempt += 1) {
      const candidate = `upload-${compactStamp(this.#now())}-${randomBytes(4).toString("hex")}`;
      if (!RESOURCE_ID_RE.test(candidate) || this.#uploads.has(candidate)) {
        continue;
      }
      const directory = path.join(uploadsRoot, candidate);
      try {
        await mkdir(directory, { mode: 0o700 });
      } catch (error) {
        if (error?.code === "EEXIST") continue;
        throw error;
      }
      resourceId = candidate;
      target = directory;
    }
    if (target === null) {
      throw errorWithCode("UPLOAD_ID_COLLISION", "无法分配上传资源 ID");
    }

    try {
      for (const entry of plan.entries) {
        const absolute = path.join(target, ...entry.rel.split("/"));
        if (!isInside(target, absolute)) {
          throw errorWithCode(
            "UPLOAD_INVALID_PATH",
            "上传路径必须是备份内的安全相对路径",
          );
        }
        await mkdir(path.dirname(absolute), { recursive: true, mode: 0o700 });
        await writeFile(absolute, entry.bytes, { mode: 0o600, flag: "wx" });
      }
    } catch (error) {
      await rm(target, { recursive: true, force: true }).catch(() => {});
      throw error;
    }

    this.#uploads.set(resourceId, {
      dir: target,
      createdAt: this.#now(),
      files: plan.entries.length,
      totalBytes: plan.totalBytes,
    });
    await this.#evictUploads();
    this.#log(
      "info",
      `[backup] 已接收上传备份资源 ${resourceId}（${plan.entries.length} 个文件）`,
    );
    return { resourceId };
  }

  async validate({ resourceId } = {}) {
    await this.#ensureInit();
    const validatedAt = this.#now();
    const requested = typeof resourceId === "string" ? resourceId : null;
    const record =
      requested !== null && RESOURCE_ID_RE.test(requested)
        ? this.#uploads.get(requested)
        : null;

    if (!record) {
      const result = {
        ok: false,
        resourceId: requested,
        validatedAt,
        summary: null,
        errors: [
          {
            code: "UPLOAD_EXPIRED",
            message: "上传资源不存在或已过期，请重新上传",
          },
        ],
      };
      this.#rememberValidation(result);
      return result;
    }

    let outcome;
    try {
      outcome = await validateBackup(record.dir);
    } catch (error) {
      this.#log("warn", `[backup] 上传备份校验异常：${describeError(error)}`);
      outcome = {
        ok: false,
        code: "BACKUP_VALIDATE_FAILED",
        message: "备份校验异常，详见本机日志",
      };
    }

    const valid = outcome?.ok === true;
    const result = valid
      ? {
          ok: true,
          resourceId: requested,
          validatedAt,
          summary: summarizeManifest(outcome.value?.manifest),
          errors: [],
        }
      : {
          ok: false,
          resourceId: requested,
          validatedAt,
          summary: null,
          errors: [
            {
              code:
                typeof outcome?.code === "string"
                  ? outcome.code
                  : "BACKUP_VALIDATE_FAILED",
              message:
                typeof outcome?.message === "string"
                  ? outcome.message
                  : "备份校验失败",
            },
          ],
        };
    this.#rememberValidation(result);
    return result;
  }

  async close() {
    this.#closing = true;
    if (this.#timer) {
      this.#clearInterval(this.#timer);
      this.#timer = null;
    }
    try {
      await this.#ensureInit();
    } catch {
      // 初始化失败不应阻塞关闭。
    }
    while (!this.#closed && (this.#running !== null || this.#queue.length > 0)) {
      if (this.#running === null) this.#pump();
      if (this.#running !== null) {
        await this.#running.catch(() => {});
      }
    }
    this.#closed = true;
    await this.#persistChain.catch(() => {});
  }

  // ----- 初始化与索引 -----

  #ensureInit() {
    if (!this.#initPromise) {
      this.#initPromise = this.#initialize().catch((error) => {
        this.#log("error", `[backup] 初始化失败：${describeError(error)}`);
      });
    }
    return this.#initPromise;
  }

  async #initialize() {
    let managedRootSafe = true;
    try {
      await this.#controlledBase(this.#managedRoot());
    } catch (error) {
      managedRootSafe = false;
      this.#log(
        "warn",
        `[backup] 受控备份目录不可信，本次不加载索引：${describeError(error)}`,
      );
    }
    if (managedRootSafe) {
      try {
        const text = await readFile(this.#indexPath(), "utf8");
        const normalized = normalizeIndex(JSON.parse(text));
        if (normalized) {
          this.#state = normalized;
        } else {
          this.#log(
            "warn",
            "[backup] 索引格式不合法，按空索引继续且不删除未知目录",
          );
        }
      } catch (error) {
        if (error?.code !== "ENOENT") {
          this.#log(
            "warn",
            `[backup] 索引读取失败，按空索引继续：${describeError(error)}`,
          );
        }
      }
    }
    if (this.#state === null) {
      this.#state = normalizeIndex({ version: INDEX_VERSION });
    }
    await this.#cleanupUploads();
    await this.#cleanupManagedTemporaries();
  }

  #serializeState() {
    const lines = {};
    for (const kind of LINE_KINDS) {
      lines[kind] = {
        lastSuccess: this.#state.lines[kind].lastSuccess,
        lastError: cloneError(this.#state.lines[kind].lastError),
      };
    }
    return {
      version: INDEX_VERSION,
      lines,
      snapshots: sortSnapshots(this.#state.snapshots).map((snapshot) => ({
        id: snapshot.id,
        kind: snapshot.kind,
        lines: [...snapshot.lines],
        createdAt: snapshot.createdAt,
        completedAt: snapshot.completedAt,
        state: "complete",
      })),
    };
  }

  #persistSafely() {
    return this.#persistIndex().catch((error) => {
      this.#log("warn", `[backup] 索引写入失败：${describeError(error)}`);
    });
  }

  #persistIndex() {
    const run = this.#persistChain.then(() => this.#writeIndexFile());
    this.#persistChain = run.catch(() => {});
    return run;
  }

  async #writeIndexFile() {
    const managedRoot = this.#managedRoot();
    await mkdir(managedRoot, { recursive: true, mode: 0o700 });
    await this.#controlledBase(managedRoot, { mustExist: true });
    const temporary = path.join(
      managedRoot,
      `.${INDEX_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`,
    );
    await writeFile(
      temporary,
      `${JSON.stringify(this.#serializeState(), null, 2)}\n`,
      { mode: 0o600 },
    );
    try {
      await rename(temporary, path.join(managedRoot, INDEX_FILE));
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => {});
      throw error;
    }
  }

  async #cleanupManagedTemporaries() {
    const managedRoot = this.#managedRoot();
    let entries;
    try {
      entries = await readdir(managedRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.#log(
          "warn",
          `[backup] 受控备份目录不可读：${describeError(error)}`,
        );
      }
      return;
    }
    let base;
    try {
      base = await this.#controlledBase(managedRoot, { mustExist: true });
    } catch (error) {
      this.#log(
        "warn",
        `[backup] 备份目录不可信，跳过临时文件清理：${describeError(error)}`,
      );
      return;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !TEMPORARY_INDEX_RE.test(entry.name)) continue;
      const file = path.join(managedRoot, entry.name);
      try {
        const stats = await lstat(file);
        if (stats.isSymbolicLink() || !stats.isFile()) continue;
        const real = await realpath(file);
        if (!isInside(base.real, real)) continue;
        await rm(real, { force: true });
      } catch (error) {
        if (error?.code !== "ENOENT") {
          this.#log(
            "warn",
            `[backup] 清理临时索引失败：${describeError(error)}`,
          );
        }
      }
    }
  }

  async #cleanupUploads() {
    const uploadsRoot = this.#uploadsRoot();
    try {
      await this.#controlledBase(uploadsRoot, { mustExist: true });
    } catch (error) {
      if (error?.code !== "BACKUP_ROOT_MISSING") {
        this.#log(
          "warn",
          `[backup] 上传目录不可信，跳过清理：${describeError(error)}`,
        );
        return;
      }
      return;
    }
    let entries;
    try {
      entries = await readdir(uploadsRoot, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== "ENOENT") {
        this.#log(
          "warn",
          `[backup] 上传目录不可读：${describeError(error)}`,
        );
      }
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !RESOURCE_ID_RE.test(entry.name)) continue;
      await this.#removeControlledDirectory(
        path.join(uploadsRoot, entry.name),
        uploadsRoot,
        "旧上传资源",
      );
    }
  }

  async #evictUploads() {
    while (this.#uploads.size > MAX_UPLOADS) {
      const [oldestId, oldest] = this.#uploads.entries().next().value;
      this.#uploads.delete(oldestId);
      await this.#removeControlledDirectory(
        oldest.dir,
        this.#uploadsRoot(),
        "过期上传资源",
      );
    }
  }

  #rememberValidation(result) {
    this.#lastValidation = {
      resourceId: result.resourceId,
      ok: result.ok,
      validatedAt: result.validatedAt,
      summary: result.summary,
      errors: result.errors.map((error) => ({ ...error })),
    };
  }

  #publicValidation() {
    if (this.#lastValidation === null) return null;
    const value = this.#lastValidation;
    return {
      resourceId: value.resourceId,
      ok: value.ok,
      validatedAt: value.validatedAt,
      summary:
        value.summary === null
          ? null
          : {
              ...value.summary,
              yearDbs: [...value.summary.yearDbs],
            },
      errors: value.errors.map((error) => ({ ...error })),
    };
  }

  // ----- 调度与队列 -----

  async #runDueBackups() {
    const settings = this.#readSettings();
    if (!settings.enabled) return;
    if (this.#closing || this.#closed) return;
    const atMs = this.#now();
    const due = LINE_KINDS.filter(
      (kind) => atMs >= this.#nextAttemptAt(kind, settings, this.#state.lines[kind]),
    );
    if (due.length === 0) return;
    let job;
    try {
      job = this.#createJob({ kind: "auto", lines: due });
      await this.#enqueue(job);
    } catch (error) {
      this.#log(
        "warn",
        `[backup] 无法创建到期备份任务：${describeError(error)}`,
      );
    }
  }

  #createJob({ kind, lines }) {
    const createdAt = this.#now();
    this.#jobSequence += 1;
    const job = {
      jobId: `job-${createdAt}-${this.#jobSequence}`,
      kind,
      lines: [...lines],
      state: "queued",
      createdAt,
      startedAt: null,
      completedAt: null,
      error: null,
      snapshotId: null,
      settle: null,
    };
    this.#jobs.unshift(job);
    if (this.#jobs.length > MAX_JOBS) this.#jobs.length = MAX_JOBS;
    return job;
  }

  #enqueue(job) {
    if (this.#closing || this.#closed) {
      throw errorWithCode("BACKUP_MANAGER_CLOSED", "备份管理器已关闭");
    }
    const promise = new Promise((resolve) => {
      job.settle = resolve;
    });
    this.#queue.push(job);
    this.#pump();
    return promise;
  }

  #pump() {
    if (this.#closed || this.#running !== null) return;
    const job = this.#queue.shift();
    if (!job) return;
    job.state = "running";
    job.startedAt = this.#now();
    const task = this.#runJob(job);
    this.#running = task;
    task
      .catch(() => {})
      .finally(() => {
        this.#running = null;
        if (job.settle) {
          job.settle(job);
          job.settle = null;
        }
        if (!this.#closed) this.#pump();
      });
  }

  async #runJob(job) {
    try {
      await this.#executeSnapshotJob(job);
    } catch (error) {
      this.#log("error", `[backup] 快照任务异常：${describeError(error)}`);
      await this.#markJobFailed(job, {
        code: safeErrorCode(error),
        message: "备份任务异常中止，详见本机日志",
      });
    }
  }

  async #executeSnapshotJob(job) {
    const settings = this.#readSettings();
    if (job.kind === "auto" && !settings.enabled) {
      job.state = "succeeded";
      job.completedAt = this.#now();
      this.#log("info", "[backup] 自动备份已停用，跳过本次到期任务");
      return;
    }

    const snapshotId = await this.#allocateSnapshotId(job.kind);
    let stagingDir;
    try {
      stagingDir = await this.#stagingDestination(snapshotId);
    } catch (error) {
      this.#log("error", `[backup] 暂存目录不可用：${describeError(error)}`);
      await this.#markJobFailed(job, {
        code: safeErrorCode(error),
        message: "暂存目录不可用，详见本机日志",
      });
      return;
    }

    let result;
    try {
      result = await createBackup(this.#storage, {
        destination: stagingDir,
        root: this.#stateRoot,
        includePaths: resolveBackupIncludes(this.#stateRoot),
      });
    } catch (error) {
      this.#log("error", `[backup] 生成快照失败：${describeError(error)}`);
      await this.#discardStaging(stagingDir);
      await this.#markJobFailed(job, {
        code: safeErrorCode(error),
        message: "备份生成过程失败，详见本机日志",
      });
      return;
    }

    if (!result?.ok) {
      await this.#discardStaging(stagingDir);
      await this.#markJobFailed(job, {
        code: typeof result?.code === "string" ? result.code : "BACKUP_FAILED",
        message:
          typeof result?.message === "string"
            ? result.message
            : "备份生成失败",
      });
      return;
    }

    const completedAt = this.#now();
    try {
      await this.#promoteSnapshot(snapshotId, stagingDir);
    } catch (error) {
      this.#log(
        "error",
        `[backup] 快照移入受控目录失败：${describeError(error)}`,
      );
      await this.#discardStaging(stagingDir);
      await this.#markJobFailed(job, {
        code: "BACKUP_MOVE_FAILED",
        message: "快照移入受控目录失败，详见本机日志",
      });
      return;
    }

    const snapshot = {
      id: snapshotId,
      kind: job.kind,
      lines: job.kind === "auto" ? [...new Set(job.lines)] : [],
      createdAt: Number.isInteger(job.startedAt) ? job.startedAt : completedAt,
      completedAt,
      state: "complete",
    };
    this.#state.snapshots.push(snapshot);
    if (job.kind === "auto") {
      for (const line of snapshot.lines) {
        const state = this.#state.lines[line];
        if (state) {
          state.lastSuccess = completedAt;
          state.lastError = null;
        }
      }
    }
    job.snapshotId = snapshotId;
    job.state = "succeeded";
    job.completedAt = completedAt;

    try {
      await this.#rotate(settings);
    } catch (error) {
      this.#log("warn", `[backup] 保留清理失败：${describeError(error)}`);
    }
    await this.#persistSafely();
    this.#log(
      "info",
      `[backup] 快照完成：${snapshotId}（${job.kind}，${snapshot.lines.length} 条线）`,
    );
  }

  async #markJobFailed(job, { code, message }) {
    const at = this.#now();
    if (job.kind === "auto") {
      for (const line of job.lines) {
        const state = this.#state.lines[line];
        if (state) state.lastError = { at, code, message };
      }
    }
    job.state = "failed";
    job.error = { at, code, message };
    job.completedAt = at;
    this.#log("warn", `[backup] 备份任务失败[${code}] ${job.jobId}`);
    await this.#persistSafely();
  }

  async #rotate(settings) {
    const ordered = sortSnapshots(this.#state.snapshots);
    const newestId = ordered.length > 0 ? ordered[0].id : null;
    for (const line of LINE_KINDS) {
      const referenced = ordered.filter((snapshot) =>
        snapshot.lines.includes(line),
      );
      for (const snapshot of referenced.slice(settings.keep[line])) {
        snapshot.lines = snapshot.lines.filter((item) => item !== line);
      }
    }
    const survivors = [];
    for (const snapshot of ordered) {
      const stillReferenced = snapshot.lines.length > 0;
      const mustKeep =
        stillReferenced || snapshot.kind !== "auto" || snapshot.id === newestId;
      if (mustKeep) {
        survivors.push(snapshot);
        continue;
      }
      const removed = await this.#removeControlledDirectory(
        path.join(this.#managedRoot(), snapshot.id),
        this.#managedRoot(),
        "自动快照",
      );
      if (!removed) {
        survivors.push(snapshot);
        continue;
      }
      this.#log("info", `[backup] 轮转删除自动快照 ${snapshot.id}`);
    }
    this.#state.snapshots = survivors;
  }

  // ----- 文件系统与路径安全 -----

  #managedRoot() {
    return path.join(this.#stateRoot, MANAGED_DIR_REL);
  }

  #uploadsRoot() {
    return path.join(this.#stateRoot, UPLOADS_DIR_REL);
  }

  #stagingRoot() {
    return path.join(this.#stateRoot, STAGING_DIR_REL);
  }

  #indexPath() {
    return path.join(this.#managedRoot(), INDEX_FILE);
  }

  async #stagingDestination(snapshotId) {
    const stagingRoot = this.#stagingRoot();
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 });
    await this.#controlledBase(stagingRoot, { mustExist: true });
    return path.join(stagingRoot, snapshotId);
  }

  async #allocateSnapshotId(kind) {
    const managedRoot = this.#managedRoot();
    const stagingRoot = this.#stagingRoot();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = `${kind}-${compactStamp(this.#now())}-${randomBytes(4).toString("hex")}`;
      if (!SNAPSHOT_ID_RE.test(candidate)) continue;
      if (this.#state.snapshots.some((snapshot) => snapshot.id === candidate)) {
        continue;
      }
      if (await this.#pathExists(path.join(managedRoot, candidate))) continue;
      if (await this.#pathExists(path.join(stagingRoot, candidate))) continue;
      return candidate;
    }
    throw errorWithCode("BACKUP_ID_COLLISION", "无法分配备份快照 ID");
  }

  async #pathExists(target) {
    try {
      await lstat(target);
      return true;
    } catch (error) {
      if (error?.code === "ENOENT") return false;
      throw error;
    }
  }

  async #promoteSnapshot(snapshotId, stagingDir) {
    const managedRoot = this.#managedRoot();
    await mkdir(managedRoot, { recursive: true, mode: 0o700 });
    const base = await this.#controlledBase(managedRoot, { mustExist: true });
    const target = path.join(managedRoot, snapshotId);
    await rename(stagingDir, target);
    const targetReal = await realpath(target);
    if (!isInside(base.real, targetReal)) {
      throw errorWithCode(
        "UNSAFE_BACKUP_ROOT",
        "快照解析后不在受控备份目录内",
      );
    }
  }

  async #discardStaging(stagingDir) {
    if (!stagingDir) return;
    await this.#removeControlledDirectory(
      stagingDir,
      this.#stagingRoot(),
      "暂存快照",
    );
  }

  /**
   * 校验目录属于状态根内的受控备份域（data、data/backups 与目录本身都不能
   * 是符号链接，解析后必须仍在 stateRoot 内）。返回真实的父目录路径。
   */
  async #controlledBase(directory, { mustExist = false } = {}) {
    const stateRoot = this.#stateRoot;
    const stateReal = await realpath(stateRoot);
    const candidates = [
      ...new Set([
        path.join(stateRoot, "data"),
        path.join(stateRoot, "data", "backups"),
        directory,
      ]),
    ];
    for (const candidate of candidates) {
      let stats;
      try {
        stats = await lstat(candidate);
      } catch (error) {
        if (error?.code === "ENOENT") continue;
        throw error;
      }
      if (stats.isSymbolicLink()) {
        throw errorWithCode(
          "UNSAFE_BACKUP_ROOT",
          "备份域目录层级不能是符号链接",
        );
      }
    }
    let real;
    try {
      real = await realpath(directory);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      if (mustExist) {
        throw errorWithCode("BACKUP_ROOT_MISSING", "受控备份目录不存在");
      }
      return { real: null, stateReal };
    }
    if (!isInside(stateReal, real)) {
      throw errorWithCode(
        "UNSAFE_BACKUP_ROOT",
        "受控备份目录解析后不在状态根内",
      );
    }
    const stats = await lstat(directory);
    if (!stats.isDirectory()) {
      throw errorWithCode("UNSAFE_BACKUP_ROOT", "受控备份目录不是普通目录");
    }
    return { real, stateReal };
  }

  async #removeControlledDirectory(directory, parentRoot, label) {
    try {
      const base = await this.#controlledBase(parentRoot, {
        mustExist: true,
      });
      const stats = await lstat(directory);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        this.#log("warn", `[backup] 拒绝删除非普通目录：${label}`);
        return false;
      }
      const real = await realpath(directory);
      if (!isInside(base.real, real)) {
        this.#log("warn", `[backup] 拒绝删除受控目录外的目录：${label}`);
        return false;
      }
      await rm(real, { recursive: true, force: true });
      return true;
    } catch (error) {
      if (
        error?.code === "ENOENT" ||
        error?.code === "BACKUP_ROOT_MISSING"
      ) {
        return true;
      }
      this.#log("warn", `[backup] 清理${label}失败：${describeError(error)}`);
      return false;
    }
  }

  // ----- 调度计算 -----

  #readSettings() {
    let raw = null;
    try {
      raw = this.#getConfig();
    } catch (error) {
      this.#log("warn", `[backup] 读取配置失败，使用默认备份配置：${describeError(error)}`);
    }
    const backup =
      isPlainObject(raw) && isPlainObject(raw.backup) ? raw.backup : {};
    const zone = this.#resolveTimeZone(backup.timezone);
    return {
      enabled:
        typeof backup.enabled === "boolean"
          ? backup.enabled
          : DEFAULT_SETTINGS.enabled,
      timeZone: zone.name,
      clock: zone.clock,
      intervalMinutes: positiveInteger(
        backup.intervalMinutes,
        DEFAULT_SETTINGS.intervalMinutes,
      ),
      keep: {
        interval: positiveInteger(
          backup[LINE_KEEP_KEY.interval],
          DEFAULT_SETTINGS.intervalKeep,
        ),
        daily: positiveInteger(
          backup[LINE_KEEP_KEY.daily],
          DEFAULT_SETTINGS.dailyKeep,
        ),
        monthly: positiveInteger(
          backup[LINE_KEEP_KEY.monthly],
          DEFAULT_SETTINGS.monthlyKeep,
        ),
      },
    };
  }

  #resolveTimeZone(name) {
    const requested =
      typeof name === "string" && name.trim() !== ""
        ? name.trim()
        : DEFAULT_SETTINGS.timezone;
    const cached = this.#zones.get(requested);
    if (cached) return { name: requested, clock: cached };
    try {
      const clock = createZoneClock(requested);
      this.#zones.set(requested, clock);
      return { name: requested, clock };
    } catch {
      this.#log(
        "warn",
        `[backup] 时区无效，回退 ${DEFAULT_SETTINGS.timezone}：${requested}`,
      );
      const fallback = this.#zones.get(DEFAULT_SETTINGS.timezone);
      if (fallback) {
        return { name: DEFAULT_SETTINGS.timezone, clock: fallback };
      }
      const clock = createZoneClock(DEFAULT_SETTINGS.timezone);
      this.#zones.set(DEFAULT_SETTINGS.timezone, clock);
      return { name: DEFAULT_SETTINGS.timezone, clock };
    }
  }

  #nextAttemptAt(kind, settings, line) {
    if (line.lastError) {
      return line.lastError.at + settings.intervalMinutes * 60_000;
    }
    return this.#computeNextAt(kind, settings, line.lastSuccess);
  }

  #computeNextAt(kind, settings, lastSuccess) {
    // 没有成功基线时立刻做一次首个快照（不补造历史窗口）。
    if (lastSuccess === null) return this.#initializedAt;
    if (kind === "interval") {
      return lastSuccess + settings.intervalMinutes * 60_000;
    }
    if (kind === "daily") {
      return nextMidnightAfter(settings.clock, lastSuccess);
    }
    return nextMonthStartAfter(settings.clock, lastSuccess);
  }

  // ----- 小工具 -----

  #now() {
    return this.#clock();
  }

  #log(level, message) {
    const target = this.#logger?.[level];
    if (typeof target === "function") {
      target.call(this.#logger, message);
    }
  }
}
