/**
 * Gateway 统一操作执行层。
 *
 * 聊天发送、表情/图片/语音、互动、撤回与 typing 全部经由 Bridge Operation
 * 契约执行；Gateway 不再直接调用 adapter.send/recall/poke/react/setInputStatus。
 */
import { createHash, randomUUID } from "node:crypto";

import {
  createOperationRequest,
  gatewayDispositionForResult,
} from "../bridges/contract-v1/operations.js";
import { executeOneBotOperation } from "../bridges/contract-v1/adapters/onebot.js";
import { deliveryKeyFor, routeIdForEvent } from "../core/conversation.js";

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function platformId(value, label) {
  if (typeof value === "string" && value.trim() !== "") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  throw Object.assign(new TypeError(`${label} 必须是非空平台 ID`), {
    code: "GATEWAY_TARGET_INVALID",
    category: "validation",
    confirmedNotExecuted: true,
  });
}

export function resolveOperationIdentity({
  unitId = null,
  attemptId = null,
  requestId = null,
} = {}) {
  const hasUnit = nonEmptyString(unitId);
  const hasAttempt = nonEmptyString(attemptId);
  const resolvedRequestId = nonEmptyString(requestId)
    ? requestId
    : hasUnit && hasAttempt
      ? `req_${createHash("sha256")
          .update(`${unitId}\u0000${attemptId}`)
          .digest("hex")
          .slice(0, 32)}`
      : `req_local_${randomUUID()}`;
  return {
    unitId: hasUnit ? unitId : `unit_local_${randomUUID()}`,
    attemptId: hasAttempt ? attemptId : `attempt_local_${randomUUID()}`,
    requestId: resolvedRequestId,
  };
}

export function gatewayOperationContext(event) {
  const route = event?.fact?.route ?? null;
  const routeId = routeIdForEvent(event) ?? deliveryKeyFor(event);
  const accountId =
    (typeof route?.botAccountId === "string" && route.botAccountId) ||
    (typeof event?.channel === "string" && event.channel) ||
    "local";
  const instanceEpoch =
    Number.isSafeInteger(event?.instanceEpoch) && event.instanceEpoch >= 0
      ? event.instanceEpoch
      : 0;
  return { routeId, accountId, instanceEpoch };
}

export function gatewayConversationTarget(event) {
  if (event?.scope === "private") {
    return { type: "private", id: platformId(event.userId, "event.userId") };
  }
  if (event?.scope === "group") {
    return {
      type: "group",
      id: platformId(event.groupId ?? event.conversationId, "event.groupId"),
    };
  }
  throw Object.assign(new TypeError("事件会话类型不支持 OneBot 操作"), {
    code: "GATEWAY_EVENT_INVALID",
    category: "validation",
    confirmedNotExecuted: true,
  });
}

function gatewayTargetFor(op, event, payload = {}) {
  if (op === "message.recall" || op === "reaction.send") {
    return {
      type: "message",
      messageId: platformId(payload.messageId, "messageId"),
      conversation: payload.conversation ?? gatewayConversationTarget(event),
    };
  }
  if (op === "poke.send") {
    return { type: "user", id: platformId(payload.userId, "userId") };
  }
  return gatewayConversationTarget(event);
}

function buildRequestFields(op, event, payload = {}) {
  const target = gatewayTargetFor(op, event, payload);
  if (
    op === "message.send" ||
    op === "message.reply" ||
    op === "space.publish" ||
    op === "space.comment"
  ) {
    return {
      target,
      segments: payload.segments,
      ...(op === "message.reply" || payload.replyTo
        ? { replyTo: payload.replyTo ?? null }
        : {}),
      ...(op === "space.comment" ? { text: payload.text } : {}),
    };
  }
  if (op === "media.image.send" || op === "media.audio.send") {
    return {
      target,
      media: payload.media,
      ...(payload.replyTo ? { replyTo: payload.replyTo } : {}),
    };
  }
  if (op === "typing.set") {
    return { target, state: payload.state ?? "typing" };
  }
  if (op === "reaction.send") {
    return { target, emojiId: platformId(payload.emojiId, "emojiId") };
  }
  return { target };
}

export function buildGatewayOperationRequest({
  op,
  event,
  payload = {},
  identity = {},
  context = null,
}) {
  const resolvedIdentity = resolveOperationIdentity(identity);
  const resolvedContext = context ?? gatewayOperationContext(event);
  return createOperationRequest({
    op,
    requestId: resolvedIdentity.requestId,
    attemptId: resolvedIdentity.attemptId,
    unitId: resolvedIdentity.unitId,
    accountId: resolvedContext.accountId,
    routeId: resolvedContext.routeId,
    instanceEpoch: resolvedContext.instanceEpoch,
    ...buildRequestFields(op, event, payload),
  });
}

/**
 * 执行一次操作并返回 { request, result, disposition }。
 * OperationResult 已由 Bridge 契约校验；disposition 为 Gateway 提交/重试判定。
 */
