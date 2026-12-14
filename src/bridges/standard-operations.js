/**
 * 标准操作/能力/回执公共入口（Bridge API v1）。
 *
 * 纯函数：操作请求规范化、能力交集判断、真实回执校验与 unknown 不重发语义。
 * 真正的投递仍由既有 gateway 与 OneBotAdapter/NapCat 适配器完成，核心不解析
 * 平台原始包。
 */

export * from "./contract-v1/constants.js";
export * from "./contract-v1/util.js";
export * from "./contract-v1/ids.js";
export * from "./contract-v1/capabilities.js";
export * from "./contract-v1/operations.js";
