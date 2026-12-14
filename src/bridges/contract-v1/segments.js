/**
 * 标准消息段：保持原顺序、只保留受限引用与可用元数据。
 */

import {
  MAX_FORWARD_DEPTH,
  MAX_FORWARD_MESSAGES,
  MAX_SEGMENTS,
  MAX_TEXT_LENGTH,
  MEDIA_SEGMENT_KINDS,
  SEGMENT_KINDS,
  SENDABLE_SEGMENT_KINDS,
} from "./constants.js";
import { normalizeConversationTarget, assertPlatformId } from "./ids.js";
import {
  assertNonEmptyString,
  assertString,
  freezeDeep,
  normalizeMimeType,
  normalizeSafeFileName,
  optionalNonEmptyString,
  optionalNonNegativeInteger,
  optionalOpaqueReference,
  requirePlainObject,
} from "./util.js";

const SEGMENT_KIND_SET = new Set(SEGMENT_KINDS);
const MEDIA_KIND_SET = new Set(MEDIA_SEGMENT_KINDS);
const SENDABLE_KIND_SET = new Set(SENDABLE_SEGMENT_KINDS);

const SEGMENT_TO_CAPABILITY = Object.freeze({
  text: "message.send",
  mention: "message.send",
  emoji: "message.send",
  reply: "message.reply",
  image: "media.image.send",
  audio: "media.audio.send",
  video: "media.video.send",
  file: "media.file.send",
});

function sanitizeLabel(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!/^[A-Za-z0-9_.:-]{1,32}$/.test(text)) return null;
  return text;
}

function normalizeMediaFields(input, path) {
  return {
    reference: optionalOpaqueReference(input.reference, `${path}.reference`),
    name: normalizeSafeFileName(input.name, `${path}.name`),
    mimeType: normalizeMimeType(input.mimeType, `${path}.mimeType`),
    sizeBytes: optionalNonNegativeInteger(input.sizeBytes, `${path}.sizeBytes`),
    durationMs: optionalNonNegativeInteger(input.durationMs, `${path}.durationMs`),
    width: optionalNonNegativeInteger(input.width, `${path}.width`),
    height: optionalNonNegativeInteger(input.height, `${path}.height`),
  };
}

export function normalizeMediaDescriptor(input, path = "media") {
  requirePlainObject(input, path);
  return Object.freeze(normalizeMediaFields(input, path));
}

