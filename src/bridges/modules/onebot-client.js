/**
 * OneBot 客户端 Bridge 模块包装。
 *
 * 包装现有同进程 OneBotAdapter（经 BridgeManager/Fleet 持有同一连接，不新建
 * 第二条连接）。模块只暴露生命周期、标准事件上报与受控发送；不做账本写入、
 * 去重或互动决策，事件统一经 Manager/Fleet → Ingress → Router。
 */
import {
  createLegacyEventSink,
} from "../../compat/bridge-ingress.js";
import { standardEventToLegacyEvent } from "../contract-v1/events.js";

const TRANSPORT_ERROR_HINT =
  /TIMEOUT|TRANSPORT|CONNECTION|NETWORK|SOCKET|CLOSED|DISCONNECT|UNKNOWN/i;

function isUnknownOutcome(error) {
  if (error?.retryable === true) return true;
  const category = String(error?.category ?? "").toLowerCase();
  if (
    category === "transport" ||
    category === "connection" ||
    category === "network" ||
    category === "timeout"
  ) {
    return true;
  }
  const code = String(error?.code ?? "");
  return TRANSPORT_ERROR_HINT.test(code);
}

function failureFromError(error, fallbackCode) {
  const unknown = isUnknownOutcome(error);
  return {
    ok: false,
    status: unknown ? "unknown" : "failed",
    code: typeof error?.code === "string" && error.code ? error.code : fallbackCode,
    message: String(error?.message ?? error),
    retryable: unknown ? true : error?.retryable === true,
  };
}

const OPERATIONS = new Map([
  ["send", { method: "send", status: "sent", args: 2 }],
  ["recall", { method: "recall", status: "ok", args: 2 }],
  ["fetch_history", { method: "fetchHistory", status: "ok", args: 2 }],
  ["set_input_status", { method: "setInputStatus", status: "ok", args: 1 }],
  ["poke", { method: "poke", status: "ok", args: 2 }],
  ["react", { method: "react", status: "ok", args: 3 }],
  ["like", { method: "like", status: "ok", args: 2 }],
  ["call", { method: "call", status: "ok", args: 2 }],
]);

export class OneBotClientModule {
  constructor({
    manager = null,
    adapter = null,
    bridgeId = "onebot-bridge",
    instanceId = null,
    moduleId = null,
    namespace = null,
    platform = "onebot",
    accountId = null,
    accountIdFor = null,
    ingress = null,
    router = null,
    onLegacyEvent = null,
    logger = console,
  } = {}) {
    if (!manager && !adapter) {
      throw new TypeError("OneBotClientModule 需要 manager 或 adapter");
    }
    if (manager && typeof manager.start !== "function") {
      throw new TypeError("manager 必须提供 start/stop/status");
    }
    if (adapter && typeof adapter.start !== "function") {
      throw new TypeError("adapter 必须提供 start");
    }
    this.manager = manager;
    this._standaloneAdapter = adapter;
    this.bridgeId = bridgeId;
    this.instanceId =
      instanceId ?? manager?.instanceId ?? adapter?.instanceId ?? "legacy-napcat";
    this.moduleId = moduleId ?? manager?.moduleId ?? "onebot";
    this.namespace = namespace;
    this.platform = platform;
    this.accountId = accountId;
    this.accountIdFor = accountIdFor;
    this.logger = logger;
    this._onLegacyEvent = onLegacyEvent;
    this._ingress = ingress;
    this._router = router;
    this._sink = null;
    this._started = false;
    this._lastError = null;
    this._friendRequestIdle = null;
    if (ingress) this._buildSink();
  }

  get adapter() {
    if (this.manager) {
      return this.manager.adapter ?? this.manager.primary ?? null;
    }
    return this._standaloneAdapter;
  }

  /** 当前承载连接与发送的桥对象（旧模式为 adapter，管理模式为 Fleet）。 */
  get bridge() {
    if (this.manager) return this.manager.primary;
    return this._standaloneAdapter;
  }

