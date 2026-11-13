/**
 * 平台互动能力声明。
 *
 * 能力必须与 adapter 的真实方法一致：
 * - OneBot 侧的 typing/recall/poke/reaction 全部是 NapCat 扩展，不是通用
 *   OneBot 11 标准；声明里必须保留 implementation="napcat" 与明确 label，
 *   不能让上层把“支持”误当成任意 OneBot 实现都支持。
 * - 官方 QQ 没有这些动作，声明为 unsupported，由上层转成 unavailable，
 *   不得伪造成功、等待超时或降级成普通消息。
 * - 声明只描述“动作存在”，不代表真实账号已验证；真实平台证据单独记录。
 */

export const NAPCAT_IMPLEMENTATION = "napcat";
export const NAPCAT_LABEL = "NapCat 扩展（非 OneBot 标准）";

const ACTION_SCOPES = Object.freeze(["private", "group"]);

/**
 * @param {object} input
 * @param {string} input.action 真实 API action 名
 * @param {string} [input.implementation]
 * @param {string} [input.label]
 * @param {readonly string[]} [input.scopes] 真实支持的会话类型
 * @returns {Readonly<object>}
 */
export function supportedCapability({
  action,
  implementation = NAPCAT_IMPLEMENTATION,
  label = NAPCAT_LABEL,
  scopes = ACTION_SCOPES,
} = {}) {
  if (typeof action !== "string" || !action.trim()) {
    throw new TypeError("能力声明需要非空 action");
  }
  return Object.freeze({
    supported: true,
    action: action.trim(),
    implementation,
    label,
    reason: null,
    scopes: Object.freeze([...scopes]),
  });
}

/**
 * @param {string} reason 诚实的不支持原因
 * @param {object} [input]
 * @returns {Readonly<object>}
 */
export function unsupportedCapability(reason, { implementation = null, label = "", scopes = [] } = {}) {
  if (typeof reason !== "string" || !reason.trim()) {
    throw new TypeError("不支持的能力必须给出原因");
  }
  return Object.freeze({
    supported: false,
    action: null,
    implementation,
    label,
    reason: reason.trim(),
    scopes: Object.freeze([...scopes]),
  });
}

/**
 * @param {object} declarations
 * @returns {Readonly<object>}
 */
export function interactionCapabilities(declarations = {}) {
  const missing = (name) => unsupportedCapability(`${name}_unavailable`);
  return Object.freeze({
    typing: declarations.typing ?? missing("typing"),
    recall: declarations.recall ?? missing("recall"),
    poke: declarations.poke ?? missing("poke"),
    reaction: declarations.reaction ?? missing("reaction"),
  });
}

/**
 * 能力是否覆盖给定会话类型。未声明 scopes 时不放行任何会话，避免把
 * 单聊能力误用于群聊。
 *
 * @param {object|null} capability
 * @param {"private"|"group"|string|null} scope
 * @returns {boolean}
 */
export function capabilityAllows(capability, scope) {
  if (!capability || capability.supported !== true) return false;
  if (typeof scope !== "string" || !scope) return false;
  return Array.isArray(capability.scopes) && capability.scopes.includes(scope);
}
