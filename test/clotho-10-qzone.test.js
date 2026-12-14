import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { createQzoneEdge, QzoneEdgeError } from "../src/edges/qzone.js";
import {
  QzoneSpaceEdge,
  createQzoneSpaceEdge,
  isAudienceExpansion,
  normalizeAudience,
} from "../src/edges/qzone-space.js";
import { QzoneSpaceService } from "../src/qzone/space-service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const ACCOUNT = "10001";

function rawPost(ownerId, postId, postedAt, audience = "public", extra = {}) {
  return {
    ownerId,
    postId,
    postedAt,
    audience,
    content: `post-${postId}`,
    ...extra,
  };
}

function commentItem(id, uin, content, at, { parent = null, name = "网友" } = {}) {
  const item = {
    tid: id,
    uin,
    name,
    content,
    create_time: Math.floor(at / 1000),
  };
  if (parent) item.commentId = parent;
  return item;
}

async function setup(t, options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "clotho-10-qzone-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  t.after(async () => {
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  const clock = { now: options.nowMs ?? 1_800_000_000_000 };
  const calls = {
    feed: 0,
    authorPosts: 0,
    detail: 0,
    comments: 0,
    like: 0,
    comment: 0,
    reply: 0,
    publish: 0,
  };
  const last = {
    feed: null,
    authorPosts: null,
    detail: null,
    comments: null,
    like: null,
    comment: null,
    reply: null,
    publish: null,
  };
  const state = {
    awake: true,
    accountAvailable: true,
    authorAllowed: true,
    audienceAllowed: null,
    decideLike: options.decideLike ?? null,
    strictReply: options.strictReply ?? false,
    feedItems: [],
    authorItems: [],
    details: new Map(),
    trees: new Map(),
    nextCursor: null,
    cursorStable: false,
    feedError: null,
    authorError: null,
    detailError: null,
    commentsError: null,
    likeError: null,
    commentError: null,
    replyError: null,
    publishError: null,
    likeResult: null,
    commentResult: null,
    replyResult: null,
    publishResult: null,
    ugcRights: [1, 4, 16, 64, 128],
    targetUinsFor: [16, 128],
    textPublishAvailable: true,
    imagePublishAvailable: true,
  };

  const capabilities = () => ({
    feed: { available: true, transport: "fake-feed" },
    userPosts: { available: true, transport: "fake-web" },
    postLike: { available: true, transport: "fake-post-like" },
    commentTree: { available: true, transport: "fake-web" },
    comment: {
      available: true,
      transport: "fake-web",
      strictReply: state.strictReply,
    },
    textPublish: {
      available: state.textPublishAvailable,
      transport: "fake-native",
    },
    imagePublish: {
      available: state.imagePublishAvailable,
      transport: "fake-native",
    },
    visibility: {
      available: true,
      ugcRights: state.ugcRights,
      targetUinsFor: state.targetUinsFor,
    },
  });

  const legacy = {
    capabilities,
    async fetchFeed(args) {
      calls.feed += 1;
      last.feed = args;
      if (state.feedError) throw state.feedError;
      return {
        items: state.feedItems.slice(0, args?.limit ?? state.feedItems.length),
        nextCursor: state.nextCursor,
        cursorStable: state.cursorStable,
      };
    },
    async fetchMoods(owner, num = 10) {
      calls.authorPosts += 1;
      last.authorPosts = { owner, num };
      if (state.authorError) throw state.authorError;
      return state.authorItems.slice(0, num);
    },
    async fetchPost(owner, tid) {
      calls.detail += 1;
      last.detail = { owner, tid };
      if (state.detailError) throw state.detailError;
      return state.details.get(`${owner}_${tid}`) ?? null;
    },
    async fetchCommentTree(owner, tid) {
      calls.comments += 1;
      last.comments = { owner, tid };
      if (state.commentsError) throw state.commentsError;
      return state.trees.get(`${owner}_${tid}`) ?? [];
    },
    async likePost(args) {
      calls.like += 1;
      last.like = args;
      if (state.likeError) throw state.likeError;
      return state.likeResult ?? { ok: true, providerId: `like-${calls.like}` };
    },
    async addComment(args) {
      calls.comment += 1;
      last.comment = args;
      if (state.commentError) throw state.commentError;
      return state.commentResult ?? { ok: true, providerId: `comment-${calls.comment}` };
    },
    async replyComment(args) {
      calls.reply += 1;
      last.reply = args;
      if (state.replyError) throw state.replyError;
      return state.replyResult ?? { ok: true, providerId: `reply-${calls.reply}` };
    },
    async publish(args) {
      calls.publish += 1;
      last.publish = args;
      if (state.publishError) throw state.publishError;
      return state.publishResult ?? { ok: true, providerId: `publish-${calls.publish}` };
    },
    invalidateSession() {},
    isAmbiguousFailure(error) {
      if (error?.dispatched === true) return true;
      if (error?.dispatched === false) return false;
      if (error?.code === "ONEBOT_API_TIMEOUT") return true;
      if (error?.code === "PRECONDITION_FAILED") return false;
      return true;
    },
  };

  const makeService = (overrides = {}) =>
    new QzoneSpaceService({
      storage,
      edge: legacy,
      now: () => clock.now,
      isAwake: () => state.awake,
      canUseAccount: () => state.accountAvailable,
      authorAllowed: () => state.authorAllowed,
      audienceAllowed: (audience) =>
        state.audienceAllowed
          ? state.audienceAllowed(audience)
          : audience.kind !== "unknown",
      decideLike: (args) =>
        state.decideLike ? state.decideLike(args) : { decision: "like", reason: "rule" },
      ...overrides,
    });

  return { root, storage, clock, calls, last, state, legacy, makeService };
}

