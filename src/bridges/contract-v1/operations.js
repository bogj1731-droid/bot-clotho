/**
 * 标准操作请求、能力交集检查、回执结果与网关落账语义（纯函数）。
 */

import {
  BRIDGE_API_VERSION,
  FRIEND_DECISIONS,
  MAX_REASON_LENGTH,
  MAX_TEXT_LENGTH,
  OPERATIONS,
  QUERY_OPERATIONS,
  QUERY_RESULT_STATUSES,
  SCOPES,
  SENT_PLATFORM_ID_OPERATIONS,
  TYPING_STATES,
  WRITE_OPERATIONS,
  WRITE_RESULT_STATUSES,
} from "./constants.js";
import {
  assertInternalId,
  assertPlatformId,
  normalizeConversationTarget,
  optionalPlatformId,
} from "./ids.js";
import {
  BridgeContractError,
  assertNonEmptyString,
  assertNonNegativeInteger,
  assertString,
  freezeDeep,
  isPlainObject,
  normalizeActualValue,
  optionalNonNegativeInteger,
  optionalOpaqueReference,
  optionalLimit,
  requirePlainObject,
} from "./util.js";
import {
  assertOutboundSegments,
  capabilityNamesForSegments,
  normalizeMediaDescriptor,
  normalizeStandardSegments,
} from "./segments.js";
import {
  combineCapabilities,
  createCapabilitySet,
  capabilityFromSet,
  evaluateCapability,
} from "./capabilities.js";

const OPERATION_SET = new Set(OPERATIONS);
const QUERY_SET = new Set(QUERY_OPERATIONS);
const TYPING_SET = new Set(TYPING_STATES);
const FRIEND_DECISION_SET = new Set(FRIEND_DECISIONS);

const MEDIA_SEND_OPERATIONS = Object.freeze([
  "media.image.send",
  "media.audio.send",
  "media.video.send",
  "media.file.send",
]);
const MESSAGE_SEGMENT_OPERATIONS = Object.freeze([
  "message.send",
  "message.reply",
  "space.publish",
]);

const TARGET_TYPES = Object.freeze({
  "message.send": ["private", "group"],
  "message.reply": ["private", "group"],
  "message.recall": ["message"],
  "message.history": ["private", "group"],
  "typing.set": ["private", "group"],
  "poke.send": ["user"],
  "reaction.send": ["message"],
  "friend.respond": ["user"],
  "profile.read": ["user"],
  "group.info": ["group"],
  "group.member.info": ["group"],
  "media.image.send": ["private", "group"],
  "media.audio.send": ["private", "group"],
  "media.video.send": ["private", "group"],
  "media.file.send": ["private", "group"],
  "space.feed": ["space"],
  "space.postLike": ["post"],
  "space.comment": ["post"],
  "space.publish": ["space"],
  "space.video.publish": ["space"],
});

function normalizeOperationReplyTo(input, path) {
  if (input === undefined || input === null) return null;
  requirePlainObject(input, path);
  return Object.freeze({
    messageId: assertPlatformId(input.messageId, `${path}.messageId`),
    conversation: normalizeConversationTarget(
      input.conversation ?? null,
      `${path}.conversation`,
    ),
  });
}

function normalizeCursor(value, path) {
  if (value === undefined || value === null) return null;
  const text = assertNonEmptyString(value, path);
  if (text.length > 512 || /\s/.test(text) || text.includes("://") || /^data:/i.test(text)) {
    throw new TypeError(`${path} 必须是受限的游标字符串`);
  }
  return text;
}

function conversationOfTarget(target) {
  if (target.type === "private" || target.type === "group") {
    return { type: target.type, id: target.id };
  }
  return null;
}

/**
 * 规范化操作请求。所有平台 ID 都是字符串；内部 ID 字段与原生 ID 分开。
 */
