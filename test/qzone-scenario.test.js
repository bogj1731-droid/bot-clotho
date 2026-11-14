import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createQzoneScenarioCoordinator } from "../src/hub/scenarios/qzone.js";
import { QzoneCommentsManager } from "../src/qzone-comments.js";
import { routeKey } from "../src/core/keys.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = fileURLToPath(
  new URL(
    "../.harness/stage7-implementation/S7A-SCENARIO/tmp",
    import.meta.url,
  ),
);
mkdirSync(TMP_ROOT, { recursive: true });

const BASE_MS = Date.parse("2026-11-14T04:00:00.000Z"); // 12:00 Asia/Shanghai
const ACCOUNT = "10001";
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: ACCOUNT,
  conversationType: "qzone_thread",
  conversationId: ACCOUNT,
});

function makeConfig(overrides = {}) {
  const base = {
    demo: false,
    ai: { apiKey: "test-key", systemPrompt: "base-system", reasoningEffort: "max" },
    persona: { name: "Alice" },
    policy: { paused: false, autoActions: true, allowedUsers: [], blockedUsers: [] },
    qzone: {
      enabled: true,
      autoPublish: false,
      headless: false,
      scenario: {
        browse: false,
        postLike: false,
        intervalMinutes: 15,
        maxTargets: 3,
      },
    },
    qzoneComments: {
      enabled: true,
      dryRun: false,
      pollMinutes: 5,
      activePollMinutes: 2,
      activeWindowMinutes: 60,
      pollJitterPercent: 0,
      cookieRefreshMinutes: 10,
      ownTrackHours: 0,
      externalTrackHours: 72,
      onlyFriends: false,
      allowedUsers: [],
      blockedUsers: [],
      maxRepliesPerCycle: 0,
      maxRepliesPerHour: 0,
      delayMinSeconds: 0,
      delayMaxSeconds: 0,
      maxReplyChars: 60,
      aiDecide: true,
      nestedReplyFallback: false,
      replyPrompt: "",
    },
    autonomy: {
      enabled: false,
      intervalMinutes: 240,
      prompt: "写一条空间动态",
      quietHours: { start: 23, end: 8 },
      timezone: "Asia/Shanghai",
    },
  };
  return {
    ...base,
    ...overrides,
    qzone: { ...base.qzone, ...(overrides.qzone ?? {}) },
    qzoneComments: { ...base.qzoneComments, ...(overrides.qzoneComments ?? {}) },
    autonomy: { ...base.autonomy, ...(overrides.autonomy ?? {}) },
    policy: { ...base.policy, ...(overrides.policy ?? {}) },
    ai: { ...base.ai, ...(overrides.ai ?? {}) },
  };
}

function comment(tid, uin, content, { parent = null, name = "网友", at = BASE_MS } = {}) {
  const item = {
    tid,
    uin,
    name,
    content,
    create_time: Math.floor(at / 1000),
  };
  if (parent) item.commentId = parent;
  return item;
}

function tree(...items) {
  return items;
}

function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2));
}

function attachMentionAuthority(manager, account = ACCOUNT) {
  const intents = new Map();
  manager.owner = {
    claimExplicitMention({ owner, tid }) {
      const dedupeKey = `qzone_comment:${account}:${owner}:${tid}:external`;
      const existing = intents.get(dedupeKey);
      if (existing) {
        return { ok: false, code: "duplicate", dedupeKey, intent: existing };
      }
      const intent = { dedupeKey, state: "pending" };
      intents.set(dedupeKey, intent);
      return { ok: true, created: true, dedupeKey, intent };
    },
    finishExplicitMention({ dedupeKey, status }) {
      const intent = intents.get(dedupeKey);
      if (!intent) return { ok: false, code: "not_found" };
      intent.state = status;
      return { ok: true, dedupeKey, intent };
    },
    advanceExplicitMention({ dedupeKey, from, to }) {
      const intent = intents.get(dedupeKey);
      if (!intent) return { ok: false, code: "not_found" };
      if (intent.state !== from) {
        return { ok: false, code: "state_conflict", intent };
      }
      intent.state = to;
      return { ok: true, dedupeKey, intent };
    },
  };
  return manager.owner;
}

