import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { defaultConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { QzoneCommentsManager } from "../src/qzone-comments.js";
import { QzonePublisher } from "../src/qzone.js";
import { StickerLibrary } from "../src/stickers.js";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4xQAAAAASUVORK5CYII=",
  "base64",
);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
const logger = { debug() {}, info() {}, warn() {}, error() {} };

function config(overrides = {}) {
  const value = structuredClone(defaultConfig);
  value.ai.apiKey = "test-key";
  value.demo = false;
  value.policy.paused = false;
  value.policy.autoActions = true;
  value.qzone = { ...(value.qzone ?? {}), enabled: true, autoPublish: true };
  value.policy = { ...value.policy, autoActions: true, maxActionsPerHour: 6 };
  value.qzoneComments = {
    ...(value.qzoneComments ?? {}),
    enabled: true,
    dryRun: false,
    delayMinSeconds: 0,
    delayMaxSeconds: 0,
    ...(overrides.qzoneComments ?? {}),
  };
  value.stickers = { ...value.stickers, ...(overrides.stickers ?? {}) };
  return value;
}

async function tempRoot(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function stickerEvent(overrides = {}) {
  return {
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "10001",
    text: "",
    attachments: [
      {
        type: "image",
        url: "https://93.184.216.34/sticker.png",
        file: `${"a".repeat(32)}.png`,
        summary: "[动画表情]",
        subType: 1,
      },
    ],
    ...overrides,
  };
}

test("sticker catalog, describeEvent, and claim honor route scope and source revocation", async (t) => {
  const root = await tempRoot(t, "qqbot-resource-stickers-");
  const active = new Set(["src_a"]);
  const library = new StickerLibrary({
    root,
    getConfig: () => config(),
    logger,
    chat: async () => ({
      content: JSON.stringify({
        safe: true,
        category: "cute",
        cuteness: 0.95,
        interestingness: 0.2,
        summary: "私聊收到的猫猫",
        tags: ["私密标签"],
        reason: "可爱",
      }),
    }),
    fetchImpl: async () =>
      new Response(PNG, { status: 200, headers: { "content-type": "image/png" } }),
    verifySources: async (keys) => ({
      ok: true,
      activeKeys: new Set(keys.filter((key) => active.has(key))),
    }),
  });
  await library.init();
  const uploaded = await library.addUploaded({
    bytes: GIF,
    fileName: "public.gif",
    summary: "管理员公开表情",
    tags: ["公开"],
    category: "cute",
    config: config(),
  });
  assert.equal(uploaded.ok, true);
  const observed = await library.observe(stickerEvent(), config(), {
    access: { routeId: "route-a" },
    sourceKeys: ["src_a"],
    sourceEventIds: ["evt_a"],
  });
  assert.equal(observed.saved, true);
  const routeEntry = library.index.items.find((item) => item.visibility === "route");
  assert.equal(routeEntry.routeId, "route-a");

  const accessA = { routeId: "route-a" };
  const accessB = { routeId: "route-b" };
  assert.equal((await library.catalog({ access: accessA })).count, 2);
  const catalogB = await library.catalog({ access: accessB });
  assert.equal(catalogB.count, 1);
  assert.deepEqual(catalogB.tags, ["公开"]);
  assert.deepEqual(catalogB.samples, ["管理员公开表情"]);

  const describedB = await library.describeEvent(stickerEvent(), { access: accessB });
  assert.equal(describedB.known, false);
  assert.deepEqual(describedB.tags, []);
  assert.equal(describedB.summary, "[动画表情]");

  const denied = await library.claim({
    conversationKey: "group-1",
    explicit: false,
    allowFallback: false,
    id: routeEntry.id,
    config: config(),
    access: accessB,
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, "no_match");
  assert.deepEqual(denied.tags, ["公开"]);

  active.clear();
  const revoked = await library.catalog({ access: accessA });
  assert.equal(revoked.count, 1);
  assert.deepEqual(revoked.tags, ["公开"]);

  const removed = await library.removeBySourceKeys(["src_a"]);
  assert.deepEqual(removed, { ok: true, removed: 1 });
  assert.equal(library.index.items.some((item) => item.id === routeEntry.id), false);
  assert.equal(library.index.items.some((item) => item.id === uploaded.entry.id), true);
});

test("qzone publish verifies source before drafting and again before dispatch", async (t) => {
  const root = await tempRoot(t, "qqbot-resource-qzone-");
  const onebot = {
    calls: [],
    async call(action, params) {
      this.calls.push({ action, params });
      return { data: { tid: "tid-1" } };
    },
  };
  const publisher = new QzonePublisher({
    root,
    getConfig: () => config(),
    onebot,
    logger,
  });

  const stale = await publisher.publish("不应落盘的草稿", {
    verify: async () => false,
    sourceKeys: ["src_a"],
  });
  assert.equal(stale.status, "blocked");
  assert.equal(stale.reason, "source_stale");
  assert.equal(onebot.calls.length, 0);
  await assert.rejects(readFile(path.join(root, "data", "qzone-outbox.json"), "utf8"));

  let checks = 0;
  const late = await publisher.publish("晚到失效的草稿", {
    verify: async () => {
      checks += 1;
      return checks === 1;
    },
    sourceKeys: ["src_a"],
    routeId: "route-a",
  });
  assert.equal(late.status, "blocked");
  assert.equal(late.reason, "source_stale");
  assert.equal(onebot.calls.length, 0);
  const stored = JSON.parse(
    await readFile(path.join(root, "data", "qzone-outbox.json"), "utf8"),
  );
  assert.equal(stored.items.length, 1);
  assert.equal(stored.items[0].state, "blocked");
  assert.deepEqual(stored.items[0].sourceKeys, ["src_a"]);
  assert.equal(stored.items[0].routeId, "route-a");
  assert.equal(checks, 2);

  const redacted = await publisher.redactDraftsBySourceKeys(["src_a"]);
  assert.deepEqual(redacted, { ok: true, redacted: 1 });
  const after = JSON.parse(
    await readFile(path.join(root, "data", "qzone-outbox.json"), "utf8"),
  );
  assert.equal(after.items[0].text, "");
  assert.equal(after.items[0].redacted, true);
});

test("qzone comment rechecks policy after the AI delay and does not send", async (t) => {
  const root = await tempRoot(t, "qqbot-resource-comments-");
  const current = config();
  let sent = 0;
  const manager = new QzoneCommentsManager({
    root,
    route: { botAccountId: "123456" },
    getConfig: () => current,
    onebot: { call: async () => ({}) },
    logger,
    canInteractUser: async () => true,
    chat: async () => {
      current.policy.paused = true;
      return { content: "好呀" };
    },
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
  manager.web = {
    async fetchPost() {
      return { content: "好友的说说" };
    },
    async addComment() {
      sent += 1;
      return { ok: true };
    },
  };

  const result = await manager.handleMention({
    event: {
      channel: "local",
      scope: "private",
      userId: "local-owner",
      text: "帮我评一下",
    },
    links: ["https://user.qzone.qq.com/333333/mood/external-1"],
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "permission_changed");
  assert.equal(sent, 0);
});

test("review request contains only current user, draft, and numeric style flags", async () => {
  let captured = null;
  const engine = Object.create(Engine.prototype);
  engine.conversationState = {};
  engine.services = { fetchImpl: null };
  engine.reviewChat = async (args) => {
    captured = args;
    return { content: JSON.stringify({ reply: "好" }) };
  };
  const result = await engine._reviewReply({
    event: { text: "这是私聊原话" },
    config: {
      ai: { model: "test-model", apiKey: "k" },
      chat: { qualityMode: "review" },
      conversationState: {
        enabled: true,
        reviewEnabled: true,
        judgeModel: "review-model",
        judgeTimeoutMs: 100,
      },
    },
    draftText: "草稿回复",
    styleFlags: { question_streak: 1, silence_allowed: false },
  });
  assert.equal(result, null);
  assert.ok(captured);
  assert.equal(captured.messages.length, 2);
  const payload = JSON.parse(captured.messages[1].content);
  assert.deepEqual(Object.keys(payload).sort(), [
    "current_user",
    "draft_reply",
    "style_flags",
  ]);
  assert.equal(payload.current_user, "这是私聊原话");
  assert.equal(payload.draft_reply, "草稿回复");
  assert.deepEqual(payload.style_flags, {
    question_streak: 1,
    silence_allowed: false,
  });
});
