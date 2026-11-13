/**
 * Pure OneBot v11 event normalization for the event ledger.
 *
 * This module only maps a decoded OneBot payload to the frozen Event shape.
 * It performs no I/O, no policy filtering, no persistence and no outbound
 * actions. Transport wiring stays in onebot.js and is not imported here.
 *
 * @typedef {object} OneBotRoute
 * @property {"onebot"} platform
 * @property {string} namespace
 * @property {string} botAccountId
 * @property {"private"|"group"} conversationType
 * @property {string} conversationId
 *
 * @typedef {object} OneBotEvent
 * @property {OneBotRoute} route
 * @property {string|null} platformEventId
 * @property {string} kind
 * @property {"in"|"out"} direction
 * @property {string|null} senderId
 * @property {string} text
 * @property {Array<object>} segments
 * @property {number} occurredAt
 * @property {number} receivedAt
 * @property {string|number|null} originalTimestamp
 * @property {string|null} replyToKey
 * @property {string} epoch
 * @property {number} sequence
 * @property {object} metadata
 */

/** OneBot times are epoch seconds; anything past year 3000 is not plausible. */
const MAX_PLAUSIBLE_EPOCH_SECONDS = 32_503_680_000;
const CQ_CODE_PATTERN = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^\]]*)?)\]/g;
const CQ_AT_PATTERN = /\[CQ:at,qq=([^,\]]+)/gi;
const MAX_FILE_REFERENCE_LENGTH = 120;

/**
 * Normalize one decoded OneBot payload into a ledger Event.
 *
 * Returns null for protocol traffic that must not become chat events
 * (API echo responses, meta events, non-chat notices, and payloads missing
 * the ids required to build a safe route).
 *
 * @param {unknown} payload
 * @param {{receivedAt?: number, namespace?: string, epoch?: string, sequence?: number}} [options]
 * @returns {OneBotEvent|null}
 */
export function normalizeOneBotEvent(payload, options = {}) {
  const config = options && typeof options === "object" ? options : {};
  const context = {
    receivedAt: normalizeReceivedAt(config.receivedAt),
    namespace: normalizeLabel(config.namespace, "default"),
    epoch: normalizeLabel(config.epoch, "process"),
    sequence: normalizeSequence(config.sequence),
  };

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  // API calls carry the caller's echo; they are responses, not chat events.
  if (payload.echo !== undefined) return null;
  if (payload.post_type === "meta_event") return null;
  if (payload.post_type === "message") return normalizeMessageEvent(payload, context);
  // NapCat 的 message_sent 扩展：本账号发出消息的真实回执。它只作为
  // 关联事实存在，绝不是新的用户输入。
  if (payload.post_type === "message_sent") {
    return normalizeMessageSentEvent(payload, context);
  }
  if (payload.post_type === "notice") return normalizeNoticeEvent(payload, context);
  return null;
}

/**
 * Normalize a OneBot friend request into the minimal, non-secret fact.
 *
 * The OneBot `flag` is required to answer the request but is deliberately not
 * part of the fact: callers keep it in adapter memory only, so it can never
 * reach the ledger, history, model, logs or backups.
 *
 * Group invitations and other request types return null; they are never
 * auto-approved.
 *
 * @param {unknown} payload
 * @param {{receivedAt?: number, namespace?: string}} [options]
 * @returns {{platform:"onebot", namespace:string, botAccountId:string,
 *   requestId:string, applicantId:string, requestType:string,
 *   subType:string|null, receivedAt:number}|null}
 */
export function normalizeOneBotFriendRequest(payload, options = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  if (payload.post_type !== "request" || payload.request_type !== "friend") {
    return null;
  }
  const config = options && typeof options === "object" ? options : {};
  const botAccountId = toPlatformId(payload.self_id);
  const applicantId = firstPlatformId(payload.user_id, payload.sender_id);
  const requestId = firstPlatformId(payload.request_id);
  if (!botAccountId || !applicantId || !requestId) return null;
  return {
    platform: "onebot",
    namespace: normalizeLabel(config.namespace, "default"),
    botAccountId,
    requestId,
    applicantId,
    requestType: "friend",
    subType:
      typeof payload.sub_type === "string" && payload.sub_type.trim()
        ? payload.sub_type.trim()
        : null,
    receivedAt: normalizeReceivedAt(config.receivedAt),
  };
}

