// CLOTHO-11-MEDIA：媒体输入/派生能力注册、生成任务、资源 TTL/来源、
// 聊天与空间投递分离。全部使用临时 WAV/PNG/假视频字节、假 provider、假 Edge；
// 不访问网络，不启动真实账号或付费服务。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { MediaArtifactStore, sniffVideoMime } from "../src/media/artifacts.js";
import { MediaDeliveryService } from "../src/media/delivery.js";
import { MediaDerivationLedger } from "../src/media/derivations.js";
import { MediaJobService } from "../src/media-generation/jobs.js";
import { MediaJobStore } from "../src/media-generation/job-store.js";
import { MediaGenerationService } from "../src/media-generation/service.js";
import { MediaGenerationStore } from "../src/media-generation/store.js";
import { ResourceRepository } from "../src/resources/repository.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import {
  createMediaCapabilityRegistry,
  generationCapability,
  generationForDelivery,
  inputCapability,
} from "../src/extensions/media-capabilities.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "clotho11-media",
  botAccountId: "bot-clotho11",
  conversationType: "private",
  conversationId: "chat-clotho11",
});
const ROUTE_ID = routeKey(ROUTE);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4xQAAAAASUVORK5CYII=",
  "base64",
);

function wav(seconds = 1, { sampleRate = 8000, channels = 1, bits = 16 } = {}) {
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

function mp4Bytes() {
  return Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from("ftypisom"),
    Buffer.from([0x00, 0x00, 0x02, 0x00]),
    Buffer.from("isomiso2mp41"),
    Buffer.alloc(8),
  ]);
}

function enabledVideoConfig() {
  const config = structuredClone(defaultConfig);
  config.budget.currency = "USD";
  config.mediaGeneration = {
    ...config.mediaGeneration,
    enabled: true,
    video: {
      enabled: true,
      baseUrl: "https://video.example.test/v1",
      model: "fake-video",
      apiKey: "video-secret",
      format: "mp4",
      maxDurationSec: 10,
      priceMicrosPerRequest: 9,
    },
  };
  return config;
}

function fakeEdge({ imagePublish = true, video = false } = {}) {
  return {
    capabilities() {
      return {
        imagePublish: {
          available: imagePublish,
          transport: imagePublish ? "native-onebot" : null,
          configuredBy: "fake-edge",
        },
        video: {
          available: video,
          transport: video ? "fake-edge" : null,
          reason: video ? null : "no_verified_qzone_video_protocol",
          configuredBy: null,
        },
      };
    },
  };
}

function fakeBudget({ deny = false } = {}) {
  const states = new Map();
  const calls = { reserve: [], markSubmitted: [], settle: [] };
  return {
    calls,
    states,
    async reserve(input) {
      calls.reserve.push(input);
      if (deny) {
        return { ok: false, code: "BUDGET_EXCEEDED", message: "budget denied" };
      }
      states.set(input.requestId, "reserved");
      return { ok: true, value: { requestId: input.requestId, status: "reserved" } };
    },
    async markSubmitted(requestId) {
      calls.markSubmitted.push(requestId);
      if (!states.has(requestId)) {
        return { ok: false, code: "REQUEST_NOT_FOUND", message: "missing" };
      }
      states.set(requestId, "submitted");
      return { ok: true, value: { requestId, status: "submitted" } };
    },
    async settle(requestId, options = {}) {
      calls.settle.push({ requestId, options });
      if (!states.has(requestId)) {
        return { ok: false, code: "REQUEST_NOT_FOUND", message: "missing" };
      }
      let status;
      if (options.confirmedNotAccepted === true) {
        status = "released";
      } else if (Number.isSafeInteger(options.actualMicros)) {
        status = "settled";
      } else if (states.get(requestId) === "submitted") {
        status = "uncertain";
      } else {
        status = "released";
      }
      states.set(requestId, status);
      return { ok: true, value: { requestId, status } };
    },
  };
}

function fakeJobProvider({
  start = null,
  poll = null,
  cancel = null,
} = {}) {
  const calls = { start: 0, poll: 0, cancel: 0 };
  return {
    calls,
    async start(params) {
      calls.start += 1;
      return typeof start === "function" ? start(params) : (start ?? { status: "accepted", providerJobId: "pj-1" });
    },
    async poll(params) {
      calls.poll += 1;
      return typeof poll === "function" ? poll(params) : (poll ?? { status: "pending" });
    },
    async cancel(params) {
      calls.cancel += 1;
      return typeof cancel === "function" ? cancel(params) : (cancel ?? { status: "too_late" });
    },
  };
}

async function createCase(t, { now = undefined } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-clotho11-media-"));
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
    ...(now ? { now } : {}),
  });
  await sources.init();
  const resources = new ResourceRepository({
    storage,
    root,
    sourceRecords: (keys) => sources.sourceRecords(keys),
    lookupImpl: async () => [{ address: "203.0.113.7" }],
    logger,
    ...(now ? { now } : {}),
  });
  await resources.init();
  const generationStore = new MediaGenerationStore(storage);
  t.after(() => storage.close().catch(() => {}));
  return { root, storage, sources, resources, generationStore };
}