test("Q1：feed 与 authorPosts 同帖只 seen 一次；重复 tick/重启不重发；账号赞为 0", async (t) => {
  const h = await setup(t);
  const service = h.makeService();
  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.status, "ok");
  assert.equal(result.seenNew, 0);

  h.clock.now += 60_000;
  const post = rawPost("40001", "p1", h.clock.now, "public");
  h.state.feedItems = [post];
  h.state.authorItems = [post];
  h.state.details.set("40001_p1", post);

  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.status, "ok");
  assert.equal(result.seenNew, 1);
  assert.equal(result.like.attempted, 1);
  assert.equal(result.like.sent, 1);
  assert.equal(h.calls.like, 1);
  assert.equal(h.last.like.tid, "p1");
  assert.equal(h.last.like.owner, "40001");

  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.seenNew, 0);
  assert.equal(result.duplicates, 1);
  assert.equal(result.like.attempted, 0);
  assert.equal(h.calls.like, 1);

  result = await service.pollFeed({
    accountId: ACCOUNT,
    feedKind: "authorPosts",
    ownerId: "40001",
  });
  assert.equal(result.status, "ok");
  assert.equal(result.seenNew, 0);
  assert.equal(result.duplicates, 1);
  assert.equal(result.like.attempted, 0);
  assert.equal(h.calls.like, 1);

  const restarted = h.makeService();
  await restarted.init();
  result = await restarted.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.seenNew, 0);
  assert.equal(h.calls.like, 1);

  const stats = restarted.store.postStats(ACCOUNT);
  assert.equal(stats.seenPosts, 1);
  assert.equal(stats.likeSent, 1);
  assert.equal(stats.likeUnknown, 0);

  const status = await restarted.status({ accountId: ACCOUNT });
  assert.equal(status.status, "ok");
  assert.equal(status.modules.feed.available, true);
  assert.equal(status.modules.postLike.available, true);
  assert.equal(status.stats.posts.likeSent, 1);
});

