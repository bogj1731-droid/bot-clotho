// 兼容转发：发送实现位于网关层唯一 authority（src/gateway/delivery.js）。
// 本文件只归位旧根路径的转发，不复制实现。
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
} from "../gateway/delivery.js";
