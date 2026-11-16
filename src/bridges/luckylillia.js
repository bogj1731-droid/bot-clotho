/**
 * LLBot（LuckyLilliaBot）OneBot 11 profile（P2）。
 *
 * 只复用公共 OneBot 11 传输/标准化/发送边界；不声明 Satori/Milky，
 * 也不继承 NapCat 扩展。上游仓库归属、版本、WS 配置正文均未锁定。
 */
import { MODULE_IDS } from "./contract.js";
import { createStandardOneBot11Profile } from "./onebot11.js";

export const LUCKYLILLIA_EVIDENCE = Object.freeze({
  backendVersion: null,
  source:
    "官方公开索引摘要（未读正文）：https://github.com/LLOneBot/LuckyLilliaBot ；https://luckylillia.com/guide/develop ；https://luckylillia.com/guide/config",
  verification: "synthetic_not_real",
});

export const luckylilliaProfile = createStandardOneBot11Profile({
  moduleId: MODULE_IDS.LUCKYLILLIA,
  label: "LLBot",
  source: LUCKYLILLIA_EVIDENCE.source,
  backendVersion: LUCKYLILLIA_EVIDENCE.backendVersion,
  constraints: [
    "批准方案索引称 LLBot 可作正向 WS 服务端、Token 使用 Authorization/Bearer；仓库归属/版本/正文未核验",
    "首版只走 OneBot 11，不同时接 Satori/Milky",
  ],
});
