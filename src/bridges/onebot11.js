/**
 * OneBot 11 标准最小 profile 工厂（P2/P3）。
 *
 * 只声明 OneBot 11 基础：登录账号核验、私聊/群聊文本与图片发送，以及
 * 共享 adapter 已能标准化的消息/通知输入。NapCat 的 typing/poke/reaction/
 * history/qzone/好友审批等扩展不在这里继承。
 *
 * 声明只是实现边界，不是真实后端可用证明：上游版本与正文仍未锁定，
 * 证据停留在批准方案的官方索引摘要 + 合成假 socket。
 */
import {
  MODULE_IDS,
  createBridgeProfile,
  supportedBridgeCapability,
  unsupportedBridgeCapability,
  unknownBridgeCapability,
} from "./contract.js";

export const ONEBOT11_IMPLEMENTATION = "onebot11";

const ALTERNATIVE_MODULES = Object.freeze([MODULE_IDS.LUCKYLILLIA, MODULE_IDS.LAGRANGE]);

function profileEvidence(source, backendVersion) {
  return Object.freeze({
    backendVersion: backendVersion ?? null,
    source: String(source),
    verification: "synthetic_not_real",
  });
}

/**
 * @param {object} input
 * @param {"luckylillia"|"lagrange"} input.moduleId
 * @param {string} input.label
 * @param {string} input.source 官方公开索引来源（不声称读过正文）
 * @param {string|null} [input.backendVersion]
 * @param {readonly string[]} [input.constraints]
 * @returns {Readonly<object>}
 */
export function createStandardOneBot11Profile({
  moduleId,
  label,
  source,
  backendVersion = null,
  constraints = [],
} = {}) {
  if (!ALTERNATIVE_MODULES.includes(moduleId)) {
    throw new TypeError(`OneBot 11 标准 profile 只用于替代后端：${moduleId}`);
  }
  if (typeof source !== "string" || !source.trim()) {
    throw new TypeError(`OneBot 11 profile ${moduleId} 必须记录证据来源`);
  }
  const evidence = profileEvidence(source, backendVersion);
  const baseConstraints = [
    "仅依据批准方案中的官方公开索引摘要；未读取上游正文，未锁定上游版本",
    "仅合成假 socket 验证，未连接真实后端/账号",
    ...constraints.map(String),
  ];
  const withBase = (...extra) => [...baseConstraints, ...extra];

  return createBridgeProfile({
    moduleId,
    label,
    transport: Object.freeze({ mode: "forward-ws", authentication: "bearer" }),
    interaction: {
      typing: unsupportedBridgeCapability(`${moduleId}_typing_not_in_onebot11_standard`, {
        implementation: ONEBOT11_IMPLEMENTATION,
        label: `${label} OneBot 11 typing（不支持）`,
        scopes: [],
        evidence,
        constraints: withBase("OneBot 11 标准没有 typing 动作", "不继承 NapCat set_input_status"),
      }),
      recall: unknownBridgeCapability(`${moduleId}_recall_message_id_domain_unverified`, {
        implementation: ONEBOT11_IMPLEMENTATION,
        label: `${label} OneBot 11 撤回（ID 域未验证）`,
        scopes: ["private", "group"],
        evidence,
        constraints: withBase(
          "delete_msg 的 message_id 类型/所属 ID 域未验证",
          "首版不启用撤回/引用",
        ),
      }),
      poke: unsupportedBridgeCapability(`${moduleId}_poke_not_in_onebot11_standard`, {
        implementation: ONEBOT11_IMPLEMENTATION,
        label: `${label} OneBot 11 poke（不支持）`,
        scopes: [],
        evidence,
        constraints: withBase("不继承 NapCat friend_poke/group_poke"),
      }),
      reaction: unsupportedBridgeCapability(`${moduleId}_reaction_not_in_onebot11_standard`, {
        implementation: ONEBOT11_IMPLEMENTATION,
        label: `${label} OneBot 11 reaction（不支持）`,
        scopes: [],
        evidence,
        constraints: withBase("不继承 NapCat set_msg_emoji_like"),
      }),
    },
    text: supportedBridgeCapability({
      action: "send_private_msg/send_group_msg",
      implementation: ONEBOT11_IMPLEMENTATION,
      label: `${label} OneBot 11 文本消息`,
      scopes: ["private", "group"],
      evidence,
      constraints: withBase("标准数组消息段", "真实平台未验证"),
    }),
    image: supportedBridgeCapability({
      action: "send_private_msg/send_group_msg (image segment)",
      implementation: ONEBOT11_IMPLEMENTATION,
      label: `${label} OneBot 11 图片段（发送前 hydrate）`,
      scopes: ["private", "group"],
      evidence,
      constraints: withBase(
        "图片由现有 ResourceAuthority 发送前 hydrate；profile 不添加私有格式转换",
        "真实图片格式/大小限制未验证",
      ),
    }),
    history: unknownBridgeCapability(`${moduleId}_history_not_in_verified_baseline`, {
      implementation: ONEBOT11_IMPLEMENTATION,
      label: `${label} OneBot 11 历史（未验证）`,
      scopes: ["private", "group"],
      evidence,
      constraints: withBase("首版禁止自动历史回灌"),
    }),
    qzone: unsupportedBridgeCapability(`${moduleId}_qzone_not_in_onebot11_standard`, {
      implementation: ONEBOT11_IMPLEMENTATION,
      label: `${label} 空间扩展（不继承）`,
      scopes: [],
      evidence,
      constraints: withBase("空间只允许现有 NapCat/Qzone Edge 边界"),
    }),
    friendRequests: unknownBridgeCapability(
      `${moduleId}_friend_request_approval_unverified`,
      {
        implementation: ONEBOT11_IMPLEMENTATION,
        label: `${label} 好友请求（入站事实可标准化，审批未验证）`,
        scopes: ["private"],
        evidence,
        constraints: withBase(
          "入站 request 事实可由共享标准化处理",
          "批准/拒绝动作未验证，不声明可用",
        ),
      },
    ),
    allowedActions: [],
    accountVerification: "required",
    evidence,
  });
}
