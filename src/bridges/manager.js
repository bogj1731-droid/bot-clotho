/**
 * Bridge 最小实例管理。
 *
 * P1 只管理一个活动实例：把旧 config.onebot 投影成实例配置，复用唯一
 * OneBotAdapter。它不做故障转移、不重发 unknown、不写 assistant 历史，
 * 也不改变 Gateway/Ingress 的业务权威。
 */
import { OneBotAdapter } from "../adapters/onebot.js";
import { DEFAULT_MODULE_ID, createBridgeProfileFor, getBridgeModule } from "./registry.js";

export const LEGACY_INSTANCE_ID = "legacy-napcat";

function normalizeExpectedAccountId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

/**
 * 显式单实例配置投影（P2/P3）。
 *
 * 只接受 forward-ws，并强制账号核验；不读取 config.onebot，也不实现 P4 的
 * 多实例/owner 选择。调用方必须显式给出 instanceId 与 instanceConfig；
 * 新实例 enabled 缺省为 false。
 *
 * @param {object} instance
 * @param {{moduleId: string, instanceId: string}} identity
 * @returns {Readonly<object>}
 */
export function projectExplicitBridgeInstance(instance = {}, { moduleId, instanceId } = {}) {
  const source = instance && typeof instance === "object" ? instance : {};
  const declaredModule = normalizeExpectedAccountId(source.moduleId);
  if (declaredModule && declaredModule !== String(moduleId)) {
    throw new TypeError(`实例 moduleId ${declaredModule} 与构造 moduleId ${moduleId} 不一致`);
  }
  const declaredInstance = normalizeExpectedAccountId(source.instanceId);
  if (declaredInstance && declaredInstance !== String(instanceId)) {
    throw new TypeError(
      `实例 instanceId ${declaredInstance} 与构造 instanceId ${instanceId} 不一致`,
    );
  }
  const transport = source.transport ?? {};
  const mode = String(transport.mode ?? "forward-ws").trim();
  if (mode !== "forward-ws") {
    throw new TypeError(`显式 Bridge 实例只支持 forward-ws，收到：${mode || "空"}`);
  }
  const verification = source.verification ?? {};
  if (verification.required === false) {
    throw new TypeError("显式 Bridge 实例必须启用账号核验");
  }
  const accountBinding = source.accountBinding ?? {};
  const boundAccountId = normalizeExpectedAccountId(accountBinding.botAccountId);
  const expectedAccountId =
    normalizeExpectedAccountId(verification.expectedAccountId) ?? boundAccountId;
  const namespace = String(source.namespace ?? "default").trim() || "default";

  return Object.freeze({
    instanceId: String(instanceId),
    moduleId: String(moduleId),
    legacy: false,
    enabled: source.enabled === true,
    namespace,
    transport: Object.freeze({
      mode: "forward-ws",
      url: String(transport.url ?? "").trim(),
      token: String(transport.token ?? ""),
    }),
    timeoutMs: source.timeoutMs,
    maxReconnectAttempts: source.maxReconnectAttempts,
    botUserIds: Object.freeze(
      (Array.isArray(source.botUserIds) ? source.botUserIds : []).map(String),
    ),
    accountBinding: Object.freeze({ botAccountId: boundAccountId }),
    verification: Object.freeze({
      required: true,
      mode: String(verification.mode ?? "required"),
      expectedAccountId,
    }),
  });
}

/**
 * 把旧 config.onebot 投影为实例配置；不修改旧配置，也不写回任何 secret。
 *
 * @param {object} config
 * @param {{expectedAccountId?: string|null}} [options]
 * @returns {Readonly<object>}
 */
export function projectLegacyOneBotInstance(config = {}, { expectedAccountId = null } = {}) {
  const onebot = config?.onebot ?? {};
  return Object.freeze({
    instanceId: LEGACY_INSTANCE_ID,
    moduleId: DEFAULT_MODULE_ID,
    legacy: true,
    enabled: Boolean(onebot.enabled),
    namespace: "default",
    transport: Object.freeze({
      mode: "forward-ws",
      url: String(onebot.url ?? "").trim(),
      token: String(onebot.token ?? ""),
    }),
    timeoutMs: onebot.timeoutMs,
    maxReconnectAttempts: onebot.maxReconnectAttempts,
    botUserIds: Object.freeze(
      (Array.isArray(onebot.botUserIds) ? onebot.botUserIds : []).map(String),
    ),
    accountBinding: Object.freeze({ botAccountId: null }),
    verification: Object.freeze({
      required: true,
      mode: "readonly",
      expectedAccountId: normalizeExpectedAccountId(expectedAccountId),
    }),
  });
}

