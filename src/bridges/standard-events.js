/**
 * 标准事件/消息段公共入口（Bridge API v1）。
 *
 * 纯函数，不读取配置、连接或平台原始包。宿主负责用 admitStandardEvent 补齐
 * 内部 ID 并校验实例注册；模块只上报标准化事实。
 */

export * from "./contract-v1/constants.js";
export * from "./contract-v1/util.js";
export * from "./contract-v1/ids.js";
export * from "./contract-v1/segments.js";
export * from "./contract-v1/events.js";