test("每轮最多 1 个新帖子点赞；未尝试候选留到下一轮且不重复", async (t) => {
  const h = await setup(t);
  const service = h.makeService({ maxNewLikesPerRound: 1 });
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });

  h.clock.now += 60_000;
  const p1 = rawPost("40001", "p1", h.clock.now, "public");
  const p2 = rawPost("40002", "p2", h.clock.now, "public");
  h.state.feedItems = [p1, p2];
  h.state.details.set("40001_p1", p1);
  h.state.details.set("40002_p2", p2);

  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.seenNew, 2);
  assert.equal(result.like.attempted, 1);
  assert.equal(result.like.deferred, 1);
  assert.equal(h.calls.like, 1);
  assert.ok(result.actions.some((item) => item.status === "deferred"));

  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.seenNew, 0);
  assert.equal(result.like.attempted, 1);
  assert.equal(result.like.sent, 1);
  assert.equal(h.calls.like, 2);

  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.attempted, 0);
  assert.equal(h.calls.like, 2);
  assert.equal(service.store.postStats(ACCOUNT).likeSent, 2);
});

test("游标持久化；读取失败不推进游标且不触发动作", async (t) => {
  const h = await setup(t);
  const service = h.makeService();

  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.cursor.before, null);
  assert.ok(result.cursor.initializedAt);

  h.state.nextCursor = "cursor-1";
  h.state.cursorStable = true;
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(h.last.feed.cursor, null);
  assert.equal(result.cursor.after, "cursor-1");
  assert.equal(service.store.getCursor(ACCOUNT, "feed", "home").cursor, "cursor-1");

  h.state.nextCursor = "cursor-2";
  h.state.feedError = new QzoneEdgeError("PRECONDITION_FAILED", "feed down", {
    dispatched: false,
  });
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.status, "error");
  assert.equal(result.cursorUnchanged, true);
  assert.equal(h.last.feed.cursor, "cursor-1");
  assert.equal(service.store.getCursor(ACCOUNT, "feed", "home").cursor, "cursor-1");

  h.state.feedError = null;
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.status, "ok");
  assert.equal(result.cursor.before, "cursor-1");
  assert.equal(result.cursor.after, "cursor-2");
  assert.equal(service.store.getCursor(ACCOUNT, "feed", "home").last_success_at, h.clock.now);
});

test("unknown 结果不重发；重启恢复 sending -> unknown 且不补发", async (t) => {
  const h = await setup(t);
  const service = h.makeService();
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });

  h.clock.now += 60_000;
  const p1 = rawPost("40001", "p1", h.clock.now, "public");
  h.state.feedItems = [p1];
  h.state.details.set("40001_p1", p1);
  h.state.likeError = new QzoneEdgeError("ONEBOT_API_TIMEOUT", "timeout", {
    dispatched: true,
  });

  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.unknown, 1);
  assert.equal(result.like.sent, 0);
  assert.equal(h.calls.like, 1);

  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.attempted, 0);
  assert.equal(h.calls.like, 1);
  assert.equal(service.store.getIntent(`qzone_space:like:${ACCOUNT}:40001:p1`).state, "unknown");

  const restarted = h.makeService();
  await restarted.init();
  result = await restarted.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(h.calls.like, 1);
  assert.equal(restarted.store.getPost(ACCOUNT, "40001", "p1").like_state, "unknown");

  // 模拟进程在调用中退出（DB 里留下 sending / calling），重启只能收敛为 unknown。
  const p2 = rawPost("40002", "p2", h.clock.now, "public");
  h.state.feedItems = [p2];
  h.state.details.set("40002_p2", p2);
  const noLike = h.makeService({ maxNewLikesPerRound: 0 });
  result = await noLike.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.deferred, 1);
  const key2 = `qzone_space:like:${ACCOUNT}:40002:p2`;
  const row2 = noLike.store.getPost(ACCOUNT, "40002", "p2");
  noLike.store.claimIntent({
    dedupeKey: key2,
    account: ACCOUNT,
    action: "like",
    owner: "40002",
    postId: "p2",
    nodeId: "p2",
    materialVersion: row2.audience_rev,
    state: "sending",
    reason: "simulated_crash_in_flight",
  });
  noLike.store.updatePost(ACCOUNT, "40002", "p2", {
    like_state: "calling",
    like_intent_key: key2,
    like_reason: "calling",
  });

  const afterCrash = h.makeService();
  const recovered = await afterCrash.init();
  assert.equal(recovered.intentsUnknown, 1);
  assert.equal(recovered.likesUnknown, 1);
  assert.equal(afterCrash.store.getIntent(key2).state, "unknown");
  assert.equal(afterCrash.store.getPost(ACCOUNT, "40002", "p2").like_state, "unknown");
  result = await afterCrash.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.attempted, 0);
  assert.equal(h.calls.like, 1);
});

