// S7C-GENERATION：默认关闭的 OpenAI 兼容图片/语音生成、显式单价、预算一次、
// 受控资源登记、4xx/网络未知/取消/重启的真实状态。provider fetch 全为假实现，
// 不访问网络、不调用真实付费 API。
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig, saveConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import {
  MediaGenerationService,
} from "../src/media-generation/service.js";
import {
  createMediaGenerationProvider,
} from "../src/media-generation/provider.js";
import { MediaGenerationStore } from "../src/media-generation/store.js";
import { ResourceRepository } from "../src/resources/repository.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "s7c-generation",
  botAccountId: "bot-generation",
  conversationType: "private",
  conversationId: "chat-generation",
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

function enabledConfig() {
  const config = structuredClone(defaultConfig);
  config.demo = false;
  config.budget.currency = "USD";
  config.mediaGeneration = {
    ...config.mediaGeneration,
    enabled: true,
    image: {
      ...config.mediaGeneration.image,
      enabled: true,
      baseUrl: "https://generation.example.test/v1",
      model: "fake-image",
      apiKey: "image-secret",
      size: "512x512",
      priceMicrosPerRequest: 7,
    },
    audio: {
      ...config.mediaGeneration.audio,
      enabled: true,
      baseUrl: "https://generation.example.test/v1",
      model: "fake-tts",
      apiKey: "audio-secret",
      voice: "alloy",
      format: "wav",
      maxChars: 50,
      priceMicrosPerRequest: 3,
    },
  };
  return config;
}

function event(overrides = {}) {
  return {
    id: "evt-generation",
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

function fakeBudget({ deny = false } = {}) {
  const requests = [];
  return {
    requests,
    async run(request, call, { settlement }) {
      requests.push({ request, settlement: null });
      if (deny) {
        const error = new Error("budget denied");
        error.code = "BUDGET_DENIED";
        throw error;
      }
      const value = await call();
      const record = requests[requests.length - 1];
      record.settlement = settlement(value);
      return value;
    },
  };
}

function imageResponse({ bytes = PNG } = {}) {
  return new Response(
    JSON.stringify({ data: [{ b64_json: bytes.toString("base64") }], usage: { images: 1 } }),
    { status: 200, headers: { "content-type": "application/json", "x-request-id": "img-1" } },
  );
}

async function createCase(t) {
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-media-generation-"));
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
  const resources = new ResourceRepository({
    storage,
    root,
    sourceRecords: (keys) => sources.sourceRecords(keys),
    lookupImpl: async () => [{ address: "203.0.113.7" }],
    logger,
  });
  await resources.init();
  const store = new MediaGenerationStore(storage);
  t.after(() => storage.close().catch(() => {}));
  return { root, storage, sources, resources, store };
}

async function sourceKeys(sources, platformMessageId = "m1") {
  const key = sourceKey({ routeId: ROUTE_ID, platformMessageId });
  const result = await sources.observe({
    key,
    routeId: ROUTE_ID,
    audience: { kind: "private", routeIds: [ROUTE_ID] },
  });
  assert.equal(result.ok, true, result.message);
  return key;
}

test("media generation defaults off and requires explicit key/price/currency", async (t) => {
  assert.equal(defaultConfig.mediaGeneration.enabled, false);
  assert.equal(defaultConfig.mediaGeneration.image.enabled, false);
  assert.equal(defaultConfig.mediaGeneration.audio.enabled, false);
  assert.equal(defaultConfig.mediaGeneration.image.priceMicrosPerRequest, null);
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-generation-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(
    saveConfig(root, {
      budget: { currency: "USD" },
      mediaGeneration: {
        enabled: true,
        image: {
          enabled: true,
          baseUrl: "https://generation.example.test/v1",
          model: "fake-image",
          apiKey: "",
          priceMicrosPerRequest: 7,
        },
      },
    }),
    /apiKey|密钥|价格|price/iu,
  );
  await assert.rejects(
    saveConfig(root, {
      mediaGeneration: {
        enabled: true,
        image: {
          enabled: true,
          baseUrl: "https://generation.example.test/v1",
          model: "fake-image",
          apiKey: "image-secret",
          priceMicrosPerRequest: 7,
        },
      },
    }),
    /currency|币种/iu,
  );
});

test("default-off service makes zero provider/budget calls", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources);
  const budget = fakeBudget();
  const calls = [];
  const provider = createMediaGenerationProvider({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return imageResponse();
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const capabilities = service.capabilities({ config: defaultConfig, channel: "onebot" });
  assert.equal(capabilities.image.available, false);
  assert.equal(capabilities.audio.available, false);
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "一只猫",
    config: defaultConfig,
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "disabled");
  assert.equal(calls.length, 0);
  assert.equal(budget.requests.length, 0);
});

test("image generation registers a route-scoped resource and records price once", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources);
  const budget = fakeBudget();
  const calls = [];
  const provider = createMediaGenerationProvider({
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return imageResponse();
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "一只戴帽子的猫",
    config: enabledConfig(),
    sourceKeys: [key],
    turnId: "turn-1",
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.code, "generated");
  assert.equal(result.resource.kind, "image");
  assert.equal(result.resource.visibility, "route");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://generation.example.test/v1/images/generations");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.authorization, "Bearer image-secret");
  assert.equal(calls[0].body.model, "fake-image");
  assert.equal(calls[0].body.prompt, "一只戴帽子的猫");
  assert.equal(calls[0].body.size, "512x512");
  assert.equal(calls[0].body.response_format, "b64_json");
  assert.equal(budget.requests.length, 1);
  assert.equal(budget.requests[0].request.bucket, "media");
  assert.equal(budget.requests[0].request.currency, "USD");
  assert.equal(budget.requests[0].request.reservedMicros, 7);
  assert.equal(budget.requests[0].settlement.actualMicros, 7);
  assert.equal(budget.requests[0].settlement.actualTokens, null);
  assert.equal(budget.requests[0].settlement.usage.estimated, true);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "succeeded");
  assert.equal(task.resourceId, result.resource.id);
  assert.equal(task.promptChars, Array.from("一只戴帽子的猫").length);
  assert.ok(!JSON.stringify(task).includes("image-secret"));
  const usage = setup.store.listUsage(result.taskId);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].actualMicros, 7);
  assert.equal(usage[0].estimated, true);
  const hydrated = await setup.resources.hydrate({
    id: result.resource.id,
    access: { routeId: ROUTE_ID, route: ROUTE },
  });
  assert.equal(hydrated.ok, true);
  assert.match(hydrated.dataUrl, /^data:image\/png;base64,/u);
});

