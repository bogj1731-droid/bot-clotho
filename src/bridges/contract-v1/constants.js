/**
 * Bridge API v1 常量。
 *
 * 本文件只包含可序列化的字面量，不读取配置、不访问网络、不依赖运行状态。
 */

export const BRIDGE_API_VERSION = 1;

export const EVENT_KINDS = Object.freeze([
  "message.received",
  "message.sent",
  "message.recalled",
  "friend.request",
  "friend.added",
  "group.member",
  "presence.typing",
  "reaction",
  "poke",
]);

export const SEGMENT_KINDS = Object.freeze([
  "text",
  "mention",
  "reply",
  "image",
  "audio",
  "video",
  "file",
  "emoji",
  "forward",
  "unknown",
]);

export const MEDIA_SEGMENT_KINDS = Object.freeze(["image", "audio", "video", "file"]);

/** 允许由标准操作主动发送的段种类；forward/unknown 不在其中。 */
export const SENDABLE_SEGMENT_KINDS = Object.freeze([
  "text",
  "mention",
  "reply",
  "image",
  "audio",
  "video",
  "file",
  "emoji",
]);

export const CONVERSATION_TYPES = Object.freeze(["private", "group"]);

/** 能力/操作适用的范围。space 只用于空间相关标准能力。 */
export const SCOPES = Object.freeze(["private", "group", "space"]);

export const GROUP_MEMBER_CHANGES = Object.freeze([
  "joined",
  "left",
  "banned",
  "unbanned",
  "removed",
]);

export const TYPING_STATES = Object.freeze(["typing", "paused"]);

export const FRIEND_DECISIONS = Object.freeze(["approve", "deny"]);

export const OPERATIONS = Object.freeze([
  "message.send",
  "message.reply",
  "message.recall",
  "message.history",
  "typing.set",
  "poke.send",
  "reaction.send",
  "friend.respond",
  "profile.read",
  "group.info",
  "group.member.info",
  "media.image.send",
  "media.audio.send",
  "media.video.send",
  "media.file.send",
  "space.feed",
  "space.postLike",
  "space.comment",
  "space.publish",
  "space.video.publish",
]);

export const QUERY_OPERATIONS = Object.freeze([
  "message.history",
  "profile.read",
  "group.info",
  "group.member.info",
  "space.feed",
]);

export const WRITE_OPERATIONS = Object.freeze(
  OPERATIONS.filter((name) => !QUERY_OPERATIONS.includes(name)),
);

export const CAPABILITY_NAMES = Object.freeze([
  "message.send",
  "message.reply",
  "message.recall",
  "message.history",
  "typing.set",
  "poke.send",
  "reaction.send",
  "friend.respond",
  "profile.read",
  "group.info",
  "group.member.info",
  "media.image.receive",
  "media.image.send",
  "media.audio.receive",
  "media.audio.send",
  "media.video.receive",
  "media.video.send",
  "media.file.receive",
  "media.file.send",
  "space.feed",
  "space.postLike",
  "space.comment",
  "space.publish",
  "space.video.publish",
]);

export const CAPABILITY_DECLARED_STATUSES = Object.freeze([
  "supported",
  "unsupported",
  "unknown",
]);

export const CAPABILITY_AVAILABLE_STATUSES = Object.freeze([
  "available",
  "unavailable",
  "unknown",
]);

/** 能力缺失/不匹配时的合并优先级：已明确不支持 > 未知 > 暂不可用。 */
export const CAPABILITY_FAILURE_ORDER = Object.freeze([
  "unsupported",
  "unknown",
  "unavailable",
]);

export const QUERY_RESULT_STATUSES = Object.freeze([
  "ok",
  "failed",
  "unsupported",
  "unavailable",
  "unknown",
]);

export const WRITE_RESULT_STATUSES = Object.freeze([
  "sent",
  "unsupported",
  "unavailable",
  "denied",
  "failed",
  "unknown",
]);

/** 这些消息类写操作成功时必须带回原生平台消息 ID。 */
export const SENT_PLATFORM_ID_OPERATIONS = Object.freeze([
  "message.send",
  "message.reply",
  "media.image.send",
  "media.audio.send",
  "media.video.send",
  "media.file.send",
]);

export const MAX_TEXT_LENGTH = 8000;
export const MAX_SEGMENTS = 40;
export const MAX_FORWARD_MESSAGES = 20;
export const MAX_FORWARD_DEPTH = 2;
export const MAX_REASON_LENGTH = 500;
