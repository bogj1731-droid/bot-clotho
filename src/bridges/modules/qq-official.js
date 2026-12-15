/**
 * QQ 官方 Bot Bridge 模块包装。
 *
 * 包装现有同进程 QQAdapter，持有同一连接（不新建第二条连接/网关会话）。
 * 模块只暴露生命周期、标准事件上报与受控发送；不写账本、不去重、不做互动
 * 决策，事件经 Manager/Fleet → Ingress → Router 入站。
 *
 * 注意：本阶段 QQ moduleId 不写入 MODULE_IDS/注册表，也不能声称已注册。
 */
import { QQAdapter } from "../../adapters/qq.js";
import { standardEventToLegacyEvent } from "../contract-v1/events.js";
import { createLegacyEventSink } from "../../compat/bridge-ingress.js";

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
  return TRANSPORT_ERROR_HINT.test(String(error?.code ?? ""));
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

export class QqOfficialModule {
  constructor({
    adapter = null,
    getConfig = null,
    logger = console,
    guardSend = null,
    fetch: fetchImpl = undefined,
    socketFactory = undefined,
    timers = undefined,
    random = undefined,
    bridgeId = "qq-official",
    instanceId = "legacy-qq",
    moduleId = "qq-official",
    namespace = null,
    platform = "qq",
    accountId = null,
    accountIdFor = null,
    ingress = null,
    router = null,
    onLegacyEvent = null,
  } = {}) {
    if (adapter === null) {
      if (typeof getConfig !== "function") {
        throw new TypeError("QqOfficialModule 需要 adapter 或 getConfig");
      }
      adapter = new QQAdapter({
        getConfig,
        logger,
        guardSend,
        ...(fetchImpl !== undefined ? { fetch: fetchImpl } : {}),
        ...(socketFactory !== undefined ? { socketFactory } : {}),
        ...(timers !== undefined ? { timers } : {}),
        ...(random !== undefined ? { random } : {}),
      });
    } else if (typeof adapter.start !== "function") {
      throw new TypeError("adapter 必须提供 start");
    }
    this.adapter = adapter;
    this.logger = logger;
    this.bridgeId = bridgeId;
    this.instanceId = instanceId;
    this.moduleId = moduleId;
    this.namespace = namespace;
    this.platform = platform;
    this.accountId = accountId;
    this.accountIdFor = accountIdFor;
    this._onLegacyEvent = onLegacyEvent;
    this._ingress = ingress;
    this._router = router;
    this._sink = null;
    this._started = false;
    if (ingress) this._buildSink();
  }

  _buildSink() {
    this._sink = createLegacyEventSink({
      ingress: this._ingress,
      router: this._router,
      bridgeId: this.bridgeId,
      instanceId: this.instanceId,
      instanceEpoch: 0,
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

  _enrichEvent(event) {
    if (!event || typeof event !== "object") return event;
    const route = event.fact?.route ?? event.route ?? {};
    const existing =
      event.target && typeof event.target === "object" ? event.target : {};
    return {
      ...event,
      target: {
        ...existing,
        instanceId: existing.instanceId ?? this.instanceId,
        moduleId: existing.moduleId ?? this.moduleId,
        namespace:
          existing.namespace ?? route.namespace ?? this.namespace ?? "default",
        accountId:
          existing.accountId ?? this.accountId ?? route.botAccountId ?? null,
        generation:
          existing.generation ??
          (Number.isInteger(this.adapter.connectionGeneration)
            ? this.adapter.connectionGeneration
            : 0),
        epoch: existing.epoch ?? 0,
      },
    };
  }

  async start({ ingress = null, router = null, onLegacyEvent = null, accountIdFor = null } = {}) {
    if (ingress || router) {
      this.setIngress({ ingress: ingress ?? this._ingress, router, onLegacyEvent, accountIdFor });
    }
    if (!this._sink) {
      throw new TypeError("QqOfficialModule 启动前需要 Ingress");
    }
    const result = await this.adapter.start(async (event) =>
      this._sink(this._enrichEvent(event)),
    );
    this._started = true;
    return result;
  }

  async stop() {
    this._started = false;
    return this.adapter.stop();
  }

  async fence() {
    if (typeof this.adapter.fence === "function") return this.adapter.fence();
    return false;
  }

  async drain(options = {}) {
    if (typeof this.adapter.drain === "function") return this.adapter.drain(options);
    return { ok: false, code: "BRIDGE_DRAIN_UNSUPPORTED", message: "当前 adapter 不支持 drain" };
  }

  status() {
    return this.adapter.status();
  }

  capabilities() {
    return this.adapter.interactionCapabilities?.() ?? null;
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
      instanceEpoch: 0,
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

  async execute(operation, ...args) {
    if (operation === "status") {
      return { ok: true, status: "ok", value: this.status() };
    }
    if (operation === "send") {
      try {
        const value = await this.adapter.send(args[0], args[1]);
        return { ok: true, status: "sent", value };
      } catch (error) {
        return failureFromError(error, "BRIDGE_SEND_FAILED");
      }
    }
    if (operation === "like") {
      if (typeof this.adapter.like !== "function") {
        return {
          ok: false,
          status: "failed",
          code: "BRIDGE_OPERATION_UNSUPPORTED",
          message: "当前 adapter 不支持 like",
          retryable: false,
        };
      }
      try {
        const value = await this.adapter.like(args[0], args[1]);
        return { ok: true, status: "ok", value };
      } catch (error) {
        return failureFromError(error, "BRIDGE_OPERATION_FAILED");
      }
    }
    return {
      ok: false,
      status: "failed",
      code: "BRIDGE_OPERATION_UNSUPPORTED",
      message: `QQ 模块不支持操作 ${String(operation)}`,
      retryable: false,
    };
  }

  setFriendRequestHandler(handler) {
    if (typeof this.adapter.setFriendRequestHandler === "function") {
      return this.adapter.setFriendRequestHandler(handler);
    }
    return false;
  }

  decideFriendRequest(options) {
    return this.adapter.decideFriendRequest?.(options);
  }

  get supportsFriendRequests() {
    return this.adapter.supportsFriendRequests === true;
  }

  get started() {
    return this._started;
  }
}
