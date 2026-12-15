/**
 * Bridge API v1 与旧 Ingress/批处理之间的兼容门面。
 *
 * 本模块只做形状转换与顺序编排：
 * - 不写账本、不生成 eventId、不分配去重键、不调用任何平台发送；
 * - 旧路径（缺少原生 platformEventId 的消息）原样保留，不合成强键；
 * - 只有 Ingress 返回 accepted 的事实才进入 Router/批处理。
 */
import { legacyEventToStandardEvent } from "../bridges/contract-v1/events.js";

const FALLBACK_CODES = new Set([
  "BRIDGE_LEGACY_MESSAGE_ID_MISSING",
  "BRIDGE_LEGACY_KIND_UNSUPPORTED",
  "BRIDGE_LEGACY_TARGET_MISSING",
]);

function factOf(legacyEvent) {
  if (!legacyEvent || typeof legacyEvent !== "object") return null;
  const fact = legacyEvent.fact ?? legacyEvent;
  return fact && typeof fact === "object" ? fact : null;
}

function routeOf(fact) {
  const route = fact?.route;
  return route && typeof route === "object" ? route : null;
}

function resolveAccountId(options, platformAccountId, legacyEvent) {
  if (typeof options.accountIdFor === "function") {
    const resolved = options.accountIdFor(platformAccountId, legacyEvent);
    if (typeof resolved === "string" && resolved.trim() !== "") return resolved;
  }
  if (typeof options.accountId === "string" && options.accountId.trim() !== "") {
    return options.accountId;
  }
  return typeof platformAccountId === "string" && platformAccountId.trim() !== ""
    ? platformAccountId
    : null;
}

function errorResult(error, fallbackCode = "BRIDGE_STANDARD_EVENT_INVALID") {
  const code =
    typeof error?.code === "string" && error.code ? error.code : fallbackCode;
  return {
    ok: false,
    code,
    retryable: false,
    message: String(error?.message ?? error),
  };
}

/**
 * 由旧事件构造标准上报载荷（纯函数，不写账本）。
 *
 * @returns {{ok: true, value: {reported: object, registration: object, admission: object, conversion: object, context: object}} | {ok: false, code: string, message: string, fallback?: boolean}}
 */
export function buildLegacyStandardPayload(legacyEvent, options = {}) {
  const fact = factOf(legacyEvent);
  if (fact === null) {
    return {
      ok: false,
      code: "BRIDGE_LEGACY_KIND_UNSUPPORTED",
      message: "旧事件缺少 fact",
      fallback: true,
    };
  }
  const route = routeOf(fact);
  if (route === null) {
    return {
      ok: false,
      code: "BRIDGE_LEGACY_KIND_UNSUPPORTED",
      message: "旧事件缺少 route",
      fallback: true,
    };
  }
  const target =
    legacyEvent && typeof legacyEvent === "object" && legacyEvent.target &&
    typeof legacyEvent.target === "object"
      ? legacyEvent.target
      : {};
  const platformAccountId = route.botAccountId;
  const accountId = resolveAccountId(options, platformAccountId, legacyEvent);
  if (accountId === null) {
    return {
      ok: false,
      code: "BRIDGE_ACCOUNT_UNRESOLVED",
      message: "无法解析内部 accountId",
    };
  }
  const bridgeId =
    typeof options.bridgeId === "string" && options.bridgeId.trim() !== ""
      ? options.bridgeId
      : "bridge-v1";
  const instanceId =
    typeof target.instanceId === "string" && target.instanceId.trim() !== ""
      ? target.instanceId
      : typeof options.instanceId === "string" && options.instanceId.trim() !== ""
        ? options.instanceId
        : "legacy-adapter";
  const instanceEpoch =
    Number.isInteger(target.epoch) && target.epoch >= 0
      ? target.epoch
      : Number.isInteger(options.instanceEpoch) && options.instanceEpoch >= 0
        ? options.instanceEpoch
        : 0;
  const namespace =
    typeof target.namespace === "string" && target.namespace.trim() !== ""
      ? target.namespace
      : typeof options.namespace === "string" && options.namespace.trim() !== ""
        ? options.namespace
        : route.namespace;
  const platform =
    typeof options.platform === "string" && options.platform.trim() !== ""
      ? options.platform
      : route.platform;

  const context = {
    bridgeId,
    instanceId,
    instanceEpoch,
    accountId,
    platform,
    namespace,
  };
  let reported;
  try {
    reported = legacyEventToStandardEvent(fact, context);
  } catch (error) {
    const result = errorResult(error, "BRIDGE_STANDARD_EVENT_INVALID");
    if (FALLBACK_CODES.has(result.code)) result.fallback = true;
    return result;
  }
  const registration = {
    bridgeId,
    instanceId,
    instanceEpoch,
    platform,
    namespace,
    accounts: { [platformAccountId]: accountId },
  };
  const conversion =
    fact.epoch !== undefined || fact.sequence !== undefined
      ? { epoch: fact.epoch, sequence: fact.sequence }
      : options.conversion ?? {};
  return {
    ok: true,
    value: {
      reported,
      registration,
      admission: { accountId },
      conversion,
      context,
    },
  };
}

/**
 * 包装同进程 adapter 的事件回调。
 *
 * - 有原生 platformEventId 的消息转成标准上报载荷交给 onStandard；
 * - 缺少原生 ID 时不合成强键，交回 onLegacyFallback / 旧路径；
 * - 不修改 adapter 连接、不写账本、不生成 eventId、不发送。
 *
 * @param {object} options
 * @param {object} options.adapter 现有同进程 adapter（OneBotAdapter/QQAdapter）
 * @param {(payload: {reported: object, registration: object, admission: object, conversion: object}) => any} options.onStandard
 * @param {(legacyEvent: object) => any} [options.onLegacyFallback]
 * @param {(error: object, context: object) => any} [options.onRejected]
 */
