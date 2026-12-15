// 07-Persona 运行时人格解析：把“账号绑定 → 包版本 → 冻结快照”固定成每回合
// 只读一次的结果，供 Engine 与主动场景共享。所有成功结果、版本元组、快照
// 都深冻结；解析过程不写数据库、不写配置，也不接受模型正文提供的身份字段。
// 没有绑定且没有显式开启 legacy-global 兼容模式时必须显式失败，绝不静默
// 回退到 config 里的旧人格快照。
import { fail, ok } from "../core/contracts.js";
import {
  isValidStringId,
  isNonNegativeSafeInteger,
  isPositiveSafeInteger,
  isRecord,
  validateRoute,
} from "../identity/ownership-common.js";
import { ensureOwnershipSchema } from "../identity/ownership-schema.js";
import { routeKey } from "../core/keys.js";
import { ensureStudioSchema } from "./studio/schema.js";
import { loadPersonaSnapshot } from "./loader.js";

export const PERSONA_SOURCE_ACCOUNT_BINDING = "account-binding";
export const PERSONA_SOURCE_LEGACY_GLOBAL = "legacy-global";
export const PERSONA_RUNTIME_MODES = Object.freeze([
  PERSONA_SOURCE_LEGACY_GLOBAL,
  "strict",
]);

const LEGACY_WARNING =
  "人格使用旧配置兼容路径（legacy-global），未使用账号绑定；该结果不代表有效绑定";

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function requireMethod(target, method, label) {
  if (typeof target?.[method] !== "function") {
    throw new TypeError(`${label}.${method} 必须是函数`);
  }
}

function parseRouteId(routeId) {
  let tuple;
  try {
    tuple = JSON.parse(routeId);
  } catch {
    return null;
  }
  if (!Array.isArray(tuple) || tuple.length !== 5) return null;
  const route = {
    platform: tuple[0],
    namespace: tuple[1],
    botAccountId: tuple[2],
    conversationType: tuple[3],
    conversationId: tuple[4],
  };
  if (validateRoute(route)) return null;
  // 重新序列化必须与原键逐字符一致，拒绝任何非规范 routeId。
  if (routeKey(route) !== routeId) return null;
  return route;
}

function validatePinned(pinned) {
  if (pinned === null || pinned === undefined) return ok(null);
  if (!isRecord(pinned)) {
    return fail("INVALID_INPUT", "pinned 必须是普通对象");
  }
  for (const key of Object.keys(pinned)) {
    if (!["bindingRev", "packageRev", "personaId"].includes(key)) {
      return fail("INVALID_INPUT", `pinned.${key} 不是受支持的版本字段`);
    }
  }
  const normalized = {};
  if (pinned.bindingRev !== undefined && pinned.bindingRev !== null) {
    if (!isPositiveSafeInteger(pinned.bindingRev)) {
      return fail("INVALID_INPUT", "pinned.bindingRev 必须是正整数");
    }
    normalized.bindingRev = pinned.bindingRev;
  }
  if (pinned.packageRev !== undefined && pinned.packageRev !== null) {
    if (!isPositiveSafeInteger(pinned.packageRev)) {
      return fail("INVALID_INPUT", "pinned.packageRev 必须是正整数");
    }
    normalized.packageRev = pinned.packageRev;
  }
  if (pinned.personaId !== undefined && pinned.personaId !== null) {
    if (!isValidStringId(pinned.personaId)) {
      return fail("INVALID_INPUT", "pinned.personaId 必须是非空字符串 ID");
    }
    normalized.personaId = pinned.personaId;
  }
  return ok(Object.keys(normalized).length > 0 ? normalized : null);
}

function normalizeStudioSnapshot(studioSnapshot) {
  const studio = Object.freeze({
    schemaVersion: studioSnapshot.schemaVersion,
    packageId: studioSnapshot.packageId,
    revision: studioSnapshot.packageRev,
    language: studioSnapshot.language,
    sections: studioSnapshot.sections,
    behavior: studioSnapshot.behavior,
    warnings: [],
  });
  return deepFreeze({
    ...studioSnapshot,
    id: studioSnapshot.personaId,
    name: studioSnapshot.displayName,
    studio,
  });
}

