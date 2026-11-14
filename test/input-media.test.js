// S7B-INPUT：输入媒体的归一化事实、受控资源、按需 ASR/视觉派生、
// typed 确认/纠正、预算一次性与学习门。平台发送器/provider 都是假的。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { parseOneBotMessage } from "../src/adapters/shared.js";
import { defaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { commitTurn } from "../src/gateway/commit.js";
import { ActionService } from "../src/hub/actions.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IngressService } from "../src/hub/ingress.js";
import { IdentityService } from "../src/identity/service.js";
import {
  InputMediaService,
  createInputMediaInboundHook,
  parseInputMediaCommand,
} from "../src/input-media/service.js";
import { createInputMediaProvider } from "../src/input-media/provider.js";
import { InputMediaStore } from "../src/input-media/store.js";
import { ResourceRepository } from "../src/resources/repository.js";
import { inspectWav } from "../src/resources/audio.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";
import { routeKey } from "../src/core/keys.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "s7b-input",
  botAccountId: "bot-input",
  conversationType: "private",
  conversationId: "chat-input",
});
const ROUTE_ID = routeKey(ROUTE);
const ACTOR = Object.freeze({ identityId: "onebot:10001", refs: [] });
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4xQAAAAASUVORK5CYII=",
  "base64",
);

