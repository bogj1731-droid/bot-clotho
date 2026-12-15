import test from "node:test";
import assert from "node:assert/strict";

import {
  createExtensionCapabilities,
  EXTENSION_IDS,
} from "../src/extensions/capabilities.js";
import {
  RecallService,
  createMemoryRecallFacts,
  createRecallVectorRuntime,
} from "../src/recall/service.js";
import { makeAccessContext } from "../src/security/access.js";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

const ROUTE = Object.freeze({
  platform: "qq",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "group",
  conversationId: "g1",
});

function accessFor(route = ROUTE) {
  return makeAccessContext({
    actor: { identityId: "person-1", refs: [] },
    route,
    purpose: "recall",
    identityVersion: 1,
    permissionVersion: 1,
  });
}

function baseConfig(overrides = {}) {
  return {
    vector: { enabled: false },
    qzoneSpace: { enabled: false },
    inputMedia: {
      enabled: false,
      asr: { enabled: false },
      vision: { enabled: false },
    },
    mediaGeneration: { enabled: false },
    budget: { currency: null },
    ...overrides,
  };
}

function remoteVector(overrides = {}) {
  return {
    enabled: true,
    backend: "remote",
    provider: "openai-compatible",
    model: "embed-small",
    revision: "1",
    dimension: 4,
    currency: "CNY",
    remote: {
      endpoint: "https://embed.example.invalid/v1/embeddings",
      allowedPurposes: ["query"],
      priceMicrosPerMillionTokens: 10,
      apiKey: "secret-vector-key",
    },
    ...overrides,
  };
}

function rawQzoneEdge(calls) {
  const hit = (name) => async () => {
    calls.push(name);
    return { ok: true };
  };
  return {
    capabilities() {
      return {
        feed: { available: false, reason: "no_verified_feed_protocol" },
        userPosts: { available: true, transport: "web" },
        commentTree: { available: true, transport: "web" },
        postLike: { available: false, reason: "send_like_is_account_like_not_post_like" },
        comment: { available: true, transport: "web", strictReply: false },
        textPublish: { available: true, transport: "web" },
        imagePublish: { available: false, reason: "image_publish_disabled" },
        visibility: { available: true, ugcRights: [1, 4, 16], targetUinsFor: ["comment", "like"] },
        video: { available: false, reason: "no_verified_qzone_video_protocol" },
      };
    },
    fetchMoods: hit("fetchMoods"),
    fetchPost: hit("fetchPost"),
    fetchCommentTree: hit("fetchCommentTree"),
    addComment: hit("addComment"),
    replyComment: hit("replyComment"),
    publish: hit("publish"),
  };
}

test("扩展合约：默认关闭且预检不触达平台/provider/预算", () => {
  const extensions = createExtensionCapabilities({
    getConfig: () => baseConfig(),
  });
  const list = extensions.list();
  assert.deepEqual(list.map((item) => item.id), EXTENSION_IDS);
  for (const item of list) {
    assert.equal(item.enabled, false, `${item.id} 默认关闭`);
    assert.equal(item.status, "off", `${item.id} 状态 off`);
    assert.equal(item.available, false, `${item.id} 默认不可用`);
    for (const field of [
      "kind",
      "reason",
      "transport",
      "source",
      "configuredBy",
      "permissions",
      "cost",
      "degrade",
    ]) {
      assert.ok(field in item, `${item.id} 含字段 ${field}`);
    }
  }
  for (const id of EXTENSION_IDS) {
    const result = extensions.preflight(id, "recall");
    assert.equal(result.ok, false);
    assert.equal(result.platformCalls, 0);
    assert.equal(result.providerCalls, 0);
    assert.equal(result.budgetCalls, 0);
  }
  // typed 输入免费，不依赖可选媒体输入扩展开关。
  const typed = extensions.preflight("media-input", "typed");
  assert.equal(typed.ok, true);
  assert.equal(typed.platformCalls, 0);
  assert.equal(typed.providerCalls, 0);
  assert.equal(typed.budgetCalls, 0);
  assert.equal(extensions.preflight("unknown", "query").reason, "unknown_extension");
});

