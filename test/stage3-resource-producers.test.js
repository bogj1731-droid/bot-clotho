import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { QzoneCommentsManager } from "../src/qzone-comments.js";
import { StickerLibrary } from "../src/stickers.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4xQAAAAASUVORK5CYII=",
  "base64",
);
const logger = { debug() {}, info() {}, warn() {}, error() {} };
const BASE_TIME = Date.parse("2026-11-09T12:00:00.000Z");

function isoTime(value) {
  return new Date(value).toISOString();
}

function workError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function stickerConfig() {
  const value = structuredClone(defaultConfig);
  value.ai.apiKey = "test-key";
  value.demo = false;
  value.policy.paused = false;
  return value;
}

function stickerEvent() {
  return {
    id: "sticker-event-1",
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "10001",
    text: "",
    timestamp: BASE_TIME,
    attachments: [
      {
        type: "image",
        url: "https://93.184.216.34/sticker.png",
        file: `${"a".repeat(32)}.png`,
        summary: "[动画表情]",
        subType: 1,
      },
    ],
  };
}

function stickerProvenance() {
  return {
    access: {
      routeId: "onebot:private:10001",
      route: {
        platform: "onebot",
        channel: "onebot",
        scope: "private",
        conversationId: "10001",
        userId: "10001",
      },
      actor: { identityId: "id-1", linkId: "link-1", refs: [] },
      purpose: "media_prompt",
    },
    sourceKeys: ["sk:1"],
    sourceEventIds: ["ev:1"],
  };
}

function cuteReview() {
  return {
    safe: true,
    category: "cute",
    cuteness: 0.92,
    interestingness: 0.3,
    summary: "可爱的猫猫",
    tags: ["可爱", "猫猫"],
    reason: "很可爱",
  };
}

function stickerStage3({ mode = "normal", scopeConfig = null } = {}) {
  const captured = [];
  const runCalls = [];
  const events = [];
  const chatCalls = [];
  const state = { mode };
  const stage3 = {
    captured,
    runCalls,
    events,
    chatCalls,
    state,
    captureWork(options) {
      captured.push(options);
      return { id: "origin-sticker" };
    },
    async runWork(options, fn) {
      runCalls.push(options);
      if (state.mode === "blocked") throw workError("STAGE3_BLOCKED");
      const scope = {
        origin: options.origin,
        config: scopeConfig ?? stickerConfig(),
        signal: new AbortController().signal,
        debugToken: null,
        async beforeCommit() {
          events.push("beforeCommit");
          if (state.mode === "commit-denied") throw workError("STAGE3_STALE");
        },
        async beforeSideEffect() {
          events.push("beforeSideEffect");
        },
        async beforeSend() {
          events.push("beforeSend");
        },
        async canLearn() {
          events.push("canLearn");
          return state.mode !== "debug";
        },
        async chat(options) {
          events.push("chat");
          chatCalls.push(options);
          return { content: JSON.stringify(cuteReview()) };
        },
      };
      return fn(scope);
    },
    async canLearn() {
      return state.mode !== "debug";
    },
  };
  return stage3;
}

async function stickerFixture(t, { stage3 = null, rawChat = null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-stage3-sticker-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const rawCalls = [];
  const library = new StickerLibrary({
    root,
    getConfig: async () => stickerConfig(),
    logger,
    chat:
      rawChat ??
      (async (options) => {
        rawCalls.push(options);
        return { content: JSON.stringify(cuteReview()) };
      }),
    fetchImpl: async () =>
      new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }),
    now: () => new Date(BASE_TIME),
    random: () => 0.5,
    verifySources: async () => true,
    stage3,
  });
  await library.init();
  return { root, library, rawCalls };
}

