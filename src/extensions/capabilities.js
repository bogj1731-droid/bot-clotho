/**
 * Clotho 2 · 10-Extensions
 *
 * 统一可选扩展能力描述与调用前预检。这里只做“能力清单 + 门”，
 * 不构造 provider、不发起网络请求、不记账、不投递，也不保存任何凭据副本。
 * 能力是否 ready 由显式配置、外部 edge 能力声明和当前运行时装配共同决定，
 * 不能仅凭代码存在或默认值推导为可用。
 */
import { normalizeVectorConfig } from "../vector/config.js";
import { createQzoneSpaceEdge } from "../edges/qzone-space.js";
import { createMediaCapabilityRegistry } from "./media-capabilities.js";

export const EXTENSION_IDS = Object.freeze([
  "vector",
  "qzone-space",
  "media-input",
  "media-generation",
]);

const QZONE_ALWAYS_UNAVAILABLE = Object.freeze({
  feed: "no_verified_feed_protocol",
  postLike: "send_like_is_account_like_not_post_like",
  video: "no_verified_qzone_video_protocol",
});

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pickCapability(value) {
  if (!isObject(value)) {
    return { available: false, reason: "unavailable", message: null };
  }
  return {
    available: value.available === true,
    reason: value.available === true ? null : value.reason ?? "unavailable",
    message: value.available === true ? null : value.message ?? null,
  };
}

function statusOf(enabled, available, reason) {
  return {
    enabled: Boolean(enabled),
    available: Boolean(available),
    status: available ? "ready" : enabled ? "unavailable" : "off",
    reason: available ? null : reason ?? (enabled ? "unavailable" : "disabled"),
  };
}

function priceSummary(providers, currency) {
  const enabled = (Array.isArray(providers) ? providers : []).filter(
    (provider) => isObject(provider) && provider.enabled === true,
  );
  if (!enabled.length) {
    // 没有任何付费 provider 启用时才可确定费用为 0；这并不表示“未知价按 0 记”。
    return {
      paid: false,
      known: true,
      micros: 0,
      currency: currency ?? null,
      pricing: "per_request",
    };
  }
  const prices = enabled.map((provider) =>
    Number.isSafeInteger(provider.priceMicrosPerRequest) &&
    provider.priceMicrosPerRequest >= 0
      ? provider.priceMicrosPerRequest
      : null,
  );
  const unknown = prices.some((price) => price === null);
  const distinct = new Set(prices.filter((price) => price !== null));
  return {
    paid: true,
    known: !unknown,
    micros: unknown ? null : prices[0],
    currency: currency ?? null,
    pricing: "per_request",
    ...(distinct.size > 1 ? { varies: true } : {}),
  };
}

function vectorCost(normalized) {
  if (normalized.status !== "ready") {
    return {
      paid: normalized.backend === "remote",
      known: false,
      micros: null,
      currency: normalized.currency ?? null,
      pricing: "per_million_tokens",
      reason: "vector_not_ready",
    };
  }
  if (normalized.backend !== "remote") {
    return {
      paid: false,
      known: true,
      micros: 0,
      currency: normalized.currency ?? null,
      pricing: "local_model",
    };
  }
  const price =
    normalized.remote?.priceMicrosPerMillionTokens ??
    normalized.priceMicrosPerMillionTokens;
  const known = Number.isSafeInteger(price) && price >= 0;
  return {
    paid: true,
    known,
    micros: known ? price : null,
    currency: normalized.currency ?? null,
    pricing: "per_million_tokens",
  };
}

function resolveBudgetAvailable(config, options) {
  if (typeof options.budgetAvailable === "function") {
    return options.budgetAvailable() === true;
  }
  if (typeof options.budgetAvailable === "boolean") {
    return options.budgetAvailable;
  }
  const currency = config?.budget?.currency;
  return Boolean(
    options.budget &&
      typeof options.budget.run === "function" &&
      typeof currency === "string" &&
      currency.trim(),
  );
}

