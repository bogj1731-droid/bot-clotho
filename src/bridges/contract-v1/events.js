/**
 * 标准事件契约（Bridge API v1）及旧账本事件的双向兼容转换。
 *
 * 纯函数：不访问时钟、网络、存储或适配器。
 */

import { BRIDGE_API_VERSION, EVENT_KINDS, GROUP_MEMBER_CHANGES, TYPING_STATES } from "./constants.js";
import {
  assertInternalId,
  assertPlatformId,
  normalizeConversationTarget,
  optionalInternalId,
  optionalPlatformId,
} from "./ids.js";
import {
  BridgeContractError,
  assertNonEmptyString,
  assertNonNegativeInteger,
  assertString,
  freezeDeep,
  optionalNonNegativeInteger,
  optionalOpaqueReference,
  requirePlainObject,
} from "./util.js";
import {
  legacySegmentsToStandardSegments,
  normalizeStandardSegments,
  standardSegmentsToLegacySegments,
  standardSegmentsToLegacyText,
} from "./segments.js";
import { dedupeKey } from "../../core/keys.js";
import { assertEvent } from "../../core/contracts.js";

const EVENT_KIND_SET = new Set(EVENT_KINDS);
const GROUP_CHANGE_SET = new Set(GROUP_MEMBER_CHANGES);
const TYPING_STATE_SET = new Set(TYPING_STATES);