test("扩展合约：向量远程用途、显式运行时与密钥隔离", () => {
  const config = baseConfig({ vector: remoteVector() });
  const ready = createExtensionCapabilities({
    getConfig: () => config,
    vectorRuntime: { available: true },
  });
  const vector = ready.get("vector");
  assert.equal(vector.enabled, true);
  assert.equal(vector.available, true);
  assert.equal(vector.status, "ready");
  assert.deepEqual(vector.permissions.purposes, ["query"]);
  assert.equal(ready.preflight("vector", "recall").ok, true);
  assert.equal(ready.preflight("vector", "index").reason, "purpose_not_allowed");
  assert.equal(ready.preflight("vector", "unknown").reason, "unknown_operation");
  const serialized = JSON.stringify(vector);
  assert.equal(serialized.includes("secret-vector-key"), false);
  assert.equal(serialized.includes("embed.example.invalid"), false);
  assert.equal(vector.cost.paid, true);
  assert.equal(vector.cost.known, true);
  assert.equal(vector.cost.micros, 10);

  const degraded = createExtensionCapabilities({
    getConfig: () => config,
    vectorRuntime: () => ({ available: false, reason: "vector_store_unavailable" }),
  });
  const down = degraded.get("vector");
  assert.equal(down.available, false);
  assert.equal(down.status, "unavailable");
  assert.equal(down.reason, "vector_store_unavailable");
  assert.equal(down.degrade, "fallback_to_keyword_recall");
});

test("扩展合约：空间能力矩阵只经 QzoneEdge 且不调用平台", () => {
  const calls = [];
  const edge = rawQzoneEdge(calls);
  const config = baseConfig({ qzoneSpace: { enabled: true } });
  const extensions = createExtensionCapabilities({
    getConfig: () => config,
    edge,
  });
  const space = extensions.get("qzone-space");
  assert.equal(space.available, true);
  assert.equal(space.permissions.onlyViaQzoneEdge, true);
  assert.equal(space.permissions.unknownNeverReplayed, true);
  assert.equal(space.details.capabilities.publish.available, true);
  assert.equal(space.details.capabilities.publish.textAvailable, true);
  assert.equal(space.details.capabilities.publish.imageAvailable, false);
  assert.equal(space.details.capabilities.reply.available, false);
  assert.equal(
    space.details.capabilities.reply.reason,
    "strict_parent_reply_unverified",
  );
  for (const key of ["feed", "postLike", "video"]) {
    assert.equal(space.details.capabilities[key].available, false);
    const rejected = extensions.preflight("qzone-space", key);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.platformCalls, 0);
    assert.equal(rejected.reason, space.details.capabilities[key].reason);
  }
  assert.equal(extensions.preflight("qzone-space", "comments").ok, true);
  assert.equal(calls.length, 0, "能力描述与预检绝不调用 Edge 方法");

  const missing = createExtensionCapabilities({
    getConfig: () => config,
  }).get("qzone-space");
  assert.equal(missing.available, false);
  assert.equal(missing.reason, "edge_missing");
});

test("扩展合约：媒体输入 typed 免费、付费需显式配置与预算", () => {
  const base = createExtensionCapabilities({
    getConfig: () => baseConfig(),
  });
  assert.equal(base.preflight("media-input", "typed").ok, true);
  assert.equal(base.preflight("media-input", "vision").reason, "disabled");

  const paidConfig = baseConfig({
    budget: { currency: "CNY" },
    inputMedia: {
      enabled: true,
      asr: {
        enabled: true,
        baseUrl: "https://asr.example.invalid",
        model: "asr-1",
        apiKey: "secret-asr-key",
        priceMicrosPerRequest: 100,
      },
      vision: {
        enabled: true,
        baseUrl: "https://vision.example.invalid",
        model: "vision-1",
        apiKey: "secret-vision-key",
        priceMicrosPerRequest: 200,
      },
    },
  });
  let decoderChecks = 0;
  const decoders = [
    {
      id: "video-test",
      capability: "video_understanding",
      mediaKind: "video",
      supports: ["video/mp4"],
      enabled: () => {
        decoderChecks += 1;
        return true;
      },
    },
  ];
  const enabled = createExtensionCapabilities({
    getConfig: () => paidConfig,
    budgetAvailable: true,
    decoders,
    mime: { image: "image/png", audio: "audio/wav", video: "application/octet-stream" },
  });
  const input = enabled.get("media-input");
  assert.equal(input.available, true);
  assert.equal(input.details.capabilities.typed.available, true);
  assert.equal(input.details.capabilities.vision.available, true);
  assert.equal(input.details.capabilities.ocr.available, false);
  assert.equal(input.details.capabilities.videoUnderstanding.available, false);
  assert.equal(decoderChecks, 0, "未知 MIME 不触发 decoder 检查");
  assert.equal(enabled.preflight("media-input", "vision").ok, true);
  assert.equal(enabled.preflight("media-input", "typed").ok, true);
  const serialized = JSON.stringify(input);
  assert.equal(serialized.includes("secret-asr-key"), false);
  assert.equal(serialized.includes("secret-vision-key"), false);

  const noBudget = createExtensionCapabilities({
    getConfig: () => paidConfig,
    budgetAvailable: false,
    mime: { image: "image/png", audio: "audio/wav" },
  });
  // typed 免费仍可用，但付费 vision/asr 因预算不可用被门控。
  assert.equal(noBudget.get("media-input").available, true);
  assert.equal(noBudget.get("media-input").details.capabilities.typed.available, true);
  assert.equal(noBudget.get("media-input").details.capabilities.vision.available, false);
  assert.equal(noBudget.get("media-input").details.capabilities.asr.available, false);
  assert.equal(noBudget.preflight("media-input", "vision").ok, false);
  assert.equal(noBudget.preflight("media-input", "typed").ok, true);
});

