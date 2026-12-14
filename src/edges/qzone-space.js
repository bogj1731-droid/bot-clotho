// T10 / A10: 空间标准操作 Edge 适配层。
//
// 边界：
// - 只把既有 QzoneEdge（src/edges/qzone.js）与假 Edge 的返回归一化成
//   feed / authorPosts / detail / comments / postLike / comment / reply / publish。
// - 不实现新的平台协议，不调用 send_like，不读取 Cookie/密钥；传输仍由既有
//   QzoneEdge/NapCat/QzoneWebClient 持有。
// - 底层未声明的能力保持 unavailable，并携带原因。
// - 跟评 reply 只有在底层明确声明 strictReply（失败不会回退到顶层评论）时才可用；
//   既有 QzoneWebClient.replyComment 存在失败后回退顶层 addComment 的路径，
//   因此真实 QzoneEdge 的 reply 在这里保持 unavailable，避免父节点消失后错层。
// - 稳定 ID 缺失的帖子/评论仍可展示，但 stableId=false，不能作为写入目标。
import { createHash } from "node:crypto";

import { collectComments } from "../qzone-comments.js";
import { isAmbiguousDispatchFailure } from "./qzone.js";

const PUBLIC_AUDIENCES = new Set(["public"]);
const FRIEND_AUDIENCES = new Set(["friends", "friend", "qqfriends"]);
const SPECIFIED_AUDIENCES = new Set([
  "specified",
  "partial",
  "partial_friends",
  "selected",
  "some",
  "custom",
]);
const PRIVATE_AUDIENCES = new Set(["private", "self", "onlyme", "only_me"]);

const AUDIENCE_RIGHTS = Object.freeze({
  1: "public",
  4: "friends",
  16: "specified",
  64: "private",
  128: "specified",
});

const AUDIENCE_RANK = Object.freeze({
  private: 0,
  specified: 1,
  friends: 2,
  public: 3,
});

export class QzoneSpaceEdgeError extends Error {
  constructor(code, message, { dispatched = false, operation = null, reason = null } = {}) {
    super(message);
    this.name = "QzoneSpaceEdgeError";
    this.code = code;
    this.dispatched = dispatched;
    this.operation = operation;
    this.reason = reason;
  }
}

function trimId(value, max = 200) {
  if (value === undefined || value === null) return "";
  if (typeof value === "number" && !Number.isFinite(value)) return "";
  const text = String(value).trim();
  if (!text || text.length > max) return "";
  return text;
}

function normalizeTargetUins(value) {
  if (!Array.isArray(value)) return [];
  return [
    ...new Set(
      value
        .map((item) => trimId(item, 30))
        .filter((item) => /^\d{5,20}$/u.test(item)),
    ),
  ];
}

function audienceFromKind(kind, raw) {
  const normalized = String(kind ?? "").trim().toLowerCase();
  if (PUBLIC_AUDIENCES.has(normalized) || normalized === "open" || normalized === "all") {
    return { kind: "public" };
  }
  if (FRIEND_AUDIENCES.has(normalized)) return { kind: "friends" };
  if (SPECIFIED_AUDIENCES.has(normalized)) {
    const targets = normalizeTargetUins(
      raw?.targetUins ?? raw?.target_uins ?? raw?.uins ?? raw?.members,
    );
    return {
      kind: "specified",
      ...(targets.length > 0 ? { targetUins: targets } : {}),
    };
  }
  if (PRIVATE_AUDIENCES.has(normalized)) return { kind: "private" };
  return { kind: "unknown" };
}

/**
 * 把平台/夹具的受众描述归一化为 public | friends | specified | private | unknown。
 * 未知或缺失一律 unknown，调用方不得将其视为公开。
 */