export function createOperationRequest(input) {
  requirePlainObject(input, "request");
  if (
    input.apiVersion !== undefined &&
    input.apiVersion !== BRIDGE_API_VERSION
  ) {
    throw new TypeError(`request.apiVersion 必须为 ${BRIDGE_API_VERSION}`);
  }
  const op = input.op;
  if (!OPERATION_SET.has(op)) {
    throw new TypeError("request.op 不在标准操作列表中");
  }
  const requestId = assertInternalId(input.requestId, "request.requestId");
  const attemptId = assertInternalId(input.attemptId, "request.attemptId");
  const unitId = assertInternalId(input.unitId, "request.unitId");
  const accountId = assertInternalId(input.accountId, "request.accountId");
  const routeId = assertInternalId(input.routeId, "request.routeId");
  const instanceEpoch = assertNonNegativeInteger(
    input.instanceEpoch,
    "request.instanceEpoch",
  );
  const expiresAt = optionalNonNegativeInteger(
    input.expiresAt,
    "request.expiresAt",
  );

  requirePlainObject(input.target, "request.target");
  const allowedTypes = TARGET_TYPES[op];
  const targetType = input.target.type;
  if (!allowedTypes.includes(targetType)) {
    throw new TypeError(
      `request.target.type 对操作 ${op} 必须是 ${allowedTypes.join("/")}`,
    );
  }
  let target;
  if (targetType === "message") {
    target = Object.freeze({
      type: "message",
      id: assertPlatformId(
        input.target.messageId ?? input.target.id,
        "request.target.messageId",
      ),
      conversation: normalizeConversationTarget(
        input.target.conversation ?? null,
        "request.target.conversation",
      ),
    });
  } else {
    target = Object.freeze({
      type: targetType,
      id: assertPlatformId(input.target.id, "request.target.id"),
    });
  }
  const targetConversation = conversationOfTarget(target);

  let segments = [];
  if (MESSAGE_SEGMENT_OPERATIONS.includes(op)) {
    segments = normalizeStandardSegments(input.segments);
    assertOutboundSegments(segments, "request.segments");
  } else if (input.segments !== undefined && input.segments !== null) {
    if (!Array.isArray(input.segments) || input.segments.length > 0) {
      throw new TypeError(`操作 ${op} 不接受消息段`);
    }
  }

  const acceptsReplyTo =
    op === "message.send" ||
    op === "message.reply" ||
    MEDIA_SEND_OPERATIONS.includes(op);
  let replyTo = null;
  if (acceptsReplyTo) {
    replyTo = normalizeOperationReplyTo(input.replyTo, "request.replyTo");
    if (op === "message.reply") {
      if (replyTo === null) {
        throw new TypeError("message.reply 必须提供 replyTo");
      }
      if (replyTo.conversation === null) {
        throw new TypeError("message.reply 的 replyTo 必须声明目标会话");
      }
    }
    if (
      replyTo !== null &&
      replyTo.conversation !== null &&
      targetConversation !== null &&
      (replyTo.conversation.type !== targetConversation.type ||
        replyTo.conversation.id !== targetConversation.id)
    ) {
      throw new TypeError("request.replyTo 的会话与目标会话不一致");
    }
  } else if (input.replyTo !== undefined && input.replyTo !== null) {
    throw new TypeError(`操作 ${op} 不接受 replyTo`);
  }

  let media = null;
  const acceptsMedia =
    MEDIA_SEND_OPERATIONS.includes(op) || op === "space.video.publish";
  if (acceptsMedia) {
    media = normalizeMediaDescriptor(input.media, "request.media");
    if (media.reference === null) {
      throw new TypeError(`操作 ${op} 的外发媒体必须带受限引用 reference`);
    }
  } else if (input.media !== undefined && input.media !== null) {
    throw new TypeError(`操作 ${op} 不接受 media`);
  }

  let text = null;
  if (op === "space.comment") {
    text = assertNonEmptyString(input.text, "request.text");
    if (text.length > MAX_TEXT_LENGTH) {
      throw new TypeError(`request.text 超过 ${MAX_TEXT_LENGTH} 字符`);
    }
  } else if (input.text !== undefined && input.text !== null) {
    throw new TypeError(`操作 ${op} 不接受 text`);
  }

  let emojiId = null;
  if (op === "reaction.send") {
    emojiId = assertPlatformId(input.emojiId, "request.emojiId");
  } else if (input.emojiId !== undefined && input.emojiId !== null) {
    throw new TypeError(`操作 ${op} 不接受 emojiId`);
  }

  let state = null;
  if (op === "typing.set") {
    state = input.state ?? "typing";
    if (!TYPING_SET.has(state)) {
      throw new TypeError("typing.set.state 必须是 typing 或 paused");
    }
  } else if (input.state !== undefined && input.state !== null) {
    throw new TypeError(`操作 ${op} 不接受 state`);
  }

  let decision = null;
  let requestRef = null;
  if (op === "friend.respond") {
    decision = input.decision;
    if (!FRIEND_DECISION_SET.has(decision)) {
      throw new TypeError("friend.respond.decision 必须是 approve 或 deny");
    }
    requestRef = optionalOpaqueReference(
      input.requestRef,
      "request.requestRef",
    );
    if (requestRef === null) {
      throw new TypeError("friend.respond 需要原始好友请求的受限引用 requestRef");
    }
  } else if (
    (input.decision !== undefined && input.decision !== null) ||
    (input.requestRef !== undefined && input.requestRef !== null)
  ) {
    throw new TypeError(`操作 ${op} 不接受 friend.respond 字段`);
  }

  let userId = null;
  if (op === "group.member.info") {
    userId = assertPlatformId(input.userId, "request.userId");
  } else if (input.userId !== undefined && input.userId !== null) {
    throw new TypeError(`操作 ${op} 不接受 userId`);
  }

  let limit = null;
  if (op === "message.history" || op === "space.feed") {
    limit = optionalLimit(input.limit, "request.limit", 1, 100);
  } else if (input.limit !== undefined && input.limit !== null) {
    throw new TypeError(`操作 ${op} 不接受 limit`);
  }

  let before = null;
  if (op === "message.history") {
    before = normalizeOperationReplyTo(input.before, "request.before");
    if (
      before !== null &&
      before.conversation !== null &&
      targetConversation !== null &&
      (before.conversation.type !== targetConversation.type ||
        before.conversation.id !== targetConversation.id)
    ) {
      throw new TypeError("request.before 的会话与目标会话不一致");
    }
  } else if (input.before !== undefined && input.before !== null) {
    throw new TypeError(`操作 ${op} 不接受 before`);
  }

  let cursor = null;
  if (op === "space.feed") {
    cursor = normalizeCursor(input.cursor, "request.cursor");
  } else if (input.cursor !== undefined && input.cursor !== null) {
    throw new TypeError(`操作 ${op} 不接受 cursor`);
  }

  return freezeDeep({
    apiVersion: BRIDGE_API_VERSION,
    op,
    requestId,
    attemptId,
    unitId,
    accountId,
    routeId,
    instanceEpoch,
    target,
    segments,
    replyTo,
    media,
    text,
    emojiId,
    state,
    decision,
    requestRef,
    userId,
    limit,
    before,
    cursor,
    expiresAt,
  });
}

