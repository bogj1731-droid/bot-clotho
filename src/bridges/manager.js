/**
 * Bridge 最小实例管理。
 *
 * P1 只管理一个活动实例：把旧 config.onebot 投影成实例配置，复用唯一
 * OneBotAdapter。它不做故障转移、不重发 unknown、不写 assistant 历史，
 * 也不改变 Gateway/Ingress 的业务权威。
 */
import { OneBotAdapter } from "../adapters/onebot.js";
import { DEFAULT_MODULE_ID, createBridgeProfileFor, getBridgeModule } from "./registry.js";
import { BridgeFleet } from "./fleet.js";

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
    this._qzoneRoute = {
      platform: "onebot",
      namespace: "default",
      botAccountId: "",
      conversationType: "qzone_thread",
      conversationId: "",
    };
    this._onOwnerChange = null;
    this._onFence = null;
    this._restartRequired = null;
    this._standardEventSink = null;

    // managed 是配置驱动的多实例模式。只有调用方没有显式给单实例参数时才
    // 启用；显式构造（P2/P3 测试与调用方）继续走原来的单适配器路径。
    const currentConfig = getConfig() ?? {};
    const managed =
      explicitConfig === null &&
      moduleId === null &&
      instanceId === null &&
      currentConfig?.bridges?.mode === "managed";
    if (managed) {
      this.legacy = false;
      this.moduleId = null;
      this.profile = null;
      this.instanceId = null;
      this.expectedAccountId = null;
      this._explicitInstanceConfig = null;
      this.adapter = null;
      this.fleet = new BridgeFleet({
        getConfig,
        logger,
        socketFactory,
        timers,
        random,
        guardSend,
        guardAction,
        adapterFactory,
        projectInstance: (source) =>
          projectExplicitBridgeInstance(source, {
            moduleId: source?.moduleId,
            instanceId: source?.instanceId,
          }),
      });
      this.primary = this.fleet;
      return;
    }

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

  instanceConfig(instanceId = null) {
    if (this.fleet) {
      return instanceId
        ? this.fleet.instanceConfig(instanceId)
        : this.fleet.configEffective();
    }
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
    this.#assertRestartSettled();
    if (this.fleet) return this.fleet.start(onEvent);
    if (typeof this._standardEventSink === "function") {
      const sink = this._standardEventSink;
      return this.adapter.start(async (event) => sink(event));
    }
    return this.adapter.start(onEvent);
  }

  /**
   * 绑定标准事件接收端：adapter 回调不再直接进入 index，而是先经
   * Manager/Fleet 的 owner/target/epoch 校验，再进入 Ingress/Router。
   */
  setStandardEventSink(sink) {
    if (
      sink !== null &&
      sink !== undefined &&
      typeof sink !== "function"
    ) {
      throw new TypeError("standard event sink 必须是函数或 null");
    }
    const normalized = typeof sink === "function" ? sink : null;
    this._standardEventSink = normalized;
    if (this.fleet && typeof this.fleet.setStandardEventSink === "function") {
      this.fleet.setStandardEventSink(normalized);
    }
    return this;
  }

  setFriendRequestHandler(handler) {
    if (this.fleet) return this.fleet.setFriendRequestHandler(handler);
    if (typeof this.adapter.setFriendRequestHandler === "function") {
      return this.adapter.setFriendRequestHandler(handler);
    }
    return false;
  }

  decideFriendRequest(options = {}) {
    if (this.fleet) return this.fleet.decideFriendRequest(options);
    return this.adapter.decideFriendRequest?.(options);
  }

  get supportsFriendRequests() {
    if (this.fleet) return this.fleet.supportsFriendRequests;
    return this.adapter?.supportsFriendRequests !== false;
  }

  stop() {
    if (this.fleet) return this.fleet.stop();
    return this.adapter.stop();
  }

  capabilities(instanceId = null) {
    if (this.fleet) return this.fleet.capabilities(instanceId);
    return this.profile.capabilities();
  }

  descriptor(instanceId = null) {
    if (this.fleet) return this.fleet.descriptor(instanceId);
    return getBridgeModule(this.moduleId);
  }

  status() {
    const configuredMode = this.#configuredMode();
    const effectiveMode = this.fleet ? "managed" : "legacy";
    let base;
    if (this.fleet) {
      base = this.fleet.status();
    } else {
      const projected = this.instanceConfig();
      base = {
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
    const requiresRestart =
      Boolean(this._restartRequired) || configuredMode !== effectiveMode;
    return {
      ...base,
      mode: effectiveMode,
      effectiveMode,
      configuredMode,
      requiresRestart,
      ready: requiresRestart ? false : base.ready,
      connected: requiresRestart ? false : base.connected,
      state: requiresRestart ? "restart-required" : base.state,
      restartMessage: requiresRestart
        ? `Bridge 模式配置为 ${configuredMode}，当前进程仍以 ${effectiveMode} 运行；配置已保存但未生效，请手动重启服务。`
        : null,
    };
  }

  #configuredMode() {
    try {
      return this.#getConfig()?.bridges?.mode === "managed" ? "managed" : "legacy";
    } catch {
      return "legacy";
    }
  }

  #assertRestartSettled() {
    if (!this._restartRequired) return;
    const status = this.status();
    const error = new Error(status.restartMessage ?? "Bridge 模式变更需要重启");
    error.code = "BRIDGE_RESTART_REQUIRED";
    throw error;
  }

  async reconcile() {
    const configuredMode = this.#configuredMode();
    const effectiveMode = this.fleet ? "managed" : "legacy";
    if (this._restartRequired) {
      this._restartRequired.configuredMode = configuredMode;
      return this.status();
    }
    if (configuredMode !== effectiveMode) {
      this._restartRequired = { configuredMode, effectiveMode };
      if (this.fleet) {
        await this.fleet.requireRestart(configuredMode);
      } else {
        this.adapter.fence();
        await this.adapter.drain({ timeoutMs: 15_000 });
      }
      return this.status();
    }
    if (this.fleet) return this.fleet.reconcile();
    return this.status();
  }

  async startInstance(instanceId) {
    this.#assertRestartSettled();
    if (!this.fleet) {
      throw new TypeError("startInstance 只适用于 managed Bridge 配置");
    }
    return this.fleet.startInstance(instanceId);
  }

  async stopInstance(instanceId) {
    this.#assertRestartSettled();
    if (!this.fleet) {
      throw new TypeError("stopInstance 只适用于 managed Bridge 配置");
    }
    return this.fleet.stopInstance(instanceId);
  }

  async switchTo(instanceId, options = {}) {
    this.#assertRestartSettled();
    if (!this.fleet) {
      throw new TypeError("人工切换只适用于 managed Bridge 配置");
    }
    return this.fleet.switchTo(instanceId, options);
  }

  listInstances() {
    return this.fleet ? this.fleet.listInstances() : [this.status()];
  }

  configEffective() {
    return this.fleet ? this.fleet.configEffective() : this.instanceConfig();
  }

  canServe(route) {
    if (this.fleet) return this.fleet.canServe(route);
    if (route?.platform !== "onebot") return false;
    const status = this.adapter.status();
    if (!status.ready) return false;
    const observed = this.adapter.observedAccountId;
    if (route.botAccountId && observed && String(route.botAccountId) !== String(observed)) {
      return false;
    }
    return true;
  }

  qzoneAdapter() {
    return this.fleet ? this.fleet.qzoneAdapter() : this.adapter;
  }

  qzoneAccountId() {
    return this.qzoneAdapter()?.selfId ?? null;
  }

  qzoneRoute() {
    const selfId = this.qzoneAccountId();
    this._qzoneRoute.botAccountId = selfId ? String(selfId) : "";
    this._qzoneRoute.conversationId = selfId ? String(selfId) : "";
    return this._qzoneRoute;
  }

  refreshQzoneRoute() {
    return this.qzoneRoute();
  }

  setOwnerChangeHandler(handler) {
    this._onOwnerChange = handler;
    if (this.fleet) this.fleet.setOwnerChangeHandler(handler);
  }

  setFenceHandler(handler) {
    this._onFence = handler;
    if (this.fleet) this.fleet.setFenceHandler(handler);
  }

  get selfId() {
    if (this.fleet) return this.fleet.selfId;
    return this.adapter.selfId;
  }
}

export function createBridgeManager(options) {
  return new BridgeManager(options);
}
