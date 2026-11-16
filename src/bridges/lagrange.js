/**
 * Lagrange.OneBot OneBot 11 profile（P3）。
 *
 * 只对接外部 Lagrange.OneBot 的 OneBot 11 正向 WS；不嵌入 Lagrange.Core，
 * 不复制 C# / NTQQ 登录，也不继承 NapCat 扩展。服务端 WS 配置字段与
 * 认证格式未锁版本核验。
 */
import { MODULE_IDS } from "./contract.js";
import { createStandardOneBot11Profile } from "./onebot11.js";

export const LAGRANGE_EVIDENCE = Object.freeze({
  backendVersion: null,
  source:
    "官方公开索引摘要（未读正文）：https://github.com/LagrangeDev/Lagrange.Core ；https://lagrangedev.github.io/Lagrange.Doc/v1/Lagrange.OneBot/Config/ ；https://lagrangedev.github.io/lagrange-config-generator/",
  verification: "synthetic_not_real",
});

export const lagrangeProfile = createStandardOneBot11Profile({
  moduleId: MODULE_IDS.LAGRANGE,
  label: "Lagrange.OneBot",
  source: LAGRANGE_EVIDENCE.source,
  backendVersion: LAGRANGE_EVIDENCE.backendVersion,
  constraints: [
    "Lagrange.Core 是 C# NTQQ 实现，不等于 WS 服务；只对接外部 Lagrange.OneBot，不嵌入/复制登录",
    "appsettings.json 的具体正向 WS 字段/认证/返回格式未锁版本核验",
  ],
});