test("睡眠门：不读取、不补跑候选，直接写操作零调用", async (t) => {
  const h = await setup(t);
  const service = h.makeService({ maxNewLikesPerRound: 0 });
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });

  h.clock.now += 60_000;
  const post = rawPost("40001", "p1", h.clock.now, "public");
  h.state.feedItems = [post];
  h.state.details.set("40001_p1", post);
  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.deferred, 1);
  assert.equal(service.store.getPost(ACCOUNT, "40001", "p1").like_state, "candidate");

  const feedCallsBefore = h.calls.feed;
  h.state.awake = false;
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.status, "deferred");
  assert.equal(result.reason, "asleep");
  assert.equal(result.candidatesCancelled, 1);
  assert.equal(h.calls.feed, feedCallsBefore);
  assert.equal(h.calls.like, 0);

  const reply = await service.replyToComment({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    targetCommentId: "c1",
    content: "睡眠中回复",
  });
  assert.equal(reply.status, "deferred");
  assert.equal(reply.reason, "asleep");
  assert.equal(h.calls.comments, 0);
  assert.equal(h.calls.reply, 0);

  const publish = await service.publish({
    accountId: ACCOUNT,
    requestId: "sleep-publish",
    content: "睡眠中发布",
    audience: "public",
  });
  assert.equal(publish.status, "deferred");
  assert.equal(publish.reason, "asleep");
  assert.equal(h.calls.publish, 0);

  h.state.awake = true;
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(h.calls.like, 0);
  assert.equal(result.items.find((item) => item.postId === "p1").likeState, "cancelled");
  assert.equal(service.store.getPost(ACCOUNT, "40001", "p1").like_reason, "sleep_cancelled");
});

test("受众门：未知/不可见/版本变化不点赞；已赞只读取消", async (t) => {
  const h = await setup(t);
  const service = h.makeService();
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  h.clock.now += 60_000;

  const unknown = rawPost("40001", "unk", h.clock.now, "mystery");
  h.state.feedItems = [unknown];
  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.skippedByReason.audience_unknown, 1);
  assert.equal(h.calls.like, 0);
  assert.equal(h.calls.detail, 0);
  assert.equal(service.store.getPost(ACCOUNT, "40001", "unk").like_decision, "skip");

  h.state.audienceAllowed = (audience) => audience.kind !== "public";
  const denied = rawPost("40001", "deny", h.clock.now, "public");
  h.state.feedItems = [denied];
  h.state.details.set("40001_deny", denied);
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.skippedByReason.audience_not_allowed, 1);
  assert.equal(h.calls.like, 0);
  h.state.audienceAllowed = null;

  const feedPublic = rawPost("40001", "changed", h.clock.now, "public");
  const detailFriends = rawPost("40001", "changed", h.clock.now, "friends");
  h.state.feedItems = [feedPublic];
  h.state.details.set("40001_changed", detailFriends);
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.attempted, 0);
  assert.equal(result.like.cancelled, 1);
  assert.equal(h.calls.like, 0);
  assert.equal(service.store.getPost(ACCOUNT, "40001", "changed").like_reason, "audience_changed");
  assert.equal(service.store.getIntent(`qzone_space:like:${ACCOUNT}:40001:changed`), null);

  const already = rawPost("40001", "already", h.clock.now, "public", { liked: true });
  h.state.feedItems = [already];
  h.state.details.set("40001_already", already);
  result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.like.cancelled, 1);
  assert.equal(h.calls.like, 0);
  assert.equal(service.store.getPost(ACCOUNT, "40001", "already").like_reason, "already_liked");
  assert.equal(service.store.postStats(ACCOUNT).likeSent, 0);
});

