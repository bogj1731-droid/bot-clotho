/**
 * 统一 Candidate 信封与校验（纯模块）。
 *
 * 候选是派生材料，不是权威事实；载荷只允许引用与派生材料，不能携带
 * 凭据、原始媒体二进制或未经确认的弱输入。Apply 之前必须重新复核
 * epoch / expectedVersion / sourceSnapshot 与当前权限。
 */
import { createHash } from "node:crypto";

import {
  JOB_AUTHORITIES,
  JOB_MODES,
  assertNoSecretMaterial,
  isKnownJobType,
  isPlainObject,
  isJobMode,
} from "./job-envelope.js";

export const CANDIDATE_ACTIONS = Object.freeze([
  "add",
  "revise",
  "withdraw",
  "forget",
  "merge",
  "reinforce",
  "invalidate",
]);

export const CANDIDATE_AUTHORITIES = JOB_AUTHORITIES;

export const CANDIDATE_VISIBILITY = Object.freeze([
  "private",
  "group",
  "public",
  "none",
]);

export const APPLY_OUTCOMES = Object.freeze([
  "applied",
  "duplicate",
  "shadow",
  "skipped",
  "deferred",
]);

function requireString(value, name, max = 2048) {
  if (typeof value !== "string" || !value.trim()) {
    throw new TypeError(`${name} 必须是非空字符串`);
  }
  if (value.length > max) throw new TypeError(`${name} 过长`);
  return value;
}

function normalizeEvidenceRefs(refs) {
  if (refs === undefined || refs === null) return [];
  if (!Array.isArray(refs)) throw new TypeError("evidenceRefs 必须是数组");
  return refs.map((ref, index) => {
    if (typeof ref === "string") {
      if (!ref.trim()) throw new TypeError(`evidenceRefs[${index}] 不能为空`);
      return { key: ref };
    }
    if (!isPlainObject(ref)) {
      throw new TypeError(`evidenceRefs[${index}] 必须是字符串或对象`);
    }
    const key =
      typeof ref.key === "string" && ref.key
        ? ref.key
        : typeof ref.eventId === "string" && ref.eventId
          ? `event:${ref.eventId}`
          : null;
    if (!key) throw new TypeError(`evidenceRefs[${index}] 缺少来源键`);
    return {
      key,
      ...(Number.isSafeInteger(ref.version) ? { version: ref.version } : {}),
      ...(typeof ref.eventId === "string" && ref.eventId
        ? { eventId: ref.eventId }
        : {}),
    };
  });
}

function normalizeAudience(value) {
  if (value === undefined || value === null) return { kind: "none" };
  if (typeof value === "string") {
    if (!CANDIDATE_VISIBILITY.includes(value)) {
      throw new TypeError(`未知可见性：${String(value)}`);
    }
    return { kind: value };
  }
  if (!isPlainObject(value)) throw new TypeError("visibility 必须是字符串或对象");
  const kind = value.kind ?? "none";
  if (!CANDIDATE_VISIBILITY.includes(kind)) {
    throw new TypeError(`未知可见性：${String(kind)}`);
  }
  return { ...value, kind };
}

function stableCandidateId(envelope) {
  const hash = createHash("sha256");
  hash.update(
    JSON.stringify({
      jobKey: envelope.jobKey,
      jobType: envelope.jobType,
      scopeKey: envelope.scopeKey,
      authority: envelope.authority,
      action: envelope.action,
      opId: envelope.opId ?? null,
      expectedVersion: envelope.expectedVersion ?? null,
      evidenceRefs: envelope.evidenceRefs,
    }),
  );
  return `cand_${hash.digest("hex").slice(0, 32)}`;
}

export function normalizeCandidate(input, { now = Date.now() } = {}) {
  if (!isPlainObject(input)) throw new TypeError("Candidate 必须是对象");
  assertNoSecretMaterial(input, "candidate");
  if (!isKnownJobType(input.jobType)) {
    throw new TypeError(`未知 Job 类型：${String(input.jobType)}`);
  }
  const jobKey = requireString(input.jobKey, "jobKey", 512);
  const scopeKey = requireString(input.scopeKey, "scopeKey");
  const authority = requireString(input.authority, "authority", 64);
  if (!CANDIDATE_AUTHORITIES.includes(authority)) {
    throw new TypeError(`未知权威：${String(authority)}`);
  }
  const action = requireString(input.action, "action", 64);
  if (!CANDIDATE_ACTIONS.includes(action)) {
    throw new TypeError(`未知候选动作：${String(action)}`);
  }
  if (!isPlainObject(input.payload)) {
    throw new TypeError("payload 必须是对象");
  }
  const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
  const sourceSnapshot =
    input.sourceSnapshot === undefined || input.sourceSnapshot === null
      ? { keys: [] }
      : input.sourceSnapshot;
  if (!isPlainObject(sourceSnapshot)) {
    throw new TypeError("sourceSnapshot 必须是对象");
  }
  const confidence =
    input.confidence === undefined || input.confidence === null
      ? null
      : Number(input.confidence);
  if (
    confidence !== null &&
    (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)
  ) {
    throw new TypeError("confidence 必须在 0..1 之间");
  }
  const epoch =
    input.epoch === undefined || input.epoch === null ? 0 : input.epoch;
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new TypeError("epoch 必须是非负安全整数");
  }
  const expectedVersion =
    input.expectedVersion === undefined || input.expectedVersion === null
      ? null
      : input.expectedVersion;
  if (
    expectedVersion !== null &&
    (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0)
  ) {
    throw new TypeError("expectedVersion 必须是非负安全整数或 null");
  }
  const mode = input.mode === undefined ? "active" : input.mode;
  if (!isJobMode(mode)) throw new TypeError(`未知候选模式：${String(mode)}`);
  const envelope = {
    candidateId:
      typeof input.candidateId === "string" && input.candidateId
        ? requireString(input.candidateId, "candidateId", 512)
        : null,
    jobKey,
    jobType: input.jobType,
    scopeKey,
    authority,
    action,
    payload: structuredClone(input.payload),
    evidenceRefs,
    sourceSnapshot: structuredClone(sourceSnapshot),
    confidence,
    visibility: normalizeAudience(input.visibility ?? input.audience),
    epoch,
    expectedVersion,
    opId:
      typeof input.opId === "string" && input.opId ? input.opId : jobKey,
    mode,
    createdAt:
      Number.isFinite(input.createdAt) ? Math.trunc(input.createdAt) : now,
  };
  if (!envelope.candidateId) envelope.candidateId = stableCandidateId(envelope);
  assertNoSecretMaterial(envelope, "candidate");
  return envelope;
}

export function validateCandidate(input, options = {}) {
  try {
    return { ok: true, value: normalizeCandidate(input, options) };
  } catch (error) {
    return {
      ok: false,
      code: error?.code === "INVALID_INPUT" ? "INVALID_INPUT" : "INVALID_CANDIDATE",
      message: String(error?.message ?? error),
    };
  }
}

export function validateApplyResult(result) {
  if (!isPlainObject(result)) return { ok: false, code: "INVALID_APPLY_RESULT" };
  const outcome = result.outcome ?? result.status;
  if (!APPLY_OUTCOMES.includes(outcome)) {
    return { ok: false, code: "INVALID_APPLY_RESULT" };
  }
  return { ok: true, value: { ...result, outcome } };
}

export { isJobMode };