export class BridgeManager {
  #getConfig;

  constructor({
    getConfig,
    logger = console,
    socketFactory,
    timers,
    random,
    guardSend = null,
    guardAction = null,
    expectedAccountId = null,
    moduleId = null,
    instanceId = null,
    instanceConfig = null,
    adapterFactory = (options) => new OneBotAdapter(options),
  } = {}) {
    if (typeof getConfig !== "function") {
      throw new TypeError("BridgeManager 需要 getConfig 函数");
    }
    if (typeof adapterFactory !== "function") {
      throw new TypeError("BridgeManager 需要 adapterFactory 函数");
    }
    if (
      instanceConfig !== null &&
      instanceConfig !== undefined &&
      typeof instanceConfig !== "object" &&
      typeof instanceConfig !== "function"
    ) {
      throw new TypeError("instanceConfig 必须是对象、函数或 null");
    }
    this.#getConfig = getConfig;
    const explicitConfig =
      instanceConfig !== null && instanceConfig !== undefined ? instanceConfig : null;
    const resolvedModuleId = String(
      moduleId ?? (explicitConfig === null ? DEFAULT_MODULE_ID : ""),
    ).trim();
    if (!resolvedModuleId) {
      throw new TypeError("显式 Bridge 实例需要 moduleId");
    }
    if (explicitConfig === null && resolvedModuleId !== DEFAULT_MODULE_ID) {
      throw new TypeError("legacy 实例只能使用 napcat；替代后端需要显式 instanceConfig");
    }
    this.moduleId = resolvedModuleId;
    this.profile = createBridgeProfileFor(this.moduleId);

    if (explicitConfig === null) {
      const resolvedInstanceId = String(instanceId ?? LEGACY_INSTANCE_ID).trim();
      if (resolvedInstanceId !== LEGACY_INSTANCE_ID) {
        throw new TypeError(`legacy NapCat 实例 id 固定为 ${LEGACY_INSTANCE_ID}`);
      }
      this.instanceId = LEGACY_INSTANCE_ID;
      this.legacy = true;
      this._explicitInstanceConfig = null;
      this.expectedAccountId = normalizeExpectedAccountId(expectedAccountId);
    } else {
      const resolvedInstanceId = String(instanceId ?? "").trim();
      if (!resolvedInstanceId) {
        throw new TypeError("显式 Bridge 实例需要 instanceId");
      }
      this.instanceId = resolvedInstanceId;
      this.legacy = false;
      this._explicitInstanceConfig = explicitConfig;
      this.expectedAccountId = null;
      // 对象配置在构造期校验；函数配置在 start/status 读取时校验。
      if (typeof explicitConfig === "object") {
        projectExplicitBridgeInstance(explicitConfig, {
          moduleId: this.moduleId,
          instanceId: this.instanceId,
        });
      }
    }

    this.adapter = adapterFactory({
      getConfig,
      logger,
      socketFactory,
      timers,
      random,
      guardSend,
      guardAction,
      profile: this.profile,
      moduleId: this.moduleId,
      instanceId: this.instanceId,
      instanceConfig: () => this.instanceConfig(),
    });
    this.primary = this.adapter;
  }

  instanceConfig() {
    if (this._explicitInstanceConfig !== null) {
      const source =
        typeof this._explicitInstanceConfig === "function"
          ? this._explicitInstanceConfig(this.#getConfig())
          : this._explicitInstanceConfig;
      return projectExplicitBridgeInstance(source, {
        moduleId: this.moduleId,
        instanceId: this.instanceId,
      });
    }
    return projectLegacyOneBotInstance(this.#getConfig(), {
      expectedAccountId: this.expectedAccountId,
    });
  }

  start(onEvent) {
    return this.adapter.start(onEvent);
  }

  stop() {
    return this.adapter.stop();
  }

  capabilities() {
    return this.profile.capabilities();
  }

  descriptor() {
    return getBridgeModule(this.moduleId);
  }

  status() {
    const projected = this.instanceConfig();
    return {
      ...this.adapter.status(),
      moduleId: this.moduleId,
      instanceId: this.instanceId,
      instance: {
        instanceId: this.instanceId,
        moduleId: this.moduleId,
        legacy: this.legacy,
        enabled: projected.enabled,
        namespace: projected.namespace,
        accountBinding: projected.accountBinding,
        verification: {
          required: projected.verification.required,
          mode: projected.verification.mode,
        },
      },
      capabilities: this.capabilities(),
    };
  }
}

export function createBridgeManager(options) {
  return new BridgeManager(options);
}