function describeVector(config, options) {
  let normalized;
  try {
    normalized = normalizeVectorConfig(config?.vector ?? {});
  } catch {
    normalized = {
      status: "unavailable",
      reason: "invalid_config",
      enabled: false,
      backend: null,
    };
  }
  const enabled = config?.vector?.enabled === true || normalized.enabled === true;
  let available = normalized.status === "ready";
  let reason = available
    ? null
    : normalized.status === "off"
      ? normalized.reason ?? "disabled"
      : normalized.reason ?? "unavailable";
  if (available) {
    const runtime =
      typeof options.vectorRuntime === "function"
        ? options.vectorRuntime()
        : options.vectorRuntime;
    if (isObject(runtime) && runtime.available === false) {
      available = false;
      reason = runtime.reason ?? "vector_runtime_unavailable";
    }
  }
  const allowedPurposes =
    normalized.status === "ready"
      ? normalized.backend === "local"
        ? ["index", "query"]
        : Array.isArray(normalized.remote?.allowedPurposes)
          ? [...normalized.remote.allowedPurposes]
          : Array.isArray(normalized.allowedPurposes)
            ? [...normalized.allowedPurposes]
            : ["index", "query"]
      : [];
  return {
    id: "vector",
    kind: "vector",
    ...statusOf(enabled, available, reason),
    transport:
      available && normalized.backend === "remote"
        ? "remote-http"
        : available && normalized.backend === "local"
          ? "local"
          : null,
    source: "src/vector",
    configuredBy: "config.vector",
    permissions: {
      purposes: allowedPurposes,
      readyConfigRequired: true,
      credentialsIsolatedFromChat: true,
    },
    cost: vectorCost(normalized),
    degrade: "fallback_to_keyword_recall",
    details: {
      backend: normalized.backend ?? null,
      dimension: normalized.dimension ?? null,
      minSimilarity: normalized.minSimilarity ?? null,
      allowedPurposes,
    },
  };
}

function describeQzoneSpace(config, options) {
  const enabled = config?.qzoneSpace?.enabled === true;
  const edge = options.edge ?? null;
  let caps = null;
  try {
    if (edge && typeof edge.capabilities === "function") {
      const rawCaps = edge.capabilities();
      // 原始 QzoneEdge 使用 textPublish/imagePublish/authorPosts/userPosts 等键；
      // 统一空间视图优先经 QzoneSpaceEdge 归一，已归一的能力集合直接消费。
      const looksRaw =
        isObject(rawCaps) &&
        !isObject(rawCaps.publish) &&
        (rawCaps.authorPosts !== undefined ||
          rawCaps.userPosts !== undefined ||
          rawCaps.commentTree !== undefined ||
          rawCaps.textPublish !== undefined ||
          rawCaps.imagePublish !== undefined);
      caps = looksRaw ? createQzoneSpaceEdge({ edge }).capabilities() : rawCaps;
    }
  } catch {
    caps = null;
  }
  const edgeReady = Boolean(edge && isObject(caps));
  const runtime =
    typeof options.qzoneRuntime === "function"
      ? options.qzoneRuntime()
      : options.qzoneRuntime;
  const runtimeDown = isObject(runtime) && runtime.available === false;
  let reason = "disabled";
  if (enabled && !edge) reason = "edge_missing";
  else if (enabled && !isObject(caps)) reason = "edge_capabilities_unavailable";
  else if (enabled && runtimeDown) {
    reason = runtime.reason ?? "qzone_space_runtime_unavailable";
  }
  const channelReady = enabled && edgeReady && !runtimeDown;
  const publish = isObject(caps?.publish) ? caps.publish : null;
  const keys = ["comments", "comment", "reply", "authorPosts", "detail"];
  const sub = {};
  for (const key of keys) {
    const entry = isObject(caps?.[key]) ? caps[key] : null;
    const available =
      channelReady && entry?.available === true;
    sub[key] = {
      available,
      reason: available
        ? null
        : !channelReady
          ? reason
          : entry?.reason ?? `${key}_unavailable`,
      transport: available ? entry?.transport ?? "qzone-edge" : null,
    };
  }
  sub.publish = {
    available: channelReady && publish?.available === true,
    reason:
      channelReady && publish?.available === true
        ? null
        : !channelReady
          ? reason
          : publish?.reason ?? "publish_unavailable",
    transport: channelReady && publish?.available === true ? "qzone-edge" : null,
    textAvailable: channelReady && publish?.textAvailable === true,
    imageAvailable: channelReady && publish?.imageAvailable === true,
    videoAvailable: false,
  };
  sub.feed = {
    available: false,
    reason: QZONE_ALWAYS_UNAVAILABLE.feed,
    transport: "qzone-edge",
  };
  sub.postLike = {
    available: false,
    reason: QZONE_ALWAYS_UNAVAILABLE.postLike,
    transport: "qzone-edge",
  };
  sub.video = {
    available: false,
    reason: QZONE_ALWAYS_UNAVAILABLE.video,
    transport: "qzone-edge",
  };
  const declaredAvailable = keys.some((key) => sub[key].available) || sub.publish.available;
  const available = channelReady && declaredAvailable;
  if (enabled && channelReady && !declaredAvailable) {
    reason = publish?.reason ?? sub.comments.reason ?? "no_verified_qzone_space_capability";
  }
  const publishAvailable = sub.publish.available;
  return {
    id: "qzone-space",
    kind: "qzone-space",
    ...statusOf(enabled, available, available ? null : reason),
    transport: available ? "qzone-edge" : null,
    source: "src/qzone/space-service.js",
    configuredBy: "config.qzoneSpace.enabled",
    permissions: {
      accountScoped: true,
      onlyViaQzoneEdge: true,
      idempotentNoReplay: true,
      unknownNeverReplayed: true,
    },
    cost: {
      paid: false,
      known: true,
      micros: 0,
      currency: null,
      pricing: "qzone_api",
    },
    degrade: "keep_existing_qzone_edge_only",
    details: {
      publishAvailable,
      capabilities: sub,
    },
  };
}

