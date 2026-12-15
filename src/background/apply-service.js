/**
 * 统一 Apply 服务：off / shadow / active。
 *
 * 不直接写任何权威业务表；只通过注入的权威适配器 preview/apply。
 * - off：不生成、不写入；
 * - shadow：只保存候选与预览差异到 learning_documents（apply_shadow），
 *   不调用权威写接口、不推进水位/版本；
 * - active：校验 epoch / expectedVersion / 来源 / 权限后调用适配器，
 *   成功才保存 apply_receipt，以 opId 幂等。
 */
import { createHash } from "node:crypto";

import { classifyJobError, isPlainObject } from "./job-envelope.js";
import { normalizeCandidate } from "./candidates.js";

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function payloadHash(candidate) {
  return createHash("sha256")
    .update(stableStringify({
      opId: candidate.opId,
      candidateId: candidate.candidateId,
      authority: candidate.authority,
      action: candidate.action,
      scopeKey: candidate.scopeKey,
      payload: candidate.payload,
      evidenceRefs: candidate.evidenceRefs,
      sourceSnapshot: candidate.sourceSnapshot,
      epoch: candidate.epoch,
      expectedVersion: candidate.expectedVersion,
    }))
    .digest("hex");
}

async function evaluateGuard(guard, candidate) {
  // 缺少必需守卫时主动 fail closed，不能把“没提供检查”当成通过。
  if (typeof guard !== "function") return false;
  const result = await guard(candidate);
  if (result === false) return false;
  if (result === undefined || result === null) return false;
  if (isPlainObject(result)) {
    if (result.ok === false || result.current === false) return false;
    if (result.value?.current === false || result.value?.ok === false) return false;
  }
  return true;
}

export class ApplyService {
  constructor({ repository, now = () => Date.now(), logger = console } = {}) {
    if (
      !repository ||
      typeof repository.getDocument !== "function" ||
      typeof repository.putDocument !== "function"
    ) {
      throw new TypeError("ApplyService 需要 LearningRepository");
    }
    this.repository = repository;
    this.now = now;
    this.logger = logger;
  }

  async _putShadow(candidate, diff, hash) {
    const key = candidate.opId;
    const existing = this.repository.getDocument("apply_shadow", key);
    const payload = {
      opId: candidate.opId,
      candidateId: candidate.candidateId,
      jobKey: candidate.jobKey,
      jobType: candidate.jobType,
      scopeKey: candidate.scopeKey,
      authority: candidate.authority,
      action: candidate.action,
      payloadHash: hash,
      diff: diff ?? null,
      applied: false,
      mode: "shadow",
      createdAt: existing?.payload?.createdAt ?? this.now(),
      updatedAt: this.now(),
    };
    await this.repository.putDocument("apply_shadow", key, payload);
    return payload;
  }