export function requiredCapabilitiesForOperation(operationRequest) {
  requirePlainObject(operationRequest, "request");
  const op = operationRequest.op;
  if (!OPERATION_SET.has(op)) {
    throw new TypeError("request.op 不在标准操作列表中");
  }
  const capabilities = [];
  const add = (name) => {
    if (!capabilities.includes(name)) capabilities.push(name);
  };
  add(op);
  if (
    op === "message.send" ||
    op === "message.reply" ||
    MEDIA_SEND_OPERATIONS.includes(op)
  ) {
    if (Array.isArray(operationRequest.segments) && operationRequest.segments.length > 0) {
      for (const name of capabilityNamesForSegments(operationRequest.segments)) {
        add(name);
      }
    }
    if (op === "message.reply" || operationRequest.replyTo !== null && operationRequest.replyTo !== undefined) {
      add("message.reply");
    }
  }
  if (MEDIA_SEND_OPERATIONS.includes(op)) {
    add("message.send");
  }
  return Object.freeze(capabilities);
}

function scopeForOperation(target) {
  if (target.type === "private" || target.type === "group" || target.type === "space") {
    return target.type;
  }
  if (target.type === "message") {
    return target.conversation?.type ?? null;
  }
  return null;
}

/**
 * 多能力取交集：所有必需能力都 available 才 ok；未知/未声明/不支持不会放行。
 */
export function checkOperationCapabilities(operationRequest, capabilitySet, options = {}) {
  const request = createOperationRequest(operationRequest);
  requirePlainObject(options, "options");
  const scope =
    options.scope !== undefined ? options.scope : scopeForOperation(request.target);
  if (scope !== null && !SCOPES.includes(scope)) {
    throw new TypeError("options.scope 非法");
  }
  const required = requiredCapabilitiesForOperation(request);
  return combineCapabilities(capabilitySet, required, {
    scope,
    accountId: request.accountId,
  });
}