/**
 * @param {Record<string, any>} payload
 * @param {{receivedAt:number, namespace:string, epoch:string, sequence:number}} context
 * @returns {OneBotEvent|null}
 */
function normalizeMessageEvent(payload, context) {
  const conversationType = payload.message_type;
  if (conversationType !== "private" && conversationType !== "group") return null;

  const botAccountId = toPlatformId(payload.self_id);
  if (!botAccountId) return null;
  const senderId = firstPlatformId(payload.user_id, payload.sender?.user_id);
  if (!senderId) return null;

  const groupId = conversationType === "group" ? toPlatformId(payload.group_id) : null;
  if (conversationType === "group" && !groupId) return null;

  const body = normalizeMessageBody(payload.message, payload.raw_message, botAccountId);
  const selfMessage = senderId === botAccountId;
  const { occurredAt, originalTimestamp } = normalizeOccurredAt(
    payload.time,
    context.receivedAt,
  );

  return {
    route: {
      platform: "onebot",
      namespace: context.namespace,
      botAccountId,
      conversationType,
      conversationId: conversationType === "group" ? groupId : senderId,
    },
    platformEventId: toPlatformId(payload.message_id),
    kind: "message",
    direction: selfMessage ? "out" : "in",
    senderId,
    text: body.text,
    segments: body.segments,
    occurredAt,
    receivedAt: context.receivedAt,
    originalTimestamp,
    replyToKey: body.replyToKey,
    epoch: context.epoch,
    sequence: context.sequence,
    metadata: {
      mentionedSelf: body.mentionedSelf,
      selfMessage,
    },
  };
}

/**
 * Recalls are safe, correlatable notice facts: kind "recall", the recalled
 * message id as platformEventId, and no content or raw notice object.
 *
 * @param {Record<string, any>} payload
 * @param {{receivedAt:number, namespace:string, epoch:string, sequence:number}} context
 * @returns {OneBotEvent|null}
 */
function normalizeNoticeEvent(payload, context) {
  const noticeType = payload.notice_type;
  if (noticeType === "poke") return normalizePokeNotice(payload, context);
  if (noticeType !== "friend_recall" && noticeType !== "group_recall") return null;

  const botAccountId = toPlatformId(payload.self_id);
  if (!botAccountId) return null;
  const targetMessageId = toPlatformId(payload.message_id);
  if (!targetMessageId) return null;

  const conversationType = noticeType === "group_recall" ? "group" : "private";
  const userId = toPlatformId(payload.user_id);
  const groupId = conversationType === "group" ? toPlatformId(payload.group_id) : null;
  if (conversationType === "group" && !groupId) return null;
  if (conversationType === "private" && !userId) return null;

  const operatorId = firstPlatformId(payload.operator_id, payload.user_id);
  const { occurredAt, originalTimestamp } = normalizeOccurredAt(
    payload.time,
    context.receivedAt,
  );

  return {
    route: {
      platform: "onebot",
      namespace: context.namespace,
      botAccountId,
      conversationType,
      conversationId: conversationType === "group" ? groupId : userId,
    },
    platformEventId: targetMessageId,
    kind: "recall",
    direction: "in",
    senderId: userId,
    text: "",
    segments: [],
    occurredAt,
    receivedAt: context.receivedAt,
    originalTimestamp,
    replyToKey: null,
    epoch: context.epoch,
    sequence: context.sequence,
    metadata: {
      noticeType,
      operatorId,
      targetMessageId,
    },
  };
}

/**
 * NapCat message_sent 扩展：本账号真实发出的消息回执。
 *
 * 只保留足以关联投递单元的事实：完整 route、bot 账号、真实平台消息 ID、
 * 私聊目标/群 ID。正文一律为空，避免程序自己的 echo 被二次记账成
 * assistant 事实或被当作用户输入。发送者固定是当前 bot。
 *
 * @param {Record<string, any>} payload
 * @param {{receivedAt:number, namespace:string, epoch:string, sequence:number}} context
 * @returns {OneBotEvent|null}
 */