test("sticker classification is an independent sticker work using scope.chat", async (t) => {
  const scopeConfig = stickerConfig();
  scopeConfig.ai.model = "scope-model";
  const stage3 = stickerStage3({ scopeConfig });
  const { library, root, rawCalls } = await stickerFixture(t, { stage3 });

  const result = await library.observe(stickerEvent(), stickerConfig(), stickerProvenance());

  assert.equal(result.saved, true);
  assert.equal(typeof result.id, "string");
  assert.equal(rawCalls.length, 0);
  assert.equal(stage3.captured.length, 1);
  assert.equal(stage3.runCalls.length, 1);
  const options = stage3.captured[0];
  assert.equal(options.type, "sticker");
  assert.equal(options.joinExisting, false);
  assert.equal(options.access.routeId, "onebot:private:10001");
  assert.deepEqual(options.sourceKeys, ["sk:1"]);
  assert.deepEqual(options.sourceEventIds, ["ev:1"]);
  assert.match(options.dedupeKey, /^sticker:onebot:private:10001:/);
  assert.deepEqual(stage3.runCalls[0].origin, { id: "origin-sticker" });

  const chat = stage3.chatCalls[0];
  assert.equal(chat.config.model, "scope-model");
  assert.equal(chat.config.temperature, 0.2);
  assert.equal(chat.timeoutMs, 25_000);
  assert.match(chat.imageUrls[0], /^data:image\/png;base64,/);
  assert.deepEqual(stage3.events, ["chat", "beforeCommit", "canLearn"]);

  const index = JSON.parse(
    await readFile(path.join(root, "data", "stickers", "index.json"), "utf8"),
  );
  assert.equal(index.items.length, 1);
  assert.equal(index.items[0].visibility, "route");
  assert.equal(index.items[0].routeId, "onebot:private:10001");
  assert.deepEqual(index.items[0].sourceKeys, ["sk:1"]);
  assert.deepEqual(index.items[0].sourceEventIds, ["ev:1"]);
});

test("debug sticker classification is paid but writes no normal sticker or reject record", async (t) => {
  const stage3 = stickerStage3({ mode: "debug" });
  const { library, root, rawCalls } = await stickerFixture(t, { stage3 });

  const result = await library.observe(stickerEvent(), stickerConfig(), stickerProvenance());

  assert.deepEqual(result, { saved: false, reason: "learning_denied" });
  assert.equal(rawCalls.length, 0);
  assert.equal(stage3.chatCalls.length, 1);
  assert.deepEqual(stage3.events, ["chat", "beforeCommit", "canLearn"]);
  await assert.rejects(readFile(path.join(root, "data", "stickers", "index.json")), {
    code: "ENOENT",
  });
  await assert.rejects(readFile(path.join(root, "data", "stickers", "rejected.json")), {
    code: "ENOENT",
  });
});

test("closed sticker scope drops the late result without writing", async (t) => {
  const stage3 = stickerStage3({ mode: "commit-denied" });
  const { library, root } = await stickerFixture(t, { stage3 });

  const result = await library.observe(stickerEvent(), stickerConfig(), stickerProvenance());

  assert.deepEqual(result, { saved: false, reason: "commit_denied" });
  assert.equal(stage3.chatCalls.length, 1);
  assert.deepEqual(stage3.events, ["chat", "beforeCommit"]);
  await assert.rejects(readFile(path.join(root, "data", "stickers", "index.json")), {
    code: "ENOENT",
  });
  await assert.rejects(readFile(path.join(root, "data", "stickers", "rejected.json")), {
    code: "ENOENT",
  });
});

test("sticker injection never guesses a public source or falls back to raw chat", async (t) => {
  const stage3 = stickerStage3();
  const { library, root, rawCalls } = await stickerFixture(t, { stage3 });

  const noSource = await library.observe(stickerEvent(), stickerConfig(), {});
  assert.deepEqual(noSource, { saved: false, reason: "no_source" });
  assert.equal(stage3.captured.length, 0);

  stage3.state.mode = "blocked";
  const blocked = await library.observe(stickerEvent(), stickerConfig(), stickerProvenance());
  assert.deepEqual(blocked, { saved: false, reason: "stage3_blocked" });
  assert.equal(stage3.captured.length, 1);
  assert.equal(stage3.runCalls.length, 1);
  assert.equal(stage3.chatCalls.length, 0);
  assert.equal(rawCalls.length, 0);
  await assert.rejects(readFile(path.join(root, "data", "stickers", "index.json")), {
    code: "ENOENT",
  });
});

test("explicit admin upload remains public and does not create sticker work", async (t) => {
  const stage3 = stickerStage3();
  const { library, rawCalls } = await stickerFixture(t, { stage3 });

  const uploaded = await library.addUploaded({
    bytes: Buffer.concat([PNG, Buffer.from([0])]),
    fileName: "manual.png",
    summary: "管理员上传",
    tags: ["手动"],
    category: "cute",
    config: stickerConfig(),
  });

  assert.equal(uploaded.ok, true);
  assert.equal(uploaded.entry.visibility, "public");
  assert.equal(stage3.captured.length, 0);
  assert.equal(rawCalls.length, 0);
});

