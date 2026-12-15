import { readFile } from "node:fs/promises";
import path from "node:path";

const MINUTE_MS = 60_000;
const MIN_INTERVAL_MINUTES = 60;
const DEFAULT_INTERVAL_MINUTES = 240;
const DEFAULT_PROMPT = "写一条自然简短的动态，不编造真实经历。";
const STATE_FILE = path.join("data", "autonomy.json");

export function autonomyConfig(config) {
  const raw = config?.autonomy ?? {};
  const interval = Number(raw.intervalMinutes);
  return {
    enabled: raw.enabled === true,
    intervalMinutes:
      Number.isFinite(interval) && interval >= MIN_INTERVAL_MINUTES
        ? Math.floor(interval)
        : DEFAULT_INTERVAL_MINUTES,
    prompt:
      typeof raw.prompt === "string" && raw.prompt.trim()
        ? raw.prompt.trim()
        : DEFAULT_PROMPT,
    quietHours: {
      start: clampHour(raw.quietHours?.start, 23),
      end: clampHour(raw.quietHours?.end, 8),
    },
    timezone:
      typeof raw.timezone === "string" && raw.timezone.trim()
        ? raw.timezone.trim()
        : "Asia/Shanghai",
  };
}

function clampHour(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= 23 ? number : fallback;
}

function emptyState() {
  return {
    version: 1,
    intervalMinutes: null,
    nextAt: null,
    quietDeferred: false,
    lastRunAt: null,
    lastAttemptAt: null,
    lastStatus: "idle",
    lastError: null,
    lastResult: null,
  };
}

function safeError(error) {
  const text = String(error?.message ?? error ?? "未知错误");
  return text
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s,;]+/gi, "$1[redacted]")
    .replace(/((?:token|secret|apiKey)"\s*:\s*")[^"]+/gi, "$1[redacted]")
    .slice(0, 500);
}

function isQuietHour(hour, { start, end }) {
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

function hourInTimezone(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date);
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    if (!Number.isInteger(hour)) throw new Error("timezone hour unavailable");
    return hour;
  } catch {
    const hour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "Asia/Shanghai",
        hour: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(date)
        .find((part) => part.type === "hour")?.value,
    );
    return Number.isInteger(hour) ? hour : date.getHours();
  }
}

export class Autonomy {
  // 旧 Autonomy 的定时生产/直发路径已退役。空间发布现在由 QzoneScenario
  // 产生 space_publish 候选，经 Stage3Hub 的统一门与预算执行；本类只保留
  // 只读状态/迁移展示，不再持有 qzone/chat/weather，也不会创建任何定时器。
  // 预留显式 qzonePublisher 通道由 src/index.js 提供给 Engine 工具调用，
  // 不属于本类，也不由后台任务触发。
  constructor({
    root,
    getConfig,
    logger = console,
    now = () => new Date(),
  } = {}) {
    if (typeof root !== "string" || !path.isAbsolute(root)) {
      throw new TypeError("Autonomy root must be an absolute path");
    }
    if (typeof getConfig !== "function") throw new TypeError("getConfig is required");
    this.getConfig = getConfig;
    this.logger = logger;
    this.now = now;
    this.statePath = path.join(root, STATE_FILE);
    this.state = emptyState();
    this.initialized = false;
    this.started = false;
    this.stopped = true;
    this.lastEnabled = false;
  }

  async init() {
    if (this.initialized) return this;
    this.state = await this.#readState();
    this.initialized = true;
    this.lastEnabled = autonomyConfig(await this.getConfig()).enabled === true;
    return this;
  }

  async start() {
    // 不创建定时器、不自动 tick：后台空间生产唯一 owner 是 QzoneScenario。
    await this.init();
    this.started = true;
    this.stopped = false;
    return this;
  }

  async reconcile() {
    await this.init();
    this.lastEnabled = autonomyConfig(await this.getConfig()).enabled === true;
    return this.status();
  }

  async tick() {
    await this.init();
    if (this.stopped) return { skipped: true, reason: "stopped" };
    return {
      skipped: true,
      reason: "candidate_only",
      note: "旧空间定时直发已退役；发布需由 space_publish 候选经统一门执行",
    };
  }

  async stop() {
    this.stopped = true;
    this.started = false;
    return this.status();
  }

  status() {
    return {
      enabled: false,
      running: this.started && !this.stopped,
      candidateOnly: true,
      backgroundPublish: false,
      legacyStateReadOnly: true,
      nextAt: null,
      due: false,
      catchUp: false,
      quietDeferred: false,
      lastRunAt: this.state.lastRunAt,
      lastAttemptAt: this.state.lastAttemptAt,
      lastStatus: "candidate_only",
      lastError: null,
      lastResult: null,
      legacyState: {
        stateFile: STATE_FILE,
        lastStatus: this.state.lastStatus,
        lastRunAt: this.state.lastRunAt,
        lastAttemptAt: this.state.lastAttemptAt,
        lastError: this.state.lastError,
        lastResult: this.state.lastResult,
        intervalMinutes: this.state.intervalMinutes,
        nextAt: this.state.nextAt,
        quietDeferred: this.state.quietDeferred === true,
      },
    };
  }

  async #readState() {
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8"));
      if (!parsed || parsed.version !== 1) throw new Error("状态版本无效");
      return { ...emptyState(), ...parsed };
    } catch (error) {
      if (error?.code === "ENOENT") return emptyState();
      return {
        ...emptyState(),
        lastStatus: "state_recovered",
        lastError: "自主发帖状态文件无效，已安全重新规划",
      };
    }
  }

  #now() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) {
      throw new TypeError("Autonomy now() returned invalid date");
    }
    return date;
  }

}

export function readinessReason(config, autonomy) {
  if (!autonomy.enabled) return "disabled";
  if (config?.qzone?.enabled !== true) return "qzone_disabled";
  if (config?.qzone?.autoPublish !== true) return "auto_publish_disabled";
  if (config?.demo === true) return "demo_mode";
  if (!config?.ai?.apiKey) return "ai_key_missing";
  if (config?.policy?.paused === true) return "paused";
  if (config?.policy?.autoActions === false) return "auto_actions_disabled";
  return null;
}