function normalizeMessageSentEvent(payload, context) {
  const conversationType = payload.message_type;
  if (conversationType !== "private" && conversationType !== "group") return null;

  const botAccountId = toPlatformId(payload.self_id);
  if (!botAccountId) return null;

  let conversationId;
  if (conversationType === "group") {
    conversationId = toPlatformId(payload.group_id);
    if (!conversationId) return null;
  } else {
    // NapCat 不同版本对 message_sent 私聊目标的字段不一致：优先 target_id，
    // 退回 user_id；如果退回值是 bot 自己则无法证明目标，直接丢弃。
    conversationId = firstPlatformId(payload.target_id, payload.user_id);
    if (!conversationId || conversationId === botAccountId) return null;
  }

  const { occurredAt, originalTimestamp } = normalizeOccurredAt(
    payload.time,
    context.receivedAt,
  );

  return {
    route: {
      platform: "onebot",
      namespace: context.namespace,
      botAccountId,
      conversationType,
      conversationId,
    },
    platformEventId: toPlatformId(payload.message_id),
    kind: "message_sent",
    direction: "out",
    senderId: botAccountId,
    text: "",
    segments: [],
    occurredAt,
    receivedAt: context.receivedAt,
    originalTimestamp,
    replyToKey: null,
    epoch: context.epoch,
    sequence: context.sequence,
    metadata: {
      selfMessage: true,
      messageSentType: normalizeLabel(payload.message_sent_type, "self"),
      targetId: conversationId,
    },
  };
}

/**
 * NapCat poke 扩展：谁拍了谁。只有目标明确时才产生事实；上层必须再
 * 验证目标是本 bot、poker 不是 bot/自己、route 与权限门全部通过。
 *
 * @param {Record<string, any>} payload
 * @param {{receivedAt:number, namespace:string, epoch:string, sequence:number}} context
 * @returns {OneBotEvent|null}
 */
function normalizePokeNotice(payload, context) {
  const botAccountId = toPlatformId(payload.self_id);
  const senderId = firstPlatformId(payload.user_id, payload.sender_id);
  const targetId = firstPlatformId(payload.target_id, payload.target);
  if (!botAccountId || !senderId || !targetId) return null;

  const groupId = toPlatformId(payload.group_id);
  const conversationType = groupId ? "group" : "private";
  const { occurredAt, originalTimestamp } = normalizeOccurredAt(
    payload.time,
    context.receivedAt,
  );

  return {
    route: {
      platform: "onebot",
      namespace: context.namespace,
      botAccountId,
      conversationType,
      conversationId: groupId ?? senderId,
    },
    platformEventId: firstPlatformId(payload.notice_id, payload.message_id),
    kind: "poke",
    direction: "in",
    senderId,
    text: "",
    segments: [],
    occurredAt,
    receivedAt: context.receivedAt,
    originalTimestamp,
    replyToKey: null,
    epoch: context.epoch,
    sequence: context.sequence,
    metadata: {
      noticeType: "poke",
      operatorId: senderId,
      targetId,
      groupId,
    },
  };
}

/**
 * Build text, safe segments, reply reference and mention facts without
 * keeping raw segment data objects or authenticated attachment URLs.
 *
 * @param {unknown} message
 * @param {unknown} rawMessage
 * @param {string} botAccountId
 * @returns {{text:string, segments:Array<object>, replyToKey:string|null, mentionedSelf:boolean}}
 */
