// Clotho 03 旧画像入口兼容层：只转发 ProfileService，不保留第二权威或旧大段摘要直读。
import { understandingScopeKey } from "../user-understanding.js";

export function createProfileCompat({ profileService = null, userUnderstanding = null } = {}) {
  if (!profileService && !userUnderstanding) {
    throw new TypeError("ProfileCompat 需要 ProfileService");
  }
  const service = profileService ?? userUnderstanding?.profileService ?? null;
  if (!service && !userUnderstanding) {
    throw new TypeError("ProfileCompat 需要 ProfileService");
  }

  async function view(access, input = {}) {
    if (!service || typeof service.view !== "function") {
      return { fields: [], rendered: "", snapshot: null, epoch: null };
    }
    const result = await service.view(access, input);
    return {
      fields: result.fields ?? [],
      rendered: result.rendered ?? "",
      snapshot: result.snapshot ?? null,
      epoch: result.epoch ?? null,
      ...(result.degradation ? { degradation: result.degradation } : {}),
    };
  }

  async function context(access, input = {}) {
    const result = await view(access, input);
    if (typeof result.rendered === "string") return result.rendered;
    return "";
  }

  const requireService = (method) => {
    if (!service || typeof service[method] !== "function") {
      throw new TypeError(`ProfileService 缺少 ${method}`);
    }
    return service[method].bind(service);
  };

  async function invalidateDerived(input) {
    if (!service || typeof service.invalidateDerived !== "function") {
      return { invalidated: 0 };
    }
    return service.invalidateDerived(input);
  }

  async function forgetForUser(userKey, input = {}) {
    return requireService("forgetForUser")(userKey, input);
  }

  async function clearUser(event, { config = null } = {}) {
    if (userUnderstanding && typeof userUnderstanding.clearUser === "function") {
      return userUnderstanding.clearUser(event);
    }
    if (!service) return false;
    const scopeKey = understandingScopeKey(event, config ?? {});
    const key = scopeKey.startsWith("profile:") ? scopeKey.slice("profile:".length) : scopeKey;
    const result = await service.forgetForUser(key);
    return Boolean(result?.affectedFieldIds?.length);
  }

  async function recordTurn(input = {}) {
    if (!userUnderstanding || typeof userUnderstanding.recordTurn !== "function") {
      return false;
    }
    return userUnderstanding.recordTurn(input);
  }

  return {
    view,
    context,
    invalidateDerived,
    forgetForUser,
    clearUser,
    recordTurn,
    artifactIdsForSync: (subjects) =>
      service && typeof service.artifactIdsForSync === "function"
        ? service.artifactIdsForSync(subjects)
        : [],
    resetAll: (input) => requireService("resetAll")(input),
    ingest: (access, input) => requireService("ingest")(access, input),
    correct: (access, input) => requireService("correct")(access, input),
    forget: (access, input) => requireService("forget")(access, input),
    history: (access, input) => requireService("history")(access, input),
    explain: (access, input) => requireService("explain")(access, input),
    markRetraction: (access, input) => requireService("markRetraction")(access, input),
    get service() { return service; },
  };
}