function wav(seconds, { sampleRate = 8000, channels = 1, bits = 16 } = {}) {
  const blockAlign = (channels * bits) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = Math.round(seconds * byteRate);
  const buffer = Buffer.alloc(44 + dataSize);
  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(byteRate, 28);
  buffer.writeUInt16LE(blockAlign, 32);
  buffer.writeUInt16LE(bits, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

function enabledConfig(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "test-key";
  config.demo = false;
  config.memory.enabled = false;
  config.budget.currency = "USD";
  config.inputMedia.enabled = true;
  config.inputMedia.asr = {
    ...config.inputMedia.asr,
    enabled: true,
    baseUrl: "https://api.example.com/v1",
    model: "fake-asr",
    apiKey: "asr-key",
    priceMicrosPerRequest: 5,
  };
  config.inputMedia.vision = { ...config.inputMedia.vision, enabled: false };
  return { ...config, ...overrides };
}

function event(overrides = {}) {
  return {
    id: "evt-1",
    channel: "onebot",
    userId: "10001",
    scope: "private",
    conversationId: "chat-input",
    text: "",
    timestamp: Date.now(),
    fact: {
      kind: "message",
      platformEventId: "m1",
      senderId: "10001",
      route: ROUTE,
    },
    ...overrides,
  };
}

function access(overrides = {}) {
  return {
    routeId: ROUTE_ID,
    purpose: "media_prompt",
    actor: ACTOR,
    ...overrides,
  };
}

async function createCase(t, { wavBytes = wav(1), png = true, fetchImpl = null } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-input-media-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new SqliteStorage(root);
  await storage.init();
  storage.main
    .prepare(
      `INSERT OR IGNORE INTO routes
        (id, platform, namespace, bot_account_id, kind, external_id, enabled)
       VALUES (?, ?, ?, ?, 'private', ?, 1)`,
    )
    .run(ROUTE_ID, ROUTE.platform, ROUTE.namespace, ROUTE.botAccountId, ROUTE.conversationId);
  const sources = new SourceService(storage, {
    journalPath: path.join(root, "revocations.jsonl"),
  });
  await sources.init();
  let calls = [];
  const fakeFetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (String(url).endsWith(".png")) {
      return new Response(png ? PNG : new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }
    return new Response(wavBytes, {
      status: 200,
      headers: { "content-type": "audio/wav" },
    });
  };
  const resources = new ResourceRepository({
    storage,
    root,
    sourceRecords: (keys) => sources.sourceRecords(keys),
    fetchImpl: fetchImpl ?? fakeFetch,
    lookupImpl: async () => [{ address: "93.184.216.34" }],
    logger,
  });
  await resources.init();
  const store = new InputMediaStore(storage);
  const media = { calls, get calls() { return calls; } };
  t.after(() => storage.close().catch(() => {}));
  return { root, storage, sources, resources, store, fakeFetch, calls: media.calls };
}

async function observe(sources, platformMessageId) {
  const key = sourceKey({ routeId: ROUTE_ID, platformMessageId });
  const result = await sources.observe({
    key,
    routeId: ROUTE_ID,
    audience: { kind: "private", routeIds: [ROUTE_ID] },
  });
  assert.equal(result.ok, true, result.message);
  return key;
}

function fakeProvider({ asrText = "我明天到", visionText = "会议改到周三", usage = null } = {}) {
  const calls = [];
  return {
    calls,
    async transcribe(input) {
      calls.push({ kind: "asr", input });
      return { ok: true, text: asrText, usage };
    },
    async extractImage(input) {
      calls.push({ kind: "vision", input });
      return { ok: true, text: visionText, usage };
    },
  };
}

test("input media defaults off and explicit provider config requires currency/key", async (t) => {
  assert.equal(defaultConfig.inputMedia.enabled, false);
  assert.equal(defaultConfig.inputMedia.asr.enabled, false);
  assert.equal(defaultConfig.inputMedia.vision.enabled, false);
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-input-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(
    saveConfig(root, {
      inputMedia: {
        enabled: true,
        asr: {
          enabled: true,
          baseUrl: "https://api.example.com/v1",
          model: "fake",
          apiKey: "k",
          priceMicrosPerRequest: 5,
        },
      },
    }),
    /currency|价格|预算/u,
  );
  await saveConfig(root, {
    budget: { currency: "USD" },
    inputMedia: {
      enabled: true,
      asr: {
        enabled: true,
        baseUrl: "https://api.example.com/v1",
        model: "fake",
        apiKey: "k",
        priceMicrosPerRequest: 5,
      },
    },
  });
  const loaded = await loadConfig(root);
  assert.equal(loaded.inputMedia.asr.priceMicrosPerRequest, 5);
  assert.equal(loaded.budget.currency, "USD");
  // 空 key 不能用聊天 key 或旧值补齐。
  const fresh = await mkdtemp(path.join(tmpdir(), "qqbot-input-config-key-"));
  t.after(() => rm(fresh, { recursive: true, force: true }));
  await assert.rejects(
    saveConfig(fresh, {
      budget: { currency: "USD" },
      inputMedia: {
        enabled: true,
        asr: {
          enabled: true,
          baseUrl: "https://api.example.com/v1",
          model: "fake",
          apiKey: "",
          priceMicrosPerRequest: 5,
        },
      },
    }),
    /apiKey|密钥/u,
  );
});

test("WAV inspection and OneBot media facts are additive and bounded", () => {
  const valid = inspectWav(wav(1.5));
  assert.equal(valid.mime, "audio/wav");
  assert.equal(valid.durationMs, 1500);
  assert.equal(valid.channels, 1);
  assert.equal(inspectWav(Buffer.from("ID3 fake mp3")), null);
  const truncated = wav(1).subarray(0, 30);
  assert.equal(inspectWav(truncated), null);

  const parsed = parseOneBotMessage([
    { type: "text", data: { text: "听听" } },
    { type: "record", data: { url: "https://example.com/a.mp3", file: "a.mp3" } },
    { type: "json", data: { data: "{}" } },
  ]);
  assert.equal(parsed.text, "听听");
  assert.equal(parsed.media.length, 2);
  assert.equal(parsed.media[0].type, "record");
  assert.equal(parsed.media[0].url, "https://example.com/a.mp3");
  assert.equal(parsed.media[1].type, "forward");
  const unsafe = parseOneBotMessage([
    { type: "record", data: { url: "http://127.0.0.1/a.wav", file: "a.wav" } },
  ]);
  assert.equal(unsafe.media[0].url ?? null, null);
  assert.equal(unsafe.media[0].fileName, "a.wav");
});

test("provider wire formats stay OpenAI-compatible", async () => {
  let asrRequest = null;
  let visionRequest = null;
  const provider = createInputMediaProvider({
    fetchImpl: async (url, options) => {
      if (String(url).endsWith("/audio/transcriptions")) {
        asrRequest = { url, options };
        return new Response(JSON.stringify({ text: "你好", usage: { seconds: 1 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      visionRequest = { url, options };
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "图片里有字" } }],
          usage: { prompt_tokens: 10, completion_tokens: 2 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const asr = await provider.transcribe({
    provider: { baseUrl: "https://api.example.com/v1/", model: "whisper-x", apiKey: "k", language: "zh" },
    bytes: wav(0.2),
  });
  assert.equal(asr.ok, true);
  assert.equal(asr.text, "你好");
  assert.match(asrRequest.url, /\/audio\/transcriptions$/u);
  assert.equal(asrRequest.options.headers.authorization, "Bearer k");
  assert.equal(asrRequest.options.body.get("model"), "whisper-x");
  assert.equal(asrRequest.options.body.get("language"), "zh");
  assert.ok(asrRequest.options.body.get("file"));

  const vision = await provider.extractImage({
    provider: {
      baseUrl: "https://api.example.com/v1",
      model: "vision-x",
      apiKey: "k",
      prompt: "只提取文字",
      maxOutputChars: 100,
    },
    dataUrl: "data:image/png;base64,AAAA",
  });
  assert.equal(vision.ok, true);
  assert.equal(vision.text, "图片里有字");
  const body = JSON.parse(visionRequest.options.body);
  assert.equal(body.model, "vision-x");
  assert.equal(body.messages[1].content[1].type, "image_url");
  assert.equal(body.messages[1].content[1].image_url.url, "data:image/png;base64,AAAA");
});

test("ASR via controlled resource is weak, confirmable and correctable", async (t) => {
  const setup = await createCase(t);
  const key = await observe(setup.sources, "m1");
  const confirmKey = await observe(setup.sources, "m1-confirm");
  const correctKey = await observe(setup.sources, "m1-correct");
  const provider = fakeProvider({ usage: { seconds: 1 } });
  const media = new InputMediaService({
    resources: setup.resources,
    sources: setup.sources,
    store: setup.store,
    provider,
  });
  const config = enabledConfig();
  const first = await media.prepare({
    event: event({ inputMedia: [{ type: "record", url: "https://example.com/a.wav" }] }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.equal(first.weak, true, JSON.stringify(first));
  assert.equal(first.sections.length, 1);
  assert.match(first.sections[0].text, /未确认/u);
  assert.equal(provider.calls.length, 1);
  const rows = setup.store.listByMedia({
    routeId: ROUTE_ID,
    platformMessageId: "m1",
    actorPlatformId: "10001",
  });
  assert.equal(rows.length, 1);
  const id = rows[0].id;

  // 未确认的同一修订不重复付费。
  const again = await media.prepare({
    event: event({ inputMedia: [{ type: "record", url: "https://example.com/a.wav" }] }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.match(again.sections[0].text, /未确认/u);
  assert.equal(provider.calls.length, 1);

  const confirmed = await media.handleCommand({
    event: event({ id: "evt-confirm" }),
    access: access(),
    sourceKeys: [confirmKey],
    config,
    text: `#${id} 确认`,
  });
  assert.equal(confirmed.command, true);
  assert.equal(setup.store.get(id).status, "confirmed");
  assert.ok(setup.store.get(id).sourceKeys.includes(confirmKey));

  const corrected = await media.handleCommand({
    event: event({ id: "evt-correct" }),
    access: access(),
    sourceKeys: [correctKey],
    config,
    text: `#${id} 更正：我后天到`,
  });
  assert.ok(corrected);
  assert.equal(corrected.command, true);
  const revisions = setup.store.listByMedia({
    routeId: ROUTE_ID,
    platformMessageId: "m1",
    actorPlatformId: "10001",
  });
  assert.equal(revisions.length, 2);
  const latest = revisions.find((row) => row.revision === 2);
  assert.equal(latest.status, "confirmed");
  assert.equal(latest.provenance, "typed_correction");
  assert.equal(latest.text, "我后天到");
  const latestKeys = JSON.parse(latest.source_keys_json);
  assert.equal(latestKeys.length, 3);
  assert.ok(latestKeys.includes(confirmKey));
  assert.ok(latestKeys.includes(correctKey));
  // 直接显式 ID 也不能跨 actor。
  const crossActor = await media.handleCommand({
    event: event({ id: "evt-other" }),
    access: access({ actor: { identityId: "onebot:99999" } }),
    config,
    text: `#${latest.id} 确认`,
  });
  assert.match(crossActor.text, /没有找到|无法确定/u);
  // 同一媒体的后续上下文读取最新修订，不回到旧 ASR。
  const after = await media.prepare({
    event: event({ inputMedia: [{ type: "record", url: "https://example.com/a.wav" }] }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.match(after.sections[0].text, /已确认/u);
  assert.match(after.sections[0].text, /我后天到/u);

  setup.store.markStale({ artifactIds: [latest.id], reason: "test_source_revoked" });
  const stale = await media.prepare({
    event: event({ inputMedia: [{ type: "record", url: "https://example.com/a.wav" }] }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.doesNotMatch(stale.sections[0].text, /我后天到/u);
  assert.match(stale.sections[0].text, /不要猜测|无法|失败/u);
});

test("unknown audio, over-60s and late accepted results never become text", async (t) => {
  const setup = await createCase(t, {
    wavBytes: Buffer.from("not-a-wav"),
    fetchImpl: async () =>
      new Response(Buffer.from("not-a-wav"), {
        status: 200,
        headers: { "content-type": "audio/mpeg" },
      }),
  });
  const key = await observe(setup.sources, "m2");
  const provider = fakeProvider();
  const media = new InputMediaService({
    resources: setup.resources,
    sources: setup.sources,
    store: setup.store,
    provider,
  });
  const config = enabledConfig();
  const unknown = await media.prepare({
    event: event({ id: "evt-unknown", fact: { ...event().fact, platformEventId: "m2" }, inputMedia: [{ type: "record", url: "https://example.com/a.mp3" }] }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.match(unknown.sections[0].text, /PCM WAV|未转写/u);
  assert.equal(provider.calls.length, 0);

  const longSetup = await createCase(t, { wavBytes: wav(61) });
  const longKey = await observe(longSetup.sources, "m3");
  const longProvider = fakeProvider();
  const longMedia = new InputMediaService({
    resources: longSetup.resources,
    sources: longSetup.sources,
    store: longSetup.store,
    provider: longProvider,
  });
  const tooLong = await longMedia.prepare({
    event: event({ id: "evt-long", fact: { ...event().fact, platformEventId: "m3" }, inputMedia: [{ type: "record", url: "https://example.com/long.wav" }] }),
    access: access(),
    sourceKeys: [longKey],
    config,
  });
  assert.match(tooLong.sections[0].text, /60 秒|上限/u);
  assert.equal(longProvider.calls.length, 0);

  // provider 已接受但结果晚到：先把派生置为失效，结果只能记 late，不写文本。
  let release;
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const deferredProvider = {
    async transcribe() {
      started();
      await new Promise((resolve) => {
        release = resolve;
      });
      return { ok: true, text: "晚到的转写", usage: null };
    },
    async extractImage() {
      return { ok: false, code: "invalid_image" };
    },
  };
  const lateSetup = await createCase(t, { wavBytes: wav(1) });
  const lateKey = await observe(lateSetup.sources, "m4");
  const lateMedia = new InputMediaService({
    resources: lateSetup.resources,
    sources: lateSetup.sources,
    store: lateSetup.store,
    provider: deferredProvider,
  });
  const pending = lateMedia.prepare({
    event: event({ id: "evt-late", fact: { ...event().fact, platformEventId: "m4" }, inputMedia: [{ type: "record", url: "https://example.com/a.wav" }] }),
    access: access(),
    sourceKeys: [lateKey],
    config,
  });
  await startedPromise;
  const pendingRow = lateSetup.store.listByMedia({
    routeId: ROUTE_ID,
    platformMessageId: "m4",
    actorPlatformId: "10001",
  })[0];
  lateSetup.store.invalidate({ id: pendingRow.id, by: "test_source_revoked" });
  release();
  const late = await pending;
  assert.match(late.sections[0].text, /未能确认|未重试/u);
  const lateRow = lateSetup.store.get(pendingRow.id);
  assert.equal(lateRow.text, null);
  const jobs = lateSetup.store.listJobsForDerivation(pendingRow.id);
  assert.equal(jobs.at(-1).state, "late");

  // 新 typed 纠正到达即取消同媒体 pending job；provider 之后返回也不写旧文本。
  let releaseCancel;
  let startedCancel;
  const startedCancelPromise = new Promise((resolve) => {
    startedCancel = resolve;
  });
  const cancelProvider = {
    async transcribe() {
      startedCancel();
      await new Promise((resolve) => {
        releaseCancel = resolve;
      });
      return { ok: true, text: "旧语音的晚到转写", usage: null };
    },
    async extractImage() {
      return { ok: false, code: "invalid_image" };
    },
  };
  const cancelSetup = await createCase(t, { wavBytes: wav(1) });
  const cancelKey = await observe(cancelSetup.sources, "m4b");
  const cancelMedia = new InputMediaService({
    resources: cancelSetup.resources,
    sources: cancelSetup.sources,
    store: cancelSetup.store,
    provider: cancelProvider,
  });
  const cancelPending = cancelMedia.prepare({
    event: event({
      id: "evt-cancel",
      fact: { ...event().fact, platformEventId: "m4b", replyToKey: "m4b" },
      inputMedia: [{ type: "record", url: "https://example.com/a.wav" }],
    }),
    access: access(),
    sourceKeys: [cancelKey],
    config,
  });
  await startedCancelPromise;
  const cancelledCount = cancelMedia.noteInbound({
    event: event({
      id: "evt-correct",
      fact: { ...event().fact, platformEventId: "m4c", replyToKey: "m4b" },
    }),
    text: "更正：换一种说法",
  });
  assert.equal(cancelledCount, 1);
  releaseCancel();
  const cancelled = await cancelPending;
  assert.match(cancelled.sections[0].text, /未能确认|未重试/u);
  const cancelRow = cancelSetup.store.listByMedia({
    routeId: ROUTE_ID,
    platformMessageId: "m4b",
    actorPlatformId: "10001",
  })[0];
  assert.equal(cancelSetup.store.get(cancelRow.id).text, null);
  assert.equal(
    cancelSetup.store.listJobsForDerivation(cancelRow.id).at(-1).state,
    "late",
  );
});

test("images honor the 2-per-turn cap without disabling text limits", async (t) => {
  const setup = await createCase(t);
  const key = await observe(setup.sources, "m5");
  const provider = fakeProvider();
  const media = new InputMediaService({
    resources: setup.resources,
    sources: setup.sources,
    store: setup.store,
    provider,
  });
  const config = enabledConfig();
  config.inputMedia.vision = { ...config.inputMedia.vision, enabled: false };
  const result = await media.prepare({
    event: event({
      id: "evt-images",
      fact: { ...event().fact, platformEventId: "m5" },
      inputMedia: [1, 2, 3].map((index) => ({
        type: "image",
        url: `https://example.com/${index}.png`,
      })),
    }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.equal(result.imageResourceIds.length, 2, JSON.stringify(result));
  assert.equal(result.sections.length, 1);
  assert.match(result.sections[0].text, /超过处理上限/u);
  assert.equal(provider.calls.length, 0);
  const hydrated = await media.resolveImages({
    resourceIds: result.imageResourceIds,
    access: access(),
  });
  assert.equal(hydrated.length, 2);
  assert.match(hydrated[0], /^data:image\/png;base64,/u);

  // 视觉派生：启用后也必须以未确认弱上下文出现。
  const visionKey = await observe(setup.sources, "m5-vision");
  const visionConfig = enabledConfig();
  visionConfig.inputMedia.vision = {
    ...visionConfig.inputMedia.vision,
    enabled: true,
    apiKey: "vision-key",
    priceMicrosPerRequest: 3,
  };
  const vision = await media.prepare({
    event: event({
      id: "evt-vision",
      fact: { ...event().fact, platformEventId: "m5-vision" },
      inputMedia: [{ type: "image", url: "https://example.com/a.png" }],
    }),
    access: access(),
    sourceKeys: [visionKey],
    config: visionConfig,
  });
  assert.equal(vision.weak, true, JSON.stringify(vision));
  assert.equal(vision.sections.length, 1);
  assert.match(vision.sections[0].text, /未确认/u);
  assert.match(vision.sections[0].text, /图片文字提取/u);
  assert.equal(provider.calls.length, 1);
});

test("budget reserves media once with null usage and known price", async (t) => {
  const setup = await createCase(t);
  const key = await observe(setup.sources, "m6");
  const requests = [];
  const budget = {
    async run(request, call, { settlement }) {
      requests.push(request);
      const value = await call();
      requests[0].settlement = settlement(value);
      return value;
    },
  };
  const media = new InputMediaService({
    resources: setup.resources,
    sources: setup.sources,
    store: setup.store,
    provider: fakeProvider({ usage: null }),
    budget,
  });
  const config = enabledConfig();
  const result = await media.prepare({
    event: event({ id: "evt-budget", fact: { ...event().fact, platformEventId: "m6" }, inputMedia: [{ type: "record", url: "https://example.com/a.wav" }] }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  assert.match(result.sections[0].text, /未确认/u);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].bucket, "media");
  assert.equal(requests[0].reservedMicros, 5);
  assert.equal(requests[0].currency, "USD");
  assert.equal(requests[0].settlement.usage, null);
  assert.equal(requests[0].settlement.actualTokens, null);
  assert.equal(requests[0].settlement.actualMicros, 5);
});

test("engine consumes weak media and commit still records sent history", async (t) => {
  const config = enabledConfig();
  const seenMessages = [];
  const chat = async ({ messages, imageUrls }) => {
    seenMessages.push({ messages, imageUrls });
    return {
      content: "收到",
      rawMessage: { role: "assistant", content: "收到" },
      toolCalls: [],
    };
  };
  const readGate = {
    async access() {
      return access({ purpose: "chat" });
    },
    async captureSnapshot() {
      return { sources: [], keys: [] };
    },
    mergeSnapshots() {
      return { sources: [], keys: [] };
    },
    async snapshotIsCurrent() {
      return true;
    },
    sourceKeysForEventIds() {
      return ["input:m1"];
    },
  };
  const engine = new Engine({
    getConfig: () => config,
    store: {
      async history() {
        return [];
      },
      async memories() {
        return [];
      },
      async append() {
        throw new Error("unused in _runAI");
      },
    },
    services: {
      chat,
      personaLoader: async () => ({
        name: "Alice",
        systemPrompt: "你是 Alice。",
        preferences: [],
        opinions: [],
      }),
      readGate,
      inputMedia: {
        async prepare() {
          return {
            sections: [{ text: "[语音转写｜未确认｜语音转写]\n我明天到", weak: true, artifactId: "imd_x" }],
            artifactIds: ["imd_x"],
            imageResourceIds: [],
            weak: true,
          };
        },
        async resolveImages() {
          return [];
        },
      },
    },
  });
  const result = await engine._runAI(
    event({
      text: "听听",
      attachments: [1, 2, 3].map((index) => ({
        type: "image",
        url: `https://example.com/${index}.png`,
      })),
      inputMedia: [{ type: "record", url: "https://example.com/a.wav" }],
    }),
    config,
    [],
  );
  assert.equal(result.turn.weakMedia, true);
  assert.equal(seenMessages.length, 1);
  assert.equal(seenMessages[0].imageUrls.length, 2);
  const serialized = JSON.stringify(seenMessages[0].messages);
  assert.match(serialized, /本轮输入媒体/u);
  assert.match(serialized, /未确认/u);

  const appends = [];
  let understandingCalls = 0;
  let memoryCalls = 0;
  const stub = {
    store: {
      async append(key, messages) {
        appends.push({ key, messages });
      },
    },
    _stage3TurnEntry: () => null,
    _stage3CanLearn: async () => true,
    _commitAccessCurrent: async () => true,
    _recordUnderstanding: async () => {
      understandingCalls += 1;
    },
    _applyRelationshipTurn: async () => {},
    _scheduleMemory: () => {
      memoryCalls += 1;
    },
    _logWarning() {},
    _dedupe: new Map(),
    _requestKey: () => "k",
    readGate: null,
    sources: null,
    conversationState: null,
  };
  const turn = {
    event: event({ id: "evt-sent", sourceEventIds: ["evt-sent"] }),
    userText: "听听",
    assistantText: "收到",
    conversationKey: "c",
    stateKey: "s",
    memoryKey: "m",
    history: [],
    config,
    access: null,
    weakMedia: true,
    sourceSnapshot: null,
    evidenceSnapshot: null,
    evidenceKeys: [],
  };
  const committed = await commitTurn(stub, { turn }, { assistantUnitId: "unit-1" });
  assert.equal(committed, true);
  assert.equal(appends.length, 1);
  assert.deepEqual(appends[0].messages.map((item) => item.role), ["user", "assistant"]);
  assert.equal(understandingCalls, 0);
  assert.equal(memoryCalls, 0);
});

test("unconfirmed weak media hard-blocks generation tools end to end", async (t) => {
  const config = enabledConfig();
  const run = async (weak) => {
    let generationCalls = 0;
    let round = 0;
    const generation = {
      capabilities() {
        return {
          image: { available: true },
          audio: { available: true },
        };
      },
      async generateImage() {
        generationCalls += 1;
        return { ok: true, resource: { id: "res_generated", kind: "image" } };
      },
      async synthesizeSpeech() {
        generationCalls += 1;
        return { ok: true, resource: { id: "res_voice", kind: "audio" } };
      },
    };
    const chat = async () => {
      round += 1;
      if (round === 1) {
        return {
          content: "",
          rawMessage: { role: "assistant", content: "" },
          toolCalls: [
            { id: "call-1", name: "generate_image", arguments: { prompt: "画一只猫" } },
          ],
        };
      }
      return { content: "收到", rawMessage: { role: "assistant", content: "收到" }, toolCalls: [] };
    };
    const readGate = {
      async access() {
        return access({ purpose: "chat" });
      },
      async captureSnapshot() {
        return { sources: [], keys: [] };
      },
      mergeSnapshots() {
        return { sources: [], keys: [] };
      },
      async snapshotIsCurrent() {
        return true;
      },
      sourceKeysForEventIds() {
        return ["input:m1"];
      },
    };
    const engine = new Engine({
      getConfig: () => config,
      store: {
        async history() {
          return [];
        },
        async memories() {
          return [];
        },
        async append() {
          throw new Error("unused in _runAI");
        },
      },
      services: {
        chat,
        generation,
        personaLoader: async () => ({
          name: "Alice",
          systemPrompt: "你是 Alice。",
          preferences: [],
          opinions: [],
        }),
        readGate,
        inputMedia: {
          async prepare() {
            return {
              sections: [
                weak
                  ? { text: "[语音转写｜未确认｜语音转写]\n我明天到", weak: true }
                  : { text: "[语音转写｜已确认｜语音转写]\n我明天到", weak: false },
              ],
              artifactIds: ["imd_x"],
              imageResourceIds: [],
              weak,
            };
          },
          async resolveImages() {
            return [];
          },
        },
      },
    });
    const result = await engine._runAI(event({ text: "生成一张图" }), config, []);
    return { result, generationCalls };
  };

  const weak = await run(true);
  assert.equal(weak.generationCalls, 0);

  const confirmed = await run(false);
  assert.equal(confirmed.generationCalls, 1);
});

test("in-flight ASR typed correction forms a new revision before the late result", async (t) => {
  const setup = await createCase(t);
  const key = await observe(setup.sources, "m-asr");
  let release;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const provider = {
    calls: [],
    async transcribe() {
      this.calls.push("asr");
      startedResolve();
      return new Promise((resolve) => {
        release = () => resolve({ ok: true, text: "迟到的旧转写", usage: null });
      });
    },
    async extractImage() {
      throw new Error("unexpected vision call");
    },
  };
  const requests = [];
  const budget = {
    async run(request, call, { settlement }) {
      requests.push(request);
      const value = await call();
      requests[0].settlement = settlement(value);
      return value;
    },
  };
  const media = new InputMediaService({
    resources: setup.resources,
    sources: setup.sources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const config = enabledConfig();
  const pending = media.prepare({
    event: event({
      id: "evt-asr",
      fact: { ...event().fact, platformEventId: "m-asr" },
      inputMedia: [{ type: "record", url: "https://example.com/a.wav" }],
    }),
    access: access(),
    sourceKeys: [key],
    config,
  });
  await started;
  const [target] = setup.store.listByMedia({
    routeId: ROUTE_ID,
    platformMessageId: "m-asr",
  });
  assert.ok(target);
  assert.equal(target.status, "unconfirmed");
  assert.equal(target.text, null);

  const corrected = await media.handleCommand({
    event: event({
      id: "evt-correct",
      fact: { ...event().fact, platformEventId: "m-correct", replyToKey: "m-asr" },
      text: "更正：换成新说法",
    }),
    access: access(),
    sourceKeys: [key],
    config,
    text: "更正：换成新说法",
  });
  assert.equal(corrected.command, true);
  assert.equal(corrected.weakMedia, false);
  const latest = setup.store.latestForBase(target.base_id);
  assert.equal(latest.status, "confirmed");
  assert.equal(latest.provenance, "typed_correction");
  assert.equal(latest.text, "换成新说法");
  assert.equal(setup.store.get(target.id).status, "invalidated");

  release();
  const late = await pending;
  assert.equal(late.weak, false);
  assert.notEqual(setup.store.latestForBase(target.base_id).text, "迟到的旧转写");
  assert.equal(setup.store.latestForBase(target.base_id).text, "换成新说法");
  const jobs = setup.store.listJobsForDerivation(target.id);
  assert.equal(jobs[0].state, "late");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].settlement.actualMicros, 5);
  assert.equal(provider.calls.length, 1);
});

test("typed command parser rejects ambiguous natural language", () => {
  assert.deepEqual(parseInputMediaCommand("确认"), { kind: "confirm", explicitId: null, text: "确认" });
  assert.deepEqual(parseInputMediaCommand("#imd_abc12345 更正：换一种说法"), {
    kind: "correct",
    explicitId: "imd_abc12345",
    text: "换一种说法",
  });
  assert.equal(parseInputMediaCommand("不是这样"), null);
  assert.equal(parseInputMediaCommand("确认一下这条").kind, "confirm");
  assert.equal(parseInputMediaCommand("我刚才说了什么"), null);
});

// FINAL-F7-INGRESS：唯一新增样本。真实 Hub/ledger/来源/InputMedia + 生产入口工厂
// + 假 provider/假平台素材；只证明这一条真实接收链样本，不代表全量回归。
test(
  "real receive hook applies typed reply correction before the old ASR settles",
  { timeout: 30000 },
  async () => {
    const NOW = Date.parse("2026-11-15T00:00:00Z");
    const now = () => NOW;
    const root = await mkdtemp(path.join(tmpdir(), "qqbot-f7-ingress-"));
    const storage = new SqliteStorage(root);
    await storage.init();
    storage.main
      .prepare(
        `INSERT OR IGNORE INTO routes
          (id, platform, namespace, bot_account_id, kind, external_id, enabled)
         VALUES (?, ?, ?, ?, 'private', ?, 1)`,
      )
      .run(ROUTE_ID, ROUTE.platform, ROUTE.namespace, ROUTE.botAccountId, ROUTE.conversationId);
    const store = await new Store(root, { storage }).init();
    const identity = new IdentityService(storage);
    const sources = new SourceService(storage, {
      journalPath: path.join(root, "revocations.jsonl"),
      now,
    });
    await sources.init();
    const lists = new ListService(storage, { now });
    const hub = new GovernanceHub({ storage, identity, sources, lists, logger, now });
    await hub.init();
    const readGate = new ReadGate({ hub, storage, logger });
    const config = enabledConfig();
    const actions = new ActionService({ storage, now, getConfig: () => config, logger });
    const inputStore = new InputMediaStore(storage, { now });
    const resources = new ResourceRepository({
      storage,
      root,
      sourceRecords: (keys) => sources.sourceRecords(keys),
      fetchImpl: async () =>
        new Response(wav(1), {
          status: 200,
          headers: { "content-type": "audio/wav" },
        }),
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      logger,
    });
    await resources.init();

    let releaseProvider = null;
    let providerSettled = false;
    let providerCalls = 0;
    let startedResolve;
    const started = new Promise((resolve) => {
      startedResolve = resolve;
    });
    const provider = {
      async transcribe() {
        providerCalls += 1;
        startedResolve();
        return new Promise((resolve) => {
          releaseProvider = () => {
            providerSettled = true;
            resolve({ ok: true, text: "迟到的旧转写", usage: null });
          };
        });
      },
      async extractImage() {
        throw new Error("unexpected vision call");
      },
    };
    const requests = [];
    const budget = {
      async run(request, call, { settlement }) {
        requests.push(request);
        const value = await call();
        requests[0].settlement = settlement(value);
        return value;
      },
    };
    const media = new InputMediaService({
      resources,
      sources,
      store: inputStore,
      provider,
      budget,
      logger,
      now,
    });
    const ingress = new IngressService({ ledger: store.ledger, canCollect: () => true });

    const factFor = ({ platformEventId, text, replyToKey = null }) => ({
      route: ROUTE,
      platformEventId,
      kind: "message",
      direction: "in",
      senderId: "10001",
      text,
      segments: [],
      occurredAt: NOW,
      receivedAt: NOW,
      originalTimestamp: null,
      replyToKey,
      epoch: "f7-ingress",
      sequence: 1,
      metadata: {},
    });
    const botEventFor = (fact, eventId, text) => ({
      id: eventId,
      channel: "onebot",
      userId: "10001",
      scope: "private",
      conversationId: ROUTE.conversationId,
      text,
      timestamp: NOW,
      fact: { ...fact, ledgerEventId: eventId },
      ledgerEventId: eventId,
      sourceEventIds: [eventId],
    });

    let preparePromise = null;
    try {
      // 1) 真实采集 + 来源登记 + 真实 access：原语音进入旧 ASR provider。
      const mediaFact = factFor({ platformEventId: "m-asr", text: "" });
      const acceptedMedia = await ingress.accept(mediaFact);
      assert.equal(acceptedMedia.ok, true);
      assert.equal(acceptedMedia.value.status, "accepted");
      const mediaEventId = acceptedMedia.value.eventId;
      const observedMedia = await hub.observeInbound({
        fact: mediaFact,
        eventId: mediaEventId,
      });
      assert.equal(observedMedia.ok, true);
      const mediaKey = observedMedia.value.key;
      const mediaEvent = botEventFor(mediaFact, mediaEventId, "");
      mediaEvent.inputMedia = [{ type: "record", url: "https://example.com/f7.wav" }];
      const mediaAccess = await readGate.access({
        event: mediaEvent,
        purpose: "media_prompt",
      });
      assert.ok(mediaAccess);
      preparePromise = media.prepare({
        event: mediaEvent,
        access: mediaAccess,
        sourceKeys: [mediaKey],
        config,
      });
      await started;
      const [target] = inputStore.listByMedia({
        routeId: ROUTE_ID,
        platformMessageId: "m-asr",
      });
      assert.ok(target);
      assert.equal(target.status, "unconfirmed");
      assert.equal(target.text, null);
      assert.equal(inputStore.listJobsForDerivation(target.id)[0].state, "pending");

      // 2) 同一接收 hook：合法采集 typed 更正 + 来源登记后，旧 provider 尚未 settle。
      const correctionFact = factFor({
        platformEventId: "m-corr",
        text: "更正：换成新说法",
        replyToKey: "m-asr",
      });
      const acceptedCorrection = await ingress.accept(correctionFact);
      assert.equal(acceptedCorrection.ok, true);
      assert.equal(acceptedCorrection.value.status, "accepted");
      const typedEventId = acceptedCorrection.value.eventId;
      const observedCorrection = await hub.observeInbound({
        fact: correctionFact,
        eventId: typedEventId,
      });
      assert.equal(observedCorrection.ok, true);
      const typedKey = observedCorrection.value.key;
      const correctionEvent = botEventFor(
        correctionFact,
        typedEventId,
        correctionFact.text,
      );
      const hook = createInputMediaInboundHook({
        inputMedia: media,
        readGate,
        getConfig: () => config,
      });
      const applied = await hook({ event: correctionEvent });
      assert.equal(applied, 1);

      // release 之前：新修订已生效、旧派生/旧 job 已失效，旧槽仍占且只调用 1 次。
      const latest = inputStore.latestForBase(target.base_id);
      assert.ok(latest);
      assert.equal(latest.revision, 2);
      assert.equal(latest.status, "confirmed");
      assert.equal(latest.provenance, "typed_correction");
      assert.equal(latest.text, "换成新说法");
      assert.equal(latest.confirmationEventId, typedEventId);
      assert.equal(latest.confirmedBy, mediaAccess.actor.identityId);
      assert.equal(latest.baseId, target.base_id);
      assert.equal(latest.routeId, ROUTE_ID);
      assert.equal(latest.actorPlatformId, "10001");
      assert.equal(latest.platformMessageId, "m-asr");
      assert.equal(latest.derivativeKind, "asr");
      assert.equal(latest.resourceId, target.resource_id);
      assert.deepEqual([...latest.sourceKeys].sort(), [mediaKey, typedKey].sort());
      assert.equal(inputStore.get(target.id).status, "invalidated");
      assert.equal(inputStore.listJobsForDerivation(target.id)[0].state, "cancelled");
      assert.equal(providerCalls, 1);
      assert.equal(providerSettled, false);
      assert.equal(requests.length, 1);
      assert.equal(requests[0].settlement, undefined);
      const derivedRows = storage.main
        .prepare("SELECT source_key FROM derived_sources WHERE artifact_id = ?")
        .all(latest.id)
        .map((row) => row.source_key);
      assert.deepEqual([...derivedRows].sort(), [mediaKey, typedKey].sort());
      assert.equal(
        storage.main
          .prepare("SELECT COUNT(*) AS n FROM derived_sources WHERE artifact_id = ?")
          .get(target.id).n,
        0,
      );

      // 3) 排队后的正常处理（Engine 的同一命令路径）只消费已应用修订：零重复 revision/provider。
      const queuedAccess = await readGate.access({
        event: correctionEvent,
        purpose: "media_prompt",
      });
      const queuedKeys = await readGate.sourceKeysForEventIds([typedEventId]);
      const consumed = await media.handleCommand({
        event: correctionEvent,
        access: queuedAccess,
        sourceKeys: queuedKeys,
        config,
        text: correctionEvent.text,
      });
      assert.equal(consumed.command, true);
      assert.equal(
        consumed.text,
        "已按你的更正登记新修订并确认；原语音/图片消息事实仍保留，旧派生已失效。",
      );
      assert.deepEqual(consumed.artifactIds, [latest.id]);
      assert.equal(
        inputStore.listByMedia({ routeId: ROUTE_ID, platformMessageId: "m-asr" }).length,
        2,
      );
      assert.equal(inputStore.latestForBase(target.base_id).id, latest.id);
      assert.equal(providerCalls, 1);
      assert.equal(requests.length, 1);

      // 4) 释放旧 ASR：晚结果只记 late，不回写新 text，费用仍按原一次结算。
      releaseProvider();
      await preparePromise;
      const afterLate = inputStore.latestForBase(target.base_id);
      assert.equal(afterLate.id, latest.id);
      assert.equal(afterLate.text, "换成新说法");
      assert.equal(inputStore.get(target.id).text, null);
      assert.equal(inputStore.listJobsForDerivation(target.id)[0].state, "late");
      assert.equal(requests.length, 1);
      assert.equal(requests[0].settlement.actualMicros, 5);
      assert.equal(providerCalls, 1);
    } finally {
      if (releaseProvider) releaseProvider();
      if (preparePromise) {
        try {
          await preparePromise;
        } catch {
          // 只保证挂起的假 provider 被释放。
        }
      }
      actions.close();
      try {
        await store.close();
      } catch {
        // 资源清理失败不掩盖断言结果。
      }
      try {
        await storage.close();
      } catch {
        // 同上。
      }
      await rm(root, { recursive: true, force: true });
    }
  },
);