function normalizeMessageBody(message, rawMessage, botAccountId) {
  let text = "";
  let segments = [];
  let replyToKey = null;
  let mentionedSelf = false;

  if (Array.isArray(message)) {
    const textParts = [];
    for (const segment of message) {
      const type = typeof segment?.type === "string" ? segment.type : "";
      const data =
        segment?.data && typeof segment.data === "object" ? segment.data : {};

      if (type === "text") {
        const value = String(data.text ?? "");
        textParts.push(value);
        segments.push({ type: "text", data: { text: value } });
      } else if (type === "at") {
        const qq = toSegmentId(data.qq);
        if (!qq) continue;
        if (qq === botAccountId) mentionedSelf = true;
        segments.push({ type: "at", data: { qq } });
      } else if (type === "reply") {
        const id = toPlatformId(data.id);
        if (!id) continue;
        replyToKey = id;
        segments.push({ type: "reply", data: { id } });
      } else if (type === "face") {
        const id = toSegmentId(data.id);
        if (!id) continue;
        textParts.push(`[face:${id}]`);
        segments.push({ type: "face", data: { id } });
      } else if (type === "mface") {
        const summary = typeof data.summary === "string" ? data.summary : "";
        textParts.push(`[表情包:${summary || "商城表情"}]`);
        segments.push({ type: "mface", data: { summary } });
      } else if (
        type === "image" ||
        type === "file" ||
        type === "video" ||
        type === "record"
      ) {
        segments.push(safeAttachmentSegment(type, data));
      } else if (type === "json" || type === "xml" || type === "forward") {
        // Card/forward payloads can embed signed urls; keep only the type.
        segments.push({ type, data: {} });
      } else {
        segments.push({ type: type || "unknown", data: {} });
      }
    }
    text = textParts.join("").trim();
  } else if (typeof message === "string") {
    const parsed = parseStringMessage(message, botAccountId);
    text = parsed.text;
    segments = parsed.segments;
    replyToKey = parsed.replyToKey;
    mentionedSelf = parsed.mentionedSelf;
  } else if (typeof rawMessage === "string" && rawMessage) {
    const parsed = parseStringMessage(rawMessage, botAccountId);
    text = parsed.text;
    segments = parsed.segments;
    replyToKey = parsed.replyToKey;
    mentionedSelf = parsed.mentionedSelf;
  }

  // Array payloads may only expose the mention in raw_message's CQ text.
  if (!mentionedSelf && typeof rawMessage === "string" && rawMessage) {
    mentionedSelf = cqStringMentionsSelf(rawMessage, botAccountId);
  }

  return { text, segments, replyToKey, mentionedSelf };
}

/**
 * Parse a CQ-string message into safe segments while removing the codes from
 * the visible text.
 *
 * @param {string} message
 * @param {string} botAccountId
 * @returns {{text:string, segments:Array<object>, replyToKey:string|null, mentionedSelf:boolean}}
 */
function parseStringMessage(message, botAccountId) {
  const segments = [];
  const textParts = [];
  let replyToKey = null;
  let mentionedSelf = false;
  let lastIndex = 0;

  CQ_CODE_PATTERN.lastIndex = 0;
  let match;
  while ((match = CQ_CODE_PATTERN.exec(message)) !== null) {
    if (match.index > lastIndex) {
      pushTextSegment(
        textParts,
        segments,
        unescapeCq(message.slice(lastIndex, match.index)),
      );
    }
    const type = match[1].toLowerCase();
    const data = parseCqParams(match[2]);
    if (type === "at") {
      const qq = toSegmentId(data.qq);
      if (qq) {
        if (qq === botAccountId) mentionedSelf = true;
        segments.push({ type: "at", data: { qq } });
      }
    } else if (type === "reply") {
      const id = toPlatformId(data.id);
      if (id) {
        replyToKey = id;
        segments.push({ type: "reply", data: { id } });
      }
    } else if (type === "face") {
      const id = toSegmentId(data.id);
      if (id) {
        textParts.push(`[face:${id}]`);
        segments.push({ type: "face", data: { id } });
      }
    } else if (type === "mface") {
      const summary = typeof data.summary === "string" ? data.summary : "";
      textParts.push(`[表情包:${summary || "商城表情"}]`);
      segments.push({ type: "mface", data: { summary } });
    } else if (
      type === "image" ||
      type === "file" ||
      type === "video" ||
      type === "record"
    ) {
      segments.push(safeAttachmentSegment(type, data));
    } else if (type === "json" || type === "xml" || type === "forward") {
      segments.push({ type, data: {} });
    } else if (type) {
      segments.push({ type, data: {} });
    }
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < message.length) {
    pushTextSegment(
      textParts,
      segments,
      unescapeCq(message.slice(lastIndex)),
    );
  }

  return {
    text: textParts.join("").trim(),
    segments,
    replyToKey,
    mentionedSelf,
  };
}