async function makeHarness(t, options = {}) {
  const clock = { now: options.nowMs ?? BASE_MS };
  const config = options.config ?? makeConfig();
  const calls = {
    sessions: 0,
    trees: 0,
    replies: 0,
    likes: 0,
    feeds: 0,
    invalidated: 0,
    chats: 0,
    publishes: 0,
    plans: 0,
  };
  const replies = [];
  const likes = [];
  const publishes = [];
  const works = [];
  const plans = [];
  const chatArgs = [];
  const moods = options.moods ?? [];
  const trees = options.trees ?? new Map();
  const feed = options.feed ?? [];

  const root = mkdtempSync(path.join(TMP_ROOT, "qzone-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  t.after(async () => {
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  const edge = {
    capabilities() {
      return {
        feed: { available: options.feedAvailable ?? true },
        postLike: { available: options.likeAvailable ?? true },
        comment: { available: true },
      };
    },
    async ensureSession() {
      calls.sessions += 1;
      return { uin: ACCOUNT };
    },
    async fetchMoods() {
      return moods;
    },
    async fetchCommentTree(owner, tid) {
      calls.trees += 1;
      return trees.get(tid) ?? [];
    },
    async replyComment(args) {
      calls.replies += 1;
      replies.push(args);
      if (options.replyError) throw options.replyError;
      return { ok: true, providerId: `comment-${calls.replies}` };
    },
    async getFriendIds() {
      return new Set(options.friendIds ?? ["20002", "20003", "20004", "20005"]);
    },
    async likePost(args) {
      calls.likes += 1;
      likes.push(args);
      if (options.likeError) throw options.likeError;
      return { ok: true, providerId: "like-provider" };
    },
    async fetchFeed({ limit }) {
      calls.feeds += 1;
      return feed.slice(0, limit);
    },
    invalidateSession() {
      calls.invalidated += 1;
    },
    isAmbiguousFailure() {
      return options.ambiguous ?? true;
    },
  };

  const stage3 = {
    works,
    async runWork(work, fn) {
      works.push(work);
      const scope = {
        config,
        async chat(args) {
          calls.chats += 1;
          chatArgs.push(args);
          const content =
            typeof options.chatReply === "function"
              ? options.chatReply(args)
              : options.chatReply ?? "收到，改天聊";
          return { content };
        },
        async beforeSideEffect() {},
        async beforeSend() {},
        async planSideEffect(plan, invoke) {
          calls.plans += 1;
          plans.push(plan);
          return invoke();
        },
      };
      return fn(scope);
    },
    async captureWork(value) {
      return { ...value, routeId: `${ROUTE.platform}:${ROUTE.conversationId}` };
    },
    rhythm: {
      async current() {
        return { ok: true, value: { state: options.rhythm ?? "awake" } };
      },
    },
    activity: {
      async get() {
        return { ok: true, value: { mode: options.activityMode ?? "active" } };
      },
    },
  };

  const qzone = {
    async publish(text, publishOptions) {
      calls.publishes += 1;
      publishes.push({ text, options: publishOptions });
      return {
        status: options.publishStatus ?? "sent",
        providerId: "publish-provider",
        recordId: "publish-record",
      };
    },
  };

  const sources = {
    observed: [],
    async observe(value) {
      this.observed.push(value);
      return { ok: true };
    },
  };
  const readGate = {
    async captureSnapshot({ eventIds }) {
      return { sources: eventIds.map((key) => ({ key, version: 1 })), keys: eventIds };
    },
    async snapshotIsCurrent() {
      return options.snapshotCurrent ?? true;
    },
  };

  let current = config;
  const coordinator = createQzoneScenarioCoordinator({
    root,
    storage,
    sources,
    readGate,
    getConfig: async () => current,
    stage3,
    edge,
    qzone,
    comments: {
      async composeReply() {
        return { reply: options.commentReply ?? true, text: options.commentText ?? "哈哈" };
      },
    },
    route: ROUTE,
    now: () => new Date(clock.now),
    logger: null,
    isReady: () => options.ready ?? true,
    weather: null,
  });
  await coordinator.init();

  return {
    root,
    storage,
    coordinator,
    clock,
    config,
    calls,
    replies,
    likes,
    publishes,
    works,
    plans,
    chatArgs,
    moods,
    trees,
    feed,
    sources,
    edge,
    setConfig(next) {
      current = next;
    },
  };
}

function tableCount(storage, table) {
  return storage.main.prepare(`SELECT COUNT(*) AS total FROM ${table}`).get().total;
}

test("过期的旧 Autonomy 计划作废且不补发", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({
      autonomy: { enabled: true },
      qzone: { autoPublish: true },
    }),
  });
  const overdue = new Date(BASE_MS - 60 * 60_000).toISOString();
  const autonomyPath = path.join(harness.root, "data", "autonomy.json");
  writeJson(autonomyPath, {
    version: 1,
    intervalMinutes: 240,
    nextAt: overdue,
    quietDeferred: false,
    lastStatus: "overdue",
  });

  const result = await harness.coordinator.tick();
  assert.equal(harness.calls.publishes, 0);
  assert.equal(harness.calls.chats, 0);
  assert.equal(result.publish?.skipped, true);
  const schedule = harness.coordinator.store.schedule(`publish:${ACCOUNT}`);
  assert.equal(schedule.status, "missed_no_catchup");
  assert.ok(Number(schedule.next_at) > BASE_MS);
  assert.equal(JSON.parse(readFileSync(autonomyPath, "utf8")).nextAt, overdue);
});

