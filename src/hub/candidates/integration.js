/**
 * 09-Autonomy 场景生产者接入辅助。
 *
 * 候选门只做“放行前只读复核”：不预占预算/动作槽、不生成、不发送。
 * 真实来源/权限/节奏/预算/幂等仍由 Stage3Hub、ReadGate、actions 与
 * 各场景自身生命周期权威在 runWork/发送边界再次复核。
 */

function denied(code, reason) {
  return { ok: false, code, reason };
}

function sameRoute(access, routeId) {
  return Boolean(
    access &&
      typeof access.routeId === "string" &&
      access.routeId &&
      (!routeId || access.routeId === routeId),
  );
}

/**
 * 构造统一 CandidateGate 的上下文回调。缺失必要依赖时回调会 fail-closed，
 * 不会返回“默认放行”。
 */
export function createGateContext({
  candidate,
  context = {},
  getConfig,
  readGate,
  governance,
  stage3,
  getPersona,
  accessRequest = null,
  access: providedAccess = null,
  switchEnabled,
  idempotencyCheck,
  capabilityCheck = null,
  rhythmCheck = null,
  budgetCheck = null,
  sourceCheck = null,
  routeCheck = null,
  permissionCheck = null,
} = {}) {
  const readAccess = async () => {
    if (providedAccess) return providedAccess;
    if (!readGate || typeof readGate.access !== "function" || !accessRequest) return null;
    return readGate.access(accessRequest);
  };
  let configValue =
    context.config && typeof context.config === "object"
      ? context.config
      : typeof getConfig === "function"
        ? getConfig()
        : {};
  if (!configValue || typeof configValue.then === "function" || typeof configValue !== "object") {
    configValue = {};
  }
  return {
    now: Number.isFinite(context.now) ? context.now : undefined,
    config: configValue,
    switchEnabled:
      typeof switchEnabled === "function"
        ? switchEnabled
        : () => denied("switch_check_missing", "缺少能力开关检查"),
    routeCheck:
      typeof routeCheck === "function"
        ? routeCheck
        : async () => {
            const access = await readAccess();
            if (!access) return denied("route_access_denied", "当前路由/授权不可用");
            if (candidate?.routeId && !sameRoute(access, candidate.routeId)) {
              return denied("route_mismatch", "候选路由与当前授权路由不一致");
            }
            return { ok: true, version: access.permissionVersion ?? null };
          },
    sourceCheck:
      typeof sourceCheck === "function"
        ? sourceCheck
        : async () => {
            const keys = Array.isArray(candidate?.sourceKeys) ? candidate.sourceKeys : [];
            if (keys.length === 0) return { ok: true };
            if (!governance || typeof governance.sourceSnapshot !== "function") {
              return denied("source_unavailable", "来源服务不可用");
            }
            const snapshot = await governance.sourceSnapshot(keys);
            if (!snapshot?.ok) {
              return denied(
                snapshot?.code ?? "source_unavailable",
                snapshot?.message ?? "来源快照不可用",
              );
            }
            const sources = Array.isArray(snapshot.value?.sources)
              ? snapshot.value.sources
              : [];
            if (sources.length === 0) return denied("source_missing", "来源不存在");
            const versions = {};
            for (const source of sources) {
              const key = source?.key ?? source?.sourceKey ?? null;
              if (typeof key === "string" && key) {
                versions[key] = source?.version ?? null;
              }
            }
            return { ok: true, versions };
          },
    permissionCheck:
      typeof permissionCheck === "function"
        ? permissionCheck
        : async () => {
            const access = await readAccess();
            if (!access) return denied("permission_denied", "名单/权限不可用");
            if (candidate?.routeId && !sameRoute(access, candidate.routeId)) {
              return denied("permission_route_mismatch", "权限路由不一致");
            }
            return { ok: true, version: access.permissionVersion ?? null };
          },
    idempotencyCheck:
      typeof idempotencyCheck === "function"
        ? idempotencyCheck
        : () => denied("idempotency_check_missing", "缺少幂等/冷却检查"),
    resolvePersona: async () => {
      if (typeof getPersona !== "function") {
        return denied("persona_unavailable", "缺少人格解析");
      }
      return getPersona({
        routeId: candidate?.routeId ?? null,
        route: candidate?.route ?? null,
        purpose: context.purpose ?? candidate?.capability ?? "candidate",
      });
    },
    capabilityCheck:
      typeof capabilityCheck === "function"
        ? capabilityCheck
        : async () => {
            if (stage3 && typeof stage3.candidatePlatformAvailable === "function") {
              const available = await stage3.candidatePlatformAvailable(candidate?.route);
              if (available !== true) {
                return denied("capability_unavailable", "平台能力当前不可用");
              }
            }
            return { ok: true };
          },
    ...(typeof rhythmCheck === "function" ? { rhythmCheck } : {}),
    ...(typeof budgetCheck === "function" ? { budgetCheck } : {}),
  };
}

/**
 * 为空间/作息能力生成只读节奏检查：复用 Stage3 的 Rhythm 权威，缺失即拒绝。
 */
export function createRhythmCheck({ stage3, personaId = "alice" } = {}) {
  return async () => {
    const rhythm = stage3?.rhythm;
    if (!rhythm || typeof rhythm.current !== "function") {
      return denied("rhythm_unavailable", "作息服务不可用");
    }
    const timeZone =
      stage3?.timeZone && typeof stage3.timeZone === "string"
        ? stage3.timeZone
        : "Asia/Shanghai";
    const result = await rhythm.current({ personaId, timeZone });
    if (!result?.ok) {
      return denied(result?.code ?? "rhythm_unavailable", result?.message ?? "作息不可用");
    }
    const state = result.value?.state;
    if (state === "sleep" || state === "preparing_sleep") {
      return denied("rhythm_sleeping", "当前处于睡眠/准备睡眠时段");
    }
    return { ok: true, version: result.value?.nextChangeAt ?? null };
  };
}

/**
 * 预算只读检查：复用 Stage3 的预算探测，不预占/不扣费。
 */
export function createBudgetCheck({ stage3 } = {}) {
  return async () => {
    if (!stage3 || typeof stage3.candidateBudgetAvailable !== "function") {
      return denied("budget_unavailable", "预算服务不可用");
    }
    const available = await stage3.candidateBudgetAvailable();
    if (available !== true) return denied("budget_denied", "预算不足或父槽不可用");
    return { ok: true };
  };
}
