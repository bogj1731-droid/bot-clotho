/**
 * 09-Autonomy 统一候选门。
 *
 * 固定顺序：来源/名单/关系 → 作息/静默/窗口 → 预算/父槽/容量
 * → 幂等/冷却/去重 → 人格绑定版本 → 能力可用性 → 模板完整。
 * 所有检查在任何生成、计费、claim 或发送之前完成；缺失检查一律 fail-closed。
 */
import {
  CANDIDATE_CAPABILITIES,
  CANDIDATE_GATE_STAGES,
  personaDescriptor,
  validateCandidate,
} from "./catalog.js";

function safeText(value, max = 200) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (!clean) return null;
  return clean.slice(0, max);
}

function normalizeResult(result, fallbackCode = "gate_check_denied") {
  if (result === true) return { ok: true };
  if (result === false || result === null || result === undefined) {
    return { ok: false, code: fallbackCode, reason: null };
  }
  if (typeof result !== "object") {
    return { ok: false, code: "gate_check_invalid", reason: "门检查返回值不合法" };
  }
  const denied =
    result.ok === false ||
    result.allowed === false ||
    result.available === false ||
    result.duplicate === true ||
    result.active === false;
  const allowed =
    result.ok === true ||
    result.allowed === true ||
    result.available === true ||
    (result.ok === undefined && result.allowed === undefined && result.available === undefined && !denied);
  if (denied) {
    return {
      ok: false,
      code: safeText(result.code, 80) ?? fallbackCode,
      reason: safeText(result.reason ?? result.message, 200),
      version: result.version,
      versions: result.versions,
    };
  }
  if (!allowed) {
    return { ok: false, code: "gate_check_invalid", reason: "门检查返回值不合法" };
  }
  return {
    ok: true,
    code: null,
    reason: safeText(result.reason, 200),
    version: result.version,
    versions: result.versions,
  };
}

function mergeVersions(target, result) {
  if (result?.versions && typeof result.versions === "object" && !Array.isArray(result.versions)) {
    for (const [key, value] of Object.entries(result.versions)) {
      if (value !== undefined) target[key] = value;
    }
  }
  if (result?.version !== undefined && result.version !== null) {
    target.last = result.version;
  }
}

function unwrapPersona(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object") return null;
  if (value.ok === true && "value" in value) return unwrapPersona(value.value);
  if (value.snapshot && typeof value.snapshot === "object") {
    const desc = personaDescriptor(value.snapshot);
    return {
      ...desc,
      personaId: value.personaId ?? desc.personaId,
      bindingRev: value.bindingRev ?? desc.bindingRev,
      packageRev: value.packageRev ?? desc.packageRev,
      bindingActive:
        typeof value.bindingActive === "boolean" ? value.bindingActive : desc.bindingActive,
      personaSource: value.personaSource ?? desc.personaSource,
    };
  }
  return personaDescriptor(value);
}

function personaMismatch(pinned, current) {
  if (!current) return "persona_unavailable";
  if (current.bindingActive === false) return "persona_binding_inactive";
  if (
    pinned.personaId !== null &&
    current.personaId !== null &&
    pinned.personaId !== current.personaId
  ) {
    return "persona_id_mismatch";
  }
  if (
    pinned.bindingRev !== null &&
    current.bindingRev !== null &&
    pinned.bindingRev !== current.bindingRev
  ) {
    return "persona_binding_rev_mismatch";
  }
  if (
    pinned.packageRev !== null &&
    current.packageRev !== null &&
    pinned.packageRev !== current.packageRev
  ) {
    return "persona_package_rev_mismatch";
  }
  if (
    pinned.bindingActive !== null &&
    current.bindingActive !== null &&
    pinned.bindingActive !== current.bindingActive
  ) {
    return "persona_binding_state_mismatch";
  }
  if (
    pinned.personaSource !== null &&
    current.personaSource !== null &&
    pinned.personaSource !== current.personaSource
  ) {
    return "persona_source_mismatch";
  }
  return null;
}

export class CandidateGate {
  constructor({ now = Date.now } = {}) {
    this.now = typeof now === "function" ? now : () => Number(now);
  }