/**
 * @param {string[]} textParts
 * @param {Array<object>} segments
 * @param {string} value
 */
function pushTextSegment(textParts, segments, value) {
  if (!value) return;
  textParts.push(value);
  segments.push({ type: "text", data: { text: value } });
}

/**
 * @param {string} rawMessage
 * @param {string} botAccountId
 * @returns {boolean}
 */
function cqStringMentionsSelf(rawMessage, botAccountId) {
  for (const match of rawMessage.matchAll(CQ_AT_PATTERN)) {
    if (unescapeCq(match[1]) === botAccountId) return true;
  }
  return false;
}

/**
 * Keep only a plain, unsigned file name. URLs, query strings, fragments and
 * data URIs are dropped entirely so signed attachment links never persist.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function safeFileReference(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  if (!text) return null;
  if (/[?#]/.test(text)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) || text.startsWith("//")) return null;
  const name = text.split(/[\\/]/).filter(Boolean).pop() ?? "";
  if (!name) return null;
  return name.length > MAX_FILE_REFERENCE_LENGTH
    ? name.slice(0, MAX_FILE_REFERENCE_LENGTH)
    : name;
}

/**
 * @param {string} type
 * @param {Record<string, any>} data
 * @returns {{type:string, data:object}}
 */
function safeAttachmentSegment(type, data) {
  const file = safeFileReference(data?.file);
  return { type, data: file ? { file } : {} };
}

/**
 * @param {string} params
 * @returns {Record<string,string>}
 */
function parseCqParams(params) {
  const data = {};
  for (const pair of String(params ?? "").split(",")) {
    if (!pair) continue;
    const index = pair.indexOf("=");
    if (index < 0) continue;
    data[pair.slice(0, index)] = unescapeCq(pair.slice(index + 1));
  }
  return data;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function unescapeCq(value) {
  return String(value ?? "")
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

/**
 * Convert a platform id to its canonical string without rounding unsafe
 * numbers. Unsafe numeric ids become null so a weak epoch/sequence key is used
 * instead of silently changing the id.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function toPlatformId(value) {
  if (typeof value === "string") {
    const text = value.trim();
    return text || null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return null;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function toSegmentId(value) {
  if (typeof value === "string") {
    const text = value.trim();
    return text || null;
  }
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  return null;
}

/**
 * @param {...unknown} values
 * @returns {string|null}
 */
function firstPlatformId(...values) {
  for (const value of values) {
    const id = toPlatformId(value);
    if (id) return id;
  }
  return null;
}

/**
 * OneBot event time is epoch seconds; invalid values fall back to receivedAt
 * while the raw value is preserved separately.
 *
 * @param {unknown} value
 * @param {number} receivedAt
 * @returns {{occurredAt:number, originalTimestamp:string|number|null}}
 */
function normalizeOccurredAt(value, receivedAt) {
  const originalTimestamp = normalizeOriginalTimestamp(value);
  let seconds = null;
  if (typeof value === "number") {
    seconds = Number.isFinite(value) ? value : null;
  } else if (typeof value === "string") {
    const text = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) seconds = Number(text);
  }

  if (
    seconds !== null &&
    seconds > 0 &&
    seconds <= MAX_PLAUSIBLE_EPOCH_SECONDS
  ) {
    const milliseconds = Math.round(seconds * 1000);
    if (Number.isSafeInteger(milliseconds) && milliseconds > 0) {
      return { occurredAt: milliseconds, originalTimestamp };
    }
  }
  return { occurredAt: receivedAt, originalTimestamp };
}

/**
 * @param {unknown} value
 * @returns {string|number|null}
 */
function normalizeOriginalTimestamp(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") return value;
  return null;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizeReceivedAt(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : Date.now();
}

/**
 * @param {unknown} value
 * @param {string} fallback
 * @returns {string}
 */
function normalizeLabel(value, fallback) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function normalizeSequence(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
