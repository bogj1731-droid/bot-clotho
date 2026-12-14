/**
 * Bridge 能力约定（P1 最小实现）。
 *
 * 这里只定义“实现声明的能力”，不代表真实账号已验证：
 * - support 三态与旧的 interactionCapabilities 并存：旧消费者继续读取
 *   {supported, action, scopes}，管理/状态侧可读取 support/evidence。
 * - 声明与连接状态、权限、真实验证程度分开；未实现的后端只能声明 unknown，
 *   不能继承 NapCat 的扩展动作。
 * - 默认实例仍由 legacy config.onebot 投影，不在这里读取配置或启动连接。
 */
import {
  interactionCapabilities,
  supportedCapability,
  unsupportedCapability,
} from "../adapters/interaction-capabilities.js";

export const MODULE_IDS = Object.freeze({
  NAPCAT: "napcat",
  LUCKYLILLIA: "luckylillia",
  LAGRANGE: "lagrange",
});

export const SUPPORT = Object.freeze({
  SUPPORTED: "supported",
  UNSUPPORTED: "unsupported",
  UNKNOWN: "unknown",
});

const INTERACTION_KEYS = Object.freeze(["typing", "recall", "poke", "reaction"]);

function freezeEvidence(evidence) {
  if (!evidence) return null;
  return Object.freeze({
    backendVersion: evidence.backendVersion ?? null,
    source: String(evidence.source ?? ""),
    verification: String(evidence.verification ?? "not_verified"),
  });
}

/**
 * 单一能力的完整声明。success/support 必须与实际 adapter 方法一致。
 *
 * @param {object} input
 * @param {"supported"|"unsupported"|"unknown"} [input.support]
 * @param {string|null} [input.action]
 * @param {string|null} [input.implementation]
 * @param {string} [input.label]
 * @param {string|null} [input.reason]
 * @param {readonly string[]} [input.scopes]
 * @param {object|null} [input.evidence]
 * @param {readonly string[]} [input.constraints]
 * @returns {Readonly<object>}
 */
export function bridgeCapability({
  support = SUPPORT.UNKNOWN,
  action = null,
  implementation = null,
  label = "",
  reason = null,
  scopes = [],
  evidence = null,
  constraints = [],
} = {}) {
  if (!Object.values(SUPPORT).includes(support)) {
    throw new TypeError(`未知的能力状态：${support}`);
  }
  if (support === SUPPORT.SUPPORTED && (typeof action !== "string" || !action.trim())) {
    throw new TypeError("supported 能力必须有非空 action");
  }
  if (support !== SUPPORT.SUPPORTED && (typeof reason !== "string" || !reason.trim())) {
    throw new TypeError(`${support} 能力必须给出原因`);
  }
  return Object.freeze({
    support,
    action: action === null ? null : String(action).trim(),
    implementation: implementation === null ? null : String(implementation),
    label: String(label ?? ""),
    reason: reason === null ? null : String(reason).trim(),
    scopes: Object.freeze([...scopes].map(String)),
    evidence: freezeEvidence(evidence),
    constraints: Object.freeze([...constraints].map(String)),
  });
}

export function supportedBridgeCapability(options = {}) {
  return bridgeCapability({ ...options, support: SUPPORT.SUPPORTED });
}

export function unsupportedBridgeCapability(reason, options = {}) {
  return bridgeCapability({ ...options, support: SUPPORT.UNSUPPORTED, reason });
}

export function unknownBridgeCapability(reason, options = {}) {
  return bridgeCapability({ ...options, support: SUPPORT.UNKNOWN, reason });
}

function legacyDeclaration(capability) {
  if (capability.support === SUPPORT.SUPPORTED) {
    return supportedCapability({
      action: capability.action,
      implementation: capability.implementation ?? undefined,
      label: capability.label || undefined,
      scopes: capability.scopes,
    });
  }
  return unsupportedCapability(capability.reason ?? `${capability.support}_capability`, {
    implementation: capability.implementation,
    label: capability.label,
    scopes: capability.scopes,
  });
}

/** 把新声明转换成现有 gateway 读取的旧形状。 */
export function legacyInteractionCapabilities(interaction = {}) {
  const declarations = {};
  for (const key of INTERACTION_KEYS) {
    declarations[key] = legacyDeclaration(
      interaction[key] ?? unknownBridgeCapability(`${key}_unknown`),
    );
  }
  return interactionCapabilities(declarations);
}

/**
 * 静态 profile：能力声明 + 允许的扩展 action 白名单。
 * 不包含连接逻辑；传输仍由唯一 OneBotAdapter 负责。
 *
 * @param {object} input
 * @returns {Readonly<object>}
 */
export function createBridgeProfile({
  moduleId,
  label,
  transport = { mode: "forward-ws" },
  interaction = {},
  text,
  image,
  history,
  qzone,
  friendRequests,
  allowedActions = [],
  accountVerification = "required",
  evidence = null,
} = {}) {
  if (!Object.values(MODULE_IDS).includes(moduleId)) {
    throw new TypeError(`未知 moduleId：${moduleId}`);
  }
  const interactionTable = {};
  for (const key of INTERACTION_KEYS) {
    interactionTable[key] =
      interaction[key] ??
      unknownBridgeCapability(`${moduleId}_${key}_unknown`, { label, evidence });
  }
  const capabilityTable = Object.freeze({
    text:
      text ??
      unknownBridgeCapability(`${moduleId}_text_unknown`, { label, evidence }),
    image:
      image ??
      unknownBridgeCapability(`${moduleId}_image_unknown`, { label, evidence }),
    history:
      history ??
      unknownBridgeCapability(`${moduleId}_history_unknown`, { label, evidence }),
    qzone:
      qzone ??
      unknownBridgeCapability(`${moduleId}_qzone_unknown`, { label, evidence }),
    friendRequests:
      friendRequests ??
      unknownBridgeCapability(`${moduleId}_friend_request_unknown`, {
        label,
        evidence,
      }),
    ...interactionTable,
  });
  const allowed = new Set(allowedActions.map(String));

  return Object.freeze({
    moduleId,
    label: String(label ?? moduleId),
    transport: Object.freeze({ ...transport }),
    accountVerification,
    friendRequestsSupported: capabilityTable.friendRequests.support === SUPPORT.SUPPORTED,
    interaction: Object.freeze(interactionTable),
    allowedActions: Object.freeze([...allowed]),
    capabilities() {
      return Object.freeze({ ...capabilityTable });
    },
    interactionCapabilities() {
      return legacyInteractionCapabilities(interactionTable);
    },
    allowsAction(action) {
      return allowed.has(String(action));
    },
  });
}

/**
 * Bridge API v1 标准契约（纯函数）。旧能力声明/接口保持原样，新增入口独立导出，
 * 暂不改变现有 adapter/gateway 行为。
 */
export * as bridgeApiV1 from "./contract-v1/index.js";

export {
  BRIDGE_API_VERSION,
  BridgeContractError,
  createStandardEvent,
  admitStandardEvent,
  normalizeStandardSegments,
  standardEventDedupeKey,
  createCapabilitySet,
  combineCapabilities,
  createOperationRequest,
  checkOperationCapabilities,
  createOperationResult,
  gatewayDispositionForResult,
  mergeOperationResults,
} from "./contract-v1/index.js";