  async admit(candidateInput, context = {}) {
    const nowMs = Number.isFinite(context.now) ? context.now : Number(this.now());
    const validation = validateCandidate(candidateInput, { now: nowMs });
    if (!validation.ok) {
      return Object.freeze({
        allowed: false,
        reason: validation.message,
        code: validation.code,
        checks: Object.freeze([
          Object.freeze({
            name: "envelope",
            status: "deny",
            code: validation.code,
            reason: validation.message,
          }),
        ]),
        gateVersions: Object.freeze({}),
        candidateId: null,
        capability: null,
        at: new Date(nowMs).toISOString(),
      });
    }
    const candidate = validation.candidate;
    const capability = CANDIDATE_CAPABILITIES[candidate.capability];
    const config =
      context.config && typeof context.config === "object" ? context.config : {};
    const checks = [];
    const gateVersions = {};

    const deny = (name, code, reason) => {
      checks.push(
        Object.freeze({
          name,
          status: "deny",
          code: safeText(code, 80) ?? "gate_denied",
          reason: safeText(reason, 200),
        }),
      );
      return Object.freeze({
        allowed: false,
        reason: safeText(reason, 200) ?? safeText(code, 200) ?? "gate_denied",
        code: safeText(code, 80) ?? "gate_denied",
        checks: Object.freeze(checks.slice()),
        gateVersions: Object.freeze({ ...gateVersions }),
        candidateId: candidate.candidateId,
        capability: candidate.capability,
        at: new Date(nowMs).toISOString(),
      });
    };
    const pass = (name, reason = null) => {
      checks.push(
        Object.freeze({
          name,
          status: "pass",
          code: null,
          reason: safeText(reason, 200),
        }),
      );
    };
    const skip = (name, reason = "not_required") => {
      checks.push(
        Object.freeze({
          name,
          status: "skip",
          code: null,
          reason: safeText(reason, 200),
        }),
      );
    };
    const callCheck = async (name, fn, fallbackCode) => {
      try {
        const result = normalizeResult(await fn(), fallbackCode);
        mergeVersions(gateVersions, result);
        return result;
      } catch (error) {
        return {
          ok: false,
          code: "gate_check_error",
          reason: `${name}: ${safeText(error?.code ?? error?.message, 160) ?? "error"}`,
        };
      }
    };

    // 1. 来源/名单/关系（含该能力的显式开关与账号/路由归属）
    if (typeof context.switchEnabled !== "function") {
      return deny("source", "gate_check_unavailable", "缺少能力开关检查");
    }
    const switchResult = await callCheck("switch", context.switchEnabled, "capability_disabled");
    if (!switchResult.ok) {
      return deny(
        "source",
        switchResult.code === "gate_check_error"
          ? switchResult.code
          : switchResult.code ?? "capability_disabled",
        switchResult.reason ?? "能力未开启",
      );
    }
    if (typeof context.routeCheck !== "function") {
      return deny("source", "gate_check_unavailable", "缺少路由/账号归属检查");
    }
    const routeResult = await callCheck("route", context.routeCheck, "route_denied");
    if (!routeResult.ok) {
      return deny("source", routeResult.code ?? "route_denied", routeResult.reason ?? "路由不可用");
    }
    if (typeof context.sourceCheck !== "function") {
      return deny("source", "gate_check_unavailable", "缺少来源检查");
    }
    const sourceResult = await callCheck("source", context.sourceCheck, "source_denied");
    if (!sourceResult.ok) {
      return deny("source", sourceResult.code ?? "source_denied", sourceResult.reason ?? "来源不可用");
    }
    if (sourceResult.version !== undefined && sourceResult.version !== null) {
      gateVersions.source = sourceResult.version;
    }
    if (typeof context.permissionCheck !== "function") {
      return deny("source", "gate_check_unavailable", "缺少名单/权限检查");
    }
    const permissionResult = await callCheck(
      "permission",
      context.permissionCheck,
      "permission_denied",
    );
    if (!permissionResult.ok) {
      return deny(
        "source",
        permissionResult.code ?? "permission_denied",
        permissionResult.reason ?? "名单/权限拒绝",
      );
    }
    if (permissionResult.version !== undefined && permissionResult.version !== null) {
      gateVersions.permission = permissionResult.version;
    }
    if (capability.requiresRelationship || typeof context.relationshipCheck === "function") {
      if (typeof context.relationshipCheck !== "function") {
        return deny("source", "gate_check_unavailable", "缺少关系/资格检查");
      }
      const relationshipResult = await callCheck(
        "relationship",
        context.relationshipCheck,
        "relationship_denied",
      );
      if (!relationshipResult.ok) {
        return deny(
          "source",
          relationshipResult.code ?? "relationship_denied",
          relationshipResult.reason ?? "关系/资格拒绝",
        );
      }
    }
    pass("source", "来源/名单/关系通过");

    // 2. 作息/静默/窗口
    if (capability.requiresRhythm || typeof context.rhythmCheck === "function") {
      if (typeof context.rhythmCheck !== "function") {
        return deny("rhythm", "gate_check_unavailable", "缺少作息/时间窗检查");
      }
      const rhythmResult = await callCheck("rhythm", context.rhythmCheck, "rhythm_denied");
      if (!rhythmResult.ok) {
        return deny("rhythm", rhythmResult.code ?? "rhythm_denied", rhythmResult.reason ?? "作息/窗口拒绝");
      }
      pass("rhythm", "作息/时间窗通过");
    } else {
      skip("rhythm", "由能力自身窗口或 Stage3 复核");
    }

    // 3. 预算/父槽/容量（不提前计费/预占）
    if (capability.requiresBudget || typeof context.budgetCheck === "function") {
      if (typeof context.budgetCheck !== "function") {
        return deny("budget", "gate_check_unavailable", "缺少预算/动作槽检查");
      }
      const budgetResult = await callCheck("budget", context.budgetCheck, "budget_denied");
      if (!budgetResult.ok) {
        return deny("budget", budgetResult.code ?? "budget_denied", budgetResult.reason ?? "预算/动作槽拒绝");
      }
      pass("budget", "预算/动作槽可等待 Stage3 预占");
    } else {
      skip("budget", "模板能力由 Stage3/actions 处理");
    }

    // 4. 幂等/去重/过期（仅 proposed 可进入门；unknown/sent/claimed 等不得重放）
    if (candidate.status !== "proposed") {
      return deny(
        "idempotency",
        "CANDIDATE_NOT_PROPOSED",
        `候选状态为 ${candidate.status}，不可重新放行`,
      );
    }
    if (candidate.expiresAt && nowMs >= Date.parse(candidate.expiresAt)) {
      return deny("idempotency", "CANDIDATE_EXPIRED", "候选已过期，不补发");
    }
    if (candidate.dueAt && nowMs < Date.parse(candidate.dueAt)) {
      return deny("idempotency", "CANDIDATE_NOT_DUE", "候选尚未到期");
    }
    if (typeof context.idempotencyCheck !== "function") {
      return deny("idempotency", "gate_check_unavailable", "缺少幂等/去重检查");
    }
    const idempotencyResult = await callCheck(
      "idempotency",
      context.idempotencyCheck,
      "duplicate",
    );
    if (!idempotencyResult.ok) {
      return deny(
        "idempotency",
        idempotencyResult.code ?? "duplicate",
        idempotencyResult.reason ?? "重复或冷却中",
      );
    }
    pass("idempotency", "无重复/冷却放行");

    // 5. 人格绑定版本复核
    if (typeof context.resolvePersona !== "function") {
      return deny("persona", "gate_check_unavailable", "缺少人格版本复核");
    }
    let currentPersona = null;
    try {
      currentPersona = unwrapPersona(await context.resolvePersona(candidate));
    } catch (error) {
      return deny(
        "persona",
        "persona_unavailable",
        safeText(error?.code ?? error?.message, 160) ?? "人格解析失败",
      );
    }
    const mismatch = personaMismatch(candidate.persona, currentPersona);
    gateVersions.persona = Object.freeze({
      candidate: candidate.persona,
      current: currentPersona,
    });
    if (mismatch) {
      return deny("persona", mismatch, `人格版本复核失败：${mismatch}`);
    }
    pass("persona", "人格绑定版本一致");

    // 6. 能力可用性（含模型/provider 可用性）
    if (typeof context.capabilityCheck !== "function") {
      return deny("capability", "gate_check_unavailable", "缺少能力检查");
    }
    if (capability.requiresModel) {
      if (config.demo === true) {
        return deny("capability", "demo_mode", "演示模式不调用模型");
      }
      if (!config.ai?.apiKey) {
        return deny("capability", "ai_key_missing", "缺少模型密钥");
      }
    }
    const capabilityResult = await callCheck(
      "capability",
      context.capabilityCheck,
      "capability_unavailable",
    );
    if (!capabilityResult.ok) {
      return deny(
        "capability",
        capabilityResult.code ?? "capability_unavailable",
        capabilityResult.reason ?? "平台能力不可用",
      );
    }
    if (capabilityResult.version !== undefined && capabilityResult.version !== null) {
      gateVersions.capability = capabilityResult.version;
    }
    pass("capability", "能力可用");

    // 7. 模板完整（模板型能力必须有锁定模板引用；实际文本准备仍在门后）
    if (capability.mode === "template") {
      if (!candidate.templateRef) {
        return deny("template", "template_missing", "模板型候选缺少 templateRef");
      }
      pass("template", "模板引用完整");
    } else {
      skip("template", "非模板能力");
    }

    return Object.freeze({
      allowed: true,
      reason: "admitted",
      code: null,
      checks: Object.freeze(checks.slice()),
      gateVersions: Object.freeze({ ...gateVersions }),
      candidateId: candidate.candidateId,
      capability: candidate.capability,
      order: CANDIDATE_GATE_STAGES,
      at: new Date(nowMs).toISOString(),
    });
  }
}

export function createCandidateGate(options = {}) {
  return new CandidateGate(options);
}