async function observeSource(sources, platformMessageId = "m1") {
  const key = sourceKey({ routeId: ROUTE_ID, platformMessageId });
  const result = await sources.observe({
    key,
    routeId: ROUTE_ID,
    audience: { kind: "private", routeIds: [ROUTE_ID] },
  });
  assert.equal(result.ok, true, result.message);
  return key;
}

function event(overrides = {}) {
  return {
    id: "evt-clotho11",
    channel: "onebot",
    userId: "10001",
    scope: "private",
    conversationId: ROUTE.conversationId,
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
    purpose: "chat",
    route: ROUTE,
    versions: { input: 2, access: 3 },
    ...overrides,
  };
}

test("media capabilities default off; optional decoders require trusted detected MIME", () => {
  const defaultRegistry = createMediaCapabilityRegistry();
  const described = defaultRegistry.describe({
    config: defaultConfig,
    channel: "onebot",
    edge: fakeEdge(),
  });
  assert.equal(described.inputs.typed.available, true);
  assert.equal(described.inputs.vision.available, false);
  assert.equal(described.inputs.asr.available, false);
  assert.equal(described.inputs.ocr.available, false);
  assert.equal(described.inputs.videoUnderstanding.available, false);
  assert.equal(described.generations.image.available, false);
  assert.equal(described.generations.audio.available, false);
  assert.equal(described.generations.video.available, false);
  assert.equal(described.generations.image.reason, "disabled");
  // 聊天默认支持图片/语音投递，但不支持视频（未经验证）。
  assert.equal(described.deliveries.chat.image.available, true);
  assert.equal(described.deliveries.chat.audio.available, true);
  assert.equal(described.deliveries.chat.video.available, false);
  assert.equal(described.deliveries.chat.video.reason, "platform_unsupported");
  // 空间只有 Edge 明确声明 imagePublish 才可投递；视频默认不可用。
  assert.equal(described.deliveries.space.image.available, true);
  assert.equal(described.deliveries.space.video.available, false);
  assert.equal(described.deliveries.space.audio.available, false);

  // 聊天 key 存在也不代表视频生成开启。
  const withChatKey = structuredClone(defaultConfig);
  withChatKey.ai = { ...(withChatKey.ai ?? {}), apiKey: "chat-secret" };
  const videoDisabled = generationCapability({
    kind: "video",
    config: withChatKey,
    channel: "onebot",
    budgetAvailable: true,
  });
  assert.equal(videoDisabled.available, false);

  const config = enabledVideoConfig();
  const videoChat = generationCapability({
    kind: "video",
    config,
    channel: "onebot",
    budgetAvailable: true,
  });
  assert.equal(videoChat.available, true);
  // 生成开启但聊天视频仍不可投递：生成前预检必须失败。
  const chatPreflight = generationForDelivery({
    kind: "video",
    target: "chat",
    config,
    channel: "onebot",
    budgetAvailable: true,
  });
  assert.equal(chatPreflight.available, false);
  assert.equal(chatPreflight.reason, "platform_unsupported");
  const spaceDenied = generationForDelivery({
    kind: "video",
    target: "space",
    config,
    channel: "onebot",
    edge: fakeEdge({ video: false }),
    budgetAvailable: true,
  });
  assert.equal(spaceDenied.available, false);
  const spaceOk = generationForDelivery({
    kind: "video",
    target: "space",
    config,
    channel: "onebot",
    edge: fakeEdge({ video: true }),
    budgetAvailable: true,
  });
  assert.equal(spaceOk.available, true);

  const registry = createMediaCapabilityRegistry({
    decoders: [
      {
        id: "fake-ocr",
        capability: "ocr",
        mediaKind: "image",
        supports: ["image/jpeg"],
        enabled: true,
        paid: true,
      },
    ],
  });
  assert.throws(
    () =>
      registry.registerDecoder({
        id: "bad",
        capability: "vision",
        mediaKind: "image",
        supports: [""],
      }),
    /MIME/u,
  );
  assert.throws(
    () =>
      registry.registerDecoder({
        id: "bad-kind",
        capability: "vision",
        mediaKind: "text",
        supports: ["image/jpeg"],
      }),
    /mediaKind/u,
  );
  const ocrWithPng = registry.input({
    capability: "ocr",
    mediaKind: "image",
    mime: "image/png",
    declaredExtension: "jpg",
    config: defaultConfig,
  });
  assert.equal(ocrWithPng.available, false);
  assert.equal(ocrWithPng.reason, "unsupported_format");
  const ocrWithDeclaredOnly = inputCapability({
    capability: "ocr",
    mediaKind: "image",
    mime: null,
    declaredExtension: "jpg",
    config: defaultConfig,
    decoders: registry.listDecoders(),
  });
  assert.equal(ocrWithDeclaredOnly.available, false);
  assert.equal(ocrWithDeclaredOnly.declaredExtensionIgnored, true);
  const ocrWithJpeg = registry.input({
    capability: "ocr",
    mediaKind: "image",
    mime: "image/jpeg",
    declaredExtension: "png",
    config: defaultConfig,
  });
  assert.equal(ocrWithJpeg.available, true);
  assert.equal(ocrWithJpeg.providerId, "fake-ocr");
  // 可选解析器默认关闭：未显式 enabled 时不可用。
  const disabledDecoder = inputCapability({
    capability: "ocr",
    mediaKind: "image",
    mime: "image/jpeg",
    config: defaultConfig,
    decoders: [{ id: "off-ocr", capability: "ocr", mediaKind: "image", supports: ["image/jpeg"] }],
  });
  assert.equal(disabledDecoder.available, false);
  assert.equal(disabledDecoder.reason, "decoder_disabled");
});

