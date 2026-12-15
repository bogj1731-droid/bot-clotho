/**
 * 09-Autonomy 统一候选执行器。
 *
 * 仅在候选信封有效且门放行后调用 Stage3Hub.runWork。执行器自身不发送、
 * 不落库、不调用模型；真实发送仍由各业务作用域经 Gateway/Edge 完成，
 * 真实预算/动作槽/幂等/作息由 Stage3Hub 与既有 actions 权威复核。
 */
import { CANDIDATE_CAPABILITIES, validateCandidate } from "./catalog.js";

function denied(candidate, admission, code, reason) {
  return {
    admitted: false,
    allowed: false,
    executed: false,
    ok: false,
    code,
    reason,
    candidateId: candidate?.candidateId ?? null,
    capability: candidate?.capability ?? null,
    admission: admission ?? null,
  };
}

export class CandidateExecutor {
  constructor({ stage3 = null, executor = null, now = Date.now } = {}) {
    if (!stage3 && typeof executor !== "function") {
      throw new TypeError("CandidateExecutor 需要 Stage3Hub 或 executor 函数");
    }
    if (stage3 && typeof stage3.runWork !== "function") {
      throw new TypeError("CandidateExecutor 的 stage3 需要 runWork");
    }
    this.stage3 = stage3;
    this.executor = typeof executor === "function" ? executor : null;
    this.now = typeof now === "function" ? now : () => Number(now);
  }

  async execute(candidateInput, admission, context = {}) {
    const nowMs = Number.isFinite(context?.now) ? context.now : Number(this.now());
    const validation = validateCandidate(candidateInput, { now: nowMs });
    if (!validation.ok) {
      return denied(
        candidateInput,
        admission,
        validation.code,
        validation.message,
      );
    }
    const candidate = validation.candidate;
    if (!admission || admission.allowed !== true) {
      return denied(
        candidate,
        admission,
        admission?.code ?? "GATE_DENIED",
        admission?.reason ?? "候选未通过统一门",
      );
    }
    if (
      admission.candidateId !== candidate.candidateId ||
      admission.capability !== candidate.capability
    ) {
      return denied(
        candidate,
        admission,
        "ADMISSION_MISMATCH",
        "放行记录与候选不一致",
      );
    }
    if (candidate.expiresAt && nowMs >= Date.parse(candidate.expiresAt)) {
      return denied(candidate, admission, "CANDIDATE_EXPIRED", "候选已过期，不执行");
    }
    if (candidate.dueAt && nowMs < Date.parse(candidate.dueAt)) {
      return denied(candidate, admission, "CANDIDATE_NOT_DUE", "候选尚未到期");
    }
    const capability = CANDIDATE_CAPABILITIES[candidate.capability];
    const work = context?.work;
    if (typeof work !== "function") {
      return denied(
        candidate,
        admission,
        "EXECUTOR_WORK_MISSING",
        "缺少门后业务回调",
      );
    }
    const workOptions =
      context?.workOptions && typeof context.workOptions === "object"
        ? { ...context.workOptions }
        : {};
    if (!workOptions.type) {
      workOptions.type = capability?.workType ?? context.workType ?? null;
    }
    if (!workOptions.type) {
      return denied(candidate, admission, "WORK_TYPE_MISSING", "候选能力没有可执行工作类型");
    }
    if (!workOptions.route) workOptions.route = candidate.route;
    if (!workOptions.dedupeKey) {
      workOptions.dedupeKey = `candidate:${candidate.candidateId}`;
    }
    if (!workOptions.sourceKeys && candidate.sourceKeys?.length) {
      workOptions.sourceKeys = [...candidate.sourceKeys];
    }
    if (!workOptions.expiresAt && candidate.expiresAt) {
      workOptions.expiresAt = candidate.expiresAt;
    }
    if (!workOptions.notBefore && candidate.dueAt) {
      workOptions.notBefore = Date.parse(candidate.dueAt);
    }

    try {
      let value;
      if (this.executor) {
        value = await this.executor({
          candidate,
          admission,
          workOptions,
          work,
          stage3: this.stage3,
        });
      } else {
        value = await this.stage3.runWork(workOptions, (scope) =>
          work(scope, admission),
        );
      }
      return {
        admitted: true,
        allowed: true,
        executed: true,
        ok: true,
        value,
        candidateId: candidate.candidateId,
        capability: candidate.capability,
        admission,
      };
    } catch (error) {
      const code =
        typeof error?.code === "string" && error.code ? error.code : "EXECUTION_FAILED";
      return {
        admitted: true,
        allowed: true,
        executed: true,
        ok: false,
        code,
        reason:
          typeof error?.message === "string" && error.message
            ? error.message.slice(0, 300)
            : "候选执行失败",
        retryable: error?.retryable === true,
        candidateId: candidate.candidateId,
        capability: candidate.capability,
        admission,
        error,
      };
    }
  }
}

export function createCandidateExecutor(options = {}) {
  return new CandidateExecutor(options);
}
