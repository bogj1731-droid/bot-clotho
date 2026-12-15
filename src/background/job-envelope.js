/**
 * 统一后台学习 Job 信封、类型目录、状态词表与错误分类（纯模块）。
 *
 * 本模块只描述契约与纯校验，不触碰存储、模型、网络或业务权威表；
 * 未接线能力由目录默认 off 保护，旧业务开关仍由调用方作为子门传入。
 */
import { createHash } from "node:crypto";

export const JOB_MODES = Object.freeze(["off", "shadow", "active"]);

export const JOB_STATUSES = Object.freeze([
  "pending",
  "started",
  "committed",
  "unknown",
  "skipped",
  "deferred",
  "blocked",
  "cancelled",
]);

export const ACTIVE_JOB_STATUSES = Object.freeze(["pending", "started"]);
export const TERMINAL_JOB_STATUSES = Object.freeze([
  "committed",
  "unknown",
  "skipped",
  "deferred",
  "blocked",
  "cancelled",
]);
export const JOB_BUCKETS = Object.freeze([
  "passive",
  "proactive",
  "background",
  "media",
  "support",
]);

export const JOB_AUTHORITIES = Object.freeze([
  "memory",
  "profile",
  "persona",
  "self-memory",
  "evolution",
  "media",
]);

/**
 * 目标 Job 类型目录。defaultMode 是缺省新能力保护；实际模式还受
 * backgroundLearning.enabled/defaultMode/types 与旧业务开关共同约束。
 */
export const JOB_TYPES = Object.freeze({
  passive_extract: Object.freeze({
    pipeline: "passive",
    bucket: "passive",
    defaultMode: "off",
    authority: "memory",
    legacySwitch: "listen.enabled",
  }),
  memory_extract: Object.freeze({
    pipeline: "memory",
    bucket: "background",
    defaultMode: "active",
    authority: "memory",
    legacySwitch: "memory.enabled+memory.autoExtract",
  }),
  profile_daily: Object.freeze({
    pipeline: "profile",
    bucket: "background",
    defaultMode: "active",
    authority: "profile",
    legacySwitch: "userUnderstanding.enabled",
  }),
  profile_weekly: Object.freeze({
    pipeline: "profile-weekly",
    bucket: "background",
    defaultMode: "active",
    authority: "profile",
    legacySwitch: "userUnderstanding.enabled",
  }),
  self_memory_revision: Object.freeze({
    pipeline: "self-memory",
    bucket: "background",
    defaultMode: "off",
    authority: "self-memory",
    legacySwitch: null,
  }),
  evolution_settle: Object.freeze({
    pipeline: "evolution-settle",
    bucket: "background",
    defaultMode: "off",
    authority: "evolution",
    legacySwitch: "evolution.enabled",
  }),
  evolution_proposal: Object.freeze({
    pipeline: "evolution-proposal",
    bucket: "background",
    defaultMode: "off",
    authority: "persona",
    legacySwitch: "evolution.enabled",
  }),
  media_derivation: Object.freeze({
    pipeline: "media-derivation",
    bucket: "media",
    defaultMode: "off",
    authority: "media",
    legacySwitch: "inputMedia.enabled+mediaGeneration.enabled",
  }),
  proactive_candidate: Object.freeze({
    pipeline: "proactive",
    bucket: "proactive",
    defaultMode: "off",
    authority: "profile",
    legacySwitch: "qzone.enabled",
  }),
});

export const JOB_TYPE_LIST = Object.freeze(Object.keys(JOB_TYPES));

export const LEGACY_PIPELINE_TO_JOB_TYPE = Object.freeze({
  passive: "passive_extract",
  memory: "memory_extract",
  profile: "profile_daily",
  "profile-weekly": "profile_weekly",
});

export const STAGE3_WORK_TO_JOB_TYPE = Object.freeze({
  memory: "memory_extract",
  understanding: "profile_daily",
});

export const ALLOWED_JOB_TRANSITIONS = Object.freeze({
  pending: Object.freeze(["started", "cancelled"]),
  started: Object.freeze([
    "committed",
    "unknown",
    "skipped",
    "deferred",
    "blocked",
    "cancelled",
  ]),
  committed: Object.freeze([]),
  unknown: Object.freeze([]),
  skipped: Object.freeze([]),
  deferred: Object.freeze([]),
  blocked: Object.freeze([]),
  cancelled: Object.freeze([]),
});

const SECRET_KEY_PATTERN =
  /^(api[_-]?key|password|passwd|secret|client[_-]?secret|cookie|cookies|authorization|access[_-]?token|refresh[_-]?token|private[_-]?key|credential|credentials)$/i;

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isKnownJobType(jobType) {
  return typeof jobType === "string" && Object.hasOwn(JOB_TYPES, jobType);
}