test("旧 seenComments 幂等导入为 sent/baseline/unknown", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({ qzone: { enabled: false } }),
  });
  const at = new Date(BASE_MS - 10 * 60_000).toISOString();
  writeJson(path.join(harness.root, "data", "qzone-comments.json"), {
    version: 2,
    initialized: true,
    ownPosts: { [`${ACCOUNT}_post1`]: { owner: ACCOUNT, tid: "post1" } },
    externalPosts: {},
    seenComments: {
      [`${ACCOUNT}_post1_c1`]: { status: "replied", at },
      [`${ACCOUNT}_post1_c2`]: { status: "baseline", at },
      [`${ACCOUNT}_post1_c3`]: { status: "unknown", at },
    },
  });

  await harness.coordinator.tick();
  const sent = harness.coordinator.store.get(
    `qzone_comment:${ACCOUNT}:${ACCOUNT}:post1:c1:legacy`,
  );
  const baseline = harness.coordinator.store.get(
    `qzone_comment:${ACCOUNT}:${ACCOUNT}:post1:c2:legacy`,
  );
  const unknown = harness.coordinator.store.get(
    `qzone_comment:${ACCOUNT}:${ACCOUNT}:post1:c3:legacy`,
  );
  assert.equal(sent.state, "sent");
  assert.equal(sent.legacy, 1);
  assert.equal(sent.sent_at, Date.parse(at));
  assert.equal(baseline.state, "baseline");
  assert.equal(unknown.state, "unknown");
  assert.equal(harness.calls.replies, 0);
});

test("动态流同帖浏览与点赞至多一次且 0 模型调用", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({
      qzoneComments: { enabled: false },
      qzone: { scenario: { browse: true, postLike: true } },
    }),
  });
  harness.feed.push({
    owner: "20002",
    tid: "post1",
    audience: "public",
    content: "今天的天空",
    createdAt: new Date(BASE_MS - 60_000).toISOString(),
  });
  harness.coordinator.store.setSchedule({
    id: `like:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "scheduled",
  });

  const first = await harness.coordinator.tick();
  await harness.coordinator.tick();
  assert.equal(first.like.liked, 1);
  assert.equal(harness.calls.feeds, 1);
  assert.equal(harness.calls.likes, 1);
  assert.equal(harness.calls.chats, 0);
  assert.equal(harness.works.filter((work) => work.type === "qzone_like").length, 1);
  assert.equal(harness.plans[0]?.action, "like");
  assert.equal(harness.likes[0].owner, "20002");
  assert.equal(harness.likes[0].tid, "post1");
  assert.equal(tableCount(harness.storage, "qzone_intents"), 2);
  const like = harness.storage.main
    .prepare("SELECT * FROM qzone_intents WHERE action = 'like'")
    .get();
  const browse = harness.storage.main
    .prepare("SELECT * FROM qzone_intents WHERE action = 'browse'")
    .get();
  assert.equal(like.state, "sent");
  assert.equal(browse.state, "seen");
});

test("feed 能力缺失时浏览与点赞 0 平台调用", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({
      qzoneComments: { enabled: false },
      qzone: { scenario: { browse: true, postLike: true } },
    }),
    feedAvailable: false,
  });
  harness.feed.push({ owner: "20002", tid: "post1", audience: "public" });
  harness.coordinator.store.setSchedule({
    id: `like:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "scheduled",
  });

  const result = await harness.coordinator.tick();
  assert.equal(result.like.skipped, true);
  assert.equal(harness.calls.feeds, 0);
  assert.equal(harness.calls.likes, 0);
  assert.equal(harness.calls.chats, 0);
});