function qzoneConfig(overrides = {}) {
  const value = structuredClone(defaultConfig);
  value.demo = false;
  value.ai.apiKey = "test-key";
  value.policy = { ...value.policy, paused: false, autoActions: true };
  value.qzone = { ...(value.qzone ?? {}), enabled: true };
  value.qzoneComments = {
    ...value.qzoneComments,
    enabled: true,
    dryRun: false,
    onlyFriends: false,
    aiDecide: true,
    delayMinSeconds: 0,
    delayMaxSeconds: 0,
    maxRepliesPerCycle: 3,
    maxRepliesPerHour: 6,
    ...overrides,
  };
  return value;
}

function qzoneStage3({
  scopeConfig = null,
  gate = null,
  chatReply = "[回复] 谢谢呀",
  onChat = null,
} = {}) {
  const captured = [];
  const runCalls = [];
  const events = [];
  const chatCalls = [];
  const fake = { captured, runCalls, events, chatCalls, gate, scopeConfig };
  fake.captureWork = (options) => {
    captured.push(options);
    return { id: "origin-qzone" };
  };
  fake.runWork = async (options, fn) => {
    runCalls.push(options);
    if (fake.gate === "run") throw workError("STAGE3_SLEEP");
    const scope = {
      origin: options.origin,
      config: fake.scopeConfig ?? qzoneConfig(),
      signal: new AbortController().signal,
      debugToken: null,
      async beforeCommit() {
        events.push("beforeCommit");
      },
      async beforeSideEffect() {
        events.push("beforeSideEffect");
        if (fake.gate === "beforeSideEffect") throw workError("STAGE3_STALE");
      },
      async beforeSend() {
        events.push("beforeSend");
        if (fake.gate === "beforeSend") throw workError("STAGE3_DEBUG_CLOSED");
      },
      async canLearn() {
        events.push("canLearn");
        return true;
      },
      async chat(options) {
        events.push("chat");
        chatCalls.push(options);
        if (onChat) await onChat(options);
        if (fake.gate === "chat") throw workError("STAGE3_CANCELLED");
        return { content: chatReply };
      },
    };
    return fn(scope);
  };
  fake.canLearn = async () => true;
  return fake;
}