test("typed correction revises derivation, keeps originals, stale late ASR and reuse exact version", async (t) => {
  const setup = await createCase(t);
  const ledger = new MediaDerivationLedger({ storage: setup.storage });
  const key = await observeSource(setup.sources, "m-derive");

  const initial = ledger.registerDerived({
    mediaKind: "audio",
    derivativeKind: "asr",
    provenance: "asr",
    sourceKey: key,
    sourceVersion: 1,
    segmentId: "seg-1",
    purpose: "input",
    provider: "input-media-asr",
    providerRevision: "whisper-1",
    status: "unconfirmed",
    text: "模糊的转写文本",
    confidence: 0.4,
  });
  assert.equal(initial.ok, true);
  assert.equal(initial.reused, false);
  assert.equal(initial.derivation.revision, 1);
  const baseId = initial.derivation.baseId;
  const weak = ledger.resolve({ baseId });
  assert.equal(weak.weak, true);
  assert.equal(weak.confirmed, false);

  const reusable = ledger.findReusable({
    sourceKey: key,
    sourceVersion: 1,
    segmentId: "seg-1",
    purpose: "input",
    derivativeKind: "asr",
    provider: "input-media-asr",
    providerRevision: "whisper-1",
  });
  assert.equal(reusable.reuse, true);
  assert.equal(reusable.derivation.id, initial.derivation.id);
  const differentProvider = ledger.findReusable({
    sourceKey: key,
    sourceVersion: 1,
    segmentId: "seg-1",
    purpose: "input",
    derivativeKind: "asr",
    provider: "input-media-asr",
    providerRevision: "other-model",
  });
  assert.equal(differentProvider.reuse, false);

  const corrected = ledger.registerCorrection({ baseId, text: "用户明确输入的新文本" });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.invalidated, 1);
  assert.equal(corrected.derivation.revision, 2);
  assert.equal(corrected.derivation.derivativeKind, "typed_correction");
  assert.equal(corrected.derivation.status, "confirmed");
  const strong = ledger.resolve({ baseId });
  assert.equal(strong.confirmed, true);
  assert.equal(strong.weak, false);
  assert.equal(strong.derivation.text, "用户明确输入的新文本");
  const all = ledger.listBase(baseId);
  assert.equal(all.length, 2);
  assert.equal(all[0].text, "模糊的转写文本");
  assert.equal(all[0].status, "invalidated");

  // 来源前进：旧版本派生转 stale；迟到的旧版本解析只作为 stale 证据。
  const advanced = ledger.observeSourceVersion({ sourceKey: key, version: 2 });
  assert.equal(advanced.stale, 1);
  const staleResolve = ledger.resolve({ baseId });
  assert.equal(staleResolve.ok, false);
  const late = ledger.registerDerived({
    mediaKind: "audio",
    derivativeKind: "asr",
    provenance: "asr",
    sourceKey: key,
    sourceVersion: 1,
    segmentId: "seg-2",
    purpose: "input",
    provider: "input-media-asr",
    providerRevision: "whisper-1",
    status: "confirmed",
    text: "迟到转写",
  });
  assert.equal(late.ok, true);
  assert.equal(late.stale, true);
  assert.equal(late.derivation.status, "stale");
  assert.equal(late.derivation.staleReason, "late_after_source_change");
  const lateCorrection = ledger.registerCorrection({ baseId, text: "迟到修订" });
  assert.equal(lateCorrection.ok, false);
  assert.equal(lateCorrection.reason, "late_correction");

  const fresh = ledger.registerDerived({
    mediaKind: "audio",
    derivativeKind: "asr",
    provenance: "asr",
    sourceKey: key,
    sourceVersion: 2,
    segmentId: "seg-1",
    purpose: "input",
    provider: "input-media-asr",
    providerRevision: "whisper-1",
    status: "confirmed",
    text: "新版本确认文本",
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.stale, false);
  const freshReuse = ledger.findReusable({
    sourceKey: key,
    sourceVersion: 2,
    segmentId: "seg-1",
    purpose: "input",
    derivativeKind: "asr",
    provider: "input-media-asr",
    providerRevision: "whisper-1",
  });
  assert.equal(freshReuse.reuse, true);
  assert.equal(freshReuse.derivation.text, "新版本确认文本");

  // 无关联 base 不被修订污染。
  const other = ledger.registerDerived({
    mediaKind: "audio",
    derivativeKind: "asr",
    sourceKey: key,
    sourceVersion: 2,
    purpose: "input",
    provider: "input-media-asr",
    providerRevision: "whisper-1",
    status: "unconfirmed",
    text: "其他记录",
  });
  assert.equal(other.derivation.baseId === baseId, false);
  assert.equal(ledger.resolve({ baseId: other.derivation.baseId }).derivation.text, "其他记录");
});