  _instanceEpoch() {
    const epoch = this.adapter?.processEpoch;
    return Number.isInteger(epoch) && epoch >= 0 ? epoch : 0;
  }

  _buildSink() {
    this._sink = createLegacyEventSink({
      ingress: this._ingress,
      router: this._router,
      bridgeId: this.bridgeId,
      instanceId: this.instanceId,
      instanceEpoch: this._instanceEpoch(),
      accountId: this.accountId,
      accountIdFor: this.accountIdFor,
      platform: this.platform,
      namespace: this.namespace,
      onLegacyEvent: async (legacyEvent, built) => {
        if (typeof this._onLegacyEvent === "function") {
          return this._onLegacyEvent(legacyEvent, built);
        }
        return built;
      },
    });
  }

  /**
   * 绑定 Ingress/Router；可重复调用以替换接收端（不重建连接）。
   */
  setIngress({ ingress, router = null, onLegacyEvent = null, accountIdFor = null } = {}) {
    if (!ingress || typeof ingress.acceptStandard !== "function") {
      throw new TypeError("ingress 必须提供 acceptStandard");
    }
    this._ingress = ingress;
    this._router = router;
    if (typeof onLegacyEvent === "function") this._onLegacyEvent = onLegacyEvent;
    if (typeof accountIdFor === "function") this.accountIdFor = accountIdFor;
    this._buildSink();
    return this;
  }

  async start({ ingress = null, router = null, onLegacyEvent = null, accountIdFor = null } = {}) {
    if (ingress || router) {
      this.setIngress({ ingress: ingress ?? this._ingress, router, onLegacyEvent, accountIdFor });
    }
    if (!this._sink) {
      throw new TypeError("OneBotClientModule 启动前需要 Ingress");
    }
    if (this.manager && typeof this.manager.setStandardEventSink === "function") {
      this.manager.setStandardEventSink(this._sink);
      const result = await this.manager.start(null);
      this._started = true;
      return result;
    }
    if (this.manager) {
      this.manager.start?.(this._sink);
      this._started = true;
      return this.status();
    }
    const result = await this._standaloneAdapter.start((event) =>
      this._sink(event),
    );
    this._started = true;
    return result;
  }

  async stop() {
    this._started = false;
    if (this.manager) return this.manager.stop();
    return this._standaloneAdapter.stop();
  }

  async fence() {
    const bridge = this.bridge;
    if (bridge && typeof bridge.fence === "function") return bridge.fence();
    return false;
  }

  async drain(options = {}) {
    const bridge = this.bridge;
    if (bridge && typeof bridge.drain === "function") return bridge.drain(options);
    return { ok: false, code: "BRIDGE_DRAIN_UNSUPPORTED", message: "当前桥不支持 drain" };
  }

  status() {
    if (this.manager && typeof this.manager.status === "function") {
      return this.manager.status();
    }
    return this.adapter?.status?.() ?? { state: "unknown" };
  }

  capabilities() {
    if (this.manager && typeof this.manager.capabilities === "function") {
      return this.manager.capabilities();
    }
    return this.adapter?.interactionCapabilities?.() ?? null;
  }

  registration(platformAccountId = null) {
    const accountId =
      this.accountId ??
      (typeof platformAccountId === "string" && platformAccountId.trim() !== ""
        ? platformAccountId
        : null);
    return {
      bridgeId: this.bridgeId,
      instanceId: this.instanceId,
      instanceEpoch: this._instanceEpoch(),
      platform: this.platform,
      namespace: this.namespace ?? "default",
      ...(platformAccountId && accountId
        ? {
            accounts: { [platformAccountId]: accountId },
            accountIds: [accountId],
          }
        : {}),
    };
  }