export function normalizeAudience(raw) {
  if (raw === undefined || raw === null) return { kind: "unknown" };
  if (typeof raw === "number" || /^\d+$/u.test(String(raw).trim())) {
    const kind = AUDIENCE_RIGHTS[Number(raw)];
    return kind ? { kind } : { kind: "unknown" };
  }
  if (typeof raw === "string") {
    return audienceFromKind(raw, null);
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return { kind: "unknown" };
  const kind = raw.kind ?? raw.type ?? raw.visitorType ?? raw.visibility ?? raw.name;
  if (typeof kind === "number" || typeof kind === "string") {
    const normalized = audienceFromKind(kind, raw);
    if (normalized.kind !== "unknown") return normalized;
  }
  const right = raw.ugcRight ?? raw.ugc_right ?? raw.ugc;
  if (right !== undefined && right !== null) {
    const normalized = audienceFromKind(AUDIENCE_RIGHTS[Number(right)] ?? "", raw);
    if (normalized.kind !== "unknown") return normalized;
  }
  return { kind: "unknown" };
}

/**
 * 受众版本：仅由受众类型与指定名单构成，不使用帖子正文/内容哈希。
 * unknown 返回 null，表示不能确认受众。
 */
export function audienceRev(audience) {
  if (!audience || audience.kind === "unknown" || !AUDIENCE_RANK[audience.kind]) {
    return null;
  }
  const targets = Array.isArray(audience.targetUins)
    ? [...new Set(audience.targetUins.map(String))].sort()
    : [];
  const canonical = JSON.stringify({ kind: audience.kind, targetUins: targets });
  return createHash("sha256").update(canonical).digest("hex");
}

export function audienceRank(audience) {
  return AUDIENCE_RANK[audience?.kind] ?? -1;
}

/** target 是否比 source 更宽（用于阻止受限材料被转发到更公开的位置）。 */
export function isAudienceExpansion(source, target) {
  const sourceRank = audienceRank(source);
  const targetRank = audienceRank(target);
  if (sourceRank < 0 || targetRank < 0) return true;
  if (targetRank > sourceRank) return true;
  if (source.kind === "specified" && target.kind === "specified") {
    const sourceTargets = new Set(source.targetUins ?? []);
    const targetTargets = target.targetUins ?? [];
    if (targetTargets.some((uin) => !sourceTargets.has(uin))) return true;
  }
  return false;
}

function parsePostedAt(value, fallback = null) {
  if (value === undefined || value === null || value === "") return fallback;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : fallback;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return fallback;
    if (value > 1e11) return Math.trunc(value);
    if (value > 1e8) return Math.trunc(value * 1000);
    return fallback;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (/^\d+$/u.test(text)) return parsePostedAt(Number(text), fallback);
    const ms = Date.parse(text);
    return Number.isFinite(ms) ? ms : fallback;
  }
  return fallback;
}

function likeStateFrom(raw) {
  for (const key of ["liked", "isLiked", "is_liked", "hasLiked", "likeState", "like_state"]) {
    const value = raw?.[key];
    if (typeof value === "boolean") return { known: true, liked: value };
    if (value === 1 || value === "1" || value === "liked" || value === "true") {
      return { known: true, liked: true };
    }
    if (value === 0 || value === "0" || value === "not_liked" || value === "false") {
      return { known: true, liked: false };
    }
  }
  return { known: false, liked: null };
}

/** 归一化单条帖子/说说；稳定 owner+postId 缺失时 stableId=false。 */
export function normalizeSpacePost(raw, { ownerId = null, source = null } = {}) {
  const input = raw && typeof raw === "object" ? raw : {};
  const owner = trimId(
    input.ownerId ?? input.owner ?? input.uin ?? input.user_id ?? input.userId ?? ownerId,
  );
  const postId = trimId(
    input.postId ?? input.tid ?? input.id ?? input.feedId ?? input.feed_id,
  );
  const stableId = Boolean(owner && postId);
  const postedAt = parsePostedAt(
    input.postedAt ??
      input.createdAt ??
      input.created_at ??
      input.created_time ??
      input.create_time ??
      input.createTime ??
      input.time,
  );
  const audience = normalizeAudience(
    input.audience ?? input.visitorType ?? input.visibility ?? input.ugcRight ?? input.ugc_right,
  );
  const like = likeStateFrom(input);
  const content = String(input.content ?? input.text ?? "").slice(0, 2000);
  const valid =
    input.valid !== false &&
    input.deleted !== true &&
    input.isDeleted !== true &&
    input.deletedAt === undefined;
  return {
    source,
    ownerId: owner || null,
    postId: postId || null,
    postKey: stableId ? `${owner}_${postId}` : null,
    stableId,
    postedAt,
    content,
    audience,
    audienceRev: audienceRev(audience),
    likeStateKnown: like.known,
    likeState: like.known ? like.liked : null,
    valid,
  };
}

function cursorValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > 500) return null;
  return text;
}