test("artifact store keeps origin/TTL and separates video bytes from public resources", async (t) => {
  const clock = { now: Date.parse("2026-12-14T00:00:00Z") };
  const setup = await createCase(t, { now: () => clock.now });
  const artifacts = new MediaArtifactStore({
    storage: setup.storage,
    resources: setup.resources,
    now: () => clock.now,
  });
  const key = await observeSource(setup.sources, "m-artifact");

  const image = await artifacts.saveGenerated({
    kind: "image",
    mime: "image/png",
    bytes: PNG,
    routeId: ROUTE_ID,
    sourceKeys: [key],
    origin: { type: "generation", jobId: "job-img", provider: "fake", model: "fake-image" },
    expiresAt: clock.now + 1000,
  });
  assert.equal(image.ok, true, JSON.stringify(image));
  assert.ok(image.resourceId);
  const imageArtifact = await artifacts.getArtifact(image.artifactId);
  assert.equal(imageArtifact.kind, "image");
  assert.equal(imageArtifact.origin.jobId, "job-img");
  assert.equal(imageArtifact.originType, "generation");
  const wrongRoute = await artifacts.verifyArtifact({
    id: image.artifactId,
    access: { routeId: "route:other", purpose: "chat" },
  });
  assert.equal(wrongRoute.ok, false);
  assert.equal(wrongRoute.reason, "route_mismatch");
  const imageVerified = await artifacts.verifyArtifact({
    id: image.artifactId,
    access: { routeId: ROUTE_ID, purpose: "chat" },
  });
  assert.equal(imageVerified.ok, true);

  const audio = await artifacts.saveGenerated({
    kind: "audio",
    mime: "audio/wav",
    bytes: wav(0.2),
    routeId: ROUTE_ID,
    sourceKeys: [key],
    origin: { type: "generation", jobId: "job-audio" },
    expiresAt: clock.now + 1000,
  });
  assert.equal(audio.ok, true, JSON.stringify(audio));
  assert.equal(audio.kind, "audio");

  assert.equal(sniffVideoMime(mp4Bytes()), "video/mp4");
  const video = await artifacts.saveGenerated({
    kind: "video",
    mime: "video/mp4",
    bytes: mp4Bytes(),
    routeId: ROUTE_ID,
    sourceKeys: [key],
    origin: { type: "generation", jobId: "job-video", provider: "fake-video", model: "fake-video" },
    ttlMs: 500,
  });
  assert.equal(video.ok, true, JSON.stringify(video));
  assert.equal(video.resourceId, null);
  assert.equal(video.kind, "video");
  const videoVerified = await artifacts.verifyArtifact({
    id: video.artifactId,
    access: { routeId: ROUTE_ID, purpose: "chat" },
  });
  assert.equal(videoVerified.ok, true);
  const bytesRead = await artifacts.readVideoBytes(video.artifactId);
  assert.equal(bytesRead.ok, true);
  assert.deepEqual(bytesRead.bytes, mp4Bytes());

  const badMime = await artifacts.saveGenerated({
    kind: "video",
    mime: "video/webm",
    bytes: mp4Bytes(),
    routeId: ROUTE_ID,
    sourceKeys: [key],
  });
  assert.equal(badMime.ok, false);
  assert.equal(badMime.reason, "mime_mismatch");
  const missingSource = await artifacts.saveGenerated({
    kind: "video",
    mime: "video/mp4",
    bytes: mp4Bytes(),
    routeId: ROUTE_ID,
    sourceKeys: [],
  });
  assert.equal(missingSource.ok, false);
  assert.equal(missingSource.reason, "route_requires_source");

  // 到期后不可再用；过期清理删除受控视频文件。
  clock.now += 600;
  const expiredCheck = await artifacts.verifyArtifact({
    id: video.artifactId,
    access: { routeId: ROUTE_ID, purpose: "chat" },
  });
  assert.equal(expiredCheck.ok, false);
  assert.equal(expiredCheck.reason, "expired");
  const cleaned = await artifacts.expireDue({ now: clock.now });
  assert.ok(cleaned.expired >= 1);
  const afterClean = await artifacts.readVideoBytes(video.artifactId);
  assert.equal(afterClean.ok, false);
  const imageStillValid = await artifacts.verifyArtifact({
    id: image.artifactId,
    access: { routeId: ROUTE_ID, purpose: "chat" },
  });
  assert.equal(imageStillValid.ok, true);
});

