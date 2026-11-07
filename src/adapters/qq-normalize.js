/**
 * Pure QQ official Bot gateway event normalization for the event ledger.
 *
 * This module maps the two chat event types the adapter actually receives
 * (C2C_MESSAGE_CREATE / GROUP_AT_MESSAGE_CREATE) to the frozen Event shape.
 * It performs no I/O, no policy filtering, no persistence and no outbound
 * actions. Signed attachment urls and token material never enter the fact.
 *
 * @typedef {object} QQRoute
 * @property {"qq"} platform
 * @property {string} namespace
 * @property {string} botAccountId
 * @property {"private"|"group"} conversationType
 * @property {string} conversationId
 *
 * @typedef {object} QQEvent
 * @property {QQRoute} route
 * @property {string} platformEventId
 * @property {string} kind
 * @property {"in"} direction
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

const MESSAGE_TYPES = new Set(["C2C_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE"]);
const MAX_PLAUSIBLE_EPOCH_MS = 32_503_680_000_000;

/**
 * Normalize one decoded QQ gateway chat payload into a ledger Event.
 *
 * Returns null for protocol traffic and for payloads missing the ids needed to
 * build a stable route (the official reply API requires the message id).
 *
 * @param {string} type gateway event type (`t`)
 * @param {unknown} data gateway event body (`d`)
 * @param {{receivedAt?: number, namespace?: string, epoch?: string, sequence?: number, botAccountId?: string}} [options]
 * @returns {QQEvent|null}
 */
export function normalizeQqEvent(type, data, options = {}) {
  if (!MESSAGE_TYPES.has(type)) return null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  const config = options && typeof options === "object" ? options : {};
  const context = {
    receivedAt: normalizeReceivedAt(config.receivedAt),
    namespace: normalizeLabel(config.namespace, "default"),
    epoch: normalizeLabel(config.epoch, "process"),
    sequence: normalizeSequence(config.sequence),
    botAccountId: toPlatformId(config.botAccountId),
  };
  if (!context.botAccountId) return null;

  const platformEventId = toPlatformId(data.id);
  if (!platformEventId) return null;
  const senderId = firstPlatformId(
    type === "C2C_MESSAGE_CREATE"
      ? data.author?.user_openid
      : data.author?.member_openid,
    data.author?.id,
  );
  if (!senderId) return null;

  const conversationType = type === "C2C_MESSAGE_CREATE" ? "private" : "group";
  const conversationId =
    conversationType === "group" ? toPlatformId(data.group_openid) : senderId;
  if (!conversationId) return null;

  const text = String(data.content ?? "");
  const attachments = normalizeAttachments(data.attachments);
  const { occurredAt, originalTimestamp } = normalizeOccurredAt(
    data.timestamp,
    context.receivedAt,
  );

  return {
    route: {
      platform: "qq",
      namespace: context.namespace,
      botAccountId: context.botAccountId,
      conversationType,
      conversationId,
    },
    platformEventId,
    kind: "message",
    direction: "in",
    senderId,
    text,
    segments: attachments.length
      ? [{ type: "text", data: { text } }, ...attachments]
      : [{ type: "text", data: { text } }],
    occurredAt,
    receivedAt: context.receivedAt,
    originalTimestamp,
    replyToKey: null,
    epoch: context.epoch,
    sequence: context.sequence,
    metadata: {
      messageType: type,
      botAuthor: data.author?.bot === true,
      attachmentCount: attachments.length,
    },
  };
}

/**
 * QQ attachments include signed urls. Keep only the safe content type so the
 * fact carries a placeholder, never a fetchable or tokenized reference.
 *
 * @param {unknown} attachments
 * @returns {Array<{type:string, data:{contentType?:string}}>}
 */
function normalizeAttachments(attachments) {
  if (!Array.isArray(attachments)) return [];
  const result = [];
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== "object") continue;
    const contentType =
      typeof attachment.content_type === "string" ? attachment.content_type.trim() : "";
    result.push({
      type: attachmentType(contentType),
      data: contentType ? { contentType } : {},
    });
  }
  return result;
}

/**
 * @param {string} contentType
 * @returns {string}
 */
function attachmentType(contentType) {
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  if (contentType.startsWith("audio/")) return "audio";
  return "file";
}

/**
 * QQ timestamps are ISO strings in practice, but accept epoch seconds or
 * milliseconds without guessing wrongly. The raw value is preserved.
 *
 * @param {unknown} value
 * @param {number} receivedAt
 * @returns {{occurredAt:number, originalTimestamp:string|number|null}}
 */
function normalizeOccurredAt(value, receivedAt) {
  const originalTimestamp = normalizeOriginalTimestamp(value);
  let milliseconds = null;

  if (typeof value === "number") {
    if (Number.isFinite(value) && value > 0) {
      milliseconds = value < 1e12 ? value * 1_000 : value;
    }
  } else if (typeof value === "string") {
    const text = value.trim();
    if (text) {
      const parsed = Date.parse(text);
      if (Number.isFinite(parsed)) {
        milliseconds = parsed;
      } else if (/^\d+(?:\.\d+)?$/.test(text)) {
        const seconds = Number(text);
        milliseconds = seconds < 1e12 ? seconds * 1_000 : seconds;
      }
    }
  }

  if (
    milliseconds !== null &&
    Number.isFinite(milliseconds) &&
    milliseconds > 0 &&
    milliseconds <= MAX_PLAUSIBLE_EPOCH_MS
  ) {
    const rounded = Math.round(milliseconds);
    if (Number.isSafeInteger(rounded)) {
      return { occurredAt: rounded, originalTimestamp };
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