function normalizeFeedPage(raw, { ownerId = null, source = null } = {}) {
  let list = [];
  let nextCursor = null;
  let cursorStable = false;
  let explicitlyStable = null;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (raw && typeof raw === "object") {
    for (const key of ["items", "list", "msglist", "feeds", "posts"]) {
      if (Array.isArray(raw[key])) {
        list = raw[key];
        break;
      }
    }
    const hasCursorField =
      Object.hasOwn(raw, "nextCursor") ||
      Object.hasOwn(raw, "next_cursor") ||
      Object.hasOwn(raw, "cursor");
    nextCursor = cursorValue(raw.nextCursor ?? raw.next_cursor ?? raw.cursor ?? null);
    if (raw.cursorStable === true) explicitlyStable = true;
    if (raw.cursorStable === false) explicitlyStable = false;
    if (explicitlyStable === true) {
      cursorStable = true;
    } else if (explicitlyStable === false) {
      cursorStable = false;
    } else {
      cursorStable = hasCursorField && nextCursor !== null;
    }
  }
  return {
    items: list.map((item) => normalizeSpacePost(item, { ownerId, source })),
    nextCursor,
    cursorStable,
  };
}

function commentRootId(comment, byId) {
  let current = comment;
  const seen = new Set();
  while (current?.parentId) {
    if (seen.has(current.id)) return null;
    seen.add(current.id);
    const parent = byId.get(current.parentId);
    if (!parent) return null;
    current = parent;
  }
  return current?.id ?? null;
}

export function normalizeSpaceComments(raw, { ownerId = null, postId = null } = {}) {
  const source =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? raw
      : { tid: postId ?? "", commentlist: Array.isArray(raw) ? raw : [] };
  const collected = collectComments(source);
  const byId = new Map(collected.map((item) => [item.id, item]));
  return collected.map((item) => ({
    commentId: item.id,
    baseCommentId: item.replyToId,
    parentCommentId: item.parentId || null,
    rootCommentId: commentRootId(item, byId),
    threadId: item.threadId,
    direct: Boolean(item.direct),
    uin: item.uin,
    name: item.name,
    content: item.content,
    createdAt: item.createdAt,
    replyCount: item.replyCount,
    stableId: Boolean(item.id),
  }));
}

function capabilityEntry({
  available = false,
  transport = null,
  source = null,
  reason = null,
  configuredBy = null,
  ...extra
}) {
  return Object.freeze({
    available: available === true,
    transport: available === true ? transport ?? null : null,
    source: available === true ? source ?? null : null,
    protocol: available === true ? "implemented" : "unavailable",
    installedVerified: false,
    configuredBy: configuredBy ?? null,
    reason: available === true ? null : reason ?? "capability_missing",
    ...extra,
  });
}

function arrayOrNull(value) {
  return Array.isArray(value) ? Object.freeze([...value]) : null;
}

export class QzoneSpaceEdge {
  constructor({ edge = null, now = Date.now } = {}) {
    if (!edge || typeof edge.capabilities !== "function") {
      throw new TypeError("QzoneSpaceEdge 需要带 capabilities() 的既有 Edge");
    }
    this.edge = edge;
    this.now = now;
  }