export function createLegacyAdapterIngress({
  adapter,
  bridgeId,
  instanceId = null,
  instanceEpoch = 0,
  accountId = null,
  accountIdFor = null,
  platform = null,
  namespace = null,
  onStandard,
  onLegacyFallback = null,
  onRejected = null,
} = {}) {
  if (!adapter || typeof adapter !== "object") {
    throw new TypeError("adapter 必须是现有同进程 adapter 实例");
  }
  if (typeof onStandard !== "function") {
    throw new TypeError("onStandard 必须是函数");
  }
  const baseOptions = {
    bridgeId,
    instanceId,
    instanceEpoch,
    accountId,
    accountIdFor,
    platform,
    namespace,
  };
  let previous = null;
  let attached = false;

  const onMessage = async (legacyEvent) => {
    const built = buildLegacyStandardPayload(legacyEvent, baseOptions);
    if (!built.ok) {
      if (built.fallback === true && typeof onLegacyFallback === "function") {
        return onLegacyFallback(legacyEvent);
      }
      if (typeof onRejected === "function") {
        try {
          onRejected(built, legacyEvent);
        } catch {
          // 观察回调失败不影响旧路径。
        }
      }
      return built;
    }
    try {
      return await onStandard(built.value);
    } catch (error) {
      const result = errorResult(error, "BRIDGE_STANDARD_CALLBACK_FAILED");
      if (typeof onRejected === "function") {
        try {
          onRejected(result, legacyEvent);
        } catch {
          // 观察回调失败不影响返回结果。
        }
      }
      return result;
    }
  };

  return {
    adapter,
    onMessage,
    /** 替换 adapter 当前回调；保留旧回调以便 detach 恢复。 */
    attach() {
      if (attached) return this;
      previous =
        typeof adapter._onMessage === "function" ? adapter._onMessage : null;
      adapter._onMessage = onMessage;
      attached = true;
      return this;
    },
    /** 恢复 attach 前的回调（不关闭连接）。 */
    detach() {
      if (!attached) return this;
      adapter._onMessage = previous;
      attached = false;
      return this;
    },
    get attached() {
      return attached;
    },
  };
}

/**
 * 仅对 accepted 的事实调用 batcher.enqueue。
 *
 * 不负责采集授权与账本登记；调用方必须传入 Ingress 的结果状态。
 */
export function feedLegacyBatcher({
  batcher,
  legacyEvent,
  adapter = null,
  status = "accepted",
} = {}) {
  if (!batcher || typeof batcher.enqueue !== "function") {
    throw new TypeError("batcher 必须提供 enqueue(event, context)");
  }
  if (!legacyEvent || typeof legacyEvent !== "object") {
    throw new TypeError("legacyEvent 必须是对象");
  }
  if (status !== "accepted") {
    return { ok: true, enqueued: false, reason: "not_accepted", status };
  }
  return batcher.enqueue(legacyEvent, { adapter });
}

/**
 * 旧事件 -> 标准 Ingress 的接收端（Manager/Fleet 与模块的统一入站入口）。
 *
 * 只在 acceptStandard 返回 accepted 时调用 router.dispatch；dispatch 传入
 * 原始富事件（保留 fact/target/interactionEligible），不修改平台事实。
 */
export function createLegacyEventSink({
  ingress,
  router = null,
  bridgeId = "bridge-v1",
  instanceId = "legacy-adapter",
  instanceEpoch = 0,
  accountId = null,
  accountIdFor = null,
  platform = null,
  namespace = null,
  onStandard = null,
  onLegacyEvent = null,
  onRejected = null,
} = {}) {
  if (
    onStandard === null &&
    (!ingress || typeof ingress.acceptStandard !== "function")
  ) {
    throw new TypeError("sink 需要 ingress.acceptStandard 或 onStandard");
  }
  const baseOptions = {
    bridgeId,
    instanceId,
    instanceEpoch,
    accountId,
    accountIdFor,
    platform,
    namespace,
  };

  const accept = async (legacyEvent) => {
    const built = buildLegacyStandardPayload(legacyEvent, baseOptions);
    if (!built.ok) {
      if (built.fallback === true && typeof onLegacyEvent === "function") {
        return onLegacyEvent(legacyEvent, built);
      }
      if (typeof onRejected === "function") {
        try {
          onRejected(built, legacyEvent);
        } catch {
          // 观察回调失败不影响结果。
        }
      }
      return built;
    }
    const payload = built.value;
    if (typeof onStandard === "function") {
      return onStandard(payload, legacyEvent);
    }
    let result;
    try {
      result = await ingress.acceptStandard(payload.reported, {
        registration: payload.registration,
        admission: payload.admission,
        conversion: payload.conversion,
        adapter: null,
      });
    } catch (error) {
      return errorResult(error, "BRIDGE_STANDARD_EVENT_INVALID");
    }
    if (
      result?.ok === true &&
      result.value.status === "accepted" &&
      router &&
      typeof router.dispatch === "function"
    ) {
      await router.dispatch({
        standardEvent: result.value.standardEvent,
        legacyEvent,
        eventId: result.value.eventId,
      });
    }
    return result;
  };

  return Object.assign(accept, { baseOptions });
}