test("chat sent and space published are distinct receipts; unknown never retried; unsupported zero calls", async (t) => {
  const setup = await createCase(t);
  const artifacts = new MediaArtifactStore({ storage: setup.storage, resources: setup.resources });
  const jobsStore = new MediaJobStore({ storage: setup.storage });
  const jobs = new MediaJobService({
    store: jobsStore,
    provider: fakeJobProvider(),
    artifacts,
    budget: fakeBudget(),
  });
  const delivery = new MediaDeliveryService({
    storage: setup.storage,
    artifacts,
    jobs,
  });
  const key = await observeSource(setup.sources, "m-delivery");
  const image = await artifacts.saveGenerated({
    kind: "image",
    mime: "image/png",
    bytes: PNG,
    routeId: ROUTE_ID,
    sourceKeys: [key],
  });
  assert.equal(image.ok, true);
  const video = await artifacts.saveGenerated({
    kind: "video",
    mime: "video/mp4",
    bytes: mp4Bytes(),
    routeId: ROUTE_ID,
    sourceKeys: [key],
  });
  assert.equal(video.ok, true);

  const transportCalls = [];
  const transport = {
    async sendMedia(message) {
      transportCalls.push(message);
      return { status: "sent", receiptId: "msg-1" };
    },
  };
  const sent = await delivery.deliverChat({
    requestId: "deliver-chat-1",
    artifactId: image.artifactId,
    access: access(),
    transport,
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(sent.ok, true);
  assert.equal(sent.code, "sent");
  assert.equal(sent.sent, true);
  assert.equal(sent.published, false);
  assert.equal(sent.platformCalls, 1);
  assert.equal(transportCalls.length, 1);
  assert.equal(delivery.getReceipt({ requestId: "deliver-chat-1", target: "space" }), null);
  const chatReceipt = delivery.getReceipt({ requestId: "deliver-chat-1", target: "chat" });
  assert.equal(chatReceipt.status, "sent");

  const duplicateSent = await delivery.deliverChat({
    requestId: "deliver-chat-1",
    artifactId: image.artifactId,
    access: access(),
    transport,
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(duplicateSent.duplicate, true);
  assert.equal(duplicateSent.sent, true);
  assert.equal(duplicateSent.platformCalls, 0);
  assert.equal(transportCalls.length, 1);
  // 没有 published 回执，不能因为聊天已发送就当空间已发布。
  assert.equal(delivery.getReceipt({ requestId: "deliver-chat-1", target: "space" }), null);

  const unknownTransportCalls = [];
  const unknownTransport = {
    async sendMedia() {
      unknownTransportCalls.push(1);
      return { status: "unknown", code: "network_error" };
    },
  };
  const unknown = await delivery.deliverChat({
    requestId: "deliver-chat-unknown",
    artifactId: image.artifactId,
    access: access(),
    transport: unknownTransport,
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "unknown");
  assert.equal(unknown.platformCalls, 1);
  const unknownAgain = await delivery.deliverChat({
    requestId: "deliver-chat-unknown",
    artifactId: image.artifactId,
    access: access(),
    transport: unknownTransport,
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(unknownAgain.code, "unknown");
  assert.equal(unknownAgain.platformCalls, 0);
  assert.equal(unknownTransportCalls.length, 1);

  const wrongRoute = await delivery.deliverChat({
    requestId: "deliver-chat-wrong-route",
    artifactId: image.artifactId,
    access: access({ routeId: "route:other" }),
    transport,
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(wrongRoute.ok, false);
  assert.equal(wrongRoute.code, "route_mismatch");
  assert.equal(wrongRoute.platformCalls, 0);
  assert.equal(transportCalls.length, 1);

  const publisherCalls = [];
  const publisher = {
    async publishMedia(message) {
      publisherCalls.push(message);
      return { status: "published", tid: "tid-1" };
    },
  };
  const spaceImage = await delivery.deliverSpace({
    requestId: "deliver-space-image",
    artifactId: image.artifactId,
    access: access(),
    publisher,
    edge: fakeEdge({ video: false }),
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(spaceImage.ok, true);
  assert.equal(spaceImage.code, "published");
  assert.equal(spaceImage.published, true);
  assert.equal(spaceImage.sent, false);
  assert.equal(spaceImage.platformCalls, 1);
  assert.equal(publisherCalls.length, 1);
  const spaceReceipt = delivery.getReceipt({ requestId: "deliver-space-image", target: "space" });
  assert.equal(spaceReceipt.status, "published");
  assert.equal(delivery.getReceipt({ requestId: "deliver-space-image", target: "chat" }), null);
  const duplicateSpace = await delivery.deliverSpace({
    requestId: "deliver-space-image",
    artifactId: image.artifactId,
    access: access(),
    publisher,
    edge: fakeEdge({ video: false }),
    config: defaultConfig,
    channel: "onebot",
  });
  assert.equal(duplicateSpace.published, true);
  assert.equal(duplicateSpace.platformCalls, 0);
  assert.equal(publisherCalls.length, 1);

  const spaceVideo = await delivery.deliverSpace({
    requestId: "deliver-space-video",
    artifactId: video.artifactId,
    access: access(),
    publisher,
    edge: fakeEdge({ video: false }),
    config: enabledVideoConfig(),
    channel: "onebot",
  });
  assert.equal(spaceVideo.ok, false);
  assert.equal(spaceVideo.code, "platform_unsupported");
  assert.equal(spaceVideo.platformCalls, 0);
  assert.equal(publisherCalls.length, 1);
  const artifactAfter = await artifacts.getArtifact(image.artifactId);
  assert.equal(artifactAfter.status, "active");
  assert.equal("sent" in artifactAfter, false);
  assert.equal("published" in artifactAfter, false);
});

test("video job default off, platform unsupported rejected before provider/budget calls", async (t) => {
  const setup = await createCase(t);
  const artifacts = new MediaArtifactStore({ storage: setup.storage, resources: setup.resources });
  const store = new MediaJobStore({ storage: setup.storage });
  const budget = fakeBudget();
  const provider = fakeJobProvider();
  const jobs = new MediaJobService({
    store,
    provider,
    artifacts,
    budget,
    capabilities: createMediaCapabilityRegistry({ chatCapabilities: { video: false } }),
  });

  const defaultStart = await jobs.start({
    requestId: "job-default-off",
    kind: "video",
    prompt: "一只猫",
    config: defaultConfig,
    access: access(),
    target: "space",
    edge: fakeEdge({ video: true }),
  });
  assert.equal(defaultStart.ok, false);
  assert.equal(defaultStart.accepted, false);
  assert.equal(defaultStart.code, "disabled");
  assert.equal(defaultStart.providerCalls, 0);
  assert.equal(defaultStart.platformCalls, 0);
  assert.equal(provider.calls.start, 0);
  assert.equal(budget.calls.reserve.length, 0);
  assert.equal(store.findByRequest("job-default-off"), null);

  const config = enabledVideoConfig();
  const unsupportedSpace = await jobs.start({
    requestId: "job-space-unsupported",
    kind: "video",
    prompt: "一只猫",
    config,
    access: access(),
    target: "space",
    edge: fakeEdge({ video: false }),
  });
  assert.equal(unsupportedSpace.ok, false);
  assert.equal(unsupportedSpace.code, "platform_unsupported");
  assert.equal(unsupportedSpace.providerCalls, 0);
  assert.equal(unsupportedSpace.platformCalls, 0);
  assert.equal(provider.calls.start, 0);
  assert.equal(budget.calls.reserve.length, 0);
  assert.equal(store.findByRequest("job-space-unsupported"), null);

  const unsupportedChat = await jobs.start({
    requestId: "job-chat-unsupported",
    kind: "video",
    prompt: "一只猫",
    config,
    access: access(),
    target: "chat",
  });
  assert.equal(unsupportedChat.ok, false);
  assert.equal(unsupportedChat.code, "platform_unsupported");
  assert.equal(provider.calls.start, 0);
  assert.equal(budget.calls.reserve.length, 0);

  // 宿主生成服务同样在生成前拒绝不支持的平台。
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.generationStore,
    provider: { generateImage: async () => ({ bytes: PNG, mime: "image/png" }) },
    budget,
    now: Date.now,
  });
  const preflight = await service.generateVideo({
    event: event(),
    access: access(),
    prompt: "一只猫",
    config,
    target: "space",
    edge: fakeEdge({ video: false }),
  });
  assert.equal(preflight.ok, false);
  assert.equal(preflight.code, "platform_unsupported");
  assert.equal(preflight.accepted, false);
  const serviceDisabled = await service.generateVideo({
    event: event(),
    access: access(),
    prompt: "一只猫",
    config: defaultConfig,
  });
  assert.equal(serviceDisabled.ok, false);
  assert.equal(serviceDisabled.code, "disabled");
  const serviceCaps = service.capabilities({ config, channel: "onebot" });
  assert.equal(serviceCaps.video.available, true);
  assert.equal(
    service.capabilities({ config: defaultConfig, channel: "onebot" }).video.available,
    false,
  );
});

test("job lifecycle: accepted -> poll ready -> resourceReady only; duplicate/unknown/gating semantics", async (t) => {
  const setup = await createCase(t);
  const clock = { now: Date.parse("2026-12-14T00:00:00Z") };
  const artifacts = new MediaArtifactStore({
    storage: setup.storage,
    resources: setup.resources,
    now: () => clock.now,
  });
  const store = new MediaJobStore({ storage: setup.storage, now: () => clock.now });
  const budget = fakeBudget();
  let pollStatus = { status: "pending" };
  const provider = fakeJobProvider({
    start: () => ({ status: "accepted", providerJobId: "pj-1" }),
    poll: () => pollStatus,
  });
  const jobs = new MediaJobService({
    store,
    provider,
    artifacts,
    budget,
    capabilities: createMediaCapabilityRegistry({ chatCapabilities: { video: false } }),
    now: () => clock.now,
  });
  const key = await observeSource(setup.sources, "m-job");
  const config = enabledVideoConfig();

  const started = await jobs.start({
    requestId: "job-ready-1",
    jobId: "mgj_ready_1",
    kind: "video",
    prompt: "海边日落",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
    ttlMs: 1000,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.code, "accepted");
  assert.equal(started.status, "accepted");
  assert.equal(started.sent, false);
  assert.equal(started.published, false);
  assert.equal(started.resourceReady, false);
  assert.equal(started.providerJobId, "pj-1");
  assert.equal(started.providerCalls, 1);
  assert.equal(started.platformCalls, 0);
  assert.equal(started.budgetState, "submitted");
  assert.equal(provider.calls.start, 1);
  assert.equal(budget.calls.reserve.length, 1);
  assert.equal(budget.calls.markSubmitted.length, 1);

  const duplicate = await jobs.start({
    requestId: "job-ready-1",
    jobId: "mgj_ready_1",
    kind: "video",
    prompt: "海边日落",
    config,
    access: access(),
    target: "space",
    edge: fakeEdge({ video: true }),
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.providerCalls, 0);
  assert.equal(provider.calls.start, 1);
  assert.equal(store.getJob("mgj_ready_1").status, "accepted");

  const pending = await jobs.poll({ jobId: "mgj_ready_1" });
  assert.equal(pending.code, "pending");
  assert.equal(pending.pending, true);
  assert.equal(pending.providerCalls, 1);
  assert.equal(pending.sent, false);
  assert.equal(pending.published, false);

  pollStatus = {
    status: "ready",
    result: {
      bytes: mp4Bytes(),
      mime: "video/mp4",
      usage: { seconds: 2 },
      actualMicros: 5,
      providerRequestId: "req-video-1",
    },
  };
  const ready = await jobs.poll({ jobId: "mgj_ready_1" });
  assert.equal(ready.ok, true, JSON.stringify(ready));
  assert.equal(ready.code, "generated");
  assert.equal(ready.resourceReady, true);
  assert.equal(ready.sent, false);
  assert.equal(ready.published, false);
  assert.ok(ready.artifactId);
  assert.equal(ready.actualMicros, 5);
  assert.equal(ready.estimated, false);
  assert.equal(ready.providerCalls, 1);
  assert.equal(ready.platformCalls, 0);
  assert.equal(store.getJob("mgj_ready_1").status, "succeeded");
  assert.equal(store.getJob("mgj_ready_1").budgetState, "settled");
  const settleCancelled = budget.calls.settle.filter(
    (call) => call.requestId === "media-job:mgj_ready_1:1",
  );
  assert.equal(settleCancelled.length, 1);
  assert.equal(settleCancelled[0].options.actualMicros, 5);

  const artifact = await artifacts.getArtifact(ready.artifactId);
  assert.equal(artifact.kind, "video");
  assert.equal(artifact.origin.jobId, "mgj_ready_1");
  assert.equal(artifact.origin.providerJobId, "pj-1");

  const terminal = await jobs.poll({ jobId: "mgj_ready_1" });
  assert.equal(terminal.code, "generated");
  assert.equal(terminal.providerCalls, 0);
  assert.equal(provider.calls.poll, 2);
  assert.equal(
    budget.calls.settle.filter((call) => call.requestId === "media-job:mgj_ready_1:1").length,
    1,
  );
  const usage = jobs.usage({ requestId: "job-ready-1" });
  assert.equal(usage.ok, true);
  assert.equal(usage.status, "succeeded");
  assert.equal(usage.cost.micros, 5);
  assert.equal(usage.cost.estimated, false);
  assert.equal(usage.cost.settled, true);
  assert.equal(usage.sent, false);
  assert.equal(usage.published, false);
  assert.equal(usage.resourceReady, true);
  assert.equal(usage.units.outputBytes, mp4Bytes().length);
});

test("job budget denial, ambiguous start, cancel cost retention, expiry and restart recovery", async (t) => {
  const setup = await createCase(t);
  const clock = { now: Date.parse("2026-12-14T00:00:00Z") };
  const artifacts = new MediaArtifactStore({
    storage: setup.storage,
    resources: setup.resources,
    now: () => clock.now,
  });
  const store = new MediaJobStore({ storage: setup.storage, now: () => clock.now });
  const key = await observeSource(setup.sources, "m-job2");
  const config = enabledVideoConfig();
  const capabilities = createMediaCapabilityRegistry({ chatCapabilities: { video: false } });

  const deniedBudget = fakeBudget({ deny: true });
  const deniedProvider = fakeJobProvider();
  const deniedJobs = new MediaJobService({
    store,
    provider: deniedProvider,
    artifacts,
    budget: deniedBudget,
    capabilities,
    now: () => clock.now,
  });
  const denied = await deniedJobs.start({
    requestId: "job-budget-denied",
    kind: "video",
    prompt: "预算不足",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, "budget_denied");
  assert.equal(denied.accepted, false);
  assert.equal(denied.providerCalls, 0);
  assert.equal(deniedProvider.calls.start, 0);
  assert.equal(store.findByRequest("job-budget-denied").errorCode, "budget_denied");

  const ambiguousBudget = fakeBudget();
  const ambiguousProvider = fakeJobProvider({
    start: () => ({ status: "unknown", code: "timeout" }),
  });
  const ambiguousJobs = new MediaJobService({
    store,
    provider: ambiguousProvider,
    artifacts,
    budget: ambiguousBudget,
    capabilities,
    now: () => clock.now,
  });
  const unknown = await ambiguousJobs.start({
    requestId: "job-unknown-start",
    kind: "video",
    prompt: "结果未知",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, "unknown");
  assert.equal(unknown.providerCalls, 1);
  assert.equal(ambiguousProvider.calls.start, 1);
  const unknownAgain = await ambiguousJobs.start({
    requestId: "job-unknown-start",
    kind: "video",
    prompt: "结果未知",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
  });
  assert.equal(unknownAgain.duplicate, true);
  assert.equal(unknownAgain.code, "unknown");
  assert.equal(unknownAgain.providerCalls, 0);
  assert.equal(ambiguousProvider.calls.start, 1);
  const unknownPoll = await ambiguousJobs.poll({ jobId: unknown.jobId });
  assert.equal(unknownPoll.code, "unknown");
  assert.equal(unknownPoll.providerCalls, 0);
  assert.equal(ambiguousProvider.calls.poll, 0);
  assert.equal(store.getJob(unknown.jobId).budgetState, "uncertain");

  const cancelBudget = fakeBudget();
  let cancelAttempts = 0;
  const cancelProvider = fakeJobProvider({
    start: () => ({ status: "accepted", providerJobId: "pj-cancel" }),
    cancel: () => {
      cancelAttempts += 1;
      return cancelAttempts === 1 ? { status: "too_late" } : { status: "cancelled" };
    },
    poll: () => ({ status: "pending" }),
  });
  const cancelJobs = new MediaJobService({
    store,
    provider: cancelProvider,
    artifacts,
    budget: cancelBudget,
    capabilities,
    now: () => clock.now,
  });
  const started = await cancelJobs.start({
    requestId: "job-cancel-1",
    jobId: "mgj_cancel_1",
    kind: "video",
    prompt: "取消任务",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
    ttlMs: 500,
  });
  assert.equal(started.ok, true);
  const tooLate = await cancelJobs.cancel({ jobId: "mgj_cancel_1" });
  assert.equal(tooLate.code, "too_late");
  assert.equal(store.getJob("mgj_cancel_1").status, "accepted");
  const cancelled = await cancelJobs.cancel({ jobId: "mgj_cancel_1" });
  assert.equal(cancelled.code, "cancelled");
  assert.equal(cancelled.cancelled, true);
  assert.equal(store.getJob("mgj_cancel_1").status, "cancelled");
  assert.equal(store.getJob("mgj_cancel_1").budgetState, "settled");
  assert.equal(store.getJob("mgj_cancel_1").actualMicros, 9);
  assert.equal(store.getJob("mgj_cancel_1").estimated, true);
  const cancelSettled = cancelBudget.calls.settle.filter(
    (call) => call.requestId === "media-job:mgj_cancel_1:1",
  );
  assert.equal(cancelSettled.length, 1);
  const cancelAgain = await cancelJobs.cancel({ jobId: "mgj_cancel_1" });
  assert.equal(cancelAgain.providerCalls, 0);

  const expireProvider = fakeJobProvider({
    start: () => ({ status: "accepted", providerJobId: "pj-expire" }),
    poll: () => ({ status: "ready", result: { bytes: mp4Bytes(), mime: "video/mp4" } }),
  });
  const expireBudget = fakeBudget();
  const expireJobs = new MediaJobService({
    store,
    provider: expireProvider,
    artifacts,
    budget: expireBudget,
    capabilities,
    now: () => clock.now,
  });
  const expirable = await expireJobs.start({
    requestId: "job-expire-1",
    jobId: "mgj_expire_1",
    kind: "video",
    prompt: "到期任务",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
    ttlMs: 100,
  });
  assert.equal(expirable.ok, true);
  clock.now += 200;
  const expiredPoll = await expireJobs.poll({ jobId: "mgj_expire_1" });
  assert.equal(expiredPoll.code, "expired");
  assert.equal(expiredPoll.providerCalls, 0);
  assert.equal(expireProvider.calls.poll, 0);
  assert.equal(store.getJob("mgj_expire_1").status, "expired");
  assert.equal(store.getJob("mgj_expire_1").budgetState, "settled");
  assert.equal(store.getJob("mgj_expire_1").actualMicros, 9);
  assert.equal(
    expireBudget.calls.settle.filter(
      (call) => call.requestId === "media-job:mgj_expire_1:1",
    ).length,
    1,
  );
  // 过期任务不产生可用产物。
  assert.equal(store.getJob("mgj_expire_1").artifactId, null);
  const expireAgain = await expireJobs.expireIfDue("mgj_expire_1");
  assert.equal(expireAgain.expired, false);
  assert.equal(
    expireBudget.calls.settle.filter(
      (call) => call.requestId === "media-job:mgj_expire_1:1",
    ).length,
    1,
  );

  const recoverProvider = fakeJobProvider({
    start: () => ({ status: "accepted", providerJobId: "pj-recover" }),
    poll: () => ({ status: "pending" }),
  });
  const recoverBudget = fakeBudget();
  const recoverJobs = new MediaJobService({
    store,
    provider: recoverProvider,
    artifacts,
    budget: recoverBudget,
    capabilities,
    now: () => clock.now,
  });
  const acceptedJob = await recoverJobs.start({
    requestId: "job-recover-accepted",
    jobId: "mgj_recover_accepted",
    kind: "video",
    prompt: "重启恢复",
    config,
    access: access(),
    sourceKeys: [key],
    target: "space",
    edge: fakeEdge({ video: true }),
  });
  assert.equal(acceptedJob.ok, true);
  const pendingCreated = store.createJob({
    requestId: "job-recover-pending",
    routeId: ROUTE_ID,
    kind: "video",
    provider: "video",
    model: "fake-video",
    target: "space",
    priceMicros: 9,
    currency: "USD",
    expiresAt: clock.now + 1000,
    now: clock.now,
  });
  assert.equal(pendingCreated.ok, true);
  store.updateJob(pendingCreated.job.jobId, { budgetState: "submitted" });
  recoverBudget.states.set("media-job:" + pendingCreated.job.jobId + ":1", "submitted");
  const recovered = await recoverJobs.recover();
  assert.equal(recovered.ok, true);
  assert.equal(store.getJob("mgj_recover_accepted").status, "unknown");
  assert.equal(store.getJob("mgj_recover_accepted").errorCode, "restart_unknown");
  assert.equal(store.getJob("mgj_recover_accepted").budgetState, "uncertain");
  assert.equal(store.getJob(pendingCreated.job.jobId).status, "cancelled");
  assert.equal(store.getJob(pendingCreated.job.jobId).errorCode, "cancelled_on_restart");
  assert.equal(store.getJob(pendingCreated.job.jobId).budgetState, "released");
});