export async function executeGatewayOperation({
  adapter,
  event,
  op,
  payload = {},
  identity = {},
  resolveMedia = null,
  replyMetadata = null,
  now = () => Date.now(),
}) {
  const request = buildGatewayOperationRequest({ op, event, payload, identity });
  const result = await executeOneBotOperation({
    adapter,
    event,
    request,
    resolveMedia,
    replyMetadata,
    now,
  });
  const disposition = gatewayDispositionForResult(result, { request });
  return Object.freeze({ request, result, disposition });
}

export function gatewayOperationError(result) {
  const status = typeof result?.status === "string" ? result.status : "unknown";
  const reason = nonEmptyString(result?.reason)
    ? result.reason
    : `GATEWAY_OPERATION_${status.toUpperCase()}`;
  const error = new Error(reason);
  error.code = reason;
  error.operationStatus = status;
  error.confirmedNotExecuted = ["failed", "denied", "unsupported", "unavailable"].includes(
    status,
  );
  return error;
}

function replyParts(reply) {
  return {
    text: typeof reply?.text === "string" ? reply.text : "",
    faces: Array.isArray(reply?.faces)
      ? reply.faces
          .map((face) => String(face ?? "").trim())
          .filter((face) => face !== "")
      : [],
    images: Array.isArray(reply?.images)
      ? reply.images.filter(
          (image) => typeof image === "string" && image.trim() !== "",
        )
      : [],
    audios: Array.isArray(reply?.audios)
      ? reply.audios.filter(
          (audio) => typeof audio === "string" && audio.trim() !== "",
        )
      : [],
  };
}

function buildReplyOperation(reply) {
  const unit = reply?.expressionUnit ?? null;
  const declaredKind =
    unit && typeof unit === "object" && nonEmptyString(unit.kind)
      ? unit.kind
      : null;
  const parts = replyParts(reply);
  const media = new Map();
  const newReference = (prefix) => {
    const reference = `ref-${prefix}-${randomUUID()}`;
    return reference;
  };
  const resolveMedia = (reference) => media.get(reference) ?? null;

  const imageOnly =
    declaredKind === "image" ||
    (!declaredKind &&
      parts.images.length === 1 &&
      parts.text === "" &&
      parts.faces.length === 0 &&
      parts.audios.length === 0);
  if (imageOnly) {
    const reference = newReference("image");
    media.set(reference, parts.images[0] ?? null);
    return {
      op: "media.image.send",
      payload: { media: { reference } },
      resolveMedia,
    };
  }
  const audioOnly =
    declaredKind === "audio" ||
    (!declaredKind &&
      parts.audios.length === 1 &&
      parts.text === "" &&
      parts.faces.length === 0 &&
      parts.images.length === 0);
  if (audioOnly) {
    const reference = newReference("audio");
    media.set(reference, parts.audios[0] ?? null);
    return {
      op: "media.audio.send",
      payload: { media: { reference } },
      resolveMedia,
    };
  }

  const segments = [];
  if (parts.text !== "") {
    segments.push({ kind: "text", text: parts.text });
  }
  for (const face of parts.faces) {
    segments.push({ kind: "emoji", emojiId: face });
  }
  for (const image of parts.images) {
    const reference = newReference("image");
    media.set(reference, image);
    segments.push({ kind: "image", reference });
  }
  for (const audio of parts.audios) {
    const reference = newReference("audio");
    media.set(reference, audio);
    segments.push({ kind: "audio", reference });
  }
  if (segments.length === 0) {
    // 空回复仍交给 OneBot 适配器按 validation 拒绝，而不是本地静默成功。
    segments.push({ kind: "text", text: "" });
  }
  return {
    op: "message.send",
    payload: { segments },
    resolveMedia,
  };
}

/**
 * 统一聊天发送入口：把单元回复转换成 message/media 操作，成功时返回旧
 * adapter.send 形状的 { message_id } 回执；失败抛出可分类错误。
 */
export async function sendGatewayReply({
  adapter,
  event,
  reply,
  identity = {},
  now = () => Date.now(),
}) {
  const resolvedIdentity = resolveOperationIdentity(identity);
  const built = buildReplyOperation(reply);
  const execution = await executeGatewayOperation({
    adapter,
    event,
    op: built.op,
    payload: built.payload,
    identity: resolvedIdentity,
    resolveMedia: built.resolveMedia,
    replyMetadata: reply,
    now,
  });
  const { result } = execution;
  if (result.status !== "sent" || !nonEmptyString(result.platformId)) {
    throw gatewayOperationError(
      result.status === "sent"
        ? { ...result, status: "unknown", reason: "PLATFORM_MESSAGE_ID_MISSING" }
        : result,
    );
  }
  return {
    message_id: result.platformId,
    operation: {
      requestId: execution.request.requestId,
      attemptId: execution.request.attemptId,
      unitId: execution.request.unitId,
    },
  };
}

export function gatewayInteractionOperation({
  adapter,
  event,
  op,
  payload = {},
  identity = {},
  now = () => Date.now(),
}) {
  return executeGatewayOperation({
    adapter,
    event,
    op,
    payload,
    identity,
    now,
  });
}

export async function setGatewayTyping({
  adapter,
  event,
  identity = {},
  state = "typing",
}) {
  return executeGatewayOperation({
    adapter,
    event,
    op: "typing.set",
    payload: { state },
    identity,
  });
}