test("speech generation posts wav wire and registers PCM audio metadata", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m2");
  const budget = fakeBudget();
  const calls = [];
  const provider = createMediaGenerationProvider({
    fetchImpl: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      return new Response(wav(1), {
        status: 200,
        headers: { "content-type": "audio/wav", "x-request-id": "tts-1" },
      });
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.synthesizeSpeech({
    event: event(),
    access: access(),
    text: "晚安，做个好梦。",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.resource.kind, "audio");
  assert.equal(calls[0].url, "https://generation.example.test/v1/audio/speech");
  assert.equal(calls[0].init.headers.authorization, "Bearer audio-secret");
  assert.equal(calls[0].body.model, "fake-tts");
  assert.equal(calls[0].body.input, "晚安，做个好梦。");
  assert.equal(calls[0].body.voice, "alloy");
  assert.equal(calls[0].body.response_format, "wav");
  assert.equal(budget.requests[0].request.reservedMicros, 3);
  assert.equal(budget.requests[0].settlement.actualMicros, 3);
  const resource = await setup.resources.getMetadata({
    id: result.resource.id,
    access: { routeId: ROUTE_ID, route: ROUTE },
  });
  assert.equal(resource.ok, true);
  assert.equal(resource.resource.kind, "audio");
  assert.equal(resource.resource.metadata.channels, 1);
  assert.equal(resource.resource.metadata.durationMs, 1000);
  const hydrated = await setup.resources.hydrate({
    id: result.resource.id,
    access: { routeId: ROUTE_ID, route: ROUTE },
  });
  assert.equal(hydrated.ok, true);
  assert.match(hydrated.dataUrl, /^data:audio\/wav;base64,/u);
});

test("explicit 4xx is not accepted, releases budget, and registers nothing", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m3");
  const budget = fakeBudget();
  const calls = [];
  const provider = createMediaGenerationProvider({
    fetchImpl: async (url) => {
      calls.push(url);
      return new Response('{"error":{"message":"bad"}}', { status: 400 });
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "坏请求",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, false);
  assert.equal(result.code, "http_error");
  assert.equal(calls.length, 1);
  assert.deepEqual(budget.requests[0].settlement, { confirmedNotAccepted: true });
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "failed");
  assert.equal(task.errorCode, "http_error");
  assert.equal(setup.store.listUsage(result.taskId).length, 0);
  const attempts = setup.storage.main
    .prepare("SELECT status, http_status FROM media_generation_attempts WHERE task_id = ?")
    .all(result.taskId);
  assert.deepEqual(
    attempts.map((attempt) => ({ status: attempt.status, http_status: attempt.http_status })),
    [{ status: "failed", http_status: 400 }],
  );
});

test("network failure stays unknown, keeps real fee semantics, and never auto-restarts", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m4");
  const budget = fakeBudget();
  let calls = 0;
  const provider = createMediaGenerationProvider({
    fetchImpl: async () => {
      calls += 1;
      throw new TypeError("socket reset");
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "网络未知",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, true);
  assert.equal(result.code, "unknown");
  assert.equal(calls, 1);
  assert.equal(budget.requests[0].settlement.usage.outcome, "unknown");
  assert.equal(budget.requests[0].settlement.actualMicros, null);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "unknown");
  assert.equal(setup.store.listUsage(result.taskId).length, 0);
  const recovered = service.recover();
  assert.deepEqual(recovered, { tasks: 0, attempts: 0 });
  assert.equal(calls, 1);
  assert.equal(budget.requests.length, 1);
});

test("cancel after provider success keeps the real fee and attaches no resource", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m5");
  const budget = fakeBudget();
  const controller = new AbortController();
  const provider = createMediaGenerationProvider({
    fetchImpl: async () => {
      controller.abort();
      return imageResponse();
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "取消后晚到",
    config: enabledConfig(),
    sourceKeys: [key],
    signal: controller.signal,
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, true);
  assert.equal(result.code, "late");
  assert.equal(budget.requests[0].settlement.actualMicros, 7);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "unknown");
  assert.equal(task.errorCode, "late_after_abort");
  const usage = setup.store.listUsage(result.taskId);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].actualMicros, 7);
  assert.equal(
    setup.storage.main.prepare("SELECT COUNT(*) AS total FROM resources").get().total,
    0,
  );
});