function normalizeReplyTo(input, path) {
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

function sameConversation(left, right) {
  return (
    left !== null &&
    right !== null &&
    left.type === right.type &&
    left.id === right.id
  );
}

function normalizeUserTarget(input, path) {
  if (input === undefined || input === null) return null;
  requirePlainObject(input, path);
  if (input.type !== "user") {
    throw new TypeError(`${path}.type 必须是 user`);
  }
  return Object.freeze({
    type: "user",
    userId: assertPlatformId(input.userId, `${path}.userId`),
  });
}

function normalizeMemberTarget(input, path, conversation) {
  let raw = input;
  if (raw === undefined || raw === null) {
    if (conversation === null || conversation.type !== "group") {
      throw new TypeError(`${path} 群成员事件需要群会话`);
    }
    const userId = input?.userId;
    if (userId === undefined || userId === null) {
      throw new TypeError(`${path} 必填`);
    }
    raw = { type: "member", groupId: conversation.id, userId };
  }
  requirePlainObject(raw, path);
  if (raw.type !== "member") {
    throw new TypeError(`${path}.type 必须是 member`);
  }
  const groupId = assertPlatformId(raw.groupId, `${path}.groupId`);
  const userId = assertPlatformId(raw.userId, `${path}.userId`);
  if (conversation !== null && groupId !== conversation.id) {
    throw new TypeError(`${path}.groupId 与会话 ID 不一致`);
  }
  return Object.freeze({ type: "member", groupId, userId });
}

function normalizeMessageTarget(input, path, conversation) {
  if (input === undefined || input === null) {
    throw new TypeError(`${path} 必填`);
  }
  requirePlainObject(input, path);
  if (input.type !== "message") {
    throw new TypeError(`${path}.type 必须是 message`);
  }
  const messageId = assertPlatformId(
    input.messageId ?? input.id,
    `${path}.messageId`,
  );
  const targetConversation = normalizeConversationTarget(
    input.conversation ?? null,
    `${path}.conversation`,
  );
  if (
    targetConversation !== null &&
    conversation !== null &&
    !sameConversation(targetConversation, conversation)
  ) {
    throw new TypeError(`${path} 的会话与事件会话不一致`);
  }
  return Object.freeze({
    type: "message",
    messageId,
    conversation: targetConversation ?? conversation,
  });
}

function requireConversation(conversation, kind, expectedType = null) {
  if (conversation === null) {
    throw new TypeError(`${kind} 事件需要 conversation`);
  }
  if (expectedType !== null && conversation.type !== expectedType) {
    throw new TypeError(`${kind} 事件需要 ${expectedType} 会话`);
  }
  return conversation;
}

function forbidContentSegments(input, kind) {
  if (
    input.segments !== undefined &&
    input.segments !== null &&
    (!Array.isArray(input.segments) || input.segments.length > 0)
  ) {
    throw new TypeError(`${kind} 事件不得携带消息段正文`);
  }
}

function requireActor(value, path) {
  if (value === undefined || value === null) {
    throw new TypeError(`${path} 必填`);
  }
  return assertPlatformId(value, path);
}

/**
 * 规范化并冻结一个标准事件。
 *
 * 只读取已知字段；平台原始包、额外字段、空会话以外的数据都会丢弃。
 * 模块上报时 eventId/accountId/receivedAt 可为 null，由宿主 admission 补齐。
 */
export function createStandardEvent(input) {
  requirePlainObject(input, "event");
  if (
    input.apiVersion !== undefined &&
    input.apiVersion !== BRIDGE_API_VERSION
  ) {
    throw new TypeError(`event.apiVersion 必须为 ${BRIDGE_API_VERSION}`);
  }
  const kind = input.kind;
  if (!EVENT_KIND_SET.has(kind)) {
    throw new TypeError("event.kind 不在标准事件类型中");
  }
  const bridgeId = assertInternalId(input.bridgeId, "event.bridgeId");
  const instanceId = assertInternalId(input.instanceId, "event.instanceId");
  const instanceEpoch = assertNonNegativeInteger(
    input.instanceEpoch,
    "event.instanceEpoch",
  );
  const platform = assertNonEmptyString(input.platform, "event.platform");
  const namespace = assertNonEmptyString(input.namespace, "event.namespace");
  const accountId = optionalInternalId(input.accountId, "event.accountId");
  const platformAccountId = assertPlatformId(
    input.platformAccountId,
    "event.platformAccountId",
  );
  const eventId = optionalInternalId(input.eventId, "event.eventId");
  const platformEventId = optionalPlatformId(
    input.platformEventId,
    "event.platformEventId",
  );
  const occurredAt = optionalNonNegativeInteger(
    input.occurredAt,
    "event.occurredAt",
  );
  const receivedAt = optionalNonNegativeInteger(
    input.receivedAt,
    "event.receivedAt",
  );
  const rawReference = optionalOpaqueReference(
    input.rawReference,
    "event.rawReference",
  );
  const inputSenderId = optionalPlatformId(input.senderId, "event.senderId");
  let conversation = normalizeConversationTarget(
    input.conversation ?? null,
    "event.conversation",
  );
  let messageId = optionalPlatformId(input.messageId, "event.messageId");
  let target = null;
  let actorId = null;
  let senderId = inputSenderId;
  let segments = [];
  let replyTo = null;
  let memberChange = null;
  let typingState = null;
  let reactionEmojiId = null;

  switch (kind) {
    case "message.received": {
      conversation = requireConversation(conversation, kind);
      if (messageId === null) {
        throw new TypeError("message.received 需要 messageId");
      }
      if (senderId === null) {
        throw new TypeError("message.received 需要 senderId");
      }
      segments = normalizeStandardSegments(input.segments ?? []);
      replyTo = normalizeReplyTo(input.replyTo, "event.replyTo");
      actorId = senderId;
      break;
    }
    case "message.sent": {
      conversation = requireConversation(conversation, kind);
      if (messageId === null) {
        throw new TypeError("message.sent 需要 messageId");
      }
      senderId = senderId ?? platformAccountId;
      segments = normalizeStandardSegments(input.segments ?? []);
      replyTo = normalizeReplyTo(input.replyTo, "event.replyTo");
      actorId = platformAccountId;
      break;
    }
    case "message.recalled": {
      conversation = requireConversation(conversation, kind);
      const recalledTarget = normalizeMessageTarget(
        input.target ??
          (input.messageId !== undefined && input.messageId !== null
            ? { type: "message", messageId: input.messageId }
            : null),
        "event.target",
        conversation,
      );
      if (messageId !== null && messageId !== recalledTarget.messageId) {
        throw new TypeError("event.messageId 与撤回目标不一致");
      }
      messageId = recalledTarget.messageId;
      target = recalledTarget;
      actorId = requireActor(
        input.actorId ?? input.senderId,
        "event.actorId",
      );
      forbidContentSegments(input, kind);
      segments = [];
      break;
    }
    case "friend.request":
    case "friend.added": {
      const rawTarget =
        input.target ??
        (input.userId !== undefined && input.userId !== null
          ? { type: "user", userId: input.userId }
          : senderId !== null
            ? { type: "user", userId: senderId }
            : null);
      target = normalizeUserTarget(rawTarget, "event.target");
      if (target === null) {
        throw new TypeError(`${kind} 需要 target user`);
      }
      if (conversation !== null && conversation.type !== "private") {
        throw new TypeError(`${kind} 只能是 private 会话`);
      }
      senderId = senderId ?? target.userId;
      actorId = requireActor(
        input.actorId ?? senderId,
        "event.actorId",
      );
      forbidContentSegments(input, kind);
      segments = [];
      break;
    }
    case "group.member": {
      conversation = requireConversation(conversation, kind, "group");
      target = normalizeMemberTarget(input.target, "event.target", conversation);
      const change = input.change;
      if (!GROUP_CHANGE_SET.has(change)) {
        throw new TypeError(
          "group.member.change 必须是标准群成员变化类型",
        );
      }
      memberChange = change;
      senderId = senderId ?? target.userId;
      actorId =
        input.actorId === undefined || input.actorId === null
          ? null
          : assertPlatformId(input.actorId, "event.actorId");
      forbidContentSegments(input, kind);
      segments = [];
      break;
    }
    case "presence.typing": {
      conversation = requireConversation(conversation, kind);
      const state = input.state ?? "typing";
      if (!TYPING_STATE_SET.has(state)) {
        throw new TypeError("presence.typing.state 必须是 typing 或 paused");
      }
      typingState = state;
      actorId =
        input.actorId === undefined || input.actorId === null
          ? senderId
          : assertPlatformId(input.actorId, "event.actorId");
      forbidContentSegments(input, kind);
      segments = [];
      break;
    }
    case "reaction": {
      conversation = requireConversation(conversation, kind);
      target = normalizeMessageTarget(
        input.target ??
          (input.messageId !== undefined && input.messageId !== null
            ? { type: "message", messageId: input.messageId }
            : null),
        "event.target",
        conversation,
      );
      if (messageId !== null && messageId !== target.messageId) {
        throw new TypeError("event.messageId 与 reaction 目标不一致");
      }
      messageId = target.messageId;
      const emojiId = assertPlatformId(input.emojiId, "event.emojiId");
      reactionEmojiId = emojiId;
      actorId = requireActor(
        input.actorId ?? input.senderId,
        "event.actorId",
      );
      senderId = senderId ?? actorId;
      forbidContentSegments(input, kind);
      segments = [];
      break;
    }
    case "poke": {
      conversation = requireConversation(conversation, kind);
      target = normalizeUserTarget(
        input.target ??
          (input.userId !== undefined && input.userId !== null
            ? { type: "user", userId: input.userId }
            : null),
        "event.target",
      );
      if (target === null) {
        throw new TypeError("poke 需要 target user");
      }
      if (senderId === null) {
        throw new TypeError("poke 需要 senderId");
      }
      actorId =
        input.actorId === undefined || input.actorId === null
          ? senderId
          : assertPlatformId(input.actorId, "event.actorId");
      forbidContentSegments(input, kind);
      segments = [];
      break;
    }
    default:
      throw new TypeError("event.kind 不在标准事件类型中");
  }

  const canonical = {
    apiVersion: BRIDGE_API_VERSION,
    kind,
    eventId,
    bridgeId,
    instanceId,
    instanceEpoch,
    platform,
    namespace,
    accountId,
    platformAccountId,
    platformEventId,
    conversation,
    senderId,
    messageId,
    target,
    actorId,
    replyTo,
    ...(kind === "group.member" ? { change: memberChange } : {}),
    ...(kind === "presence.typing" ? { state: typingState } : {}),
    ...(kind === "reaction" ? { emojiId: reactionEmojiId } : {}),
    occurredAt,
    receivedAt,
    segments,
    rawReference,
  };
  return freezeDeep(canonical);
}

function registrationConflict(message) {
  return new BridgeContractError("BRIDGE_SOURCE_CONFLICT", message);
}

/**
 * 校验规范标准事件与注册信息、宿主补全信息是否一致（账本分配 eventId 之前的纯预检）。
 *
 * 纯函数：不分配/校验 eventId、不读时钟、不写存储。
 * 失败抛 BridgeContractError，沿用 admitStandardEvent 的错误码。
 *
 * @returns {{ok: true, value: {accountId: string, receivedAt: number, occurredAt: number}}}
 */
export function verifyStandardEventRegistration(event, registration, admission = {}) {
  const canonical = createStandardEvent(event);
  return verifyCanonicalEventRegistration(canonical, registration, admission);
}

function verifyCanonicalEventRegistration(event, registration, admission) {
  requirePlainObject(registration, "registration");
  requirePlainObject(admission, "admission");

  const bridgeId = assertInternalId(registration.bridgeId, "registration.bridgeId");
  const instanceId = assertInternalId(
    registration.instanceId,
    "registration.instanceId",
  );
  const instanceEpoch = assertNonNegativeInteger(
    registration.instanceEpoch,
    "registration.instanceEpoch",
  );
  const platform = assertNonEmptyString(
    registration.platform,
    "registration.platform",
  );
  const namespace = assertNonEmptyString(
    registration.namespace,
    "registration.namespace",
  );

  if (event.platform !== platform) {
    throw registrationConflict("事件 platform 与注册信息不一致");
  }
  if (event.namespace !== namespace) {
    throw registrationConflict("事件 namespace 与注册信息不一致");
  }
  if (event.bridgeId !== bridgeId) {
    throw registrationConflict("事件 bridgeId 与注册信息不一致");
  }
  if (event.instanceId !== instanceId) {
    throw registrationConflict("事件 instanceId 与注册信息不一致");
  }
  if (event.instanceEpoch !== instanceEpoch) {
    throw new BridgeContractError(
      "BRIDGE_EPOCH_STALE",
      "事件 instanceEpoch 不属于当前实例",
    );
  }

  let mapping = null;
  if (registration.accounts !== undefined && registration.accounts !== null) {
    requirePlainObject(registration.accounts, "registration.accounts");
    if (Object.hasOwn(registration.accounts, event.platformAccountId)) {
      mapping = assertInternalId(
        registration.accounts[event.platformAccountId],
        "registration.accounts[platformAccountId]",
      );
    }
  }
  const admissionAccountId =
    admission.accountId !== undefined && admission.accountId !== null
      ? assertInternalId(admission.accountId, "admission.accountId")
      : null;
  if (
    admissionAccountId !== null &&
    mapping !== null &&
    admissionAccountId !== mapping
  ) {
    throw new BridgeContractError(
      "BRIDGE_ACCOUNT_CONFLICT",
      "admission.accountId 与注册账号映射不一致",
    );
  }
  const resolvedAccountId = admissionAccountId ?? mapping;
  if (event.accountId !== null) {
    if (resolvedAccountId === null) {
      throw new BridgeContractError(
        "BRIDGE_ACCOUNT_UNRESOLVED",
        "宿主未解析内部 accountId，不能接受事件自带账号",
      );
    }
    if (event.accountId !== resolvedAccountId) {
      throw new BridgeContractError(
        "BRIDGE_ACCOUNT_CONFLICT",
        "事件内部 accountId 与注册解析结果不一致",
      );
    }
  }
  if (resolvedAccountId === null) {
    throw new BridgeContractError(
      "BRIDGE_ACCOUNT_UNRESOLVED",
      "无法由注册信息解析内部 accountId",
    );
  }
  if (
    registration.accountIds !== undefined &&
    registration.accountIds !== null &&
    (!Array.isArray(registration.accountIds) ||
      !registration.accountIds.includes(resolvedAccountId))
  ) {
    throw new BridgeContractError(
      "BRIDGE_ACCOUNT_CONFLICT",
      "解析出的 accountId 不在注册允许列表中",
    );
  }

  const admissionReceivedAt = optionalNonNegativeInteger(
    admission.receivedAt,
    "admission.receivedAt",
  );
  const resolvedReceivedAt = admissionReceivedAt ?? event.receivedAt;
  if (resolvedReceivedAt === null) {
    throw new BridgeContractError(
      "BRIDGE_RECEIVED_AT_MISSING",
      "宿主必须提供 receivedAt",
    );
  }

  return {
    ok: true,
    value: Object.freeze({
      accountId: resolvedAccountId,
      receivedAt: resolvedReceivedAt,
      occurredAt: event.occurredAt ?? resolvedReceivedAt,
    }),
  };
}

/**
 * 宿主接收入站事实：先复用注册预检，再补齐内部 eventId/accountId/receivedAt，
 * 并拒绝与已注册实例冲突的来源或已过期 instanceEpoch 的普通入站。
 */
export function admitStandardEvent(reported, registration, admission = {}) {
  const event = createStandardEvent(reported);
  requirePlainObject(admission, "admission");

  const admissionEventId = optionalInternalId(
    admission.eventId,
    "admission.eventId",
  );
  if (
    admissionEventId !== null &&
    event.eventId !== null &&
    admissionEventId !== event.eventId
  ) {
    throw new BridgeContractError(
      "BRIDGE_EVENT_ID_CONFLICT",
      "事件 eventId 与宿主分配值不一致",
    );
  }
  const resolvedEventId = admissionEventId ?? event.eventId;
  if (resolvedEventId === null) {
    throw new BridgeContractError(
      "BRIDGE_EVENT_ID_MISSING",
      "宿主必须分配字符串 eventId",
    );
  }

  const verified = verifyCanonicalEventRegistration(
    event,
    registration,
    admission,
  );
  return createStandardEvent({
    ...event,
    eventId: resolvedEventId,
    accountId: verified.value.accountId,
    receivedAt: verified.value.receivedAt,
    occurredAt: verified.value.occurredAt,
  });
}

function legacyRouteToStandardConversation(route) {
  const conversation = normalizeConversationTarget(
    { type: route.conversationType, id: route.conversationId },
    "legacy.route",
  );
  return conversation;
}

function legacyConversationForEvent(legacy, conversation) {
  if (conversation !== null) return conversation;
  if (
    legacy.kind === "friend_add" ||
    legacy.kind === "friend_request" ||
    legacy.kind === "friend_added"
  ) {
    const userId = legacy.senderId;
    if (legacyIdString(userId) !== null) {
      return Object.freeze({ type: "private", id: userId });
    }
  }
  return null;
}

function legacyIdString(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/**
 * 旧账本事件 -> 标准事件。
 * 默认保留旧 route.platform / route.namespace，使 standardEventDedupeKey 与旧
 * dedupeKey 一致；调用方可在 context 显式覆盖 platform/namespace。
 */
export function legacyEventToStandardEvent(legacy, context) {
  requirePlainObject(legacy, "legacyEvent");
  requirePlainObject(context, "context");
  const bridgeId = assertInternalId(context.bridgeId, "context.bridgeId");
  const instanceId = assertInternalId(context.instanceId, "context.instanceId");
  const instanceEpoch = assertNonNegativeInteger(
    context.instanceEpoch,
    "context.instanceEpoch",
  );
  const accountId = assertInternalId(context.accountId, "context.accountId");
  requirePlainObject(legacy.route, "legacyEvent.route");
  const route = legacy.route;
  const platform = assertNonEmptyString(
    context.platform ?? route.platform,
    "legacyEvent.route.platform",
  );
  const namespace = assertNonEmptyString(
    context.namespace ?? route.namespace,
    "legacyEvent.route.namespace",
  );
  const platformAccountId = assertPlatformId(
    route.botAccountId,
    "legacyEvent.route.botAccountId",
  );
  const platformEventId = optionalPlatformId(
    legacy.platformEventId,
    "legacyEvent.platformEventId",
  );
  const conversation = legacyRouteToStandardConversation(route);
  const metadata =
    legacy.metadata && typeof legacy.metadata === "object"
      ? legacy.metadata
      : {};
  const senderId = optionalPlatformId(legacy.senderId, "legacyEvent.senderId");
  const occurredAt = optionalNonNegativeInteger(
    legacy.occurredAt,
    "legacyEvent.occurredAt",
  );
  const receivedAt = optionalNonNegativeInteger(
    legacy.receivedAt,
    "legacyEvent.receivedAt",
  );

  const base = {
    apiVersion: BRIDGE_API_VERSION,
    bridgeId,
    instanceId,
    instanceEpoch,
    platform,
    namespace,
    accountId,
    platformAccountId,
    platformEventId,
    conversation,
    occurredAt,
    receivedAt,
    rawReference: null,
  };

  let kind;
  const extra = {};

  if (legacy.kind === "message" || legacy.kind === "message_sent") {
    if (legacy.kind === "message" && legacy.direction === "in") {
      kind = "message.received";
    } else if (
      legacy.kind === "message_sent" ||
      (legacy.kind === "message" && legacy.direction === "out")
    ) {
      kind = "message.sent";
    } else {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_KIND_UNSUPPORTED",
        `旧消息方向 ${String(legacy.direction)} 无法映射`,
      );
    }
    if (platformEventId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_MESSAGE_ID_MISSING",
        "消息事件缺少原生 platformEventId",
      );
    }
    extra.messageId = platformEventId;
    extra.senderId = senderId;
    extra.segments = legacySegmentsToStandardSegments(legacy.segments ?? []);
    extra.replyTo =
      legacy.replyToKey === undefined || legacy.replyToKey === null
        ? null
        : {
            messageId: assertPlatformId(
              legacy.replyToKey,
              "legacyEvent.replyToKey",
            ),
            conversation,
          };
  } else if (legacy.kind === "recall") {
    kind = "message.recalled";
    if (platformEventId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_MESSAGE_ID_MISSING",
        "撤回事件缺少被撤回消息 ID",
      );
    }
    extra.messageId = platformEventId;
    extra.target = {
      type: "message",
      messageId: platformEventId,
      conversation,
    };
    extra.actorId = legacyIdString(metadata.operatorId) ?? senderId;
    extra.senderId = senderId;
  } else if (legacy.kind === "friend_add") {
    kind = "friend.added";
    if (senderId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_TARGET_MISSING",
        "friend_add 缺少用户 ID",
      );
    }
    extra.target = { type: "user", userId: senderId };
    extra.senderId = senderId;
    extra.actorId = legacyIdString(metadata.operatorId) ?? senderId;
  } else if (legacy.kind === "friend_request") {
    kind = "friend.request";
    if (senderId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_TARGET_MISSING",
        "friend_request 缺少用户 ID",
      );
    }
    extra.target = { type: "user", userId: senderId };
    extra.senderId = senderId;
    extra.actorId = senderId;
  } else if (legacy.kind === "poke") {
    kind = "poke";
    const targetId = legacyIdString(metadata.targetId);
    if (targetId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_TARGET_MISSING",
        "poke 缺少目标用户 ID",
      );
    }
    if (senderId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_TARGET_MISSING",
        "poke 缺少操作者 ID",
      );
    }
    extra.target = { type: "user", userId: targetId };
    extra.senderId = senderId;
    extra.actorId = legacyIdString(metadata.operatorId) ?? senderId;
  } else if (
    legacy.kind === "group_increase" ||
    legacy.kind === "group_ban" ||
    legacy.kind === "group_decrease"
  ) {
    kind = "group.member";
    if (conversation.type !== "group") {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_KIND_UNSUPPORTED",
        "群成员事件需要 group 会话",
      );
    }
    const targetId = legacyIdString(metadata.targetId) ?? senderId;
    if (targetId === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_TARGET_MISSING",
        "群成员事件缺少目标用户 ID",
      );
    }
    let change;
    if (legacy.kind === "group_increase") {
      change = "joined";
    } else if (legacy.kind === "group_ban") {
      change = metadata.subType === "lift_ban" ? "unbanned" : "banned";
    } else {
      change = metadata.subType === "kick" ? "removed" : "left";
    }
    extra.target = {
      type: "member",
      groupId: conversation.id,
      userId: targetId,
    };
    extra.change = change;
    extra.senderId = senderId ?? targetId;
    extra.actorId = legacyIdString(metadata.operatorId);
  } else if (legacy.kind === "typing") {
    kind = "presence.typing";
    extra.state = metadata.state === "paused" ? "paused" : "typing";
    extra.senderId = senderId;
    extra.actorId = senderId;
  } else if (legacy.kind === "reaction") {
    kind = "reaction";
    const targetMessageId =
      legacyIdString(metadata.targetMessageId) ?? platformEventId;
    const emojiId = legacyIdString(metadata.emojiId);
    const actor = legacyIdString(metadata.operatorId) ?? senderId;
    if (targetMessageId === null || emojiId === null || actor === null) {
      throw new BridgeContractError(
        "BRIDGE_LEGACY_TARGET_MISSING",
        "reaction 需要目标消息、表情 ID 与操作者",
      );
    }
    extra.messageId = targetMessageId;
    extra.target = {
      type: "message",
      messageId: targetMessageId,
      conversation,
    };
    extra.emojiId = emojiId;
    extra.actorId = actor;
    extra.senderId = senderId ?? actor;
  } else {
    throw new BridgeContractError(
      "BRIDGE_LEGACY_KIND_UNSUPPORTED",
      `旧事件类型 ${String(legacy.kind)} 无法映射到标准事件`,
    );
  }

  return createStandardEvent({ ...base, kind, ...extra });
}