function normalizeResultReason(input) {
  if (input === undefined || input === null) return null;
  if (typeof input !== "string") {
    throw new TypeError("result.reason 必须是字符串或 null");
  }
  const text = input.trim();
  if (text === "") return null;
  if (text.length > MAX_REASON_LENGTH) {
    throw new TypeError(`result.reason 超过 ${MAX_REASON_LENGTH} 字符`);
  }
  return text;
}

function normalizeResultActual(input) {
  if (input === undefined || input === null) return null;
  return normalizeActualValue(input, "result.actual");
}

/**
 * 真实回执/查询结果规范化。requestId/attemptId 必须对应当前请求。
 * 未知结果绝不能携带平台 ID 或伪装成功。
 */
export function createOperationResult(input, context = {}) {
  requirePlainObject(input, "result");
  requirePlainObject(context, "context");
  requirePlainObject(context.request, "context.request");
  const request = createOperationRequest(context.request);
  const op = context.op ?? request.op;
  if (op !== request.op) {
    throw new TypeError("context.op 与 request.op 不一致");
  }
  if (
    input.requestId !== request.requestId ||
    input.attemptId !== request.attemptId
  ) {
    throw new BridgeContractError(
      "BRIDGE_RESULT_REQUEST_MISMATCH",
      "回执 requestId/attemptId 与请求不一致",
    );
  }
  const query = QUERY_SET.has(op);
  const allowedStatuses = query ? QUERY_RESULT_STATUSES : WRITE_RESULT_STATUSES;
  const status = input.status;
  if (!allowedStatuses.includes(status)) {
    throw new TypeError(
      `result.status 对 ${query ? "查询" : "写入"}操作必须是 ${allowedStatuses.join("/")}`,
    );
  }
  const platformId = optionalPlatformId(input.platformId, "result.platformId");
  const occurredAt = optionalNonNegativeInteger(
    input.occurredAt,
    "result.occurredAt",
  );
  let actual = normalizeResultActual(input.actual);
  let reason = normalizeResultReason(input.reason);
  const receiptRef = optionalOpaqueReference(input.receiptRef, "result.receiptRef");

  if (query) {
    if (status === "ok") {
      if (!isPlainObject(actual)) {
        throw new TypeError("查询 ok 回执必须携带对象 actual");
      }
      if (reason !== null) {
        throw new TypeError("查询 ok 回执不能带失败 reason");
      }
      if (platformId !== null) {
        throw new TypeError("查询 ok 回执的 platformId 必须为 null");
      }
    } else if (status === "failed") {
      if (actual !== null && !isPlainObject(actual)) {
        throw new TypeError("查询 failed 回执 actual 必须是对象或 null");
      }
      if (reason === null) {
        throw new TypeError("查询 failed 回执必须说明 reason");
      }
      if (platformId !== null) {
        throw new TypeError("查询 failed 回执的 platformId 必须为 null");
      }
    } else {
      if (status === "unknown") {
        if (reason === null) {
          throw new TypeError("查询 unknown 回执必须说明 reason");
        }
      } else if (reason === null) {
        throw new TypeError(`查询 ${status} 回执必须说明 reason`);
      }
      if (actual !== null) {
        throw new TypeError(`查询 ${status} 回执的 actual 必须为 null`);
      }
      if (platformId !== null) {
        throw new TypeError(`查询 ${status} 回执的 platformId 必须为 null`);
      }
    }
  } else {
    if (status === "sent") {
      if (actual !== null && !isPlainObject(actual)) {
        throw new TypeError("sent 回执 actual 必须是对象或 null");
      }
      if (reason !== null) {
        throw new TypeError("sent 回执不能带失败 reason");
      }
      if (SENT_PLATFORM_ID_OPERATIONS.includes(op)) {
        if (platformId === null) {
          throw new TypeError(`操作 ${op} 成功回执必须带原生 platformId`);
        }
      } else if (platformId === null && actual === null) {
        throw new TypeError(
          `操作 ${op} 成功回执必须带 platformId 或 actual 证明已发生`,
        );
      }
    } else if (status === "failed") {
      if (actual !== null && !isPlainObject(actual)) {
        throw new TypeError("failed 回执 actual 必须是对象或 null");
      }
      if (reason === null) {
        throw new TypeError("failed 回执必须说明 reason");
      }
      if (platformId !== null) {
        throw new TypeError("failed 回执的 platformId 必须为 null");
      }
    } else if (status === "unknown") {
      if (reason === null) {
        throw new TypeError("unknown 回执必须说明 reason，且不得当作成功");
      }
      if (actual !== null) {
        throw new TypeError("unknown 回执的 actual 必须为 null");
      }
      if (platformId !== null) {
        throw new TypeError("unknown 回执的 platformId 必须为 null");
      }
    } else {
      // unsupported / unavailable / denied：调用前终止，未执行。
      if (reason === null) {
        throw new TypeError(`${status} 回执必须说明 reason`);
      }
      if (actual !== null) {
        throw new TypeError(`${status} 回执的 actual 必须为 null`);
      }
      if (platformId !== null) {
        throw new TypeError(`${status} 回执的 platformId 必须为 null`);
      }
    }
  }

  return freezeDeep({
    requestId: request.requestId,
    attemptId: request.attemptId,
    status,
    platformId,
    occurredAt,
    actual,
    reason,
    receiptRef,
  });
}