test("发布门：不可扩大受众；不支持指定好友不调用；图片路径与公开可见仍可测", async (t) => {
  const h = await setup(t);
  const service = h.makeService();

  let result = await service.publish({
    accountId: ACCOUNT,
    requestId: "expand",
    content: "扩大可见范围",
    audience: "public",
    sourceAudience: "friends",
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_expansion_blocked");
  assert.equal(h.calls.publish, 0);
  assert.equal(service.store.getIntent(`qzone_space:publish:${ACCOUNT}:expand`), null);

  h.state.ugcRights = [1, 4];
  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "specified",
    content: "指定好友可见",
    audience: { kind: "specified", targetUins: ["20002", "20003"] },
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_not_supported");
  assert.equal(h.calls.publish, 0);
  assert.equal(service.store.getIntent(`qzone_space:publish:${ACCOUNT}:specified`), null);

  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "unknown-audience",
    content: "无受众",
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_unknown");
  assert.equal(h.calls.publish, 0);

  // audience 与显式 ugcRight 冲突时不能任选其一落到更公开的范围。
  h.state.ugcRights = [1, 4, 16];
  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "audience-conflict",
    content: "声明好友却传公开权限",
    audience: "friends",
    ugcRight: 1,
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_conflict");
  assert.equal(h.calls.publish, 0);
  assert.equal(service.store.getIntent(`qzone_space:publish:${ACCOUNT}:audience-conflict`), null);

  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "specified-conflict",
    content: "指定名单冲突",
    audience: { kind: "specified", targetUins: ["20002"] },
    targetUins: ["20002", "20003"],
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_conflict");
  assert.equal(h.calls.publish, 0);

  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "unknown-audience-with-right",
    content: "未知受众却给权限",
    audience: "mystery",
    ugcRight: 1,
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_unknown");
  assert.equal(h.calls.publish, 0);

  // 公开图片发布在受众能力收窄后仍可独立工作，不生成文字发布。
  h.state.textPublishAvailable = false;
  h.state.ugcRights = [1];
  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "image-public",
    content: "带图",
    audience: "public",
    images: ["https://example.invalid/photo.jpg"],
  });
  assert.equal(result.status, "sent");
  assert.equal(h.calls.publish, 1);
  assert.equal(h.last.publish.ugc_right, 1);
  assert.deepEqual(h.last.publish.images, ["https://example.invalid/photo.jpg"]);
  assert.deepEqual(h.last.publish.target_uins, []);

  result = await service.publish({
    accountId: ACCOUNT,
    requestId: "text-off",
    content: "文字不可用",
    audience: "public",
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "text_publish_unavailable");
  assert.equal(h.calls.publish, 1);
});

test("发布 unknown 不重发；重复请求只返回原事实", async (t) => {
  const h = await setup(t);
  const service = h.makeService();
  h.state.publishError = new QzoneEdgeError("ONEBOT_API_TIMEOUT", "timeout", {
    dispatched: true,
  });
  const args = {
    accountId: ACCOUNT,
    requestId: "req-unknown",
    content: "发布结果未知",
    audience: "public",
  };

  let result = await service.publish(args);
  assert.equal(result.status, "unknown");
  assert.equal(result.called, true);
  assert.equal(h.calls.publish, 1);

  result = await service.publish(args);
  assert.equal(result.status, "duplicate");
  assert.equal(result.outcome, "unknown");
  assert.equal(result.called, false);
  assert.equal(h.calls.publish, 1);

  const key = `qzone_space:publish:${ACCOUNT}:req-unknown`;
  assert.equal(service.store.getIntent(key).state, "unknown");

  const restarted = h.makeService();
  await restarted.init();
  result = await restarted.publish(args);
  assert.equal(result.status, "duplicate");
  assert.equal(result.outcome, "unknown");
  assert.equal(h.calls.publish, 1);

  let missing = await restarted.publish({
    accountId: ACCOUNT,
    requestId: "",
    content: "没有稳定请求 ID",
    audience: "public",
  });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.reason, "request_id_required");
  assert.equal(h.calls.publish, 1);
});