function legacyPersonaId(snapshot) {
  const packageId = snapshot?.studio?.packageId;
  if (typeof packageId === "string" && packageId) return packageId;
  if (typeof snapshot?.id === "string" && snapshot.id) return snapshot.id;
  return "fallback/xi";
}

function legacyPackageRev(snapshot) {
  const revision = snapshot?.studio?.revision;
  return isPositiveSafeInteger(revision) ? revision : 1;
}

function versionTuple({
  accountId = null,
  bindingRev = null,
  personaId,
  packageRev,
  identityRev = null,
  audienceRev = 0,
  groupMappingRev = null,
  permissionVersion = 0,
}) {
  return Object.freeze({
    accountId,
    bindingRev,
    personaId,
    packageRev,
    identityRev,
    audienceRev,
    groupMappingRev,
    permissionVersion,
  });
}

export class PersonaRuntime {
  #accountService;
  #personaService;
  #snapshotService;
  #getConfig;
  #legacyLoader;
  #warn;
  #mode;

  /**
   * @param {object} options
   * @param {import("../identity/account-service.js").AccountService} options.accountService
   * @param {import("./identity-service.js").PersonaService} options.personaService
   * @param {import("./studio/snapshot-service.js").PersonaSnapshotService} options.snapshotService
   * @param {() => object} [options.getConfig] 只读取可信配置里的 persona.runtimeMode
   * @param {(input: {config: object, warn: Function}) => object} [options.legacyLoader]
   * @param {Function} [options.warn]
   * @param {"legacy-global" | "strict" | null} [options.mode] 显式覆盖配置开关（测试/宿主）
   * @param {object} [options.storage] 提供时在构造阶段确保归属/工作室表存在，不新增迁移
   */
  constructor({
    accountService,
    personaService,
    snapshotService,
    getConfig = null,
    legacyLoader = loadPersonaSnapshot,
    warn = null,
    mode = null,
    storage = null,
  } = {}) {
    requireMethod(accountService, "getCurrentBinding", "accountService");
    requireMethod(accountService, "getBinding", "accountService");
    requireMethod(accountService, "resolveAccountForRoute", "accountService");
    requireMethod(accountService, "getAccount", "accountService");
    requireMethod(personaService, "snapshotFor", "personaService");
    requireMethod(snapshotService, "current", "snapshotService");
    if (getConfig !== null && typeof getConfig !== "function") {
      throw new TypeError("getConfig 必须是函数或 null");
    }
    if (typeof legacyLoader !== "function") {
      throw new TypeError("legacyLoader 必须是函数");
    }
    if (warn !== null && typeof warn !== "function") {
      throw new TypeError("warn 必须是函数或 null");
    }
    if (mode !== null && !PERSONA_RUNTIME_MODES.includes(mode)) {
      throw new TypeError(
        "mode 必须是 legacy-global、strict 或 null（使用配置开关）",
      );
    }
    if (storage !== null) {
      ensureOwnershipSchema(storage);
      ensureStudioSchema(storage);
    }
    this.#accountService = accountService;
    this.#personaService = personaService;
    this.#snapshotService = snapshotService;
    this.#getConfig = getConfig;
    this.#legacyLoader = legacyLoader;
    this.#warn = warn;
    this.#mode = mode;
  }

  /** 当前生效的兼容模式；配置中缺失或非法值不会被当作兼容开关。 */
  #resolveMode() {
    if (this.#mode !== null) return ok(this.#mode);
    let config;
    try {
      config = this.#getConfig ? this.#getConfig() : null;
    } catch (error) {
      return fail(
        "CONFIG_UNAVAILABLE",
        `读取人格运行时配置失败：${error?.message ?? "unknown"}`,
      );
    }
    const mode = config?.persona?.runtimeMode;
    if (mode === "legacy-global" || mode === "strict") return ok(mode);
    if (mode === undefined) return ok("strict");
    return fail(
      "INVALID_CONFIG",
      "persona.runtimeMode 必须是 legacy-global 或 strict",
    );
  }