test("扩展合约：媒体生成付费门、未知价格与 video 明确不可用", () => {
  const image = {
    enabled: true,
    baseUrl: "https://image.example.invalid",
    model: "img-1",
    apiKey: "secret-image-key",
    priceMicrosPerRequest: 300,
  };
  const currencyMissing = createExtensionCapabilities({
    getConfig: () =>
      baseConfig({
        mediaGeneration: { enabled: true, image },
      }),
    budgetAvailable: true,
  });
  const missing = currencyMissing.get("media-generation");
  assert.equal(missing.available, false);
  assert.equal(missing.details.capabilities.image.reason, "missing_currency");

  const unknownPrice = createExtensionCapabilities({
    getConfig: () =>
      baseConfig({
        budget: { currency: "CNY" },
        mediaGeneration: {
          enabled: true,
          image: { ...image, priceMicrosPerRequest: null },
        },
      }),
    budgetAvailable: true,
  }).get("media-generation");
  assert.equal(unknownPrice.cost.paid, true);
  assert.equal(unknownPrice.cost.known, false);
  assert.equal(unknownPrice.cost.micros, null);
  assert.equal(unknownPrice.details.capabilities.image.reason, "missing_price");

  const ready = createExtensionCapabilities({
    getConfig: () =>
      baseConfig({
        budget: { currency: "CNY" },
        mediaGeneration: {
          enabled: true,
          image,
          video: {
            enabled: true,
            baseUrl: "https://video.example.invalid",
            model: "video-1",
            apiKey: "secret-video-key",
            priceMicrosPerRequest: 900,
            format: "mp4",
          },
        },
      }),
    budgetAvailable: true,
    chatCapabilities: { video: true },
  });
  const generation = ready.get("media-generation");
  assert.equal(generation.available, true);
  assert.equal(generation.permissions.singleDeliveryPath, "gateway");
  assert.equal(generation.permissions.singleBillingAuthority, "budget");
  assert.equal(generation.details.capabilities.image.available, true);
  assert.equal(generation.details.capabilities.video.available, false);
  assert.equal(
    generation.details.capabilities.video.reason,
    "video_generation_unimplemented",
  );
  assert.equal(ready.preflight("media-generation", "video").ok, false);
  assert.equal(ready.preflight("media-generation", "image").ok, true);
  const serialized = JSON.stringify(generation);
  assert.equal(serialized.includes("secret-image-key"), false);
  assert.equal(serialized.includes("secret-video-key"), false);
});