test("postLike 能力缺失时只浏览不点赞", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({
      qzoneComments: { enabled: false },
      qzone: { scenario: { browse: true, postLike: true } },
    }),
    likeAvailable: false,
  });
  harness.feed.push({ owner: "20002", tid: "post1", audience: "public" });
  harness.coordinator.store.setSchedule({
    id: `like:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "scheduled",
  });

  const result = await harness.coordinator.tick();
  assert.equal(result.like.browsed, 1);
  assert.equal(result.like.liked, 0);
  assert.equal(harness.calls.likes, 0);
});

test("评论基线后只回复新评论并保留父子节点", async (t) => {
  const harness = await makeHarness(t, {
    moods: [
      {
        tid: "post1",
        content: "今天的天空",
        created_time: Math.floor(BASE_MS / 1000),
      },
    ],
  });
  harness.trees.set(
    "post1",
    tree(
      comment("c1", "20002", "沙发"),
      comment("c2", "20003", "第一条的楼中楼", { parent: "c1" }),
    ),
  );
  harness.coordinator.store.setSchedule({
    id: `comments:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "baseline_pending",
  });

  const baseline = await harness.coordinator.tick();
  assert.equal(baseline.comments.baseline, 2);
  assert.equal(harness.calls.replies, 0);

  harness.clock.now = BASE_MS + 6 * 60_000;
  harness.trees.get("post1").push(
    comment("c3", "20004", "新评论"),
    comment("c4", "20005", "回复新评论", { parent: "c3" }),
  );
  const second = await harness.coordinator.tick();
  assert.equal(second.comments.replied, 2);
  assert.equal(harness.calls.replies, 2);
  assert.equal(harness.replies[0].commentId, "c3");
  assert.equal(harness.replies[0].direct, false);
  assert.equal(harness.replies[0].owner, ACCOUNT);
  assert.equal(harness.replies[0].tid, "post1");
  assert.equal(harness.replies[1].commentId, "c4");
  assert.equal(harness.replies[1].direct, true);
  assert.equal(harness.replies[1].threadId, "c3");
  assert.equal(harness.replies[1].commentUin, "20005");

  harness.clock.now = BASE_MS + 12 * 60_000;
  const third = await harness.coordinator.tick();
  assert.equal(third.comments.replied, 0);
  assert.equal(harness.calls.replies, 2);
});

test("同一评论节点内容修订后生成新候选，原文重复不重放", async (t) => {
  const harness = await makeHarness(t, {
    moods: [
      {
        tid: "post1",
        content: "今天的天空",
        created_time: Math.floor(BASE_MS / 1000),
      },
    ],
  });
  harness.trees.set("post1", tree(comment("c1", "20002", "原评论")));
  harness.coordinator.store.setSchedule({
    id: `comments:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "baseline_pending",
  });
  await harness.coordinator.tick();
  assert.equal(harness.calls.replies, 0);

  harness.clock.now = BASE_MS + 6 * 60_000;
  const newComment = comment("c2", "20003", "新评论");
  harness.trees.set("post1", tree(comment("c1", "20002", "原评论"), newComment));
  const first = await harness.coordinator.tick();
  assert.equal(first.comments.replied, 1);
  assert.equal(harness.calls.replies, 1);

  harness.clock.now = BASE_MS + 12 * 60_000;
  const revised = comment("c2", "20003", "修订后的评论");
  harness.trees.set("post1", tree(comment("c1", "20002", "原评论"), revised));
  const second = await harness.coordinator.tick();
  assert.equal(second.comments.replied, 1);
  assert.equal(harness.calls.replies, 2);
  assert.equal(harness.replies[1].commentId, "c2");

  harness.clock.now = BASE_MS + 18 * 60_000;
  const repeated = await harness.coordinator.tick();
  assert.equal(repeated.comments.replied, 0);
  assert.equal(harness.calls.replies, 2);
});

test("重启时 generating/sending 变 unknown 且不重放", async (t) => {
  const harness = await makeHarness(t, {
    moods: [
      {
        tid: "post1",
        content: "今天的天空",
        created_time: Math.floor(BASE_MS / 1000),
      },
    ],
  });
  harness.trees.set("post1", tree(comment("c1", "20002", "沙发")));
  harness.coordinator.store.setSchedule({
    id: `comments:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "idle",
  });
  const dedupeKey = `qzone_comment:${ACCOUNT}:${ACCOUNT}:post1:c1:stale`;
  harness.coordinator.store.claim({
    dedupeKey,
    account: ACCOUNT,
    action: "comment",
    owner: ACCOUNT,
    postId: "post1",
    nodeId: "c1",
    materialVersion: "stale",
    state: "pending",
  });
  harness.coordinator.store.transition(dedupeKey, { from: "pending", to: "generating" });
  const recovered = harness.coordinator.store.recover(BASE_MS);
  assert.equal(recovered.unknown, 1);

  const result = await harness.coordinator.tick();
  assert.equal(harness.calls.replies, 0);
  assert.equal(harness.calls.chats, 0);
  assert.equal(result.comments.comments, 1);
  const row = harness.coordinator.store.get(dedupeKey);
  assert.equal(row.state, "unknown");
  assert.equal(row.reason, "restart_interrupted");
});