test("budget denial stops before any provider call", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m6");
  const budget = fakeBudget({ deny: true });
  let calls = 0;
  const provider = createMediaGenerationProvider({
    fetchImpl: async () => {
      calls += 1;
      return imageResponse();
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "预算拒绝",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "budget_denied");
  assert.equal(calls, 0);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "failed");
  assert.equal(task.errorCode, "budget_denied");
});

test("invalid generated bytes are rejected by resource validation but fee is kept", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m7");
  const budget = fakeBudget();
  const provider = createMediaGenerationProvider({
    fetchImpl: async () =>
      imageResponse({ bytes: Buffer.from("not a png") }),
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event(),
    access: access(),
    prompt: "坏字节",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, true);
  assert.equal(result.code, "resource_rejected");
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "failed");
  assert.match(task.errorCode, /^resource_/u);
  const usage = setup.store.listUsage(result.taskId);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].actualMicros, 7);
});

test("restart recovery turns accepted tasks into unknown without a new attempt", async (t) => {
  const setup = await createCase(t);
  const task = setup.store.createTask({
    taskId: "mgt_restart",
    routeId: ROUTE_ID,
    botAccountId: ROUTE.botAccountId,
    conversationKey: "onebot:private:chat-generation",
    turnId: "turn-r",
    kind: "image",
    provider: "openai-compatible",
    model: "fake-image",
    sourceKeys: ["source:m1"],
    expiresAt: Date.now() + 60_000,
  });
  setup.store.createAttempt({
    attemptId: "mga_restart",
    taskId: task.taskId,
    ordinal: 1,
    requestId: "media-generation:mgt_restart:1",
    provider: "openai-compatible",
    model: "fake-image",
  });
  setup.store.markAccepted(task.taskId, "mga_restart");
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider: createMediaGenerationProvider({ fetchImpl: async () => imageResponse() }),
    budget: null,
    logger,
  });
  const recovered = service.recover();
  assert.deepEqual(recovered, { tasks: 1, attempts: 1 });
  const after = setup.store.getTask(task.taskId);
  assert.equal(after.status, "unknown");
  assert.equal(after.errorCode, "restart_unknown");
  assert.equal(setup.store.getAttempt("mga_restart").status, "unknown");
});

