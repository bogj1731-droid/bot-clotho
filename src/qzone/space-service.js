// T10 / A10: QQ 空间服务层。
//
// 边界：
// - 只协调既有空间 Edge（src/edges/qzone.js 或假实现）与本地 SQLite 状态；
//   不新增平台协议、不直接发 HTTP、不读取 Cookie/凭据。
// - 写入动作（帖子点赞、评论/回复、发布）都先落稳定意图，再用
//   pending -> sending -> sent/failed/unknown 记录；任何未知结果只读收敛，
//   不因重复 tick、重启或父节点变化而重发/回退顶层。
// - 受众未知、受众版本变化、作者/账号门拒绝、睡眠门拒绝都在调用 Edge 前停止；
//   未调用候选在睡眠/撤权时取消，不补跑。
// - 帖子点赞不是 QQ 账号赞：本模块只调用 Edge 声明的帖子 likePost，
//   真实 QzoneEdge 未声明该能力时保持 unavailable。
import { randomUUID } from "node:crypto";

import {
  QzoneSpaceEdge,
  QzoneSpaceEdgeError,
  audienceRev,
  isAudienceExpansion,
  normalizeAudience,
} from "../edges/qzone-space.js";
import { QzoneSpaceStore } from "./space-store.js";

const FEED_KINDS = new Set(["feed", "authorPosts"]);
const UGC_RIGHT_VALUES = new Set([1, 4, 16, 64, 128]);
const TERMINAL_COMMENT_STATES = new Set(["sent", "failed", "unknown", "calling", "cancelled"]);

function idText(value, max = 200) {
  if (value === undefined || value === null) return "";
  if (typeof value === "number" && !Number.isFinite(value)) return "";
  const text = String(value).trim();
  if (!text || text.length > max) return "";
  return text;
}

function textReason(value, fallback) {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 200);
  if (value && typeof value === "object") {
    const nested = value.code ?? value.message;
    if (typeof nested === "string" && nested.trim()) return nested.trim().slice(0, 200);
  }
  return fallback;
}

function normalizeUins(value) {
  let list = [];
  if (Array.isArray(value)) list = value;
  else if (typeof value === "string") list = value.split(/[\s,，]+/u);
  else if (value !== undefined && value !== null) list = [value];
  return [
    ...new Set(
      list
        .map((item) => idText(item, 30))
        .filter((item) => /^\d{5,20}$/u.test(item)),
    ),
  ];
}

function providerIdFrom(result) {
  if (typeof result === "string") return idText(result) || null;
  if (!result || typeof result !== "object") return null;
  for (const key of [
    "providerId",
    "provider_id",
    "recordId",
    "record_id",
    "commentId",
    "comment_id",
    "tid",
    "id",
  ]) {
    const value = result[key];
    if (value !== undefined && value !== null) {
      const text = idText(value);
      if (text) return text;
    }
  }
  return null;
}

function outcomeFromResult(result) {
  if (typeof result === "string") {
    const providerId = idText(result);
    return providerId
      ? { status: "sent", providerId, evidence: "provider_id" }
      : { status: "unknown", reason: "empty_receipt" };
  }
  if (!result || typeof result !== "object") {
    return { status: "unknown", reason: "no_receipt" };
  }
  const statusText = String(result.status ?? result.outcome ?? "").trim().toLowerCase();
  const providerId = providerIdFrom(result);
  if (result.ambiguous === true || statusText === "unknown" || statusText === "ambiguous") {
    return {
      status: "unknown",
      providerId,
      reason: textReason(result.reason ?? result.error, "ambiguous_result"),
      errorCode: textReason(result.errorCode ?? result.code, "") || null,
    };
  }
  if (statusText === "accepted") {
    return providerId
      ? { status: "sent", providerId, evidence: result.evidence ?? "accepted" }
      : { status: "unknown", reason: "accepted_without_receipt" };
  }
  const succeeded =
    result.ok === true ||
    result.success === true ||
    ["sent", "ok", "success", "succeeded"].includes(statusText);
  if (succeeded) {
    return {
      status: "sent",
      providerId,
      evidence: result.evidence ?? (providerId ? "provider_id" : "explicit_ok"),
    };
  }
  const failed =
    result.ok === false ||
    result.success === false ||
    ["failed", "failure", "rejected", "error", "blocked"].includes(statusText) ||
    Boolean(result.error || result.errorCode);
  if (failed) {
    return {
      status: "failed",
      providerId: null,
      reason: textReason(
        result.reason ?? result.error ?? result.errorCode ?? result.code,
        "explicit_failure",
      ),
      errorCode: textReason(result.errorCode ?? result.code, "") || null,
    };
  }
  return { status: "unknown", reason: "ambiguous_result" };
}

function targetAudienceForRight(right, targetUins) {
  if (right === 1) return { kind: "public" };
  if (right === 4) return { kind: "friends" };
  if (right === 64) return { kind: "private" };
  if (right === 16 || right === 128) {
    return { kind: "specified", ...(targetUins.length > 0 ? { targetUins } : {}) };
  }
  return { kind: "unknown" };
}

function parsedExpiration(value) {
  if (value === undefined || value === null || value === "") return { ok: true, ms: null };
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, ms: Math.trunc(value) } : { ok: false };
  }
  if (typeof value === "string") {
    if (/^\d+$/u.test(value.trim())) return parsedExpiration(Number(value.trim()));
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? { ok: true, ms } : { ok: false };
  }
  return { ok: false };
}

export class QzoneSpaceService {
  constructor({
    storage = null,
    store = null,
    edge,
    now = () => Date.now(),
    isAwake = () => true,
    canUseAccount = () => true,
    authorAllowed = () => true,
    audienceAllowed = () => true,
    decideLike = null,
    lookbackHours = 24,
    maxNewLikesPerRound = 1,
  } = {}) {
    if (!edge || typeof edge.capabilities !== "function") {
      throw new TypeError("QzoneSpaceService 需要带 capabilities() 的既有 Edge");
    }
    if (!store && !storage?.main?.prepare) {
      throw new TypeError("QzoneSpaceService 需要 SqliteStorage 或 QzoneSpaceStore");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.now = now;
    this.store = store ?? new QzoneSpaceStore({ storage, now });
    this.store.ensureSchema();
    this.edge = edge instanceof QzoneSpaceEdge ? edge : new QzoneSpaceEdge({ edge, now });
    this.isAwake = isAwake;
    this.canUseAccount = canUseAccount;
    this.authorAllowed = authorAllowed;
    this.audienceAllowed = audienceAllowed;
    this.decideLike = decideLike;
    const hours = Number(lookbackHours);
    this.lookbackHours = Number.isFinite(hours) ? Math.min(168, Math.max(1, hours)) : 24;
    const maxLikes = Number(maxNewLikesPerRound);
    this.maxNewLikesPerRound = Number.isFinite(maxLikes)
      ? Math.max(0, Math.floor(maxLikes))
      : 1;
    this.queues = new Map();
    this.lastUnavailable = new Map();
  }

  async init() {
    this.store.ensureSchema();
    return this.recover();
  }

  recover() {
    this.store.ensureSchema();
    return this.store.recoverSpaceState(this.now());
  }

  async #gate(gate, ...args) {
    if (typeof gate !== "function") return false;
    try {
      return (await gate(...args)) === true;
    } catch {
      return false;
    }
  }