function normalizeSegment(segment, path, settings, depth) {
  requirePlainObject(segment, path);
  const rawKind = segment.kind;
  if (typeof rawKind !== "string" || rawKind.trim() === "") {
    throw new TypeError(`${path}.kind 必须是非空字符串`);
  }
  if (!SEGMENT_KIND_SET.has(rawKind)) {
    return Object.freeze({ kind: "unknown", label: sanitizeLabel(rawKind) });
  }

  switch (rawKind) {
    case "text": {
      const text = assertString(segment.text, `${path}.text`);
      if (text.length > MAX_TEXT_LENGTH) {
        throw new TypeError(`${path}.text 超过 ${MAX_TEXT_LENGTH} 字符`);
      }
      return Object.freeze({ kind: "text", text });
    }
    case "mention": {
      return Object.freeze({
        kind: "mention",
        userId: assertPlatformId(segment.userId, `${path}.userId`),
      });
    }
    case "reply": {
      return Object.freeze({
        kind: "reply",
        messageId: assertPlatformId(segment.messageId, `${path}.messageId`),
        conversation: normalizeConversationTarget(
          segment.conversation ?? null,
          `${path}.conversation`,
        ),
      });
    }
    case "image":
    case "audio":
    case "video":
    case "file": {
      return Object.freeze({
        kind: rawKind,
        ...normalizeMediaFields(segment, path),
      });
    }
    case "emoji": {
      const emojiId = optionalNonEmptyString(segment.emojiId, `${path}.emojiId`);
      let summary = null;
      if (segment.summary !== undefined && segment.summary !== null) {
        const raw = assertString(segment.summary, `${path}.summary`).trim();
        summary = raw === "" ? null : raw.replace(/\s+/g, " ").slice(0, 120);
      }
      const packageId = optionalNonEmptyString(
        segment.packageId,
        `${path}.packageId`,
      );
      if (emojiId === null && summary === null && packageId === null) {
        throw new TypeError(
          `${path} 的 emoji 段至少需要 emojiId、summary 或 packageId`,
        );
      }
      return Object.freeze({ kind: "emoji", emojiId, summary, packageId });
    }
    case "forward": {
      if (depth >= settings.maxForwardDepth) {
        throw new TypeError(`${path} 转发嵌套超过上限 ${settings.maxForwardDepth}`);
      }
      if (!Array.isArray(segment.messages)) {
        throw new TypeError(`${path}.messages 必须是数组`);
      }
      if (segment.messages.length > settings.maxForwardMessages) {
        throw new TypeError(
          `${path}.messages 超过上限 ${settings.maxForwardMessages}`,
        );
      }
      const messages = segment.messages.map((message, index) => {
        const messagePath = `${path}.messages[${index}]`;
        requirePlainObject(message, messagePath);
        const senderId = assertPlatformId(
          message.senderId,
          `${messagePath}.senderId`,
        );
        let senderName = null;
        if (message.senderName !== undefined && message.senderName !== null) {
          const raw = assertString(message.senderName, `${messagePath}.senderName`)
            .trim()
            .replace(/\s+/g, " ");
          senderName = raw === "" ? null : raw.slice(0, 64);
        }
        const nested = normalizeStandardSegments(message.segments, {
          ...settings,
          depth: depth + 1,
        });
        return Object.freeze({ senderId, senderName, segments: nested });
      });
      return Object.freeze({ kind: "forward", messages: Object.freeze(messages) });
    }
    case "unknown": {
      return Object.freeze({ kind: "unknown", label: sanitizeLabel(segment.label) });
    }
    default:
      // SEGMENT_KIND_SET 已限定，不会到达。
      throw new TypeError(`${path}.kind 未知`);
  }
}

export function normalizeStandardSegments(input, options = {}) {
  const settings = {
    maxSegments: options.maxSegments ?? MAX_SEGMENTS,
    maxForwardDepth: options.maxForwardDepth ?? MAX_FORWARD_DEPTH,
    maxForwardMessages: options.maxForwardMessages ?? MAX_FORWARD_MESSAGES,
  };
  const depth = options.depth ?? 0;
  if (!Array.isArray(input)) {
    throw new TypeError("segments 必须是数组");
  }
  if (input.length > settings.maxSegments) {
    throw new TypeError(`segments 超过上限 ${settings.maxSegments}`);
  }
  const normalized = input.map((segment, index) =>
    normalizeSegment(segment, `segments[${index}]`, settings, depth),
  );
  return Object.freeze(normalized);
}

/** 按原顺序返回去重后的发送能力需求；未知/转发段无法映射 => TypeError。 */
export function capabilityNamesForSegments(segments) {
  if (!Array.isArray(segments)) {
    throw new TypeError("segments 必须是数组");
  }
  const names = [];
  for (const segment of segments) {
    const capability = SEGMENT_TO_CAPABILITY[segment?.kind];
    if (!capability) {
      throw new TypeError(
        `段种类 ${String(segment?.kind)} 无法映射到标准发送能力`,
      );
    }
    if (!names.includes(capability)) names.push(capability);
  }
  return Object.freeze(names);
}

/** 外发段只允许标准可发送段；媒体必须带受限引用。 */
export function assertOutboundSegments(segments, path = "segments") {
  if (!Array.isArray(segments)) {
    throw new TypeError(`${path} 必须是数组`);
  }
  if (segments.length === 0) {
    throw new TypeError(`${path} 不能为空`);
  }
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (!SENDABLE_KIND_SET.has(segment.kind)) {
      throw new TypeError(`${path}[${index}] 段种类 ${segment.kind} 不允许外发`);
    }
    if (MEDIA_KIND_SET.has(segment.kind) && segment.reference === null) {
      throw new TypeError(
        `${path}[${index}] 外发媒体段必须带受限引用 reference`,
      );
    }
  }
  return segments;
}

