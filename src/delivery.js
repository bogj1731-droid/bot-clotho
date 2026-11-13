// 兼容转发：发送实现已迁移到网关层唯一 authority（src/gateway/delivery.js）。
// 保留旧导入路径，避免本批一次性迁移造成其他消费者回归。
export {
  ConversationDeliveryQueue,
  buildCompatExpressionPlan,
  calculateReplyDelay,
  calculateSegmentGap,
  canSegmentReply,
  classifySendFailure,
  conversationDeliveryKey,
  deliverExpressionPlan,
  deliverPlannedReply,
  deliveryCapabilities,
  planReplySegments,
  receiptMessageId,
  replyForUnit,
  segmentReply,
  validateExpressionPlan,
  visibleCharacterCount,
} from "./gateway/delivery.js";