  /**
   * 模块主动上报标准事件。只调用 Ingress（通过 Manager/Fleet 绑定），不写
   * 账本、不发送；accepted 后按 kind 交给 Router。
   */
  async reportStandardEvent(reported, { admission = {}, conversion = {} } = {}) {
    if (!this._ingress) {
      return {
        ok: false,
        code: "BRIDGE_MODULE_NO_INGRESS",
        retryable: false,
        message: "模块尚未绑定 Ingress",
      };
    }
    const registration = this.registration(reported?.platformAccountId ?? null);
    const result = await this._ingress.acceptStandard(reported, {
      registration,
      admission: {
        ...admission,
        ...(admission.accountId === undefined && this.accountId
          ? { accountId: this.accountId }
          : {}),
      },
      conversion,
      adapter: this.adapter,
    });
    if (
      result?.ok === true &&
      result.value.status === "accepted" &&
      this._router &&
      typeof this._router.dispatch === "function"
    ) {
      let legacyEvent = null;
      try {
        legacyEvent = standardEventToLegacyEvent(
          result.value.standardEvent,
          conversion,
        );
      } catch {
        legacyEvent = result.value.standardEvent;
      }
      await this._router.dispatch({
        standardEvent: result.value.standardEvent,
        legacyEvent,
        eventId: result.value.eventId,
      });
    }
    return result;
  }

  /**
   * 受控操作入口（供 Gateway 使用）；发送一律委托现有 adapter/Fleet 实现。
   */
  async execute(operation, ...args) {
    if (typeof operation !== "string" || operation.trim() === "") {
      return {
        ok: false,
        status: "failed",
        code: "BRIDGE_OPERATION_UNSUPPORTED",
        message: "operation 必须是非空字符串",
        retryable: false,
      };
    }
    const bridge = this.bridge;
    if (operation === "status") {
      return { ok: true, status: "ok", value: this.status() };
    }
    if (operation === "target") {
      if (bridge && typeof bridge.target === "function") {
        try {
          return { ok: true, status: "ok", value: bridge.target() };
        } catch (error) {
          return failureFromError(error, "BRIDGE_TARGET_FAILED");
        }
      }
      return {
        ok: false,
        status: "failed",
        code: "BRIDGE_OPERATION_UNSUPPORTED",
        message: "当前桥不支持 target",
        retryable: false,
      };
    }
    const spec = OPERATIONS.get(operation);
    if (!spec) {
      return {
        ok: false,
        status: "failed",
        code: "BRIDGE_OPERATION_UNSUPPORTED",
        message: `不支持的操作 ${operation}`,
        retryable: false,
      };
    }
    const fn = bridge?.[spec.method];
    if (typeof fn !== "function") {
      return {
        ok: false,
        status: "failed",
        code: "BRIDGE_OPERATION_UNSUPPORTED",
        message: `当前桥不支持 ${spec.method}`,
        retryable: false,
      };
    }
    try {
      const value = await fn.apply(bridge, args.slice(0, spec.args));
      return { ok: true, status: spec.status, value };
    } catch (error) {
      return failureFromError(error, "BRIDGE_OPERATION_FAILED");
    }
  }

  setFriendRequestHandler(handler) {
    if (this.manager && typeof this.manager.setFriendRequestHandler === "function") {
      return this.manager.setFriendRequestHandler(handler);
    }
    if (typeof this.adapter?.setFriendRequestHandler === "function") {
      return this.adapter.setFriendRequestHandler(handler);
    }
    return false;
  }

  decideFriendRequest(options) {
    if (this.manager && typeof this.manager.decideFriendRequest === "function") {
      return this.manager.decideFriendRequest(options);
    }
    return this.adapter?.decideFriendRequest?.(options);
  }

  get supportsFriendRequests() {
    if (this.manager && typeof this.manager.supportsFriendRequests === "boolean") {
      return this.manager.supportsFriendRequests;
    }
    return this.adapter?.supportsFriendRequests === true;
  }

  get started() {
    return this._started;
  }
}
