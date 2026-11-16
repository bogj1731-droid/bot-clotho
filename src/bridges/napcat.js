/**
 * NapCat 的过渡 profile。
 *
 * P1 不搬传输代码：OneBotAdapter 继续承载连接/队列/发送，旧
 * config.onebot 经 manager 投影后注入。这里声明的扩展动作就是当前
 * adapter 已经实现、旧消费者正在使用的那一套，不新增 NapCat 能力。
 */
import {
  MODULE_IDS,
  createBridgeProfile,
  supportedBridgeCapability,
} from "./contract.js";

const evidence = {
  backendVersion: null,
  source: "src/adapters/onebot.js legacy NapCat profile",
  verification: "synthetic_not_real",
};

export const NAPCAT_EXTENSION_ACTIONS = Object.freeze([
  "set_input_status",
  "delete_msg",
  "friend_poke",
  "group_poke",
  "set_msg_emoji_like",
  "get_friend_msg_history",
  "get_group_msg_history",
  "send_qzone_msg",
  "get_cookies",
  "send_like",
  "set_friend_add_request",
]);

export const napcatProfile = createBridgeProfile({
  moduleId: MODULE_IDS.NAPCAT,
  label: "NapCat（OneBot 11 扩展）",
  transport: { mode: "forward-ws", evidence: "legacy config.onebot" },
  interaction: {
    typing: supportedBridgeCapability({
      action: "set_input_status",
      implementation: "napcat",
      label: "NapCat set_input_status（仅私聊）",
      scopes: ["private"],
      evidence,
      constraints: ["仅私聊", "best-effort，不改变发送结果"],
    }),
    recall: supportedBridgeCapability({
      action: "delete_msg",
      implementation: "napcat",
      label: "NapCat delete_msg",
      scopes: ["private", "group"],
      evidence,
    }),
    poke: supportedBridgeCapability({
      action: "friend_poke/group_poke",
      implementation: "napcat",
      label: "NapCat friend_poke / group_poke",
      scopes: ["private", "group"],
      evidence,
    }),
    reaction: supportedBridgeCapability({
      action: "set_msg_emoji_like",
      implementation: "napcat",
      label: "NapCat set_msg_emoji_like",
      scopes: ["private", "group"],
      evidence,
    }),
  },
  text: supportedBridgeCapability({
    action: "send_private_msg/send_group_msg",
    implementation: "napcat",
    label: "OneBot 11 文本消息",
    scopes: ["private", "group"],
    evidence,
  }),
  image: supportedBridgeCapability({
    action: "send_private_msg/send_group_msg (image segment)",
    implementation: "napcat",
    label: "OneBot 11 图片段（发送前 hydrate）",
    scopes: ["private", "group"],
    evidence,
    constraints: ["图片经现有 ResourceAuthority 发送前 hydrate"],
  }),
  history: supportedBridgeCapability({
    action: "get_friend_msg_history/get_group_msg_history",
    implementation: "napcat",
    label: "NapCat 消息历史",
    scopes: ["private", "group"],
    evidence,
  }),
  qzone: supportedBridgeCapability({
    action: "send_qzone_msg/get_cookies",
    implementation: "napcat",
    label: "NapCat 空间扩展（唯一 Qzone Edge 使用）",
    scopes: ["private"],
    evidence,
    constraints: ["Cookie 只在原内存边界使用，不写入状态/日志/导出"],
  }),
  friendRequests: supportedBridgeCapability({
    action: "set_friend_add_request",
    implementation: "napcat",
    label: "NapCat 好友请求处理",
    scopes: ["private"],
    evidence,
  }),
  allowedActions: NAPCAT_EXTENSION_ACTIONS,
  accountVerification: "readonly",
  evidence,
});