  async #exclusive(accountId, task) {
    const previous = this.queues.get(accountId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    this.queues.set(accountId, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(accountId) === next) this.queues.delete(accountId);
    }
  }

  #noteUnavailable(accountId, operation, reason) {
    if (!accountId) return;
    this.lastUnavailable.set(accountId, {
      operation,
      reason: textReason(reason, "unavailable"),
      at: this.now(),
    });
  }

  #unavailable(accountId, operation, capability, extra = {}) {
    const reason = capability?.reason ?? "unavailable";
    this.#noteUnavailable(accountId, operation, reason);
    return {
      status: "unavailable",
      accountId: accountId ?? null,
      operation,
      reason,
      called: false,
      ...extra,
    };
  }

  #blocked(accountId, reason, extra = {}) {
    return {
      status: "blocked",
      accountId: accountId ?? null,
      reason,
      called: false,
      ...extra,
    };
  }

  #classifyError(error) {
    const code = textReason(error?.code ?? error?.codeName, "") || null;
    if (error?.dispatched === false) {
      return {
        status: "failed",
        reason: textReason(error?.message ?? error?.code, "explicit_dispatch_failure"),
        errorCode: code,
      };
    }
    if (error?.dispatched === true) {
      return {
        status: "unknown",
        reason: textReason(error?.code ?? error?.message, "ambiguous_dispatch"),
        errorCode: code,
      };
    }
    if (error instanceof QzoneSpaceEdgeError) {
      return {
        status: "failed",
        reason: textReason(error.message, error.code),
        errorCode: error.code ?? null,
      };
    }
    let ambiguous = true;
    try {
      ambiguous = this.edge.isAmbiguousFailure(error) === true;
    } catch {
      ambiguous = true;
    }
    return {
      status: ambiguous ? "unknown" : "failed",
      reason: textReason(error?.code ?? error?.message, "operation_failed"),
      errorCode: code,
    };
  }

  #recordOutcome({ key, attemptId, outcome, now }) {
    const sentAt = outcome.status === "sent" ? now : undefined;
    this.store.transitionIntent(key, {
      from: "sending",
      to: outcome.status,
      reason: outcome.reason ?? outcome.status,
      providerId: outcome.providerId ?? null,
      recordId: outcome.providerId ?? null,
      sentAt,
      result: {
        status: outcome.status,
        providerId: outcome.providerId ?? null,
        evidence: outcome.evidence ?? null,
      },
    });
    this.store.attemptFinish(attemptId, {
      status: outcome.status,
      dispatched: outcome.status === "sent" ? true : outcome.status === "failed" ? false : null,
      providerId: outcome.providerId ?? null,
      errorCode: outcome.errorCode ?? outcome.reason ?? null,
      detail: outcome.reason ?? null,
      finishedAt: now,
    });
  }

  #reconcileExistingIntent(intent) {
    const state = String(intent?.state ?? "unknown");
    if (state === "sent") {
      return {
        status: "duplicate",
        outcome: "sent",
        reason: "already_sent",
        providerId: intent.provider_id ?? null,
        duplicate: true,
        called: false,
        attempted: false,
      };
    }
    if (state === "failed") {
      return {
        status: "duplicate",
        outcome: "failed",
        reason: intent.reason ?? "already_failed",
        duplicate: true,
        called: false,
        attempted: false,
      };
    }
    if (state === "cancelled" || state === "expired") {
      return {
        status: "duplicate",
        outcome: "cancelled",
        reason: intent.reason ?? state,
        duplicate: true,
        called: false,
        attempted: false,
      };
    }
    return {
      status: "duplicate",
      outcome: "unknown",
      reason: `intent_${state}_not_retried`,
      duplicate: true,
      noResend: true,
      called: false,
      attempted: false,
    };
  }

  #reconcileLikeIntent(accountId, ownerId, postId, key, intent, now) {
    const reconciled = this.#reconcileExistingIntent(intent);
    const likeState =
      reconciled.outcome === "sent"
        ? "sent"
        : reconciled.outcome === "failed"
          ? "failed"
          : reconciled.outcome === "cancelled"
            ? "cancelled"
            : "unknown";
    this.store.updatePost(accountId, ownerId, postId, {
      like_state: likeState,
      like_intent_key: key,
      like_reason: reconciled.reason,
      last_checked_at: now,
    });
    return reconciled;
  }

  #reconcileCommentState(accountId, ownerId, postId, commentId, key, intent, now) {
    const reconciled = this.#reconcileExistingIntent(intent);
    const state =
      reconciled.outcome === "sent"
        ? "sent"
        : reconciled.outcome === "failed"
          ? "failed"
          : reconciled.outcome === "cancelled"
            ? "cancelled"
            : "unknown";
    const existing = this.store.getComment(accountId, ownerId, postId, commentId);
    if (existing) {
      this.store.updateComment(accountId, ownerId, postId, commentId, {
        state,
        reason: reconciled.reason,
        intent_key: key,
        last_checked_at: now,
      });
    }
    return reconciled;
  }

  #cancelLike(accountId, ownerId, postId, reason, now) {
    this.store.updatePost(accountId, ownerId, postId, {
      like_state: "cancelled",
      like_reason: reason,
      last_checked_at: now,
    });
    return { status: "cancelled", reason, called: false, attempted: false };
  }

  #cancelComment(accountId, ownerId, postId, commentId, reason, now) {
    const existing = this.store.getComment(accountId, ownerId, postId, commentId);
    if (existing) {
      this.store.updateComment(accountId, ownerId, postId, commentId, {
        state: "cancelled",
        reason,
        last_checked_at: now,
      });
    }
    return { status: "cancelled", reason, called: false, attempted: false };
  }

  // ----- 读 -----

  async fetchDetail({ accountId: rawAccountId, ownerId: rawOwnerId, postId: rawPostId } = {}) {
    const accountId = idText(rawAccountId);
    const ownerId = idText(rawOwnerId);
    const postId = idText(rawPostId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      if (!ownerId || !postId) return this.#blocked(accountId, "invalid_target");
      if (!(await this.#gate(this.canUseAccount, accountId))) {
        return this.#blocked(accountId, "account_unavailable");
      }
      if (!(await this.#gate(this.isAwake, { accountId, operation: "detail" }))) {
        return { status: "deferred", accountId, reason: "asleep", called: false };
      }
      const caps = this.edge.capabilities();
      if (!caps.detail.available) {
        return this.#unavailable(accountId, "detail", caps.detail, { ownerId, postId });
      }
      try {
        const detail = await this.edge.fetchPostDetail(ownerId, postId);
        return { status: "ok", accountId, ownerId, postId, ...detail, called: true };
      } catch (error) {
        const classified = this.#classifyError(error);
        return {
          status: "error",
          accountId,
          ownerId,
          postId,
          reason: classified.reason,
          errorCode: classified.errorCode,
          errorOutcome: classified.status,
          called: true,
        };
      }
    });
  }

  async syncComments({
    accountId: rawAccountId,
    ownerId: rawOwnerId,
    postId: rawPostId,
    expectedAudienceRev = null,
  } = {}) {
    const accountId = idText(rawAccountId);
    const ownerId = idText(rawOwnerId);
    const postId = idText(rawPostId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      if (!ownerId || !postId) return this.#blocked(accountId, "invalid_target");
      const now = this.now();
      if (!(await this.#gate(this.canUseAccount, accountId))) {
        return this.#blocked(accountId, "account_unavailable");
      }
      if (!(await this.#gate(this.isAwake, { accountId, operation: "comments" }))) {
        return { status: "deferred", accountId, ownerId, postId, reason: "asleep", called: false };
      }
      const caps = this.edge.capabilities();
      if (!caps.comments.available) {
        return this.#unavailable(accountId, "comments", caps.comments, { ownerId, postId });
      }
      const resolved = await this.#resolvePostForWrite({
        accountId,
        ownerId,
        postId,
        expectedAudienceRev,
        operation: "comments",
      });
      if (!resolved.ok) {
        return {
          status: resolved.status,
          accountId,
          ownerId,
          postId,
          reason: resolved.reason,
          called: false,
        };
      }
      let fetched;
      try {
        fetched = await this.edge.fetchComments(ownerId, postId);
      } catch (error) {
        const classified = this.#classifyError(error);
        return {
          status: "error",
          accountId,
          ownerId,
          postId,
          reason: classified.reason,
          errorCode: classified.errorCode,
          errorOutcome: classified.status,
          called: true,
        };
      }
      const comments = Array.isArray(fetched?.comments) ? fetched.comments : [];
      let newComments = 0;
      let duplicates = 0;
      let unstable = 0;
      const summaries = [];
      for (const comment of comments) {
        if (!comment.stableId || !idText(comment.commentId)) {
          unstable += 1;
          summaries.push({
            commentId: comment.commentId ?? null,
            stableId: false,
            displayOnly: true,
          });
          continue;
        }
        const existing = this.store.getComment(accountId, ownerId, postId, comment.commentId);
        if (existing) {
          duplicates += 1;
          summaries.push({
            commentId: comment.commentId,
            parentCommentId: existing.parent_comment_id ?? null,
            rootCommentId: existing.root_comment_id ?? null,
            stableId: true,
            displayOnly: false,
            duplicate: true,
          });
          continue;
        }
        const inserted = this.store.insertCommentIfAbsent({
          accountId,
          ownerId,
          postId,
          commentId: comment.commentId,
          parentCommentId: comment.parentCommentId ?? null,
          rootCommentId: comment.rootCommentId ?? null,
          authorId: comment.uin ?? null,
          firstSeen: now,
          createdAt: comment.createdAt ?? null,
          audienceRev: resolved.audienceRev,
          state: "seen",
          lastCheckedAt: now,
        });
        if (inserted.created) newComments += 1;
        else duplicates += 1;
        summaries.push({
          commentId: comment.commentId,
          parentCommentId: comment.parentCommentId ?? null,
          rootCommentId: comment.rootCommentId ?? null,
          stableId: true,
          displayOnly: false,
          duplicate: !inserted.created,
        });
      }
      return {
        status: "ok",
        accountId,
        ownerId,
        postId,
        audienceKind: resolved.audience?.kind ?? null,
        commentsSeen: comments.length,
        newComments,
        duplicates,
        unstable,
        displayOnly: unstable,
        comments: summaries,
        called: true,
      };
    });
  }

  async #resolvePostForWrite({
    accountId,
    ownerId,
    postId,
    expectedAudienceRev = null,
    operation,
  }) {
    const caps = this.edge.capabilities();
    const now = this.now();
    const rowBefore = this.store.getPost(accountId, ownerId, postId);
    if (caps.detail.available) {
      let detail;
      try {
        detail = await this.edge.fetchPostDetail(ownerId, postId);
      } catch (error) {
        const classified = this.#classifyError(error);
        return {
          ok: false,
          status: "unavailable",
          reason: "detail_read_failed",
          detailError: classified,
        };
      }
      if (!detail.exists || !detail.post) {
        return { ok: false, status: "blocked", reason: "post_missing" };
      }
      const post = detail.post;
      if (!post.audienceRev || post.audience.kind === "unknown") {
        return { ok: false, status: "blocked", reason: "audience_unknown" };
      }
      if (expectedAudienceRev && post.audienceRev !== String(expectedAudienceRev)) {
        return { ok: false, status: "blocked", reason: "audience_changed" };
      }
      if (rowBefore && rowBefore.audience_rev && rowBefore.audience_rev !== post.audienceRev) {
        return { ok: false, status: "blocked", reason: "audience_changed" };
      }
      if (
        !(await this.#gate(this.audienceAllowed, post.audience, {
          accountId,
          ownerId,
          postId,
          operation,
          stage: operation,
        }))
      ) {
        return { ok: false, status: "blocked", reason: "audience_not_allowed" };
      }
      let row = rowBefore;
      if (!row) {
        const inserted = this.store.insertPostIfAbsent({
          accountId,
          ownerId,
          postId,
          firstSeen: now,
          postedAt: post.postedAt ?? null,
          audienceRev: post.audienceRev,
          audienceKind: post.audience.kind,
          likeDecision: "skip",
          likeDecisionReason: "interaction_only",
          likeState: "skipped",
          likeReason: "interaction_only",
          lastCheckedAt: now,
        });
        row = inserted.post;
      } else {
        row =
          this.store.updatePost(accountId, ownerId, postId, {
            last_checked_at: now,
          }) ?? rowBefore;
      }
      return {
        ok: true,
        row,
        post,
        audience: post.audience,
        audienceRev: post.audienceRev,
      };
    }
    if (!rowBefore) {
      return { ok: false, status: "blocked", reason: "post_not_seen" };
    }
    if (!rowBefore.audience_rev || !rowBefore.audience_kind || rowBefore.audience_kind === "unknown") {
      return { ok: false, status: "blocked", reason: "audience_unknown" };
    }
    if (expectedAudienceRev && rowBefore.audience_rev !== String(expectedAudienceRev)) {
      return { ok: false, status: "blocked", reason: "audience_changed" };
    }
    const audience = { kind: rowBefore.audience_kind };
    if (
      !(await this.#gate(this.audienceAllowed, audience, {
        accountId,
        ownerId,
        postId,
        operation,
        stage: operation,
      }))
    ) {
      return { ok: false, status: "blocked", reason: "audience_not_allowed" };
    }
    const row =
      this.store.updatePost(accountId, ownerId, postId, {
        last_checked_at: now,
      }) ?? rowBefore;
    return {
      ok: true,
      row,
      post: null,
      audience,
      audienceRev: rowBefore.audience_rev,
    };
  }

  // ----- 浏览 + 帖子点赞 -----

  async pollFeed(options = {}) {
    const accountId = idText(options.accountId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, () => this.#pollFeed({ ...options, accountId }));
  }

  async #pollFeed({
    accountId,
    feedKind = "feed",
    targetKey = null,
    ownerId = null,
    limit = 10,
  }) {
    const kind = String(feedKind ?? "feed");
    if (!FEED_KINDS.has(kind)) return this.#blocked(accountId, "invalid_feed_kind");
    const owner = idText(ownerId);
    if (kind === "authorPosts" && !owner) {
      return this.#blocked(accountId, "owner_id_required");
    }
    const target = idText(targetKey) || (kind === "authorPosts" ? owner : "home");
    const limitNumber = Number.isFinite(Number(limit))
      ? Math.max(1, Math.min(50, Math.floor(Number(limit))))
      : 10;
    const now = this.now();
    const caps = this.edge.capabilities();

    if (!(await this.#gate(this.canUseAccount, accountId))) {
      return this.#blocked(accountId, "account_unavailable", {
        feedKind: kind,
        targetKey: target,
      });
    }
    if (!(await this.#gate(this.isAwake, { accountId, operation: "browse" }))) {
      const cancelled = this.store.cancelCandidateLikes(accountId, "sleep_cancelled", now);
      return {
        status: "deferred",
        accountId,
        feedKind: kind,
        targetKey: target,
        reason: "asleep",
        candidatesCancelled: cancelled,
        called: false,
      };
    }
    const capability = caps[kind];
    if (!capability?.available) {
      return this.#unavailable(accountId, kind, capability, {
        feedKind: kind,
        targetKey: target,
        cursorUnchanged: true,
        called: false,
      });
    }

    const cursorBefore = this.store.insertCursorIfAbsent({
      accountId,
      feedKind: kind,
      targetKey: target,
      initializedAt: now,
    });
    const cutoff = now - this.lookbackHours * 60 * 60 * 1000;
    let page;
    try {
      page =
        kind === "feed"
          ? await this.edge.fetchFeed({
              limit: limitNumber,
              cursor: cursorBefore.cursor ?? null,
              since: cutoff,
            })
          : await this.edge.fetchAuthorPosts({
              ownerId: owner,
              limit: limitNumber,
              cursor: cursorBefore.cursor ?? null,
              since: cutoff,
            });
    } catch (error) {
      const classified = this.#classifyError(error);
      return {
        status: "error",
        accountId,
        feedKind: kind,
        targetKey: target,
        reason: classified.reason,
        errorCode: classified.errorCode,
        errorOutcome: classified.status,
        cursorUnchanged: true,
        fetched: 0,
        called: true,
      };
    }
    const normalizedPage =
      page && Array.isArray(page.items)
        ? page
        : { items: [], nextCursor: null, cursorStable: false };
    const items = [...normalizedPage.items].sort((a, b) => {
      const at = Number.isFinite(a.postedAt) ? a.postedAt : -Infinity;
      const bt = Number.isFinite(b.postedAt) ? b.postedAt : -Infinity;
      if (bt !== at) return bt - at;
      return String(a.postKey ?? "").localeCompare(String(b.postKey ?? ""));
    });

    let newPosts = 0;
    let duplicates = 0;
    let unstable = 0;
    let displayOnly = 0;
    let skippedPosts = 0;
    const skippedByReason = {};
    const actions = [];
    const like = {
      attempted: 0,
      sent: 0,
      failed: 0,
      unknown: 0,
      cancelled: 0,
      duplicate: 0,
      deferred: 0,
    };
    let callCount = 0;
    let detailCalls = 0;

    const addSkip = (reason) => {
      skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
    };

    for (const item of items) {
      if (!item.stableId) {
        unstable += 1;
        displayOnly += 1;
        actions.push({
          ownerId: item.ownerId ?? null,
          postId: item.postId ?? null,
          status: "display_only",
          reason: "unstable_id",
          called: false,
        });
        continue;
      }
      let row = this.store.getPost(accountId, item.ownerId, item.postId);
      if (!row) {
        const postedAt = Number.isFinite(item.postedAt) ? item.postedAt : null;
        const beforeInitialization = postedAt !== null && postedAt < cursorBefore.initialized_at;
        const outsideLookback = postedAt !== null && postedAt < cutoff;
        let decision = "skip";
        let reason = null;
        let likeState = "skipped";
        if (postedAt === null) {
          reason = "missing_post_time";
        } else if (beforeInitialization) {
          reason = "before_initialization";
        } else if (outsideLookback) {
          reason = "outside_lookback";
        } else if (item.audience.kind === "unknown" || !item.audienceRev) {
          reason = "audience_unknown";
        } else if (
          !(await this.#gate(this.audienceAllowed, item.audience, {
            accountId,
            ownerId: item.ownerId,
            postId: item.postId,
            stage: "browse",
          }))
        ) {
          reason = "audience_not_allowed";
        } else if (!(await this.#gate(this.authorAllowed, accountId, item.ownerId, item))) {
          reason = "author_not_allowed";
        } else {
          let policy = null;
          try {
            policy = this.decideLike
              ? await this.decideLike({
                  accountId,
                  ownerId: item.ownerId,
                  postId: item.postId,
                  post: item,
                  now,
                })
              : null;
          } catch {
            policy = { decision: "skip", reason: "policy_error" };
          }
          if (policy?.decision === "like") {
            decision = "like";
            reason = textReason(policy.reason, "selected");
            likeState = "candidate";
          } else {
            decision = "skip";
            reason = textReason(policy?.reason, "no_like_policy");
            likeState = "skipped";
          }
        }
        const inserted = this.store.insertPostIfAbsent({
          accountId,
          ownerId: item.ownerId,
          postId: item.postId,
          firstSeen: now,
          postedAt,
          audienceRev: item.audienceRev,
          audienceKind: item.audience.kind,
          likeDecision: decision,
          likeDecisionReason: reason,
          likeState,
          likeReason: reason,
          lastCheckedAt: now,
        });
        row = inserted.post;
        if (inserted.created) {
          newPosts += 1;
          if (likeState === "skipped") {
            skippedPosts += 1;
            displayOnly += 1;
            addSkip(reason ?? "skipped");
            actions.push({
              ownerId: item.ownerId,
              postId: item.postId,
              status: "display_only",
              reason,
              called: false,
            });
          }
        } else {
          duplicates += 1;
        }
      } else {
        duplicates += 1;
        if (row.like_state === "candidate") {
          const expired =
            row.posted_at === null ||
            row.posted_at < cursorBefore.initialized_at ||
            row.posted_at < cutoff;
          let cancelReason = null;
          if (expired) cancelReason = "expired";
          else if (item.audience.kind === "unknown" || !item.audienceRev) {
            cancelReason = "audience_unknown";
          } else if (row.audience_rev && row.audience_rev !== item.audienceRev) {
            cancelReason = "audience_changed";
          } else if (
            !(await this.#gate(this.audienceAllowed, item.audience, {
              accountId,
              ownerId: item.ownerId,
              postId: item.postId,
              stage: "browse",
            }))
          ) {
            cancelReason = "audience_not_allowed";
          }
          if (cancelReason) {
            this.store.updatePost(accountId, item.ownerId, item.postId, {
              like_state: "cancelled",
              like_reason: cancelReason,
              last_checked_at: now,
            });
            like.cancelled += 1;
            displayOnly += 1;
            actions.push({
              ownerId: item.ownerId,
              postId: item.postId,
              status: "cancelled",
              reason: cancelReason,
              called: false,
            });
            row = this.store.getPost(accountId, item.ownerId, item.postId);
          }
        }
      }

      if (!row) continue;
      if (row.like_state === "candidate") {
        if (callCount >= this.maxNewLikesPerRound) {
          like.deferred += 1;
          actions.push({
            ownerId: item.ownerId,
            postId: item.postId,
            status: "deferred",
            reason: "round_like_limit",
            called: false,
          });
          continue;
        }
        const result = await this.#attemptLike({
          accountId,
          ownerId: item.ownerId,
          postId: item.postId,
          row,
          itemAudience: item.audience,
          caps,
          now,
          initializedAt: cursorBefore.initialized_at,
          cutoff,
        });
        if (result.called) {
          callCount += 1;
          like.attempted += 1;
          if (result.detailCalled) detailCalls += 1;
        }
        if (result.status === "sent") like.sent += 1;
        else if (result.status === "failed") like.failed += 1;
        else if (result.status === "unknown") like.unknown += 1;
        else if (result.status === "cancelled") like.cancelled += 1;
        else if (result.status === "duplicate") like.duplicate += 1;
        else if (result.status === "deferred") like.deferred += 1;
        actions.push({
          ownerId: item.ownerId,
          postId: item.postId,
          status: result.status,
          outcome: result.outcome ?? result.status,
          reason: result.reason ?? null,
          providerId: result.providerId ?? null,
          called: result.called === true,
        });
        row = this.store.getPost(accountId, item.ownerId, item.postId);
      }
    }

    const nextCursor =
      normalizedPage.cursorStable === true &&
      normalizedPage.nextCursor !== null &&
      normalizedPage.nextCursor !== undefined
        ? String(normalizedPage.nextCursor)
        : cursorBefore.cursor ?? null;
    const updated = this.store.updateCursor({
      accountId,
      feedKind: kind,
      targetKey: target,
      cursor: nextCursor,
      lastPollAt: now,
      lastSuccessAt: now,
    });

    return {
      status: "ok",
      accountId,
      feedKind: kind,
      targetKey: target,
      fetched: items.length,
      seenNew: newPosts,
      duplicates,
      unstable,
      displayOnly,
      skippedPosts,
      skippedByReason,
      like,
      actions,
      items: items.map((item) => {
        const row = item.stableId
          ? this.store.getPost(accountId, item.ownerId, item.postId)
          : null;
        return {
          ownerId: item.ownerId ?? null,
          postId: item.postId ?? null,
          postKey: item.postKey ?? null,
          stableId: item.stableId,
          postedAt: item.postedAt ?? null,
          audienceKind: item.audience?.kind ?? "unknown",
          likeDecision: row?.like_decision ?? null,
          likeState: row?.like_state ?? null,
          likeReason: row?.like_reason ?? null,
        };
      }),
      cursor: {
        before: cursorBefore.cursor ?? null,
        after: updated?.cursor ?? nextCursor,
        initializedAt: cursorBefore.initialized_at,
        updated: true,
      },
      edgeReads: { page: 1, detail: detailCalls },
      called: true,
    };
  }

  async likePost({ accountId: rawAccountId, ownerId: rawOwnerId, postId: rawPostId } = {}) {
    const accountId = idText(rawAccountId);
    const ownerId = idText(rawOwnerId);
    const postId = idText(rawPostId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      if (!ownerId || !postId) return this.#blocked(accountId, "invalid_target");
      const caps = this.edge.capabilities();
      if (!caps.postLike.available) {
        return this.#unavailable(accountId, "postLike", caps.postLike, {
          ownerId,
          postId,
          accountLikeUsed: false,
        });
      }
      if (!(await this.#gate(this.canUseAccount, accountId))) {
        return this.#blocked(accountId, "account_unavailable", { ownerId, postId });
      }
      if (!(await this.#gate(this.isAwake, { accountId, operation: "like" }))) {
        return { status: "deferred", accountId, ownerId, postId, reason: "asleep", called: false };
      }
      const now = this.now();
      const row = this.store.getPost(accountId, ownerId, postId);
      if (!row) {
        return this.#blocked(accountId, "post_not_seen", { ownerId, postId });
      }
      if (row.like_state !== "candidate") {
        return {
          status: "duplicate",
          outcome: row.like_state === "sent" ? "sent" : row.like_state,
          reason: row.like_reason ?? "like_decision_already_final",
          accountId,
          ownerId,
          postId,
          duplicate: true,
          called: false,
          attempted: false,
        };
      }
      if (row.like_decision !== "like") {
        return this.#blocked(accountId, "like_decision_not_like", { ownerId, postId });
      }
      const cutoff = now - this.lookbackHours * 60 * 60 * 1000;
      const result = await this.#attemptLike({
        accountId,
        ownerId,
        postId,
        row,
        itemAudience: null,
        caps,
        now,
        initializedAt: 0,
        cutoff,
      });
      return { ...result, accountId, ownerId, postId };
    });
  }

  async #attemptLike({
    accountId,
    ownerId,
    postId,
    row,
    itemAudience,
    caps,
    now,
    initializedAt,
    cutoff,
  }) {
    const key = `qzone_space:like:${accountId}:${ownerId}:${postId}`;
    if (row.like_state !== "candidate") {
      return {
        status: "duplicate",
        outcome: row.like_state === "sent" ? "sent" : row.like_state,
        reason: row.like_reason ?? "not_candidate",
        called: false,
        attempted: false,
      };
    }
    const existingIntent = this.store.getIntent(key);
    if (existingIntent) {
      return this.#reconcileLikeIntent(accountId, ownerId, postId, key, existingIntent, now);
    }
    if (!(await this.#gate(this.canUseAccount, accountId))) {
      return this.#cancelLike(accountId, ownerId, postId, "account_unavailable", now);
    }
    if (!(await this.#gate(this.isAwake, { accountId, operation: "like" }))) {
      return this.#cancelLike(accountId, ownerId, postId, "sleep_cancelled", now);
    }
    if (
      row.posted_at === null ||
      row.posted_at === undefined ||
      row.posted_at < initializedAt ||
      row.posted_at < cutoff
    ) {
      return this.#cancelLike(accountId, ownerId, postId, "expired", now);
    }
    if (!row.audience_rev || !row.audience_kind || row.audience_kind === "unknown") {
      return this.#cancelLike(accountId, ownerId, postId, "audience_unknown", now);
    }
    let audience = itemAudience ?? { kind: row.audience_kind };
    if (itemAudience && itemAudience.kind !== "unknown") {
      const freshRev = audienceRev(itemAudience);
      if (!freshRev) {
        return this.#cancelLike(accountId, ownerId, postId, "audience_unknown", now);
      }
      if (freshRev !== row.audience_rev) {
        return this.#cancelLike(accountId, ownerId, postId, "audience_changed", now);
      }
      audience = itemAudience;
    }
    if (
      !(await this.#gate(this.audienceAllowed, audience, {
        accountId,
        ownerId,
        postId,
        stage: "like",
      }))
    ) {
      return this.#cancelLike(accountId, ownerId, postId, "audience_not_allowed", now);
    }
    if (!(await this.#gate(this.authorAllowed, accountId, ownerId, null))) {
      return this.#cancelLike(accountId, ownerId, postId, "author_not_allowed", now);
    }
    let detailCalled = false;
    if (caps.detail.available) {
      detailCalled = true;
      let detail;
      try {
        detail = await this.edge.fetchPostDetail(ownerId, postId);
      } catch (error) {
        return {
          status: "deferred",
          reason: "detail_read_failed",
          errorOutcome: this.#classifyError(error).status,
          called: false,
          attempted: false,
          detailCalled: true,
        };
      }
      if (!detail.exists || !detail.post) {
        return this.#cancelLike(accountId, ownerId, postId, "post_missing", now);
      }
      const post = detail.post;
      if (!post.audienceRev || post.audience.kind === "unknown") {
        return this.#cancelLike(accountId, ownerId, postId, "audience_unknown", now);
      }
      if (post.audienceRev !== row.audience_rev) {
        return this.#cancelLike(accountId, ownerId, postId, "audience_changed", now);
      }
      if (
        !(await this.#gate(this.audienceAllowed, post.audience, {
          accountId,
          ownerId,
          postId,
          stage: "like",
        }))
      ) {
        return this.#cancelLike(accountId, ownerId, postId, "audience_not_allowed", now);
      }
      if (detail.likeStateKnown === true && detail.likeState === true) {
        return this.#cancelLike(accountId, ownerId, postId, "already_liked", now);
      }
      audience = post.audience;
    }
    // 最终门检查紧贴 claim/调用，避免预检期间转入睡眠或撤权。
    if (!(await this.#gate(this.canUseAccount, accountId))) {
      return this.#cancelLike(accountId, ownerId, postId, "account_unavailable", now);
    }
    if (!(await this.#gate(this.isAwake, { accountId, operation: "like" }))) {
      return this.#cancelLike(accountId, ownerId, postId, "sleep_cancelled", now);
    }
    const claim = this.store.claimIntent({
      dedupeKey: key,
      account: accountId,
      action: "like",
      owner: ownerId,
      postId,
      nodeId: postId,
      materialVersion: row.audience_rev,
      state: "pending",
      reason: "selected",
      expiresAt: null,
    });
    if (!claim.created) {
      return this.#reconcileLikeIntent(
        accountId,
        ownerId,
        postId,
        key,
        claim.intent ?? this.store.getIntent(key),
        now,
      );
    }
    const attemptId = `space-like-${randomUUID()}`;
    const transport = caps.postLike.transport ?? "postLike";
    this.store.transitionIntent(key, { from: "pending", to: "sending", reason: "calling" });
    this.store.updatePost(accountId, ownerId, postId, {
      like_state: "calling",
      like_intent_key: key,
      like_reason: "calling",
      last_checked_at: now,
    });
    this.store.attemptStart({
      id: attemptId,
      dedupeKey: key,
      transport,
      startedAt: now,
    });
    let outcome;
    let called = false;
    try {
      called = true;
      const result = await this.edge.likePost({ ownerId, postId });
      outcome = outcomeFromResult(result);
    } catch (error) {
      outcome = this.#classifyError(error);
    }
    const finishedAt = this.now();
    this.#recordOutcome({ key, attemptId, outcome, now: finishedAt });
    this.store.updatePost(accountId, ownerId, postId, {
      like_state: outcome.status,
      like_intent_key: key,
      like_reason: outcome.reason ?? outcome.status,
      last_checked_at: finishedAt,
    });
    return {
      status: outcome.status,
      reason: outcome.reason ?? null,
      providerId: outcome.providerId ?? null,
      evidence: outcome.evidence ?? null,
      called,
      attempted: called,
      detailCalled,
      intentKey: key,
      attemptId,
    };
  }

  // ----- 评论/回复 -----

  async commentOnPost({
    accountId: rawAccountId,
    ownerId: rawOwnerId,
    postId: rawPostId,
    requestId: rawRequestId,
    content: rawContent,
    expectedAudienceRev = null,
  } = {}) {
    const accountId = idText(rawAccountId);
    const ownerId = idText(rawOwnerId);
    const postId = idText(rawPostId);
    const requestId = idText(rawRequestId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      if (!ownerId || !postId) return this.#blocked(accountId, "invalid_target");
      if (!requestId) return this.#blocked(accountId, "request_id_required");
      const key = `qzone_space:comment:${accountId}:${ownerId}:${postId}:${requestId}`;
      const existing = this.store.getIntent(key);
      if (existing) {
        return {
          ...this.#reconcileExistingIntent(existing),
          accountId,
          ownerId,
          postId,
          requestId,
        };
      }
      const content = String(rawContent ?? "").trim();
      if (!content) return this.#blocked(accountId, "comment_content_required");
      if (!(await this.#gate(this.canUseAccount, accountId))) {
        return this.#blocked(accountId, "account_unavailable");
      }
      if (!(await this.#gate(this.isAwake, { accountId, operation: "comment" }))) {
        return { status: "deferred", accountId, ownerId, postId, reason: "asleep", called: false };
      }
      const caps = this.edge.capabilities();
      if (!caps.comment.available) {
        return this.#unavailable(accountId, "comment", caps.comment, { ownerId, postId });
      }
      const resolved = await this.#resolvePostForWrite({
        accountId,
        ownerId,
        postId,
        expectedAudienceRev,
        operation: "comment",
      });
      if (!resolved.ok) {
        return {
          status: resolved.status,
          accountId,
          ownerId,
          postId,
          requestId,
          reason: resolved.reason,
          called: false,
        };
      }
      const claim = this.store.claimIntent({
        dedupeKey: key,
        account: accountId,
        action: "comment",
        owner: ownerId,
        postId,
        nodeId: requestId,
        parentId: null,
        materialVersion: resolved.audienceRev,
        state: "pending",
        reason: "user_requested",
        expiresAt: null,
      });
      if (!claim.created) {
        return {
          ...this.#reconcileExistingIntent(claim.intent ?? this.store.getIntent(key)),
          accountId,
          ownerId,
          postId,
          requestId,
        };
      }
      const now = this.now();
      const attemptId = `space-comment-${randomUUID()}`;
      this.store.transitionIntent(key, { from: "pending", to: "sending", reason: "calling" });
      this.store.attemptStart({
        id: attemptId,
        dedupeKey: key,
        transport: caps.comment.transport ?? "comment",
        startedAt: now,
      });
      let outcome;
      let called = false;
      try {
        called = true;
        const result = await this.edge.addComment({ ownerId, postId, content });
        outcome = outcomeFromResult(result);
      } catch (error) {
        outcome = this.#classifyError(error);
      }
      const finishedAt = this.now();
      this.#recordOutcome({ key, attemptId, outcome, now: finishedAt });
      if (outcome.status === "sent" && outcome.providerId) {
        const inserted = this.store.insertCommentIfAbsent({
          accountId,
          ownerId,
          postId,
          commentId: outcome.providerId,
          parentCommentId: null,
          rootCommentId: outcome.providerId,
          authorId: accountId,
          firstSeen: finishedAt,
          createdAt: finishedAt,
          audienceRev: resolved.audienceRev,
          state: "sent",
          lastCheckedAt: finishedAt,
        });
        if (inserted.comment) {
          this.store.updateComment(accountId, ownerId, postId, outcome.providerId, {
            state: "sent",
            reason: outcome.reason ?? "comment_sent",
            intent_key: key,
            last_checked_at: finishedAt,
          });
        }
      }
      return {
        status: outcome.status,
        reason: outcome.reason ?? null,
        providerId: outcome.providerId ?? null,
        accountId,
        ownerId,
        postId,
        requestId,
        called,
        attempted: called,
        intentKey: key,
        attemptId,
      };
    });
  }

  async replyToComment({
    accountId: rawAccountId,
    ownerId: rawOwnerId,
    postId: rawPostId,
    targetCommentId: rawTargetId,
    content: rawContent,
    expectedAudienceRev = null,
  } = {}) {
    const accountId = idText(rawAccountId);
    const ownerId = idText(rawOwnerId);
    const postId = idText(rawPostId);
    const targetCommentId = idText(rawTargetId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      if (!ownerId || !postId || !targetCommentId) {
        return this.#blocked(accountId, "invalid_target");
      }
      const key = `qzone_space:reply:${accountId}:${ownerId}:${postId}:${targetCommentId}`;
      const existing = this.store.getIntent(key);
      if (existing) {
        return {
          ...this.#reconcileExistingIntent(existing),
          accountId,
          ownerId,
          postId,
          targetCommentId,
        };
      }
      const content = String(rawContent ?? "").trim();
      if (!content) return this.#blocked(accountId, "comment_content_required");
      if (!(await this.#gate(this.canUseAccount, accountId))) {
        return this.#blocked(accountId, "account_unavailable");
      }
      if (!(await this.#gate(this.isAwake, { accountId, operation: "reply" }))) {
        return {
          status: "deferred",
          accountId,
          ownerId,
          postId,
          targetCommentId,
          reason: "asleep",
          called: false,
        };
      }
      const caps = this.edge.capabilities();
      if (!caps.reply.available) {
        return this.#unavailable(accountId, "reply", caps.reply, {
          ownerId,
          postId,
          targetCommentId,
          topLevelFallback: false,
        });
      }
      if (!caps.comments.available) {
        return this.#unavailable(accountId, "comments", caps.comments, {
          ownerId,
          postId,
          targetCommentId,
        });
      }
      const resolved = await this.#resolvePostForWrite({
        accountId,
        ownerId,
        postId,
        expectedAudienceRev,
        operation: "reply",
      });
      if (!resolved.ok) {
        return {
          status: resolved.status,
          accountId,
          ownerId,
          postId,
          targetCommentId,
          reason: resolved.reason,
          called: false,
        };
      }
      const now = this.now();
      let stored = this.store.getComment(accountId, ownerId, postId, targetCommentId);
      if (stored && TERMINAL_COMMENT_STATES.has(stored.state)) {
        if (stored.state === "cancelled") {
          return {
            status: "cancelled",
            reason: stored.reason ?? "cancelled_before_call",
            accountId,
            ownerId,
            postId,
            targetCommentId,
            duplicate: true,
            called: false,
          };
        }
        return {
          status: "duplicate",
          outcome: stored.state === "calling" ? "unknown" : stored.state,
          reason: stored.reason ?? "existing_comment_state_not_retried",
          accountId,
          ownerId,
          postId,
          targetCommentId,
          duplicate: true,
          noResend: stored.state === "calling",
          called: false,
        };
      }
      let tree;
      try {
        tree = await this.edge.fetchComments(ownerId, postId);
      } catch (error) {
        const classified = this.#classifyError(error);
        return {
          status: "error",
          accountId,
          ownerId,
          postId,
          targetCommentId,
          reason: classified.reason,
          errorCode: classified.errorCode,
          errorOutcome: classified.status,
          called: true,
        };
      }
      const comments = Array.isArray(tree?.comments) ? tree.comments : [];
      const byId = new Map(comments.map((item) => [item.commentId, item]));
      const target = byId.get(targetCommentId);
      if (!target) {
        if (!stored) {
          this.store.insertCommentIfAbsent({
            accountId,
            ownerId,
            postId,
            commentId: targetCommentId,
            parentCommentId: null,
            rootCommentId: null,
            authorId: null,
            firstSeen: now,
            createdAt: null,
            audienceRev: resolved.audienceRev,
            state: "cancelled",
            lastCheckedAt: now,
          });
        }
        this.#cancelComment(
          accountId,
          ownerId,
          postId,
          targetCommentId,
          "parent_comment_missing",
          now,
        );
        return {
          status: "cancelled",
          reason: "parent_comment_missing",
          accountId,
          ownerId,
          postId,
          targetCommentId,
          called: false,
        };
      }
      let chainBroken = false;
      const seen = new Set();
      let cursor = target;
      while (cursor?.parentCommentId) {
        if (seen.has(cursor.commentId)) {
          chainBroken = true;
          break;
        }
        seen.add(cursor.commentId);
        const parent = byId.get(cursor.parentCommentId);
        if (!parent) {
          chainBroken = true;
          break;
        }
        cursor = parent;
      }
      if (chainBroken || (target.parentCommentId && !target.rootCommentId)) {
        this.#cancelComment(
          accountId,
          ownerId,
          postId,
          targetCommentId,
          "parent_comment_missing",
          now,
        );
        return {
          status: "cancelled",
          reason: "parent_comment_missing",
          accountId,
          ownerId,
          postId,
          targetCommentId,
          called: false,
        };
      }
      if (stored) {
        const storedParent = stored.parent_comment_id ?? null;
        const storedRoot = stored.root_comment_id ?? null;
        if (
          storedParent !== (target.parentCommentId ?? null) ||
          storedRoot !== (target.rootCommentId ?? null)
        ) {
          this.#cancelComment(
            accountId,
            ownerId,
            postId,
            targetCommentId,
            "parent_changed",
            now,
          );
          return {
            status: "cancelled",
            reason: "parent_changed",
            accountId,
            ownerId,
            postId,
            targetCommentId,
            called: false,
          };
        }
        if (stored.audience_rev && stored.audience_rev !== resolved.audienceRev) {
          this.#cancelComment(
            accountId,
            ownerId,
            postId,
            targetCommentId,
            "audience_changed",
            now,
          );
          return {
            status: "cancelled",
            reason: "audience_changed",
            accountId,
            ownerId,
            postId,
            targetCommentId,
            called: false,
          };
        }
        this.store.updateComment(accountId, ownerId, postId, targetCommentId, {
          state: "candidate",
          reason: "reply_selected",
          last_checked_at: now,
        });
      } else {
        this.store.insertCommentIfAbsent({
          accountId,
          ownerId,
          postId,
          commentId: targetCommentId,
          parentCommentId: target.parentCommentId ?? null,
          rootCommentId: target.rootCommentId ?? null,
          authorId: target.uin ?? null,
          firstSeen: now,
          createdAt: target.createdAt ?? null,
          audienceRev: resolved.audienceRev,
          state: "candidate",
          lastCheckedAt: now,
        });
        this.store.updateComment(accountId, ownerId, postId, targetCommentId, {
          state: "candidate",
          reason: "reply_selected",
          last_checked_at: now,
        });
      }
      const claim = this.store.claimIntent({
        dedupeKey: key,
        account: accountId,
        action: "reply",
        owner: ownerId,
        postId,
        nodeId: targetCommentId,
        parentId: targetCommentId,
        materialVersion: resolved.audienceRev,
        state: "pending",
        reason: "user_requested",
        expiresAt: null,
      });
      if (!claim.created) {
        return {
          ...this.#reconcileCommentState(
            accountId,
            ownerId,
            postId,
            targetCommentId,
            key,
            claim.intent ?? this.store.getIntent(key),
            now,
          ),
          accountId,
          ownerId,
          postId,
          targetCommentId,
        };
      }
      const attemptId = `space-reply-${randomUUID()}`;
      this.store.transitionIntent(key, { from: "pending", to: "sending", reason: "calling" });
      this.store.updateComment(accountId, ownerId, postId, targetCommentId, {
        state: "calling",
        reason: "calling",
        intent_key: key,
        last_checked_at: now,
      });
      this.store.attemptStart({
        id: attemptId,
        dedupeKey: key,
        transport: caps.reply.transport ?? "reply",
        startedAt: now,
      });
      let outcome;
      let called = false;
      try {
        called = true;
        const result = await this.edge.replyComment({
          ownerId,
          postId,
          parentCommentId: targetCommentId,
          commentUin: target.uin ?? "",
          nick: target.name ?? "",
          content,
          direct: Boolean(target.parentCommentId),
          threadId: target.threadId ?? target.rootCommentId ?? targetCommentId,
        });
        outcome = outcomeFromResult(result);
      } catch (error) {
        outcome = this.#classifyError(error);
      }
      const finishedAt = this.now();
      this.#recordOutcome({ key, attemptId, outcome, now: finishedAt });
      this.store.updateComment(accountId, ownerId, postId, targetCommentId, {
        state: outcome.status,
        reason: outcome.reason ?? outcome.status,
        intent_key: key,
        last_checked_at: finishedAt,
      });
      if (outcome.status === "sent" && outcome.providerId) {
        const rootId = target.rootCommentId ?? targetCommentId;
        const inserted = this.store.insertCommentIfAbsent({
          accountId,
          ownerId,
          postId,
          commentId: outcome.providerId,
          parentCommentId: targetCommentId,
          rootCommentId: rootId,
          authorId: accountId,
          firstSeen: finishedAt,
          createdAt: finishedAt,
          audienceRev: resolved.audienceRev,
          state: "sent",
          lastCheckedAt: finishedAt,
        });
        if (inserted.comment) {
          this.store.updateComment(accountId, ownerId, postId, outcome.providerId, {
            state: "sent",
            reason: outcome.reason ?? "reply_sent",
            intent_key: key,
            last_checked_at: finishedAt,
          });
        }
      }
      return {
        status: outcome.status,
        reason: outcome.reason ?? null,
        providerId: outcome.providerId ?? null,
        accountId,
        ownerId,
        postId,
        targetCommentId,
        called,
        attempted: called,
        intentKey: key,
        attemptId,
      };
    });
  }

  // ----- 发布 -----

  async publish({
    accountId: rawAccountId,
    requestId: rawRequestId,
    content: rawContent,
    images: rawImages,
    audience = null,
    ugcRight: rawUgcRight,
    targetUins: rawTargetUins,
    sourceAudience = null,
    expiresAt: rawExpiresAt,
    target = null,
  } = {}) {
    const accountId = idText(rawAccountId);
    const requestId = idText(rawRequestId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      if (!requestId) return this.#blocked(accountId, "request_id_required");
      const key = `qzone_space:publish:${accountId}:${requestId}`;
      const existing = this.store.getIntent(key);
      if (existing) {
        return {
          ...this.#reconcileExistingIntent(existing),
          accountId,
          requestId,
        };
      }
      if (!(await this.#gate(this.canUseAccount, accountId))) {
        return this.#blocked(accountId, "account_unavailable");
      }
      if (!(await this.#gate(this.isAwake, { accountId, operation: "publish" }))) {
        return { status: "deferred", accountId, requestId, reason: "asleep", called: false };
      }
      const caps = this.edge.capabilities();
      if (!caps.publish.available) {
        return this.#unavailable(accountId, "publish", caps.publish, { requestId });
      }
      const content = typeof rawContent === "string" ? rawContent.trim() : "";
      if (!content) return this.#blocked(accountId, "publish_content_required", { requestId });
      if (rawImages !== undefined && !Array.isArray(rawImages)) {
        return this.#blocked(accountId, "invalid_images", { requestId });
      }
      const images = Array.isArray(rawImages) ? rawImages.map((item) => String(item)) : [];
      if (images.some((item) => !/^https:\/\//iu.test(item))) {
        return this.#blocked(accountId, "invalid_images", { requestId });
      }
      if ((images.length > 0 && !caps.publish.imageAvailable) ||
          (images.length === 0 && !caps.publish.textAvailable)) {
        return this.#blocked(
          accountId,
          images.length > 0 ? "image_publish_unavailable" : "text_publish_unavailable",
          { requestId },
        );
      }
      const now = this.now();
      const expiration = parsedExpiration(rawExpiresAt);
      if (!expiration.ok) {
        return this.#blocked(accountId, "invalid_expiration", { requestId });
      }
      if (expiration.ms !== null && expiration.ms <= now) {
        return this.#blocked(accountId, "publish_expired", { requestId });
      }
      let explicitTargets = normalizeUins(rawTargetUins);
      let audienceInput = audience;
      let audienceObject =
        audienceInput !== null && audienceInput !== undefined
          ? normalizeAudience(audienceInput)
          : null;
      if (audienceObject && audienceObject.kind === "specified") {
        const fromAudience = normalizeUins(audienceObject.targetUins ?? []);
        if (explicitTargets.length === 0) explicitTargets = fromAudience;
      }
      let right =
        rawUgcRight === undefined || rawUgcRight === null ? null : Number(rawUgcRight);
      if (right === null) {
        if (!audienceObject || audienceObject.kind === "unknown") {
          return this.#blocked(accountId, "audience_unknown", { requestId });
        }
        if (audienceObject.kind === "public") right = 1;
        else if (audienceObject.kind === "friends") right = 4;
        else if (audienceObject.kind === "specified") right = 16;
        else if (audienceObject.kind === "private") right = 64;
        else right = null;
      }
      if (!Number.isInteger(right) || !UGC_RIGHT_VALUES.has(right)) {
        return this.#blocked(accountId, "invalid_audience", { requestId });
      }
      if ((right === 16 || right === 128) && explicitTargets.length === 0) {
        return this.#blocked(accountId, "target_uins_required", { requestId });
      }
      const targetAudienceObject = targetAudienceForRight(right, explicitTargets);
      if (audienceObject) {
        if (audienceObject.kind === "unknown") {
          return this.#blocked(accountId, "audience_unknown", { requestId });
        }
        if (audienceObject.kind !== targetAudienceObject.kind) {
          // audience 与显式 ugcRight 冲突时不能任选其一：任其落到更公开的
          // 可见范围就是扩大受众，必须在 claim/调用前停止。
          return this.#blocked(accountId, "audience_conflict", { requestId });
        }
        if (targetAudienceObject.kind === "specified") {
          const requestedTargets = normalizeUins(audienceObject.targetUins ?? []);
          if (
            requestedTargets.length > 0 &&
            [...requestedTargets].sort().join(",") !== [...explicitTargets].sort().join(",")
          ) {
            return this.#blocked(accountId, "audience_conflict", { requestId });
          }
        }
      }
      if (caps.publish.ugcRights === null || !Array.isArray(caps.publish.ugcRights)) {
        return this.#blocked(accountId, "audience_not_supported", { requestId });
      }
      if (!caps.publish.ugcRights.includes(right)) {
        return this.#blocked(accountId, "audience_not_supported", { requestId });
      }
      if (
        (right === 16 || right === 128) &&
        caps.publish.targetUinsFor !== null &&
        Array.isArray(caps.publish.targetUinsFor) &&
        !caps.publish.targetUinsFor.includes(right)
      ) {
        return this.#blocked(accountId, "audience_not_supported", { requestId });
      }
      if (sourceAudience !== null && sourceAudience !== undefined) {
        const source = normalizeAudience(sourceAudience);
        if (source.kind === "unknown") {
          return this.#blocked(accountId, "source_audience_unknown", { requestId });
        }
        if (isAudienceExpansion(source, targetAudienceObject)) {
          return this.#blocked(accountId, "audience_expansion_blocked", { requestId });
        }
      }
      const claim = this.store.claimIntent({
        dedupeKey: key,
        account: accountId,
        action: "publish",
        owner: null,
        postId: null,
        nodeId: requestId,
        parentId: null,
        materialVersion: audienceRev(targetAudienceObject) ?? String(right),
        state: "pending",
        reason: "user_requested",
        expiresAt: expiration.ms,
      });
      if (!claim.created) {
        return {
          ...this.#reconcileExistingIntent(claim.intent ?? this.store.getIntent(key)),
          accountId,
          requestId,
        };
      }
      const attemptId = `space-publish-${randomUUID()}`;
      this.store.transitionIntent(key, { from: "pending", to: "sending", reason: "calling" });
      this.store.attemptStart({
        id: attemptId,
        dedupeKey: key,
        transport: caps.publish.transport ?? "publish",
        startedAt: now,
      });
      let outcome;
      let called = false;
      try {
        called = true;
        const result = await this.edge.publish({
          content,
          images,
          ugcRight: right,
          targetUins: explicitTargets,
          ...(target === null || target === undefined ? {} : { target }),
        });
        outcome = outcomeFromResult(result);
      } catch (error) {
        outcome = this.#classifyError(error);
      }
      const finishedAt = this.now();
      this.#recordOutcome({ key, attemptId, outcome, now: finishedAt });
      return {
        status: outcome.status,
        reason: outcome.reason ?? null,
        providerId: outcome.providerId ?? null,
        evidence: outcome.evidence ?? null,
        accountId,
        requestId,
        ugcRight: right,
        called,
        attempted: called,
        intentKey: key,
        attemptId,
      };
    });
  }

  // ----- 状态/设置页 -----

  async status({ accountId: rawAccountId } = {}) {
    const accountId = idText(rawAccountId);
    if (!accountId) return this.#blocked(null, "account_id_required");
    return this.#exclusive(accountId, async () => {
      const caps = this.edge.capabilities();
      const accountAvailable = await this.#gate(this.canUseAccount, accountId);
      const awake = await this.#gate(this.isAwake, { accountId, operation: "status" });
      const modules = {};
      for (const name of [
        "feed",
        "authorPosts",
        "detail",
        "comments",
        "postLike",
        "comment",
        "reply",
        "publish",
      ]) {
        const cap = caps[name];
        modules[name] = {
          declared: Boolean(cap.configuredBy) || cap.available === true,
          available: cap.available === true,
          reason: cap.reason ?? null,
          transport: cap.transport ?? null,
          configuredBy: cap.configuredBy ?? null,
          policyAllowed: accountAvailable && awake,
        };
      }
      return {
        status: "ok",
        accountId,
        awake,
        accountAvailable,
        modules,
        publishAudiences: {
          ugcRights: caps.publish.ugcRights ?? null,
          targetUinsFor: caps.publish.targetUinsFor ?? null,
        },
        stats: {
          posts: this.store.postStats(accountId),
          comments: this.store.commentStats(accountId),
        },
        lastUnavailable: this.lastUnavailable.get(accountId) ?? null,
      };
    });
  }
}

export function createQzoneSpaceService(options = {}) {
  return new QzoneSpaceService(options);
}