test("HTTP 5xx is treated as accepted-unknown instead of released", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m7");
  const budget = fakeBudget();
  const provider = createMediaGenerationProvider({
    fetchImpl: async () =>
      new Response("upstream unavailable", {
        status: 500,
        headers: { "content-type": "text/plain" },
      }),
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event({ ledgerEventId: "turn-500" }),
    access: access(),
    prompt: "服务端故障",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, true);
  assert.equal(result.code, "unknown");
  assert.equal(budget.requests.length, 1);
  assert.equal(budget.requests[0].settlement.confirmedNotAccepted, undefined);
  assert.equal(budget.requests[0].settlement.usage.outcome, "unknown");
  assert.equal(budget.requests[0].settlement.actualMicros, null);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "unknown");
  assert.equal(task.errorCode, "http_error");
});

test("post-header cancellation aborts the body and keeps the late fee", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m8");
  const budget = fakeBudget();
  let canceled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('{"data":[{"b64_json":"'));
    },
    cancel() {
      canceled = true;
    },
  });
  const controller = new AbortController();
  const provider = createMediaGenerationProvider({
    fetchImpl: async () => {
      setTimeout(() => controller.abort(), 5);
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.generateImage({
    event: event({ ledgerEventId: "turn-delayed-body" }),
    access: access(),
    prompt: "响应头先到，正文取消",
    config: enabledConfig(),
    sourceKeys: [key],
    signal: controller.signal,
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, true);
  assert.equal(result.code, "late");
  assert.equal(canceled, true);
  assert.equal(budget.requests[0].settlement.actualMicros, 7);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "unknown");
  assert.equal(task.errorCode, "late_after_abort");
  const usage = setup.store.listUsage(result.taskId);
  assert.equal(usage.length, 1);
  assert.equal(usage[0].actualMicros, 7);
  assert.equal(
    setup.storage.main.prepare("SELECT COUNT(*) AS total FROM resources").get().total,
    0,
  );
});

test("oversized stream is bounded before resource registration", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m9");
  const budget = fakeBudget();
  const chunk = new Uint8Array(8192);
  let sent = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= 1025) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(chunk);
    },
  });
  const provider = createMediaGenerationProvider({
    fetchImpl: async () =>
      new Response(stream, { status: 200, headers: { "content-type": "audio/wav" } }),
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const result = await service.synthesizeSpeech({
    event: event({ ledgerEventId: "turn-oversize" }),
    access: access(),
    text: "超限语音",
    config: enabledConfig(),
    sourceKeys: [key],
  });
  assert.equal(result.ok, false);
  assert.equal(result.accepted, true);
  assert.equal(result.code, "unknown");
  assert.equal(budget.requests[0].settlement.actualMicros, null);
  const task = setup.store.getTask(result.taskId);
  assert.equal(task.status, "unknown");
  assert.equal(task.errorCode, "response_too_large");
  assert.equal(setup.store.listUsage(result.taskId).length, 0);
  assert.equal(
    setup.storage.main.prepare("SELECT COUNT(*) AS total FROM resources").get().total,
    0,
  );
});

test("same trusted turn cannot pay twice for an accepted-unknown generation", async (t) => {
  const setup = await createCase(t);
  const key = await sourceKeys(setup.sources, "m10");
  const budget = fakeBudget();
  let providerCalls = 0;
  const provider = createMediaGenerationProvider({
    fetchImpl: async () => {
      providerCalls += 1;
      throw new TypeError("network unreachable");
    },
  });
  const service = new MediaGenerationService({
    resources: setup.resources,
    store: setup.store,
    provider,
    budget,
    logger,
  });
  const request = {
    access: access(),
    prompt: "同一轮只付一次",
    config: enabledConfig(),
    sourceKeys: [key],
  };
  const first = await service.generateImage({
    ...request,
    event: event({ ledgerEventId: "turn-same" }),
  });
  assert.equal(first.ok, false);
  assert.equal(first.accepted, true);
  assert.equal(first.code, "unknown");
  assert.equal(providerCalls, 1);
  assert.equal(budget.requests.length, 1);

  const repeated = await service.generateImage({
    ...request,
    event: event({ ledgerEventId: "turn-same" }),
  });
  assert.equal(repeated.ok, false);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.taskId, first.taskId);
  assert.equal(providerCalls, 1);
  assert.equal(budget.requests.length, 1);

  const nextTurn = await service.generateImage({
    ...request,
    event: event({ ledgerEventId: "turn-next" }),
  });
  assert.equal(nextTurn.ok, false);
  assert.equal(nextTurn.accepted, true);
  assert.equal(providerCalls, 2);
  assert.equal(budget.requests.length, 2);
  assert.notEqual(nextTurn.taskId, first.taskId);
});