/**
 * 结果 -> 网关落账/历史语义。
 * 任何状态都 resend=false：Bridge 自身绝不重发；unknown 只等可信回执/查询修正。
 */
export function gatewayDispositionForResult(result, context = {}) {
  const normalized = createOperationResult(result, context);
  requirePlainObject(context.request, "context.request");
  const op = context.request.op;
  const query = QUERY_SET.has(op);
  const status = normalized.status;

  let outcome;
  if (query) {
    if (status === "ok") outcome = "ok";
    else if (status === "failed") outcome = "failed";
    else if (status === "unknown") outcome = "unknown";
    else outcome = "not_executed";
  } else if (status === "sent") outcome = "sent";
  else if (status === "failed") outcome = "failed";
  else if (status === "unknown") outcome = "unknown";
  else outcome = "not_executed";

  let executed;
  if (query) executed = false;
  else if (status === "sent") executed = true;
  else if (status === "unknown") executed = null;
  else executed = false;

  const retryPolicy =
    status === "unknown"
      ? "trusted_receipt_or_query_only"
      : !query && status === "failed"
        ? "gateway_original_policy"
        : "none";

  return freezeDeep({
    op,
    query,
    status,
    outcome,
    executed,
    recordExecuted: status === "sent",
    terminal: status !== "unknown",
    resend: false,
    retryPolicy,
    requiresTrustedReceipt: status === "unknown",
    appendAssistantText:
      status === "sent" && (op === "message.send" || op === "message.reply"),
    mergeSelfMessage:
      status === "sent" && SENT_PLATFORM_ID_OPERATIONS.includes(op),
  });
}

export function resultIdempotencyKey(result) {
  requirePlainObject(result, "result");
  return JSON.stringify([
    assertInternalId(result.requestId, "result.requestId"),
    assertInternalId(result.attemptId, "result.attemptId"),
  ]);
}

/**
 * 合并同一 requestId/attemptId 的重复回执：
 * 首次接受；完全一致的重复只接受一次且不改变结果；任何不一致都冲突。
 */
export function mergeOperationResults(previous, next, context = {}) {
  const nextResult = createOperationResult(next, context);
  if (previous === undefined || previous === null) {
    return freezeDeep({
      accepted: true,
      duplicate: false,
      changed: true,
      result: nextResult,
    });
  }
  const previousResult = createOperationResult(previous, context);
  if (
    resultIdempotencyKey(previousResult) !== resultIdempotencyKey(nextResult)
  ) {
    throw new BridgeContractError(
      "BRIDGE_RESULT_CONFLICT",
      "不能合并属于不同请求/尝试的回执",
    );
  }
  if (JSON.stringify(previousResult) === JSON.stringify(nextResult)) {
    return freezeDeep({
      accepted: true,
      duplicate: true,
      changed: false,
      result: previousResult,
    });
  }
  throw new BridgeContractError(
    "BRIDGE_RESULT_CONFLICT",
    "同一请求/尝试出现不一致的回执，必须保留原结果并等待可信回执",
  );
}

/** 供外部只读检查：未声明的标准能力在集合中仍保持 unknown。 */
export function inspectCapability(capabilitySet, name, options = {}) {
  const set = isPlainObject(capabilitySet) ? capabilitySet : createCapabilitySet(capabilitySet);
  const capability = capabilityFromSet(set, name);
  if (capability === null) {
    throw new TypeError(`未知标准能力名 ${String(name)}`);
  }
  return evaluateCapability(capability, options);
}

export { MEDIA_SEND_OPERATIONS, MESSAGE_SEGMENT_OPERATIONS };
