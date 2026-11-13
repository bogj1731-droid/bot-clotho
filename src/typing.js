// 兼容转发：实现已迁移到网关层唯一 authority（src/gateway/typing.js）。
// 旧导入路径保留，避免其他任务目录/消费者在本批一次性迁移中回归。
export { TypingIndicator, typingEligible } from "./gateway/typing.js";