test("回复门：父评论消失/父链不完整/受众变化均取消，绝不回退顶层评论", async (t) => {
  const h = await setup(t, { strictReply: true });
  h.state.decideLike = () => ({ decision: "skip", reason: "no_like" });
  const service = h.makeService();
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  h.clock.now += 60_000;
  const post = rawPost("40001", "p1", h.clock.now, "public");
  h.state.feedItems = [post];
  h.state.details.set("40001_p1", post);
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });

  h.state.trees.set("40001_p1", [
    commentItem("c1", "20002", "父评论", h.clock.now),
    commentItem("c2", "20003", "子评论", h.clock.now, { parent: "c1" }),
  ]);
  let result = await service.syncComments({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
  });
  assert.equal(result.status, "ok");
  assert.equal(result.newComments, 2);
  assert.equal(h.calls.comments, 1);

  h.state.trees.set("40001_p1", []);
  result = await service.replyToComment({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    targetCommentId: "c1",
    content: "回复已不存在的父评论",
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "parent_comment_missing");
  assert.equal(h.calls.reply, 0);
  assert.equal(h.calls.comment, 0);
  assert.equal(service.store.getComment(ACCOUNT, "40001", "p1", "c1").state, "cancelled");

  const commentCallsAfterCancel = h.calls.comments;
  result = await service.replyToComment({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    targetCommentId: "c1",
    content: "再次尝试不会补发",
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "parent_comment_missing");
  assert.equal(h.calls.reply, 0);
  assert.equal(h.calls.comments, commentCallsAfterCancel);

  h.state.trees.set("40001_p1", [
    commentItem("c2", "20003", "子评论", h.clock.now, { parent: "missing" }),
  ]);
  result = await service.replyToComment({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    targetCommentId: "c2",
    content: "父链不完整",
  });
  assert.equal(result.status, "cancelled");
  assert.equal(result.reason, "parent_comment_missing");
  assert.equal(h.calls.reply, 0);

  h.state.trees.set("40001_p1", [
    commentItem("c3", "20002", "顶层评论", h.clock.now),
  ]);
  result = await service.syncComments({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
  });
  assert.equal(result.status, "ok");
  assert.equal(result.newComments, 1);

  h.state.details.set("40001_p1", rawPost("40001", "p1", h.clock.now, "friends"));
  result = await service.replyToComment({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    targetCommentId: "c3",
    content: "受众已变化",
  });
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "audience_changed");
  assert.equal(h.calls.reply, 0);
  assert.equal(h.calls.comment, 0);
});