  capabilities() {
    const raw = this.edge.capabilities() ?? {};
    const feed = raw.feed ?? {};
    const posts = raw.authorPosts ?? raw.userPosts ?? {};
    const commentTree = raw.comments ?? raw.commentTree ?? {};
    const postLike = raw.postLike ?? {};
    const comment = raw.comment ?? {};
    const textPublish = raw.textPublish ?? {};
    const imagePublish = raw.imagePublish ?? {};
    const visibility = raw.visibility ?? {};

    const feedAvailable = feed.available === true && typeof this.edge.fetchFeed === "function";
    const authorPostsAvailable =
      posts.available === true && typeof this.edge.fetchMoods === "function";
    const detailAvailable =
      posts.available === true && typeof this.edge.fetchPost === "function";
    const commentsAvailable =
      commentTree.available === true && typeof this.edge.fetchCommentTree === "function";
    const postLikeAvailable =
      postLike.available === true && typeof this.edge.likePost === "function";
    const commentAvailable =
      comment.available === true && typeof this.edge.addComment === "function";
    const strictReply =
      comment.strictReply === true || this.edge.supportsStrictReply === true;
    const replyAvailable =
      comment.available === true &&
      strictReply &&
      typeof this.edge.replyComment === "function";
    const textAvailable =
      textPublish.available === true && typeof this.edge.publish === "function";
    const imageAvailable =
      imagePublish.available === true && typeof this.edge.publish === "function";
    const publishAvailable = textAvailable || imageAvailable;
    const ugcRights = arrayOrNull(visibility.ugcRights);
    const targetUinsFor = arrayOrNull(visibility.targetUinsFor);
    const visibilityDeclared =
      ugcRights !== null || visibility.available === true;

    return Object.freeze({
      feed: capabilityEntry({
        available: feedAvailable,
        transport: feed.transport ?? null,
        source: feed.source ?? null,
        reason:
          feed.available !== true
            ? feed.reason ?? "no_verified_feed_protocol"
            : "feed_transport_missing",
        configuredBy: feed.configuredBy ?? null,
      }),
      authorPosts: capabilityEntry({
        available: authorPostsAvailable,
        transport: posts.transport ?? null,
        source: posts.source ?? null,
        reason:
          posts.available !== true
            ? posts.reason ?? "no_verified_author_posts_protocol"
            : "author_posts_transport_missing",
        configuredBy: posts.configuredBy ?? null,
      }),
      detail: capabilityEntry({
        available: detailAvailable,
        transport: posts.transport ?? null,
        source: posts.source ?? null,
        reason:
          posts.available !== true
            ? posts.reason ?? "no_verified_detail_protocol"
            : "detail_transport_missing",
        configuredBy: posts.configuredBy ?? null,
      }),
      comments: capabilityEntry({
        available: commentsAvailable,
        transport: commentTree.transport ?? null,
        source: commentTree.source ?? null,
        reason:
          commentTree.available !== true
            ? commentTree.reason ?? "no_verified_comment_tree_protocol"
            : "comment_tree_transport_missing",
        configuredBy: commentTree.configuredBy ?? null,
      }),
      postLike: capabilityEntry({
        available: postLikeAvailable,
        transport: postLike.transport ?? null,
        source: postLike.source ?? null,
        reason:
          postLike.available !== true
            ? postLike.reason ?? "no_verified_post_like_protocol"
            : "post_like_transport_missing",
        configuredBy: postLike.configuredBy ?? null,
        accountLikeUsed: false,
      }),
      comment: capabilityEntry({
        available: commentAvailable,
        transport: comment.transport ?? null,
        source: comment.source ?? null,
        reason:
          comment.available !== true
            ? comment.reason ?? "comment_unavailable"
            : "comment_transport_missing",
        configuredBy: comment.configuredBy ?? null,
      }),
      reply: capabilityEntry({
        available: replyAvailable,
        transport: replyAvailable ? comment.transport ?? null : null,
        source: replyAvailable ? comment.source ?? null : null,
        reason:
          comment.available !== true
            ? comment.reason ?? "comment_unavailable"
            : !strictReply
              ? "strict_parent_reply_unverified"
              : "reply_transport_missing",
        configuredBy: comment.configuredBy ?? null,
        requiresExistingParent: true,
        topLevelFallback: false,
      }),
      publish: capabilityEntry({
        available: publishAvailable,
        transport:
          (textAvailable && textPublish.transport) ||
          (imageAvailable && imagePublish.transport) ||
          null,
        source:
          (textAvailable && textPublish.source) ||
          (imageAvailable && imagePublish.source) ||
          null,
        reason: publishAvailable
          ? null
          : textPublish.available !== true && imagePublish.available !== true
            ? textPublish.reason ?? imagePublish.reason ?? "publish_unavailable"
            : "publish_transport_missing",
        configuredBy: textPublish.configuredBy ?? imagePublish.configuredBy ?? null,
        textAvailable,
        imageAvailable,
        visibilityDeclared,
        ugcRights,
        targetUinsFor,
        videoAvailable: false,
      }),
    });
  }

  isAmbiguousFailure(error) {
    if (typeof this.edge.isAmbiguousFailure === "function") {
      try {
        return this.edge.isAmbiguousFailure(error) === true;
      } catch {
        return true;
      }
    }
    return isAmbiguousDispatchFailure(error);
  }