test("扩展合约：向量默认不打开派生库，Memory facts 适配只读授权对象", async () => {
  const offRuntime = await createRecallVectorRuntime({
    config: { vector: { enabled: false } },
    memory: { eligible: async () => [], read: async () => null },
    stateRoot: "/path/that/must/not/be/touched",
  });
  assert.equal(offRuntime.available, false);
  assert.equal(offRuntime.reason, "disabled");
  assert.equal(offRuntime.service, null);

  const access = accessFor();
  const fakeMemory = {
    store: {
      async eligible() {
        return [{ id: "mem_1", rev: 2 }];
      },
      async read() {
        return {
          id: "mem_1",
          rev: 2,
          status: "active",
          factState: "occurred",
          importance: 5,
          value: { predicate: "favorite_color", typedValue: "蓝色" },
          supportSet: {
            setId: "set-1",
            audience: { kind: "group", routeId: access.routeId },
          },
          sourceSnapshot: { sources: [{ key: "src-1", version: 1 }] },
        };
      },
    },
  };
  const provider = createMemoryRecallFacts({ memory: fakeMemory });
  const facts = await provider.load(access, { asOf: null });
  assert.equal(facts.objects.length, 1);
  assert.equal(facts.objects[0].text, "favorite_color: 蓝色");
  assert.deepEqual(facts.objects[0].supportSet, ["set-1"]);
});

test("扩展合约：Recall 向量失败降级且成功命中仍受 allowedIdsAndRevs 约束", async () => {
  const access = accessFor();
  const object = {
    id: "mem_1",
    rev: 1,
    kind: "claim",
    status: "confirmed",
    source: { status: "active", kind: "platform" },
    audience: { kind: "group", routeId: access.routeId },
    text: "默认记忆文本",
    supportSet: ["set-1"],
    sourceSnapshot: { sources: [{ key: "src-1", version: 1 }] },
    importance: 5,
    factState: "occurred",
    temporalClass: "event",
    learnedAt: NOW - 1000,
    lastConfirmedAt: NOW - 1000,
    occurredAt: NOW - 1000,
  };

  let calls = 0;
  const okService = {
    async search(_access, options) {
      calls += 1;
      assert.deepEqual(options.allowedIdsAndRevs, [{ id: "mem_1", rev: 1 }]);
      return {
        status: "ok",
        hits: [{ id: "mem_1", rev: 1, similarity: 0.87 }],
      };
    },
  };
  const service = new RecallService({
    now: () => NOW,
    factsProvider: () => ({ objects: [object], edges: [] }),
    vectorService: okService,
  });
  const semantic = await service.recall(access, { query: "颜色偏好", source: "memory" });
  assert.equal(calls, 1);
  assert.equal(semantic.found, true, "向量命中可在无关键词匹配时召回");

  const downService = {
    async search() {
      calls += 1;
      return { status: "unavailable", reason: "embedder_failed", hits: [] };
    },
  };
  const degraded = new RecallService({
    now: () => NOW,
    factsProvider: () => ({ objects: [object], edges: [] }),
    vectorService: downService,
  });
  const keyword = await degraded.recall(access, {
    query: "默认记忆文本",
    source: "memory",
  });
  assert.equal(keyword.found, true, "向量失败仍保留关键词召回");
  assert.equal(keyword.partial, false, "向量降级不把回忆标成 partial");
  assert.ok(calls >= 2);
});

test("扩展合约：能力/费用描述不泄露密钥且无第二发送/计费权威", () => {
  const config = baseConfig({
    vector: remoteVector(),
    qzoneSpace: { enabled: true },
    budget: { currency: "CNY" },
    inputMedia: {
      enabled: true,
      asr: {
        enabled: true,
        baseUrl: "https://asr.example.invalid",
        model: "asr-1",
        apiKey: "secret-asr-key",
        priceMicrosPerRequest: 100,
      },
      vision: {
        enabled: true,
        baseUrl: "https://vision.example.invalid",
        model: "vision-1",
        apiKey: "secret-vision-key",
        priceMicrosPerRequest: 200,
      },
    },
    mediaGeneration: {
      enabled: true,
      image: {
        enabled: true,
        baseUrl: "https://image.example.invalid",
        model: "img-1",
        apiKey: "secret-image-key",
        priceMicrosPerRequest: 300,
      },
    },
  });
  const calls = [];
  const extensions = createExtensionCapabilities({
    getConfig: () => config,
    edge: rawQzoneEdge(calls),
    budgetAvailable: true,
  });
  const serialized = JSON.stringify(extensions.list());
  assert.equal(serialized.includes("secret-"), false);
  assert.equal(serialized.includes("example.invalid"), false);
  const generation = extensions.get("media-generation");
  assert.equal(generation.permissions.singleDeliveryPath, "gateway");
  assert.equal(generation.permissions.singleBillingAuthority, "budget");
  const space = extensions.get("qzone-space");
  assert.equal(space.permissions.onlyViaQzoneEdge, true);
  assert.equal(space.permissions.unknownNeverReplayed, true);
});