  async #resolveAccount(accountId, routeId) {
    if (accountId !== null) {
      const result = await this.#accountService.getAccount(accountId);
      if (!result?.ok) return result;
      return result;
    }
    const route = parseRouteId(routeId);
    if (!route) return fail("INVALID_ROUTE", "routeId 不是可信的五元组路由键");
    return this.#accountService.resolveAccountForRoute(route);
  }

  async #legacyResult({
    accountId,
    personaId = null,
    reason,
    versionInput,
  }) {
    const config =
      (this.#getConfig ? this.#getConfig() : null) ?? {};
    let snapshot;
    try {
      snapshot = await this.#legacyLoader({
        config,
        warn: (message) => this.#warn?.(message),
      });
    } catch (error) {
      return fail(
        "PERSONA_LOAD_FAILED",
        `旧配置人格快照加载失败：${error?.message ?? "unknown"}`,
      );
    }
    if (!isRecord(snapshot)) {
      return fail("PERSONA_LOAD_FAILED", "旧配置人格快照形状无效");
    }
    deepFreeze(snapshot);
    const resolvedPersonaId = personaId ?? legacyPersonaId(snapshot);
    const packageRev = legacyPackageRev(snapshot);
    const version = versionTuple({
      accountId,
      bindingRev: null,
      personaId: resolvedPersonaId,
      packageRev,
      ...versionInput,
    });
    const warning =
      typeof reason === "string" && reason
        ? `${LEGACY_WARNING}（${reason}）`
        : LEGACY_WARNING;
    try {
      this.#warn?.(warning);
    } catch {
      // 兼容快照提示失败不影响解析结果。
    }
    return ok(
      deepFreeze({
        personaId: resolvedPersonaId,
        bindingRev: null,
        packageRev,
        bindingActive: false,
        personaSource: PERSONA_SOURCE_LEGACY_GLOBAL,
        snapshot,
        version,
        warning,
      }),
    );
  }

  async #unbound({ mode, account, accountId, pinned, versionInput }) {
    if (pinned) {
      return fail(
        "PERSONA_VERSION_MISMATCH",
        "账号没有有效人格绑定，无法满足版本钉住要求",
      );
    }
    if (mode !== "legacy-global") {
      return fail(
        "BINDING_REQUIRED",
        "平台账号尚未绑定人格，且未开启 legacy-global 兼容模式",
      );
    }
    return this.#legacyResult({
      accountId: account?.accountId ?? accountId ?? null,
      reason: "账号未绑定人格",
      versionInput,
    });
  }

  /**
   * 只读解析当前回合应使用的人格。成功返回冻结结果：
   * { personaId, bindingRev, packageRev, bindingActive, personaSource, snapshot, version }
   * （legacy-global 额外带 warning；version 为冻结版本元组）。
   *
   * @param {{accountId?: string|null, routeId?: string|null, purpose?: string,
   *          pinned?: {bindingRev?: number, packageRev?: number, personaId?: string}|null,
   *          identityRev?: number|null, audienceRev?: number,
   *          groupMappingRev?: number|null, permissionVersion?: number}} input
   */
  async resolve(input = {}) {
    if (!isRecord(input)) {
      return fail("INVALID_INPUT", "resolve 参数必须是普通对象");
    }
    const {
      accountId = null,
      routeId = null,
      purpose = "chat",
    } = input;
    if (accountId !== null && !isValidStringId(accountId)) {
      return fail("INVALID_INPUT", "accountId 必须是非空字符串 ID 或 null");
    }
    if (routeId !== null && !isValidStringId(routeId)) {
      return fail("INVALID_INPUT", "routeId 必须是非空字符串 ID 或 null");
    }
    if (typeof purpose !== "string" || purpose.trim() === "" || purpose.length > 64) {
      return fail("INVALID_INPUT", "purpose 必须是 1-64 字符的非空字符串");
    }
    const identityRev = input.identityRev ?? null;
    if (identityRev !== null && !isNonNegativeSafeInteger(identityRev)) {
      return fail("INVALID_INPUT", "identityRev 必须是非负整数或 null");
    }
    const audienceRev = input.audienceRev ?? 0;
    if (!isNonNegativeSafeInteger(audienceRev)) {
      return fail("INVALID_INPUT", "audienceRev 必须是非负整数");
    }
    const groupMappingRev = input.groupMappingRev ?? null;
    if (groupMappingRev !== null && !isNonNegativeSafeInteger(groupMappingRev)) {
      return fail("INVALID_INPUT", "groupMappingRev 必须是非负整数或 null");
    }
    const permissionVersion = input.permissionVersion ?? 0;
    if (!isNonNegativeSafeInteger(permissionVersion)) {
      return fail("INVALID_INPUT", "permissionVersion 必须是非负整数");
    }
    const versionInput = {
      identityRev,
      audienceRev,
      groupMappingRev,
      permissionVersion,
    };
    const pinnedResult = validatePinned(input.pinned);
    if (!pinnedResult.ok) return pinnedResult;
    const pinned = pinnedResult.value;

    const modeResult = this.#resolveMode();
    if (!modeResult.ok) return modeResult;
    const mode = modeResult.value;

    let account = null;
    if (accountId !== null || routeId !== null) {
      const accountResult = await this.#resolveAccount(accountId, routeId);
      if (accountResult.ok) {
        account = accountResult.value;
      } else {
        if (accountResult.code === "INVALID_ROUTE") return accountResult;
        if (accountResult.code !== "ACCOUNT_NOT_FOUND") return accountResult;
        if (mode !== "legacy-global") return accountResult;
      }
    }
    if (!account) {
      return this.#unbound({
        mode,
        account: null,
        accountId,
        pinned,
        versionInput,
      });
    }

    // 已钉住绑定版本时先确认当前有效绑定仍是该版本；不符即显式失败。
    if (pinned?.bindingRev !== undefined) {
      const currentResult = await this.#accountService.getCurrentBinding(
        account.accountId,
      );
      if (!currentResult.ok) {
        if (currentResult.code === "BINDING_REQUIRED") {
          return this.#unbound({
            mode,
            account,
            accountId: account.accountId,
            pinned,
            versionInput,
          });
        }
        return currentResult;
      }
      if (currentResult.value.bindingRev !== pinned.bindingRev) {
        return fail(
          "PERSONA_VERSION_MISMATCH",
          `人格绑定版本不匹配：期望 ${pinned.bindingRev}，当前 ${currentResult.value.bindingRev}`,
        );
      }
    }
    const bindingResult = await this.#accountService.getCurrentBinding(
      account.accountId,
    );
    if (!bindingResult.ok) {
      if (bindingResult.code === "BINDING_REQUIRED") {
        return this.#unbound({
          mode,
          account,
          accountId: account.accountId,
          pinned,
          versionInput,
        });
      }
      return bindingResult;
    }
    const binding = bindingResult.value;
    if (pinned?.bindingRev !== undefined && binding.bindingRev !== pinned.bindingRev) {
      return fail(
        "PERSONA_VERSION_MISMATCH",
        `人格绑定版本不匹配：期望 ${pinned.bindingRev}，当前 ${binding.bindingRev}`,
      );
    }
    if (pinned?.personaId !== undefined && binding.personaId !== pinned.personaId) {
      return fail(
        "PERSONA_VERSION_MISMATCH",
        `人格标识不匹配：期望 ${pinned.personaId}，当前 ${binding.personaId}`,
      );
    }
    const snapshotRefResult = await this.#personaService.snapshotFor(
      account.accountId,
      binding.bindingRev,
    );
    if (!snapshotRefResult.ok) return snapshotRefResult;
    const snapshotRef = snapshotRefResult.value;
    if (pinned?.packageRev !== undefined && snapshotRef.packageRev !== pinned.packageRev) {
      return fail(
        "PERSONA_VERSION_MISMATCH",
        `人格包版本不匹配：期望 ${pinned.packageRev}，当前 ${snapshotRef.packageRev}`,
      );
    }
    const snapshotResult = await this.#snapshotService.current(binding.personaId, {
      packageRev: snapshotRef.packageRev,
    });
    if (!snapshotResult.ok) return snapshotResult;
    const snapshot = normalizeStudioSnapshot(snapshotResult.value);
    const version = versionTuple({
      accountId: account.accountId,
      bindingRev: binding.bindingRev,
      personaId: binding.personaId,
      packageRev: snapshot.packageRev,
      ...versionInput,
    });
    return ok(
      Object.freeze({
        personaId: binding.personaId,
        bindingRev: binding.bindingRev,
        packageRev: snapshot.packageRev,
        bindingActive: snapshotRef.active,
        personaSource: PERSONA_SOURCE_ACCOUNT_BINDING,
        snapshot,
        version,
      }),
    );
  }
}

export function createPersonaRuntime(options) {
  return new PersonaRuntime(options);
}

export default PersonaRuntime;
