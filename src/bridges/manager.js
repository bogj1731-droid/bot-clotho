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
    adapterFactory = (options) => new OneBotAdapter(options),
  } = {}) {
    if (typeof getConfig !== "function") {
      throw new TypeError("BridgeManager 需要 getConfig 函数");
    }
    if (typeof adapterFactory !== "function") {
      throw new TypeError("BridgeManager 需要 adapterFactory 函数");
    }
    this.#getConfig = getConfig;
    this.moduleId = DEFAULT_MODULE_ID;
    this.instanceId = LEGACY_INSTANCE_ID;
    this.expectedAccountId = normalizeExpectedAccountId(expectedAccountId);
    this.profile = createBridgeProfileFor(this.moduleId);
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
        legacy: true,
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