function standardEventToLegacyKind(event, conversation) {
  switch (event.kind) {
    case "message.received":
      return { kind: "message", direction: "in" };
    case "message.sent":
      return { kind: "message", direction: "out" };
    case "message.recalled":
      return { kind: "recall", direction: "in" };
    case "friend.request":
      return { kind: "friend_request", direction: "in" };
    case "friend.added":
      return { kind: "friend_add", direction: "in" };
    case "group.member": {
      if (conversation.type !== "group") {
        throw new BridgeContractError(
          "BRIDGE_STANDARD_EVENT_INVALID",
          "group.member 需要 group 会话",
        );
      }
      if (event.target === null) {
        throw new BridgeContractError(
          "BRIDGE_STANDARD_EVENT_INVALID",
          "group.member 缺少目标成员",
        );
      }
      if (event.target.groupId !== conversation.id) {
        throw new BridgeContractError(
          "BRIDGE_STANDARD_EVENT_INVALID",
          "group.member 目标群与会话不一致",
        );
      }
      const change = event.change;
      switch (change) {
        case "joined":
          return { kind: "group_increase", direction: "in" };
        case "banned":
        case "unbanned":
          return { kind: "group_ban", direction: "in" };
        case "left":
        case "removed":
          return { kind: "group_decrease", direction: "in" };
        default:
          throw new BridgeContractError(
            "BRIDGE_STANDARD_EVENT_INVALID",
            `未知群成员变化 ${String(change)}`,
          );
      }
    }
    case "presence.typing":
      return { kind: "typing", direction: "in" };
    case "reaction":
      return { kind: "reaction", direction: "in" };
    case "poke":
      return { kind: "poke", direction: "in" };
    default:
      throw new BridgeContractError(
        "BRIDGE_STANDARD_EVENT_INVALID",
        `无法转换标准事件 ${String(event.kind)}`,
      );
  }
}

