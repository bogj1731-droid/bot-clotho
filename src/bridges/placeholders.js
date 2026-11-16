/**
 * P1 占位导出名的兼容层。
 *
 * P2/P3 已提供真实的 OneBot 11 标准 profile；旧导入路径保留 re-export，
 * 避免消费者把文件位置误当成能力状态。真实能力仍以模块文件为准。
 */
export { luckylilliaProfile } from "./luckylillia.js";
export { lagrangeProfile } from "./lagrange.js";
