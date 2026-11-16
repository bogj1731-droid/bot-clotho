/**
 * 尚未实现的替代后端占位 profile。
 *
 * 只声明“未知/不支持”，不声明任何可发送动作，也不继承 NapCat 的
 * typing/poke/reaction/空间扩展。真正的协议实现属于后续阶段。
 */
import {
  MODULE_IDS,
  createBridgeProfile,
  unknownBridgeCapability,
} from "./contract.js";

const evidence = {
  backendVersion: null,
  source: "docs/BRIDGE-DEVELOPMENT.md 外部索引摘要（正文未取）",
  verification: "unverified",
};

function placeholderProfile(moduleId, label) {
  const reason = `${moduleId}_profile_not_implemented_p1`;
  const unknown = (name) =>
    unknownBridgeCapability(reason, {
      label,
      evidence,
      scopes: [],
      constraints: [`${name} 未在 P1 实现，等待该后端的版本/协议验收`],
    });
  return createBridgeProfile({
    moduleId,
    label,
    transport: { mode: "unknown", evidence: "external index only" },
    interaction: {
      typing: unknown("typing"),
      recall: unknown("recall"),
      poke: unknown("poke"),
      reaction: unknown("reaction"),
    },
    text: unknown("text"),
    image: unknown("image"),
    history: unknown("history"),
    qzone: unknown("qzone"),
    friendRequests: unknown("friendRequests"),
    allowedActions: [],
    accountVerification: "required",
    evidence,
  });
}

export const luckylilliaProfile = placeholderProfile(MODULE_IDS.LUCKYLILLIA, "LLBot（待版本验收）");
export const lagrangeProfile = placeholderProfile(MODULE_IDS.LAGRANGE, "Lagrange.OneBot（待版本验收）");