export function jobTypeForPipeline(pipeline) {
  if (typeof pipeline !== "string") return null;
  if (Object.hasOwn(LEGACY_PIPELINE_TO_JOB_TYPE, pipeline)) {
    return LEGACY_PIPELINE_TO_JOB_TYPE[pipeline];
  }
  if (isKnownJobType(pipeline)) return pipeline;
  return null;
}

export function pipelineForJobType(jobType) {
  return isKnownJobType(jobType) ? JOB_TYPES[jobType].pipeline : null;
}

export function bucketForJobType(jobType) {
  return isKnownJobType(jobType) ? JOB_TYPES[jobType].bucket : null;
}

export function defaultModeForJobType(jobType) {
  return isKnownJobType(jobType) ? JOB_TYPES[jobType].defaultMode : "off";
}

export function jobTypeForStage3WorkType(workType) {
  return typeof workType === "string" && Object.hasOwn(STAGE3_WORK_TO_JOB_TYPE, workType)
    ? STAGE3_WORK_TO_JOB_TYPE[workType]
    : null;
}

export function isJobMode(value) {
  return typeof value === "string" && JOB_MODES.includes(value);
}

export function isJobStatus(value) {
  return typeof value === "string" && JOB_STATUSES.includes(value);
}

export function isTerminalJobStatus(value) {
  return typeof value === "string" && TERMINAL_JOB_STATUSES.includes(value);
}

export function canTransitionJob(from, to) {
  return Boolean(ALLOWED_JOB_TRANSITIONS[from]?.includes(to));
}

/**
 * 根据新旧配置计算某 Job 类型的有效模式。旧业务开关是子门：
 * 即使新配置为 active，旧开关关闭时仍视为 off；未列类型落入 defaultMode。
 */
export function resolveJobMode(jobType, config, { legacyAllowed = true } = {}) {
  if (!isKnownJobType(jobType)) return "off";
  if (legacyAllowed !== true) return "off";
  const background = config?.backgroundLearning;
  if (background === undefined || background === null) {
    return defaultModeForJobType(jobType);
  }
  if (background.enabled !== true) return "off";
  const specific = background.types?.[jobType]?.mode;
  if (isJobMode(specific)) return specific;
  if (isJobMode(background.defaultMode)) {
    if (background.defaultMode === "off") {
      // 目录默认 active 的类型（memory/profile）在缺省配置中显式列出；
      // 这里仍按目录默认返回 active，保持旧有效行为。
      return defaultModeForJobType(jobType);
    }
    return background.defaultMode;
  }
  return defaultModeForJobType(jobType);
}

export function jobTypeAllowsGeneration(mode) {
  return mode === "active" || mode === "shadow";
}

function findSecretKey(value, path = "job", depth = 0) {
  if (depth > 12 || value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const hit = findSecretKey(value[index], `${path}[${index}]`, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key)) return `${path}.${key}`;
    const hit = findSecretKey(item, `${path}.${key}`, depth + 1);
    if (hit) return hit;
  }
  return null;
}

/** 拒绝信封/候选中的明显凭据字段，防止密钥进入学习文档或日志。 */
export function assertNoSecretMaterial(value, path = "job") {
  const hit = findSecretKey(value, path);
  if (hit) {
    const error = new Error(`学习材料不得包含凭据字段：${hit}`);
    error.code = "INVALID_INPUT";
    throw error;
  }
  return value;
}