  #unavailable(operation, caps = this.capabilities()) {
    const entry = caps[operation];
    const reason = entry?.reason ?? "capability_missing";
    return new QzoneSpaceEdgeError(
      `QZONE_SPACE_${String(operation).toUpperCase()}_UNAVAILABLE`,
      `QQ空间操作 ${operation} 当前不可用：${reason}。`,
      { operation, reason, dispatched: false },
    );
  }

  #requireId(value, field) {
    const id = trimId(value);
    if (!id) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_INVALID_TARGET",
        `缺少稳定的 ${field}，已拒绝将其作为写入目标。`,
        { dispatched: false },
      );
    }
    return id;
  }

  async fetchFeed({ limit = 10, cursor = null, since = null } = {}) {
    const caps = this.capabilities();
    if (!caps.feed.available) throw this.#unavailable("feed", caps);
    const page = await this.edge.fetchFeed({
      limit,
      cursor: cursor ?? null,
      since: since ?? null,
    });
    return normalizeFeedPage(page, { source: "feed" });
  }

  async fetchAuthorPosts({ ownerId, limit = 10, since = null, cursor = null } = {}) {
    const caps = this.capabilities();
    if (!caps.authorPosts.available) throw this.#unavailable("authorPosts", caps);
    const owner = this.#requireId(ownerId, "ownerId");
    const raw = await this.edge.fetchMoods(owner, limit);
    const page = normalizeFeedPage(raw, { ownerId: owner, source: "authorPosts" });
    // 既有网页读说是按最新一页读取，没有可验证的下一页游标；
    // 调用方按服务端时间回看窗口 + postKey 去重，不得把位置数字当稳定游标。
    return {
      items: page.items,
      nextCursor: null,
      cursorStable: false,
      since: since ?? null,
      cursor: cursor ?? null,
    };
  }

  async fetchPostDetail(ownerId, postId) {
    const caps = this.capabilities();
    if (!caps.detail.available) throw this.#unavailable("detail", caps);
    const owner = this.#requireId(ownerId, "ownerId");
    const post = this.#requireId(postId, "postId");
    const raw = await this.edge.fetchPost(owner, post);
    if (raw === null || raw === undefined) {
      return { exists: false, post: null, likeStateKnown: false, likeState: null };
    }
    if (typeof raw !== "object") {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_INVALID_DETAIL",
        "帖子详情返回了无法解析的结构。",
        { dispatched: false, operation: "detail" },
      );
    }
    const normalized = normalizeSpacePost(raw, { ownerId: owner, source: "detail" });
    if (normalized.ownerId && normalized.ownerId !== owner) {
      return { exists: false, post: null, likeStateKnown: false, likeState: null };
    }
    if (normalized.postId && normalized.postId !== post) {
      return { exists: false, post: null, likeStateKnown: false, likeState: null };
    }
    normalized.ownerId = normalized.ownerId ?? owner;
    normalized.postId = normalized.postId ?? post;
    normalized.postKey = `${owner}_${post}`;
    normalized.stableId = true;
    return {
      exists: normalized.valid !== false,
      post: normalized,
      likeStateKnown: normalized.likeStateKnown,
      likeState: normalized.likeState,
    };
  }

  async fetchComments(ownerId, postId) {
    const caps = this.capabilities();
    if (!caps.comments.available) throw this.#unavailable("comments", caps);
    const owner = this.#requireId(ownerId, "ownerId");
    const post = this.#requireId(postId, "postId");
    const raw = await this.edge.fetchCommentTree(owner, post);
    return {
      ownerId: owner,
      postId: post,
      comments: normalizeSpaceComments(raw, { ownerId: owner, postId: post }),
    };
  }

  async likePost({ ownerId, postId } = {}) {
    const caps = this.capabilities();
    if (!caps.postLike.available) throw this.#unavailable("postLike", caps);
    if (caps.postLike.accountLikeUsed !== false) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_POST_LIKE_UNVERIFIED",
        "帖子点赞未声明可用 transport，已拒绝调用。",
        { operation: "postLike", reason: "unverified_post_like", dispatched: false },
      );
    }
    const owner = this.#requireId(ownerId, "ownerId");
    const post = this.#requireId(postId, "postId");
    return this.edge.likePost({ owner, tid: post });
  }

  async addComment({ ownerId, postId, content } = {}) {
    const caps = this.capabilities();
    if (!caps.comment.available) throw this.#unavailable("comment", caps);
    const owner = this.#requireId(ownerId, "ownerId");
    const post = this.#requireId(postId, "postId");
    const text = String(content ?? "").trim();
    if (!text) {
      throw new QzoneSpaceEdgeError("QZONE_SPACE_INVALID_COMMENT", "评论内容不能为空。", {
        dispatched: false,
        operation: "comment",
      });
    }
    return this.edge.addComment({ owner, tid: post, content: text });
  }

  async replyComment({
    ownerId,
    postId,
    parentCommentId,
    commentUin = "",
    nick = "",
    content,
    direct = false,
    threadId = "",
  } = {}) {
    const caps = this.capabilities();
    if (!caps.reply.available) throw this.#unavailable("reply", caps);
    const owner = this.#requireId(ownerId, "ownerId");
    const post = this.#requireId(postId, "postId");
    const parent = this.#requireId(parentCommentId, "parentCommentId");
    const text = String(content ?? "").trim();
    if (!text) {
      throw new QzoneSpaceEdgeError("QZONE_SPACE_INVALID_COMMENT", "回复内容不能为空。", {
        dispatched: false,
        operation: "reply",
      });
    }
    return this.edge.replyComment({
      owner,
      tid: post,
      commentId: parent,
      commentUin: commentUin ?? "",
      nick: nick ?? "",
      content: text,
      direct: direct === true,
      threadId: threadId ?? "",
      // 父节点消失时必须取消，绝不回退为顶层评论。
      fallbackToThread: false,
    });
  }

  async publish({ content, images = [], ugcRight, targetUins = [], target = null } = {}) {
    const caps = this.capabilities();
    if (!caps.publish.available) throw this.#unavailable("publish", caps);
    if (!Array.isArray(images)) {
      throw new QzoneSpaceEdgeError("invalid_publish_input", "QQ空间图片参数必须是 HTTPS URL 数组", {
        operation: "publish",
      });
    }
    if (images.length > 0 && !caps.publish.imageAvailable) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_IMAGE_PUBLISH_UNAVAILABLE",
        "QQ空间图片发布当前不可用。",
        { operation: "publish", reason: "image_publish_unavailable", dispatched: false },
      );
    }
    if (images.length === 0 && !caps.publish.textAvailable) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_TEXT_PUBLISH_UNAVAILABLE",
        "QQ空间文字发布当前不可用。",
        { operation: "publish", reason: "text_publish_unavailable", dispatched: false },
      );
    }
    const text = typeof content === "string" ? content.trim() : "";
    if (!text) {
      throw new QzoneSpaceEdgeError("invalid_publish_input", "QQ空间正文必须是非空字符串", {
        operation: "publish",
      });
    }
    const right = Number(ugcRight);
    if (!Object.hasOwn(AUDIENCE_RIGHTS, right) || !Number.isInteger(right)) {
      throw new QzoneSpaceEdgeError(
        "invalid_ugc_right",
        "QQ空间可见范围必须是 1、4、16、64 或 128。",
        { operation: "publish" },
      );
    }
    if (caps.publish.ugcRights !== null && !caps.publish.ugcRights.includes(right)) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_AUDIENCE_NOT_SUPPORTED",
        "当前发布端不支持请求的可见范围，已停止本次发布。",
        { operation: "publish", reason: "audience_not_supported", dispatched: false },
      );
    }
    if (caps.publish.ugcRights === null) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_AUDIENCE_NOT_SUPPORTED",
        "发布端未声明可见范围能力，已停止本次发布。",
        { operation: "publish", reason: "visibility_capability_missing", dispatched: false },
      );
    }
    const targets = normalizeTargetUins(targetUins);
    if ((right === 16 || right === 128) && targets.length === 0) {
      throw new QzoneSpaceEdgeError(
        "target_uins_required",
        "可见范围为 16 或 128 时必须提供 target_uins。",
        { operation: "publish" },
      );
    }
    if (
      (right === 16 || right === 128) &&
      caps.publish.targetUinsFor !== null &&
      !caps.publish.targetUinsFor.includes(right)
    ) {
      throw new QzoneSpaceEdgeError(
        "QZONE_SPACE_AUDIENCE_NOT_SUPPORTED",
        "当前发布端不支持指定好友可见范围。",
        { operation: "publish", reason: "audience_not_supported", dispatched: false },
      );
    }
    return this.edge.publish({
      content: text,
      images,
      ugc_right: right,
      target_uins: targets,
      ...(target ? { target } : {}),
    });
  }
}

export function createQzoneSpaceEdge({ edge, now } = {}) {
  return new QzoneSpaceEdge({ edge, now });
}