function describeMediaInput(config, options, mediaRegistry) {
  const enabled = config?.inputMedia?.enabled === true;
  const budgetAvailable = resolveBudgetAvailable(config, options);
  const mime = options.mime ?? null;
  const mimeFor = (kind) =>
    isObject(mime) ? mime[kind] ?? null : mime;
  const details = {
    typed: pickCapability(
      mediaRegistry.input({
        capability: "typed",
        config,
        budgetAvailable,
      }),
    ),
    vision: pickCapability(
      mediaRegistry.input({
        capability: "vision",
        mediaKind: "image",
        mime: mimeFor("image"),
        config,
        budgetAvailable,
      }),
    ),
    asr: pickCapability(
      mediaRegistry.input({
        capability: "asr",
        mediaKind: "audio",
        mime: mimeFor("audio"),
        config,
        budgetAvailable,
      }),
    ),
    ocr: pickCapability(
      mediaRegistry.input({
        capability: "ocr",
        mediaKind: "image",
        mime: mimeFor("image"),
        config,
        budgetAvailable,
      }),
    ),
    videoUnderstanding: pickCapability(
      mediaRegistry.input({
        capability: "video_understanding",
        mediaKind: "video",
        mime: mimeFor("video"),
        config,
        budgetAvailable,
      }),
    ),
  };
  const anyAvailable = Object.values(details).some((item) => item.available);
  let reason = "disabled";
  if (enabled && !anyAvailable) {
    reason =
      Object.values(details).find((item) => !item.available)?.reason ??
      "unavailable";
  }
  const available = enabled && anyAvailable;
  return {
    id: "media-input",
    kind: "media-input",
    ...statusOf(enabled, available, available ? null : reason),
    transport: available ? "input-media-service" : null,
    source: "src/input-media",
    configuredBy: "config.inputMedia",
    permissions: {
      requiresConfirmationForPaid: true,
      weakInputRequiresBinding: true,
      budgetRequiredForPaid: true,
    },
    cost: priceSummary(
      [config?.inputMedia?.asr, config?.inputMedia?.vision],
      config?.budget?.currency,
    ),
    degrade: "fallback_to_typed_only",
    details: {
      budgetAvailable,
      typedAlwaysFree: true,
      capabilities: details,
    },
  };
}

function describeMediaGeneration(config, options, mediaRegistry) {
  const enabled = config?.mediaGeneration?.enabled === true;
  const budgetAvailable = resolveBudgetAvailable(config, options);
  const channel = options.channel;
  const edge = options.edge ?? null;
  const generation = {};
  for (const kind of ["image", "audio", "video"]) {
    const chat = pickCapability(
      mediaRegistry.generationForDelivery({
        kind,
        target: "chat",
        config,
        channel,
        edge,
        budgetAvailable,
      }),
    );
    const space = pickCapability(
      mediaRegistry.generationForDelivery({
        kind,
        target: "space",
        config,
        channel,
        edge,
        budgetAvailable,
      }),
    );
    // 视频生成的真实 async provider/Job 投递尚未接线，不能凭伪造配置判 ready。
    const unimplemented = kind === "video";
    const anyAvailable = !unimplemented && (chat.available || space.available);
    generation[kind] = {
      available: anyAvailable,
      reason: anyAvailable
        ? null
        : unimplemented
          ? "video_generation_unimplemented"
          : chat.available
            ? space.reason
            : chat.reason,
      deliveries: {
        chat: unimplemented
          ? { available: false, reason: "video_generation_unimplemented", message: null }
          : chat,
        space: unimplemented
          ? { available: false, reason: "video_generation_unimplemented", message: null }
          : space,
      },
    };
  }
  const availableKinds = Object.entries(generation)
    .filter(([, value]) => value.available)
    .map(([kind]) => kind);
  const available = enabled && availableKinds.length > 0;
  let reason = "disabled";
  if (enabled && !available) {
    reason =
      generation.image.reason ??
      generation.audio.reason ??
      generation.video.reason ??
      "unavailable";
  }
  return {
    id: "media-generation",
    kind: "media-generation",
    ...statusOf(enabled, available, available ? null : reason),
    transport: available ? "existing-gateway" : null,
    source: "src/media-generation",
    configuredBy: "config.mediaGeneration",
    permissions: {
      explicitProviderConfig: true,
      budgetRequiredForPaid: true,
      singleDeliveryPath: "gateway",
      singleBillingAuthority: "budget",
      unknownAcceptanceKeepsClaim: true,
    },
    cost: priceSummary(
      [config?.mediaGeneration?.image, config?.mediaGeneration?.audio],
      config?.budget?.currency,
    ),
    degrade: "keep_generation_unavailable_without_second_path",
    details: {
      budgetAvailable,
      availableKinds,
      videoExplicitUnavailable: true,
      capabilities: generation,
    },
  };
}