function requireNonEmptyString(value, name, max = 2048) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} 必须是非空字符串`);
  }
  if (value.length > max) throw new TypeError(`${name} 过长`);
  return value;
}

function normalizeEpochs(epochs) {
  if (epochs === undefined || epochs === null) return {};
  if (!isPlainObject(epochs)) throw new TypeError("epochs 必须是对象");
  const result = {};
  for (const [key, value] of Object.entries(epochs)) {
    if (typeof key !== "string" || !key.trim()) {
      throw new TypeError("epochs 键必须是非空字符串");
    }
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("epochs 值必须是非负安全整数");
    }
    result[key] = value;
  }
  return result;
}

function normalizeSourceSnapshot(snapshot) {
  if (snapshot === undefined || snapshot === null) return null;
  if (!isPlainObject(snapshot)) throw new TypeError("sourceSnapshot 必须是对象");
  const keys = Array.isArray(snapshot.keys)
    ? snapshot.keys.filter((key) => typeof key === "string" && key)
    : [];
  const sources = Array.isArray(snapshot.sources)
    ? snapshot.sources
        .filter((source) => isPlainObject(source) && typeof source.key === "string")
        .map((source) => ({
          key: source.key,
          version: Number.isSafeInteger(source.version) ? source.version : 0,
        }))
    : [];
  return {
    ...(keys.length ? { keys: [...new Set(keys)] } : {}),
    ...(sources.length ? { sources } : {}),
    ...(Array.isArray(snapshot.eventIds)
      ? {
          eventIds: snapshot.eventIds.filter(
            (id) => typeof id === "string" && id,
          ),
        }
      : {}),
  };
}

export function normalizeJobEnvelope(input, { now = Date.now() } = {}) {
  if (!isPlainObject(input)) throw new TypeError("Job 信封必须是对象");
  const jobType = input.jobType;
  if (!isKnownJobType(jobType)) {
    throw new TypeError(`未知 Job 类型：${String(jobType)}`);
  }
  const catalog = JOB_TYPES[jobType];
  const pipeline =
    input.pipeline === undefined ? catalog.pipeline : input.pipeline;
  requireNonEmptyString(pipeline, "pipeline", 128);
  if (input.pipeline !== undefined && input.pipeline !== catalog.pipeline) {
    throw new TypeError(
      `Job 类型 ${jobType} 的 pipeline 必须是 ${catalog.pipeline}`,
    );
  }
  const scopeKey = requireNonEmptyString(input.scopeKey, "scopeKey", 2048);
  const mode =
    input.mode === undefined ? catalog.defaultMode : input.mode;
  if (!isJobMode(mode)) throw new TypeError(`未知 Job 模式：${String(mode)}`);
  const bucket = input.bucket ?? catalog.bucket;
  if (!JOB_BUCKETS.includes(bucket)) {
    throw new TypeError(`未知预算 bucket：${String(bucket)}`);
  }
  if (bucket !== catalog.bucket) {
    throw new TypeError(
      `Job 类型 ${jobType} 必须使用 ${catalog.bucket} bucket`,
    );
  }
  const inputHash =
    input.inputHash === undefined || input.inputHash === null
      ? ""
      : String(input.inputHash);
  const epochs = normalizeEpochs(input.epochs);
  const sourceSnapshot = normalizeSourceSnapshot(input.sourceSnapshot);
  const attempt =
    Number.isSafeInteger(input.attempt) && input.attempt >= 1
      ? input.attempt
      : 1;
  const envelope = {
    jobKey: input.jobKey === undefined || input.jobKey === null
      ? null
      : requireNonEmptyString(input.jobKey, "jobKey", 512),
    jobType,
    pipeline,
    scopeKey,
    epochs,
    inputHash,
    sliceId:
      typeof input.sliceId === "string" && input.sliceId ? input.sliceId : null,
    sourceSnapshot,
    bucket,
    mode,
    opId:
      typeof input.opId === "string" && input.opId ? input.opId : null,
    candidateId:
      typeof input.candidateId === "string" && input.candidateId
        ? input.candidateId
        : null,
    jobKeyBase:
      typeof input.jobKeyBase === "string" && input.jobKeyBase
        ? input.jobKeyBase
        : null,
    attempt,
    createdAt:
      Number.isFinite(input.createdAt) ? Math.trunc(input.createdAt) : now,
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
  };
  assertNoSecretMaterial(envelope, "jobEnvelope");
  if (typeof envelope.sourceSnapshot?.keys?.length === "number" && envelope.sourceSnapshot.keys.length > 2048) {
    throw new TypeError("sourceSnapshot.keys 过多");
  }
  return envelope;
}

/** 仅由信封稳定字段计算的基础键（不含 attempt/jobKey）。 */
export function jobKeyBaseFromEnvelope(envelope) {
  const epochs = Object.fromEntries(
    Object.entries(envelope?.epochs ?? {}).sort(([a], [b]) => a.localeCompare(b)),
  );
  return createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        jobType: envelope?.jobType ?? null,
        pipeline: envelope?.pipeline ?? null,
        scopeKey: envelope?.scopeKey ?? null,
        epochs,
        inputHash: envelope?.inputHash ?? "",
        sliceId: envelope?.sliceId ?? null,
        opId: envelope?.opId ?? null,
        candidateId: envelope?.candidateId ?? null,
        sourceSnapshot: envelope?.sourceSnapshot ?? null,
      }),
    )
    .digest("hex");
}

export function validateJobEnvelope(input, options = {}) {
  try {
    return { ok: true, value: normalizeJobEnvelope(input, options) };
  } catch (error) {
    return {
      ok: false,
      code: error?.code === "INVALID_INPUT" ? "INVALID_INPUT" : "INVALID_JOB_ENVELOPE",
      message: String(error?.message ?? error),
    };
  }
}

/**
 * 统一错误分类。只有明确未受理的代码才允许释放预算/生成新 attempt；
 * 不得从 retryable=false 推断“未收费”。
 */
export function classifyJobError(error) {
  const code = String(error?.code ?? error?.error?.code ?? "UNKNOWN");
  const confirmedNotAccepted =
    error?.confirmedNotAccepted === true ||
    error?.definitelyNotAccepted === true ||
    error?.definitelyNotSent === true ||
    error?.value?.confirmedNotAccepted === true;
  const costMayHaveOccurred =
    error?.costMayHaveOccurred === true || error?.value?.costMayHaveOccurred === true;
  const message = String(error?.message ?? code).slice(0, 500);

  if (code === "BUDGET_INSUFFICIENT") {
    return {
      code,
      message,
      status: "deferred",
      retryable: true,
      confirmedNotAccepted: true,
      costMayHaveOccurred: false,
      releaseBudget: true,
    };
  }
  if (code === "BUDGET_SUBMIT_FAILED") {
    if (confirmedNotAccepted) {
      return {
        code,
        message,
        status: "deferred",
        retryable: true,
        confirmedNotAccepted: true,
        costMayHaveOccurred: false,
        releaseBudget: true,
      };
    }
    return {
      code,
      message,
      status: "unknown",
      retryable: false,
      confirmedNotAccepted: false,
      costMayHaveOccurred: true,
      releaseBudget: false,
    };
  }
  if (code === "NOT_SENT" || code === "DEFINITELY_NOT_SENT") {
    return {
      code,
      message,
      status: "deferred",
      retryable: true,
      confirmedNotAccepted: true,
      costMayHaveOccurred: false,
      releaseBudget: true,
    };
  }
  if (code === "NO_API_KEY" || code === "NO_FETCH" || code === "INVALID_INPUT") {
    return {
      code,
      message,
      status: "deferred",
      retryable: true,
      confirmedNotAccepted: true,
      costMayHaveOccurred: false,
      releaseBudget: true,
    };
  }
  if (code === "CANCELLED") {
    return {
      code,
      message,
      status: "cancelled",
      retryable: false,
      confirmedNotAccepted: confirmedNotAccepted,
      costMayHaveOccurred: costMayHaveOccurred,
      releaseBudget: confirmedNotAccepted,
    };
  }
  if (
    code === "INVALID_OUTPUT" ||
    code === "PERMISSION_DENIED" ||
    code === "ACCESS_DENIED" ||
    code === "STALE_EPOCH" ||
    code === "STALE_SOURCE" ||
    code === "CONFLICT" ||
    code === "STALE_VERSION" ||
    code === "INVALID_CANDIDATE"
  ) {
    return {
      code,
      message,
      status: "skipped",
      retryable: false,
      confirmedNotAccepted,
      costMayHaveOccurred,
      releaseBudget: false,
    };
  }
  // TIMEOUT / PROVIDER_UNKNOWN / NETWORK / 5xx / 任意未知异常：
  // 结果不确定，绝不自动重试或退款。
  return {
    code:
      code === "UNKNOWN" || !code ? "PROVIDER_UNKNOWN" : code,
    message,
    status: "unknown",
    retryable: false,
    confirmedNotAccepted: false,
    costMayHaveOccurred: true,
    releaseBudget: false,
  };
}

/** 指数退避 + 有界抖动；random 可注入以做确定性测试。 */
export function computeBackoffMs(
  attempt,
  {
    backoffBaseMs = 60000,
    backoffMaxMs = 3600000,
    jitterRatio = 0.2,
  } = {},
  random = Math.random,
) {
  const safeAttempt = Number.isSafeInteger(attempt) && attempt >= 1 ? attempt : 1;
  const base =
    Number.isFinite(backoffBaseMs) && backoffBaseMs >= 0 ? backoffBaseMs : 60000;
  const max =
    Number.isFinite(backoffMaxMs) && backoffMaxMs >= base ? backoffMaxMs : 3600000;
  const raw = base * 2 ** Math.min(safeAttempt - 1, 30);
  const capped = Math.min(max, raw);
  const ratio = Number.isFinite(jitterRatio)
    ? Math.min(1, Math.max(0, jitterRatio))
    : 0.2;
  const draw = typeof random === "function" ? random() : 0.5;
  const bounded = Number.isFinite(draw) ? Math.min(1, Math.max(0, draw)) : 0.5;
  const jitter = capped * ratio * (bounded * 2 - 1);
  return Math.max(0, Math.trunc(capped + jitter));
}