test("顶层评论按稳定 requestId 去重，unknown 重启不重发", async (t) => {
  const h = await setup(t);
  h.state.decideLike = () => ({ decision: "skip", reason: "no_like" });
  const service = h.makeService();
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  h.clock.now += 60_000;
  const post = rawPost("40001", "p1", h.clock.now, "public");
  h.state.feedItems = [post];
  h.state.details.set("40001_p1", post);
  await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });

  h.state.commentError = new QzoneEdgeError("ONEBOT_API_TIMEOUT", "timeout", {
    dispatched: true,
  });
  const args = {
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    requestId: "comment-req-1",
    content: "评论正文",
  };
  let result = await service.commentOnPost(args);
  assert.equal(result.status, "unknown");
  assert.equal(h.calls.comment, 1);
  assert.equal(h.calls.reply, 0);

  result = await service.commentOnPost(args);
  assert.equal(result.status, "duplicate");
  assert.equal(result.outcome, "unknown");
  assert.equal(h.calls.comment, 1);

  const missing = await service.commentOnPost({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    content: "缺稳定 ID",
  });
  assert.equal(missing.status, "blocked");
  assert.equal(missing.reason, "request_id_required");
  assert.equal(h.calls.comment, 1);

  const restarted = h.makeService();
  await restarted.init();
  result = await restarted.commentOnPost(args);
  assert.equal(result.status, "duplicate");
  assert.equal(result.outcome, "unknown");
  assert.equal(h.calls.comment, 1);
});

test("真实 QzoneEdge 能力诚实：feed/postLike/reply 不可用，send_like 不冒充帖子点赞", async (t) => {
  const h = await setup(t);
  let onebotCalls = 0;
  const realEdge = createQzoneEdge({
    onebot: {
      async call() {
        onebotCalls += 1;
        throw new Error("不应调用真实协议");
      },
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    now: () => h.clock.now,
  });
  const wrapped = createQzoneSpaceEdge({ edge: realEdge });
  assert.ok(wrapped instanceof QzoneSpaceEdge);
  const caps = wrapped.capabilities();
  assert.equal(caps.feed.available, false);
  assert.equal(caps.feed.reason, "no_verified_feed_protocol");
  assert.equal(caps.postLike.available, false);
  assert.equal(caps.postLike.reason, "send_like_is_account_like_not_post_like");
  assert.equal(caps.postLike.accountLikeUsed, false);
  assert.equal(caps.reply.available, false);
  assert.equal(caps.reply.reason, "strict_parent_reply_unverified");
  assert.equal(caps.reply.topLevelFallback, false);
  assert.equal(caps.publish.available, true);

  const service = new QzoneSpaceService({
    storage: h.storage,
    edge: realEdge,
    now: () => h.clock.now,
    decideLike: () => ({ decision: "like", reason: "would_like" }),
  });
  let result = await service.pollFeed({ accountId: ACCOUNT, feedKind: "feed" });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "no_verified_feed_protocol");
  assert.equal(result.called, false);

  result = await service.likePost({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "send_like_is_account_like_not_post_like");
  assert.equal(result.accountLikeUsed, false);

  result = await service.replyToComment({
    accountId: ACCOUNT,
    ownerId: "40001",
    postId: "p1",
    targetCommentId: "c1",
    content: "不能回退顶层评论",
  });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "strict_parent_reply_unverified");
  assert.equal(result.called, false);
  assert.equal(onebotCalls, 0);
});

test("受众归一化与扩展判断纯函数边界", () => {
  assert.equal(normalizeAudience(1).kind, "public");
  assert.equal(normalizeAudience(4).kind, "friends");
  assert.equal(normalizeAudience(16).kind, "specified");
  assert.equal(normalizeAudience(64).kind, "private");
  assert.equal(normalizeAudience("mystery").kind, "unknown");
  assert.equal(normalizeAudience(null).kind, "unknown");
  assert.equal(isAudienceExpansion({ kind: "friends" }, { kind: "public" }), true);
  assert.equal(isAudienceExpansion({ kind: "public" }, { kind: "friends" }), false);
  assert.equal(
    isAudienceExpansion(
      { kind: "specified", targetUins: ["20002"] },
      { kind: "specified", targetUins: ["20002", "20003"] },
    ),
    true,
  );
  assert.equal(isAudienceExpansion({ kind: "unknown" }, { kind: "private" }), true);
});