  /**
   * @param {object} candidateInput 已校验或待校验的 Candidate 信封
   * @param {object} options {mode, adapter, checks:{epoch,source,permission}, watchdogMs?}
   */
  async applyCandidate(candidateInput, options = {}) {
    const candidate = normalizeCandidate(candidateInput, { now: this.now() });
    const mode = options.mode ?? candidate.mode ?? "off";
    const adapter = options.adapter ?? options.adapterFor?.(candidate.authority) ?? null;
    const hash = payloadHash(candidate);

    if (mode === "off") {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: "mode_off",
        candidate,
      };
    }
    if (mode !== "shadow" && mode !== "active") {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: "mode_invalid",
        candidate,
      };
    }
    if (!adapter) {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: "adapter_missing",
        candidate,
      };
    }

    // 保存候选本身，便于治理视图审计（只含引用/派生材料）。
    await this.repository.putDocument("candidate", candidate.candidateId, {
      ...candidate,
      payloadHash: hash,
    });

    if (mode === "shadow") {
      let preview = null;
      try {
        if (typeof adapter.preview !== "function") {
          throw Object.assign(new Error("权威适配器缺少 preview"), {
            code: "INVALID_INPUT",
          });
        }
        preview = await adapter.preview(candidate, { mode: "shadow" });
        if (preview && preview.ok === false) {
          return {
            outcome: "skipped",
            applied: false,
            duplicate: false,
            reason: preview.reason ?? "preview_rejected",
            candidate,
          };
        }
      } catch (error) {
        return this._errorResult(error, candidate);
      }
      const shadow = await this._putShadow(
        candidate,
        preview?.diff ?? preview?.value?.diff ?? null,
        hash,
      );
      return {
        outcome: "shadow",
        applied: false,
        duplicate: false,
        shadowKey: candidate.opId,
        shadow,
        candidate,
      };
    }

    // active：先查 opId 幂等回执。
    const existing = this.repository.getDocument("apply_receipt", candidate.opId);
    if (existing?.payload) {
      if (existing.payload.payloadHash !== hash) {
        return {
          outcome: "skipped",
          applied: false,
          duplicate: false,
          reason: "opid_conflict",
          candidate,
        };
      }
      return {
        outcome: "duplicate",
        applied: false,
        duplicate: true,
        receipt: existing.payload,
        candidate,
      };
    }

    // 复核 epoch / 来源 / 权限。
    const checks = options.checks ?? {};
    for (const [name, reason] of [
      ["epoch", "stale_epoch"],
      ["source", "stale_source"],
      ["permission", "permission_denied"],
    ]) {
      if (typeof checks[name] !== "function") {
        return {
          outcome: "skipped",
          applied: false,
          duplicate: false,
          reason: `${name}_guard_missing`,
          guard: name,
          candidate,
        };
      }
      let ok;
      try {
        ok = await evaluateGuard(checks[name], candidate);
      } catch {
        ok = false;
      }
      if (!ok) {
        return {
          outcome: "skipped",
          applied: false,
          duplicate: false,
          reason,
          guard: name,
          candidate,
        };
      }
    }

    let preview;
    try {
      if (typeof adapter.preview !== "function") {
        throw Object.assign(new Error("权威适配器缺少 preview"), {
          code: "INVALID_INPUT",
        });
      }
      preview = await adapter.preview(candidate, { mode: "active" });
    } catch (error) {
      return this._errorResult(error, candidate);
    }
    if (preview?.ok === false) {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: preview.reason ?? "preview_rejected",
        candidate,
      };
    }
    const currentVersion =
      preview?.currentVersion ??
      preview?.value?.currentVersion ??
      (typeof adapter.currentVersion === "function"
        ? await adapter.currentVersion(candidate).catch(() => undefined)
        : undefined);
    if (
      candidate.expectedVersion !== null &&
      currentVersion !== undefined &&
      currentVersion !== null &&
      currentVersion !== candidate.expectedVersion
    ) {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: "conflict",
        candidate,
      };
    }

    let applied;
    try {
      if (typeof adapter.apply !== "function") {
        throw Object.assign(new Error("权威适配器缺少 apply"), {
          code: "INVALID_INPUT",
        });
      }
      applied = await adapter.apply(candidate, {
        opId: candidate.opId,
        payloadHash: hash,
        expectedVersion: candidate.expectedVersion,
        currentVersion,
        mode: "active",
      });
    } catch (error) {
      return this._errorResult(error, candidate);
    }
    if (applied?.ok === false) {
      const error = new Error(String(applied.message ?? "apply rejected"));
      error.code = applied.code ?? "CONFLICT";
      return this._errorResult(error, candidate, applied.reason);
    }
    const result = applied?.value ?? applied ?? {};
    const outcome = result.outcome ?? applied?.outcome ?? "applied";
    if (outcome === "skipped") {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: result.reason ?? "apply_skipped",
        candidate,
      };
    }
    if (outcome === "deferred" || outcome === "retryable") {
      return {
        outcome: "deferred",
        applied: false,
        duplicate: false,
        retryable: true,
        reason: result.reason ?? "retryable",
        candidate,
      };
    }
    const receipt = {
      opId: candidate.opId,
      candidateId: candidate.candidateId,
      jobKey: candidate.jobKey,
      authority: candidate.authority,
      payloadHash: hash,
      version: result.version ?? result.rev ?? null,
      receiptId: result.receiptId ?? result.id ?? null,
      outcome,
      appliedAt: this.now(),
    };
    if (outcome !== "duplicate") {
      await this.repository.putDocument("apply_receipt", candidate.opId, receipt);
    } else if (result.receipt) {
      return {
        outcome: "duplicate",
        applied: false,
        duplicate: true,
        receipt: result.receipt,
        candidate,
      };
    }
    return {
      outcome: outcome === "duplicate" ? "duplicate" : "applied",
      applied: outcome !== "duplicate",
      duplicate: outcome === "duplicate",
      receipt,
      candidate,
    };
  }

  _errorResult(error, candidate, overrideReason = null) {
    const classified = classifyJobError(error);
    if (classified.status === "deferred") {
      return {
        outcome: "deferred",
        applied: false,
        duplicate: false,
        retryable: true,
        confirmedNotAccepted: classified.confirmedNotAccepted === true,
        reason: overrideReason ?? classified.code,
        errorCode: classified.code,
        candidate,
      };
    }
    if (classified.status === "skipped" || classified.status === "cancelled") {
      return {
        outcome: "skipped",
        applied: false,
        duplicate: false,
        reason: overrideReason ?? classified.code,
        errorCode: classified.code,
        candidate,
      };
    }
    return {
      outcome: "skipped",
      applied: false,
      duplicate: false,
      uncertain: true,
      retryable: false,
      costMayHaveOccurred: true,
      reason: overrideReason ?? classified.code,
      errorCode: classified.code,
      candidate,
    };
  }
}

export function createApplyService(options) {
  return new ApplyService(options);
}