/**
 * 标准事件 -> 旧账本事件（供现有 Ingress/ledger 兼容使用）。
 * 强 ID 事件的 epoch/sequence 仅用于通过旧事件校验，不参与强去重键。
 * 无原生 platformEventId 时必须显式提供原入站事件的 epoch/sequence。
 */
export function standardEventToLegacyEvent(event, options = {}) {
  const canonical = createStandardEvent(event);
  let conversation = canonical.conversation;
  if (conversation === null) {
    const userId = canonical.target?.userId ?? canonical.senderId;
    if (userId === undefined || userId === null) {
      throw new BridgeContractError(
        "BRIDGE_STANDARD_EVENT_INVALID",
        "事件缺少会话且无法推导旧路由会话",
      );
    }
    conversation = Object.freeze({ type: "private", id: userId });
  }
  const mappedKind = standardEventToLegacyKind(canonical, conversation);
  const platformEventId =
    canonical.platformEventId ??
    (canonical.kind === "message.recalled" ? canonical.messageId : null);

  let epoch = options.epoch ?? null;
  let sequence = options.sequence ?? null;
  if (platformEventId === null && (epoch === null || sequence === null)) {
    throw new TypeError(
      "没有原生 platformEventId 的标准事件必须提供原入站 epoch/sequence，不能按正文去重",
    );
  }
  if (epoch === null) epoch = "bridge-api-v1";
  if (sequence === null) sequence = 0;
  assertNonEmptyString(epoch, "options.epoch");
  assertNonNegativeInteger(sequence, "options.sequence");

  const route = {
    platform: canonical.platform,
    namespace: canonical.namespace,
    botAccountId: canonical.platformAccountId,
    conversationType: conversation.type,
    conversationId: conversation.id,
  };
  const segments = standardSegmentsToLegacySegments(canonical.segments);
  const text = standardSegmentsToLegacyText(canonical.segments);
  const replyToKey = canonical.replyTo?.messageId ?? null;

  let metadata;
  switch (canonical.kind) {
    case "message.received":
    case "message.sent":
      metadata = {
        mentionedSelf: canonical.segments.some(
          (segment) =>
            segment.kind === "mention" &&
            segment.userId === canonical.platformAccountId,
        ),
        selfMessage: canonical.kind === "message.sent",
      };
      break;
    case "message.recalled":
      metadata = {
        noticeType: conversation.type === "group" ? "group_recall" : "friend_recall",
        operatorId: canonical.actorId,
        targetMessageId: canonical.messageId,
      };
      break;
    case "friend.added":
      metadata = { noticeType: "friend_add" };
      break;
    case "friend.request":
      metadata = { noticeType: "friend_request" };
      break;
    case "poke":
      metadata = {
        noticeType: "poke",
        operatorId: canonical.actorId,
        targetId: canonical.target.userId,
        groupId: conversation.type === "group" ? conversation.id : null,
      };
      break;
    case "group.member": {
      const change = canonical.change;
      if (change === undefined) {
        throw new BridgeContractError(
          "BRIDGE_STANDARD_EVENT_INVALID",
          "group.member 缺少 change",
        );
      }
      const subType =
        change === "joined"
          ? "approve"
          : change === "banned"
            ? "ban"
            : change === "unbanned"
              ? "lift_ban"
              : change === "removed"
                ? "kick"
                : "leave";
      metadata = {
        noticeType:
          change === "joined"
            ? "group_increase"
            : change === "banned" || change === "unbanned"
              ? "group_ban"
              : "group_decrease",
        subType,
        operatorId: canonical.actorId,
        targetId: canonical.target.userId,
        groupId: conversation.id,
        selfAffected: canonical.target.userId === canonical.platformAccountId,
        selfJoined:
          change === "joined" &&
          canonical.target.userId === canonical.platformAccountId,
      };
      break;
    }
    case "presence.typing":
      metadata = { noticeType: "typing", state: canonical.state ?? "typing" };
      break;
    case "reaction":
      metadata = {
        noticeType: "reaction",
        operatorId: canonical.actorId,
        targetMessageId: canonical.target?.messageId ?? canonical.messageId,
        emojiId: canonical.emojiId,
      };
      break;
    default:
      metadata = { noticeType: canonical.kind };
  }

  const legacy = {
    route,
    platformEventId,
    kind: mappedKind.kind,
    direction: mappedKind.direction,
    senderId:
      canonical.senderId ??
      canonical.target?.userId ??
      canonical.actorId ??
      canonical.platformAccountId,
    text,
    segments,
    occurredAt: canonical.occurredAt ?? canonical.receivedAt ?? 0,
    receivedAt: canonical.receivedAt ?? canonical.occurredAt ?? 0,
    originalTimestamp: null,
    replyToKey,
    epoch,
    sequence,
    metadata,
  };
  assertEvent(legacy);
  return freezeDeep(legacy);
}

/**
 * 标准事件直接复用旧 dedupeKey：强键只含平台/命名空间/原生账号/会话/类型/方向/
 * 原生事件 ID；弱键（无原生 ID）沿用原入站 epoch/sequence，绝不按正文去重。
 */
export function standardEventDedupeKey(event, options = {}) {
  return dedupeKey(standardEventToLegacyEvent(event, options));
}

export function replyReferenceResolution(replyTo, conversation) {
  if (replyTo === undefined || replyTo === null) return "none";
  requirePlainObject(replyTo, "replyTo");
  const target = normalizeConversationTarget(
    replyTo.conversation ?? null,
    "replyTo.conversation",
  );
  const current = normalizeConversationTarget(
    conversation ?? null,
    "conversation",
  );
  if (target === null || current === null) return "verification-required";
  return sameConversation(target, current)
    ? "same-conversation"
    : "cross-conversation";
}

/** 只有已证实同会话的引用才允许不经额外验证读取正文。 */
export function canReadReplyBodyWithoutVerification(replyTo, conversation) {
  return replyReferenceResolution(replyTo, conversation) === "same-conversation";
}

export function isCrossConversationReply(replyTo, conversation) {
  return replyReferenceResolution(replyTo, conversation) === "cross-conversation";
}