/**
 * 创建扩展能力总览。所有方法都按调用时读取最新配置，不缓存并输出凭据。
 */
export function createExtensionCapabilities(options = {}) {
  const mediaRegistry = createMediaCapabilityRegistry({
    decoders: options.decoders,
    chatCapabilities: options.chatCapabilities,
  });

  function current() {
    const source =
      typeof options.getConfig === "function"
        ? options.getConfig()
        : options.getConfig ?? options.config ?? {};
    return isObject(source) ? source : {};
  }

  function currentChannel() {
    return typeof options.channel === "function"
      ? options.channel()
      : options.channel ?? "onebot";
  }

  function context() {
    const config = current();
    return {
      config,
      channel: currentChannel(),
      edge: options.edge ?? null,
      vectorRuntime: options.vectorRuntime,
      qzoneRuntime: options.qzoneRuntime,
      budget: options.budget,
      budgetAvailable: options.budgetAvailable,
    };
  }

  function describe(id) {
    const ctx = context();
    switch (id) {
      case "vector":
        return describeVector(ctx.config, ctx);
      case "qzone-space":
        return describeQzoneSpace(ctx.config, ctx);
      case "media-input":
        return describeMediaInput(ctx.config, { ...ctx, mime: options.mime }, mediaRegistry);
      case "media-generation":
        return describeMediaGeneration(ctx.config, ctx, mediaRegistry);
      default:
        return null;
    }
  }

  function list() {
    return EXTENSION_IDS.map((id) => describe(id));
  }

  function reject(id, operation, reason) {
    return {
      ok: false,
      id,
      operation: operation ?? null,
      reason,
      platformCalls: 0,
      providerCalls: 0,
      budgetCalls: 0,
    };
  }

  function allow(id, operation) {
    return {
      ok: true,
      id,
      operation: operation ?? null,
      reason: "ready",
      platformCalls: 0,
      providerCalls: 0,
      budgetCalls: 0,
    };
  }

  /**
   * 只读预检。它不消耗预算、不调用 provider、不触达平台；
   * 真正执行仍必须经过各服务的权限/幂等/预算权威。
   */
  function preflight(id, operation = null) {
    const descriptor = describe(id);
    if (!descriptor) return reject(id, operation, "unknown_extension");
    // 已存在的 typed 输入不依赖可选扩展付费开关：免费且不触发 provider。
    if (
      id === "media-input" &&
      operation === "typed" &&
      descriptor.details?.capabilities?.typed?.available === true
    ) {
      return allow(id, operation);
    }
    if (!descriptor.enabled) {
      return reject(id, operation, descriptor.reason ?? "disabled");
    }
    if (!descriptor.available) {
      return reject(id, operation, descriptor.reason ?? "unavailable");
    }
    if (operation === null) return allow(id, operation);
    const text = String(operation);
    if (id === "vector") {
      if (!["recall", "query", "index"].includes(text)) {
        return reject(id, operation, "unknown_operation");
      }
      const needed = text === "index" ? "index" : "query";
      if (!descriptor.permissions.purposes.includes(needed)) {
        return reject(id, operation, "purpose_not_allowed");
      }
      return allow(id, operation);
    }
    if (id === "qzone-space") {
      if (text === "status") return allow(id, operation);
      if (text === "feed" || text === "postLike" || text === "video") {
        return reject(
          id,
          operation,
          descriptor.details.capabilities[text].reason,
        );
      }
      const capability = descriptor.details.capabilities[text];
      if (!capability) return reject(id, operation, "unknown_operation");
      if (!capability.available) {
        return reject(id, operation, capability.reason ?? "unavailable");
      }
      return allow(id, operation);
    }
    if (id === "media-input") {
      const capability = descriptor.details.capabilities[text];
      if (!capability) return reject(id, operation, "unknown_operation");
      if (!capability.available) {
        return reject(id, operation, capability.reason ?? "unavailable");
      }
      return allow(id, operation);
    }
    if (id === "media-generation") {
      const capability = descriptor.details.capabilities[text];
      if (!capability) return reject(id, operation, "unknown_operation");
      if (!capability.available) {
        return reject(id, operation, capability.reason ?? "unavailable");
      }
      return allow(id, operation);
    }
    return reject(id, operation, "unknown_extension");
  }

  return {
    get: describe,
    describe,
    list,
    preflight,
  };
}