export function standardSegmentsToLegacySegments(segments) {
  if (!Array.isArray(segments)) {
    throw new TypeError("segments 必须是数组");
  }
  return Object.freeze(
    segments.map((segment) => {
      switch (segment.kind) {
        case "text":
          return Object.freeze({ type: "text", data: { text: segment.text } });
        case "mention":
          return Object.freeze({ type: "at", data: { qq: segment.userId } });
        case "reply":
          return Object.freeze({ type: "reply", data: { id: segment.messageId } });
        case "image":
        case "file":
        case "video":
          return Object.freeze({
            type: segment.kind,
            data: segment.name === null ? {} : { file: segment.name },
          });
        case "audio":
          return Object.freeze({
            type: "record",
            data: segment.name === null ? {} : { file: segment.name },
          });
        case "emoji":
          return segment.emojiId === null
            ? Object.freeze({
                type: "mface",
                data: { summary: segment.summary ?? "" },
              })
            : Object.freeze({ type: "face", data: { id: segment.emojiId } });
        case "forward":
          return Object.freeze({ type: "forward", data: {} });
        case "unknown":
          return Object.freeze({
            type: segment.label ?? "unknown",
            data: {},
          });
        default:
          throw new TypeError(`未知标准段种类 ${String(segment.kind)}`);
      }
    }),
  );
}

export function standardSegmentsToLegacyText(segments) {
  const parts = [];
  for (const segment of segments) {
    if (segment.kind === "text") {
      parts.push(segment.text);
    } else if (segment.kind === "emoji") {
      if (segment.emojiId !== null) {
        parts.push(`[face:${segment.emojiId}]`);
      } else {
        parts.push(`[表情包:${segment.summary ?? "商城表情"}]`);
      }
    }
  }
  return parts.join("").trim();
}

function safeLegacyFileName(value) {
  if (typeof value !== "string") return null;
  try {
    return normalizeSafeFileName(value, "legacy.file");
  } catch {
    return null;
  }
}

function legacyId(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

export function legacySegmentsToStandardSegments(legacySegments) {
  if (!Array.isArray(legacySegments)) {
    throw new TypeError("legacy segments 必须是数组");
  }
  const mapped = legacySegments.map((segment) => {
    const type = typeof segment?.type === "string" ? segment.type : "unknown";
    const data =
      segment?.data && typeof segment.data === "object" ? segment.data : {};
    const unknown = { kind: "unknown", label: sanitizeLabel(type) };
    switch (type) {
      case "text":
        return typeof data.text === "string"
          ? { kind: "text", text: data.text }
          : unknown;
      case "at": {
        const userId = legacyId(data.qq);
        return userId === null ? unknown : { kind: "mention", userId };
      }
      case "reply": {
        const messageId = legacyId(data.id);
        return messageId === null ? unknown : { kind: "reply", messageId };
      }
      case "image":
      case "video":
      case "file":
        return { kind: type, name: safeLegacyFileName(data.file), reference: null };
      case "record":
        return { kind: "audio", name: safeLegacyFileName(data.file), reference: null };
      case "face": {
        const emojiId = legacyId(data.id);
        return emojiId === null
          ? unknown
          : { kind: "emoji", emojiId, summary: null, packageId: null };
      }
      case "mface": {
        const summary =
          typeof data.summary === "string" && data.summary.trim() !== ""
            ? data.summary
            : null;
        return summary === null
          ? unknown
          : { kind: "emoji", emojiId: null, summary, packageId: null };
      }
      case "forward":
        return { kind: "forward", messages: [] };
      default:
        return unknown;
    }
  });
  return normalizeStandardSegments(mapped);
}

/** 仅用于宿主内部模块声明；保持纯函数。 */
export function standardSegmentKindList() {
  return freezeDeep([...SEGMENT_KINDS]);
}