test("显式@在发送阶段恢复为 unknown 后不重新评估或重复评论", async (t) => {
  const harness = await makeHarness(t);
  const coordinator = harness.coordinator;
  const claimed = coordinator.claimExplicitMention({
    account: ACCOUNT,
    owner: "20002",
    tid: "mention-recover",
    requester: "20002",
  });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.created, true);
  const begun = coordinator.advanceExplicitMention({
    dedupeKey: claimed.dedupeKey,
    from: "pending",
    to: "generating",
  });
  assert.equal(begun.ok, true);
  const sending = coordinator.advanceExplicitMention({
    dedupeKey: claimed.dedupeKey,
    from: "generating",
    to: "sending",
  });
  assert.equal(sending.ok, true);
  const recovered = coordinator.store.recover(BASE_MS + 1);
  assert.ok(recovered.unknown >= 1);
  const intent = coordinator.store.get(claimed.dedupeKey);
  assert.equal(intent.state, "unknown");

  const again = coordinator.claimExplicitMention({
    account: ACCOUNT,
    owner: "20002",
    tid: "mention-recover",
    requester: "20003",
  });
  assert.equal(again.ok, false);
  assert.equal(again.code, "duplicate");
  assert.equal(again.intent.state, "unknown");
  assert.equal(harness.calls.chats, 0);
  assert.equal(harness.calls.replies, 0);
});

test("sleep/disabled/paused/restore 门均 0 平台与 0 模型调用", async (t) => {
  const cases = [
    {
      name: "qzone disabled",
      options: { config: makeConfig({ qzone: { enabled: false } }) },
    },
    {
      name: "paused",
      options: { config: makeConfig({ policy: { paused: true } }) },
    },
    { name: "restore not ready", options: { ready: false } },
    { name: "rhythm sleeping", options: { rhythm: "sleep" } },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (t2) => {
      const harness = await makeHarness(t2, {
        ...entry.options,
        config:
          entry.options.config ??
          makeConfig({ autonomy: { enabled: true }, qzone: { autoPublish: true } }),
      });
      harness.moods.push({
        tid: "post1",
        content: "说说",
        created_time: Math.floor(BASE_MS / 1000),
      });
      harness.trees.set("post1", tree(comment("c1", "20002", "沙发")));
      harness.coordinator.store.setSchedule({
        id: `comments:${ACCOUNT}`,
        nextAt: BASE_MS,
        status: "idle",
      });
      harness.coordinator.store.setSchedule({
        id: `publish:${ACCOUNT}`,
        nextAt: BASE_MS,
        status: "scheduled",
      });
      const result = await harness.coordinator.tick();
      assert.ok(result.skipped, `${entry.name} 应被门拦截`);
      assert.equal(harness.calls.sessions, 0);
      assert.equal(harness.calls.trees, 0);
      assert.equal(harness.calls.replies, 0);
      assert.equal(harness.calls.chats, 0);
      assert.equal(harness.calls.publishes, 0);
    });
  }
});

