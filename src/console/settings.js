import { defaultConfig } from "../config.js";

export const CONFIG_SCHEMA_VERSION = 1;

// 只列出有明确业务取值范围的数值项；未列出的数值项 metadata.range 为 null。
const RANGES = Object.freeze({
  port: { min: 1, max: 65535 },
  inputDelayMs: { min: 1, max: 10000 },
  maxToolCallsPerTurn: { min: 1, max: 10 },
  "gateway.maxUnits": { min: 1, max: 8 },
  "gateway.typoProbability": { min: 0, max: 0.1 },
  "gateway.takeoverMinutes": { min: 1, max: 120 },
  "ai.historyMessages": { min: 0, max: 1000 },
  "ai.contextMaxChars": { min: 8000, max: 128000 },
  "ai.temperature": { min: 0, max: 2 },
  "generation.maxConcurrent": { min: 1, max: 8 },
  "generation.maxOutputTokens": { min: 128, max: 8192 },
  "budget.dailyLimitMicros": { min: 0, max: null },
  "budget.supportReserveMicros": { min: 0, max: null },
  "budget.maxRequestsPerDay": { min: 0, max: null },
  "budget.maxTokensPerDay": { min: 0, max: null },
  "backup.intervalMinutes": { min: 1, max: 1440 },
  "backup.intervalKeep": { min: 1, max: 10000 },
  "backup.dailyKeep": { min: 1, max: 10000 },
  "backup.monthlyKeep": { min: 1, max: 10000 },
});

// 与 DebugSessionService 的 OVERRIDE_RULES 保持一致：只有这些路径允许 debug 覆盖。
const DEBUG_OVERRIDABLE = new Set([
  "generation.maxConcurrent",
  "generation.maxOutputTokens",
  "gateway.maxUnits",
  "gateway.typoProbability",
  "gateway.takeoverMinutes",
  "budget.dailyLimitMicros",
  "budget.maxRequestsPerDay",
  "budget.maxTokensPerDay",
]);

const SECRET_KEYS = new Set(["apikey", "secret", "token"]);
const RESTART_PATHS = new Set(["port"]);

function inferType(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (typeof value === "number") {
    return Number.isInteger(value) ? "integer" : "number";
  }
  if (typeof value === "object") return "object";
  return typeof value;
}

function scopeFor(pathname) {
  if (RESTART_PATHS.has(pathname)) return "restart";
  if (pathname === "qq" || pathname.startsWith("qq.")) return "transport";
  if (pathname === "onebot" || pathname.startsWith("onebot.")) return "transport";
  return "runtime";
}

function descriptor(pathname, value) {
  const secret = SECRET_KEYS.has(pathname.split(".").pop().toLowerCase());
  const scope = scopeFor(pathname);
  return {
    path: pathname,
    type: inferType(value),
    default: secret ? null : structuredClone(value),
    range: RANGES[pathname] ?? null,
    scope,
    effectiveAt: scope === "runtime" ? "immediate" : "restart",
    debugOverridable: DEBUG_OVERRIDABLE.has(pathname),
    secret,
  };
}

function walk(value, prefix, out) {
  if (Array.isArray(value) || value === null || typeof value !== "object") {
    out.push(descriptor(prefix, value));
    return;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    out.push(descriptor(prefix, value));
    return;
  }
  for (const [key, item] of entries) {
    walk(item, prefix ? `${prefix}.${key}` : key, out);
  }
}

/**
 * 由 defaultConfig 派生的配置元数据。必须与 validateConfig 同步：新增配置项
 * 时 validateConfig 负责拒绝非法值，这里负责让控制台和 API 可发现它。
 */
export function configMetadata() {
  const items = [];
  for (const [key, value] of Object.entries(defaultConfig)) {
    if (key === "version") continue;
    walk(value, key, items);
  }
  return items;
}

/**
 * 预设只做有限、可预览的 patch，不触碰权限、名单、密钥、硬预算和媒体外发开关。
 */
export function configPresets() {
  return {
    quiet: {
      label: "安静",
      description: "更少的并发单元与更短的输出。",
      patch: {
        gateway: { maxUnits: 1 },
        generation: { maxOutputTokens: 512 },
      },
    },
    balanced: {
      label: "平衡",
      description: "默认并发与输出上限。",
      patch: {
        gateway: { maxUnits: 2 },
        generation: { maxOutputTokens: 1024 },
      },
    },
    active: {
      label: "活跃",
      description: "更高的并发单元与更长的输出。",
      patch: {
        gateway: { maxUnits: 4 },
        generation: { maxOutputTokens: 2048 },
      },
    },
  };
}