async function qzoneFixture(
  t,
  {
    config = qzoneConfig(),
    stage3 = null,
    state = {},
    fetchMoods = async () => [],
    clock = { value: BASE_TIME },
  } = {},
) {
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-stage3-qzone-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(
    path.join(root, "data", "qzone-comments.json"),
    JSON.stringify({ version: 2, initialized: true, ...state }),
  );
  const webCalls = [];
  const manager = new QzoneCommentsManager({
    root,
    getConfig: async () => config,
    onebot: { call: async () => ({}) },
    logger,
    chat: async () => {
      throw new Error("raw chat used");
    },
    fetchImpl: async () => {
      throw new Error("network used");
    },
    now: () => clock.value,
    stage3,
  });
  await manager.init();
  const intents = new Map();
  manager.owner = {
    claimExplicitMention({ account, owner, tid }) {
      const dedupeKey = `qzone_comment:${account}:${owner}:${tid}:external`;
      if (intents.has(dedupeKey)) {
        return { ok: false, code: "duplicate", dedupeKey, intent: intents.get(dedupeKey) };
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
      if (intent.state !== from) return { ok: false, code: "state_conflict" };
      intent.state = to;
      return { ok: true, dedupeKey, intent };
    },
  };
  // 单测不启动定时器，只把管理器置于可 tick 的唤醒状态。
  manager.started = true;
  manager.stopped = false;
  manager.web = {
    ensureSession: async () => ({ uin: "1001" }),
    getFriendIds: async () => new Set(["2002"]),
    fetchMoods: async (owner, count) => fetchMoods(owner, count),
    replyComment: async (args) => {
      webCalls.push({ method: "replyComment", args });
      return { ok: true };
    },
    addComment: async (args) => {
      webCalls.push({ method: "addComment", args });
      return { ok: true, commentId: "new-c" };
    },
    fetchPost: async () => ({ content: "外部说说正文" }),
    invalidateSession() {},
  };
  return { root, manager, config, webCalls, clock };
}

function ownMood(nowMs) {
  const seconds = Math.floor(nowMs / 1000);
  return {
    tid: "post-1",
    content: "今天的说说",
    created_time: seconds,
    commentlist: [
      {
        tid: "c1",
        uin: "2002",
        name: "小明",
        content: "好棒",
        create_time: seconds,
      },
    ],
  };
}

test("qzone own-post reply runs as qzone_comment work and gates before send", async (t) => {
  const clock = { value: BASE_TIME };
  const scopeConfig = qzoneConfig();
  scopeConfig.ai.model = "scope-model";
  const stage3 = qzoneStage3({ scopeConfig });
  const { manager, webCalls } = await qzoneFixture(t, {
    stage3,
    clock,
    fetchMoods: async () => [ownMood(clock.value)],
  });

  const result = await manager.tick();

  assert.equal(result.ok, true);
  assert.equal(stage3.captured.length, 1);
  const options = stage3.captured[0];
  assert.equal(options.type, "qzone_comment");
  assert.equal(options.joinExisting, false);
  assert.equal(options.route, undefined);
  assert.match(options.dedupeKey, /^qzone_comment:1001_post-1:c1$/);
  assert.deepEqual(stage3.runCalls[0].origin, { id: "origin-qzone" });
  assert.deepEqual(stage3.events, ["chat", "beforeSideEffect", "beforeSend"]);

  const chat = stage3.chatCalls[0];
  assert.equal(chat.config.model, "scope-model");
  assert.equal(chat.config.temperature, 0.7);
  assert.equal(chat.maxTokens, 200);
  assert.equal(chat.thinking, "disabled");

  assert.equal(webCalls.length, 1);
  assert.equal(webCalls[0].method, "replyComment");
  assert.equal(webCalls[0].args.owner, "1001");
  assert.equal(webCalls[0].args.tid, "post-1");
  assert.equal(webCalls[0].args.commentId, "c1");
  assert.equal(webCalls[0].args.content, "谢谢呀");
  assert.equal(manager.state.seenComments["1001_post-1_c1"].status, "replied");
  assert.equal(manager.state.stats.replies, 1);
});

test("suppressed qzone work leaves no seen marker and can retry", async (t) => {
  const stage3 = qzoneStage3({ gate: "run" });
  const { manager, webCalls } = await qzoneFixture(t, {
    stage3,
    fetchMoods: async () => [ownMood(BASE_TIME)],
  });

  await manager.tick();
  assert.equal(stage3.chatCalls.length, 0);
  assert.equal(webCalls.length, 0);
  assert.equal(manager.state.seenComments["1001_post-1_c1"], undefined);
  assert.equal(manager.state.stats.replies, 0);

  stage3.gate = null;
  manager.state.nextPollAt = null;
  await manager.tick();
  assert.equal(manager.state.seenComments["1001_post-1_c1"].status, "replied");
  assert.equal(webCalls.length, 1);
});

test("qzone send gate rejection after paid generation sends nothing", async (t) => {
  const stage3 = qzoneStage3({ gate: "beforeSend" });
  const { manager, webCalls } = await qzoneFixture(t, {
    stage3,
    fetchMoods: async () => [ownMood(BASE_TIME)],
  });

  await manager.tick();

  assert.equal(stage3.chatCalls.length, 1);
  assert.deepEqual(stage3.events, ["chat", "beforeSideEffect", "beforeSend"]);
  assert.equal(webCalls.length, 0);
  assert.equal(manager.state.seenComments["1001_post-1_c1"], undefined);
  assert.equal(manager.state.stats.replies, 0);
});

test("old qzone switch is rechecked after generation and blocks the send", async (t) => {
  const config = qzoneConfig();
  const stage3 = qzoneStage3({
    scopeConfig: config,
    onChat: async () => {
      config.policy.paused = true;
    },
  });
  const { manager, webCalls } = await qzoneFixture(t, {
    config,
    stage3,
    fetchMoods: async () => [ownMood(BASE_TIME)],
  });

  await manager.tick();

  assert.equal(stage3.chatCalls.length, 1);
  assert.deepEqual(stage3.events, ["chat"]);
  assert.equal(webCalls.length, 0);
  assert.equal(manager.state.seenComments["1001_post-1_c1"].status, "filtered");
  assert.equal(manager.state.stats.replies, 0);
});

test("qzone blocked user is filtered before any paid work starts", async (t) => {
  const config = qzoneConfig({ blockedUsers: ["2002"] });
  const stage3 = qzoneStage3();
  const { manager, webCalls } = await qzoneFixture(t, {
    config,
    stage3,
    fetchMoods: async () => [ownMood(BASE_TIME)],
  });

  await manager.tick();

  assert.equal(stage3.captured.length, 0);
  assert.equal(stage3.runCalls.length, 0);
  assert.equal(webCalls.length, 0);
  assert.equal(manager.state.seenComments["1001_post-1_c1"].status, "filtered");
});

test("qzone mention carries route and source ids and gates addComment", async (t) => {
  const config = qzoneConfig();
  const stage3 = qzoneStage3({ scopeConfig: config, chatReply: "你好呀" });
  const { manager, webCalls } = await qzoneFixture(t, { config, stage3 });
  manager.route = {botAccountId: "1001"};
  const route = {
    platform: "onebot",
    channel: "onebot",
    scope: "private",
    conversationId: "2002",
    userId: "2002",
  };
  const event = {
    channel: "onebot",
    userId: "2002",
    text: "看看 https://user.qzone.qq.com/123456/mood/abc123def 这个",
    fact: { route },
    sourceEventIds: ["ev-m1"],
  };

  const result = await manager.handleMention({ event, links: [] });

  assert.equal(result.ok, true);
  assert.equal(result.commentId, "new-c");
  const options = stage3.captured[0];
  assert.equal(options.type, "qzone_comment");
  assert.equal(options.joinExisting, false);
  assert.deepEqual(options.route, route);
  assert.deepEqual(options.sourceEventIds, ["ev-m1"]);
  assert.match(options.dedupeKey, /mention:2002$/);
  assert.deepEqual(stage3.events, ["chat", "beforeSideEffect", "beforeSend"]);
  assert.equal(webCalls.length, 1);
  assert.equal(webCalls[0].method, "addComment");
  assert.equal(webCalls[0].args.owner, "123456");
  assert.equal(webCalls[0].args.tid, "abc123def");
  assert.equal(webCalls[0].args.content, "你好呀");
  assert.equal(manager.state.externalPosts["123456_abc123def"].status, "commented");
  assert.equal(manager.state.externalPosts["123456_abc123def"].rootCommentId, "new-c");
  // 显式 @ 去重/回执权威已迁到 qzone_intents，不再写旧 seenComments。
  assert.equal(manager.state.seenComments["123456_abc123def_external"], undefined);
  assert.equal(manager.state.stats.externalComments, 1);
});

test("external qzone thread TTL expiring during generation sends nothing", async (t) => {
  const clock = { value: BASE_TIME };
  const seconds = Math.floor(clock.value / 1000);
  const externalMood = {
    tid: "post-2",
    content: "外部说说",
    created_time: seconds,
    commentlist: [
      {
        tid: "root-1",
        uin: "1001",
        name: "Alice",
        content: "Alice 的评论",
        create_time: seconds,
      },
      {
        tid: "reply-1",
        uin: "2002",
        name: "小明",
        content: "我也觉得",
        commentId: "root-1",
        create_time: seconds,
      },
    ],
  };
  const config = qzoneConfig();
  let moodCalls = 0;
  const fetchMoods = async () => {
    moodCalls += 1;
    return moodCalls === 1 ? [] : [externalMood];
  };
  const stage3 = qzoneStage3({
    scopeConfig: config,
    onChat: async () => {
      clock.value += 10;
    },
  });
  const { manager, webCalls } = await qzoneFixture(t, {
    config,
    stage3,
    clock,
    fetchMoods,
    state: {
      externalPosts: {
        "1001_post-2": {
          owner: "1001",
          tid: "post-2",
          rootCommentId: "root-1",
          rootText: "Alice 的评论",
          createdAt: isoTime(clock.value),
          trackUntil: isoTime(clock.value + 1),
          lastCheckedAt: null,
          failures: 0,
          status: "commented",
        },
      },
    },
  });

  await manager.tick();

  assert.equal(stage3.chatCalls.length, 1);
  assert.equal(webCalls.length, 0);
  assert.equal(manager.state.seenComments["1001_post-2_root-1_reply-1"], undefined);
  assert.equal(manager.state.stats.replies, 0);
});