test("发布的稳定 slot 只生成一次并记录真实回执", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({
      qzoneComments: { enabled: false },
      autonomy: { enabled: true },
      qzone: { autoPublish: true },
    }),
    chatReply: "今天中午吃了吗",
  });
  harness.coordinator.store.setSchedule({
    id: `publish:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "scheduled",
  });

  const result = await harness.coordinator.tick();
  assert.equal(result.publish.status, "sent");
  assert.equal(harness.calls.chats, 1);
  assert.equal(harness.calls.publishes, 1);
  assert.equal(harness.publishes[0].text, "今天中午吃了吗");
  assert.equal(harness.publishes[0].options.route, ROUTE);
  const row = harness.storage.main
    .prepare("SELECT * FROM qzone_intents WHERE action = 'publish'")
    .get();
  assert.equal(row.state, "sent");
  assert.equal(row.provider_id, "publish-provider");
  assert.equal(row.record_id, "publish-record");
  const attempts = harness.storage.main
    .prepare("SELECT * FROM qzone_attempts WHERE dedupe_key = ?")
    .all(row.dedupe_key);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0].transport, "native-onebot");
  assert.equal(attempts[0].status, "sent");
});

test("配置变化在发送前重查，暂停后不产生平台调用", async (t) => {
  const harness = await makeHarness(t, {
    config: makeConfig({
      qzoneComments: { enabled: false },
      autonomy: { enabled: true },
      qzone: { autoPublish: true },
    }),
  });
  harness.coordinator.store.setSchedule({
    id: `publish:${ACCOUNT}`,
    nextAt: BASE_MS,
    status: "scheduled",
  });
  harness.setConfig(
    makeConfig({
      qzoneComments: { enabled: false },
      autonomy: { enabled: true },
      qzone: { autoPublish: true },
      policy: { paused: true },
    }),
  );

  const result = await harness.coordinator.tick();
  assert.ok(result.skipped);
  assert.equal(harness.calls.chats, 0);
  assert.equal(harness.calls.publishes, 0);
});

test("显式 @ 在父工作内 join 同 route，不再独立自等", async (t) => {
  const root = mkdtempSync(path.join(TMP_ROOT, "mention-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = makeConfig({
    qzoneComments: { dryRun: false, delayMinSeconds: 0, delayMaxSeconds: 0 },
  });
  const parent = {
    origin: { id: "parent-origin" },
    routeId: routeKey(ROUTE),
  };
  const works = [];
  const captured = [];
  let replies = 0;
  const manager = new QzoneCommentsManager({
    root,
    getConfig: () => config,
    onebot: { status: () => ({ ready: true }) },
    logger: { warn() {}, debug() {} },
    chat: async () => ({ content: "收到" }),
    now: () => BASE_MS,
    timers: {
      setInterval: () => null,
      clearInterval() {},
      setTimeout: () => null,
      clearTimeout() {},
    },
    isReady: () => true,
    stage3: {
      currentWork: () => parent,
      captureWork: (options) => {
        captured.push(options);
        return { id: "captured-origin" };
      },
      runWork: async (options, fn) => {
        works.push(options);
        return fn({
          config,
          chat: null,
          beforeSideEffect: async () => {},
          beforeSend: async () => {},
        });
      },
    },
    route: ROUTE,
    edge: {
      ensureSession: async () => ({ uin: ACCOUNT }),
      hasSession: () => true,
      invalidateSession: () => {},
      getFriendIds: async () => [],
      fetchMoods: async () => [],
      fetchPost: async () => ({ content: "帖子" }),
      fetchCommentTree: async () => [],
      replyComment: async () => ({ ok: true }),
      addComment: async () => {
        replies += 1;
        return { ok: true, commentId: "new-comment" };
      },
    },
  });
  attachMentionAuthority(manager);
  const result = await manager.handleMention({
    event: {
      channel: "local",
      userId: "local",
      text: "https://user.qzone.qq.com/20002/mood/abc123",
    },
    links: [],
  });
  assert.equal(result.ok, true);
  assert.equal(replies, 1);
  assert.equal(works.length, 1);
  assert.equal(works[0].joinExisting, true);
  assert.equal(captured[0].origin, parent.origin);
  assert.equal(works[0].origin.id, "captured-origin");
});

test("迁移包含空间意图、尝试、交接与调度表", async (t) => {
  const harness = await makeHarness(t, {});
  const tables = harness.storage.main
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
  for (const name of [
    "qzone_intents",
    "qzone_attempts",
    "qzone_handoffs",
    "qzone_schedule",
  ]) {
    assert.ok(tables.includes(name), `缺少表 ${name}`);
  }
  assert.equal(tableCount(harness.storage, "qzone_intents"), 0);
});
