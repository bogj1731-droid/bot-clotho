/**
 * 媒体能力注册表（阶段 11-Media）。
 *
 * 把三类能力分开评估，避免把“能生成”误当成“能投递”，也避免把
 * “平台支持发送”误当成“已经生成/已发送”：
 * - input：文字 typed、现有图片视觉、PCM WAV 转写，以及显式注册的可选解析器
 *   （OCR、其他音频格式、视频理解）。可选解析器默认关闭；发送者声明的扩展名
 *   不是解码依据，必须匹配实际检测出的 MIME。
 * - generation：image/audio 沿用 mediaGeneration 的显式配置；video 默认关闭，
 *   必须显式配置独立的 baseUrl/model/apiKey/价格/币种/格式，绝不回退到聊天 key。
 * - delivery：聊天（OneBot）与空间（Injected Edge）分开；聊天视频与空间视频
 *   都默认不可用，只有平台/Edge 明确声明可用才放行。生成前可用
 *   generationForDelivery() 同时检查“可生成 ∩ 可投递”。
 *
 * 本模块不读取配置里的聊天 provider，不访问网络，不保存二进制或凭据。
 */

export const MEDIA_REASON_MESSAGES = Object.freeze({
  disabled: "该媒体能力未启用（默认关闭）",
  channel: "当前通道只支持文字；官方 QQ 不支持该媒体外发",
  kind_disabled: "该媒体类型未启用",
  missing_base_url: "缺少显式 provider baseUrl",
  missing_model: "缺少显式 model",
  missing_api_key: "缺少显式 apiKey",
  missing_price: "缺少显式单价，不能发起付费请求",
  missing_currency: "缺少预算币种，不能发起付费请求",
  no_budget: "宿主预算不可用",
  unsupported_format: "没有可核验的解析器/格式支持该媒体",
  decoder_disabled: "该格式的可选解析器未启用（默认关闭）",
  platform_unsupported: "目标平台未声明支持该媒体投递",
  invalid_target: "未知的媒体投递目标",
  invalid_media: "未知的媒体类型",
  invalid_config: "媒体配置无效",
});

const MIME_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;
const MEDIA_KINDS = new Set(["image", "audio", "video"]);
const DECODER_CAPABILITIES = new Set([
  "vision",
  "asr",
  "ocr",
  "audio_decode",
  "video_understanding",
]);
const PCM_WAV_MIMES = new Set(["audio/wav", "audio/x-wav", "audio/wave"]);
const VIDEO_FORMATS = new Set(["mp4", "webm"]);

function availableResult(extra = {}) {
  return { available: true, reason: null, message: null, ...extra };
}

function unavailableResult(reason, extra = {}) {
  const { message, ...rest } = extra;
  return {
    available: false,
    reason,
    message: message ?? MEDIA_REASON_MESSAGES[reason] ?? "媒体能力不可用",
    ...rest,
  };
}

function configuredReason(provider, config, { requireEnabled = true } = {}) {
  if (!provider || typeof provider !== "object") return "kind_disabled";
  if (requireEnabled && provider.enabled !== true) return "kind_disabled";
  if (!provider.baseUrl) return "missing_base_url";
  if (!provider.model) return "missing_model";
  if (!provider.apiKey) return "missing_api_key";
  if (
    !Number.isSafeInteger(provider.priceMicrosPerRequest) ||
    provider.priceMicrosPerRequest < 0
  ) {
    return "missing_price";
  }
  if (!config?.budget?.currency) return "missing_currency";
  return null;
}

function budgetReason(budgetAvailable, config) {
  if (!config?.budget?.currency) return "missing_currency";
  if (budgetAvailable !== true) return "no_budget";
  return null;
}

/**
 * 生成能力（不含投递）。image/audio 与现有 MediaGenerationService 规则一致；
 * video 必须显式开启，且独立字段齐全，不回退到 image/audio 或聊天配置。
 */
export function generationCapability({
  kind,
  config = null,
  channel = null,
  budgetAvailable = true,
} = {}) {
  if (!MEDIA_KINDS.has(kind)) {
    return unavailableResult("invalid_media", { kind: kind ?? null });
  }
  const media = config?.mediaGeneration ?? {};
  if (media.enabled !== true) {
    return unavailableResult("disabled", { kind, providerId: null });
  }
  if (channel !== "onebot") {
    return unavailableResult("channel", { kind, providerId: null });
  }
  const provider = media[kind];
  if (!provider || provider.enabled !== true) {
    return unavailableResult("kind_disabled", { kind, providerId: null });
  }
  if (kind === "video") {
    const format = String(provider.format ?? "mp4").toLowerCase();
    if (!VIDEO_FORMATS.has(format)) {
      return unavailableResult("unsupported_format", {
        kind,
        providerId: "video",
        format,
      });
    }
    if (
      provider.maxDurationSec !== undefined &&
      (!Number.isSafeInteger(provider.maxDurationSec) ||
        provider.maxDurationSec < 1 ||
        provider.maxDurationSec > 600)
    ) {
      return unavailableResult("invalid_config", { kind, providerId: "video" });
    }
  }
  const configured = configuredReason(provider, config);
  if (configured) {
    return unavailableResult(configured, {
      kind,
      providerId: kind === "video" ? "video" : "openai-compatible",
    });
  }
  const budget = budgetReason(budgetAvailable, config);
  if (budget) {
    return unavailableResult(budget, {
      kind,
      providerId: kind === "video" ? "video" : "openai-compatible",
    });
  }
  return availableResult({
    kind,
    providerId: kind === "video" ? "video" : "openai-compatible",
    model: provider.model,
    ...(kind === "video" ? { format: String(provider.format ?? "mp4").toLowerCase() } : {}),
    paid: true,
  });
}

function readEdgeCapabilities(edge) {
  if (!edge || typeof edge.capabilities !== "function") return null;
  try {
    const caps = edge.capabilities();
    return caps && typeof caps === "object" ? caps : null;
  } catch {
    return null;
  }
}

/**
 * 投递能力：只描述平台/Edge 是否声明支持，不表示已发送/已发布。
 */
export function deliveryCapability({
  target,
  mediaKind,
  config = null,
  channel = null,
  edge = null,
  chatCapabilities = {},
} = {}) {
  if (target !== "chat" && target !== "space") {
    return unavailableResult("invalid_target", { target: target ?? null, mediaKind });
  }
  if (!MEDIA_KINDS.has(mediaKind)) {
    return unavailableResult("invalid_media", { target, mediaKind: mediaKind ?? null });
  }
  if (target === "chat") {
    if (channel !== "onebot") {
      return unavailableResult("channel", { target, mediaKind });
    }
    if (mediaKind === "video") {
      if (chatCapabilities?.video === true) {
        return availableResult({ target, mediaKind, transport: "onebot" });
      }
      return unavailableResult("platform_unsupported", {
        target,
        mediaKind,
        platformReason: "chat_video_unverified",
      });
    }
    if (chatCapabilities?.[mediaKind] === false) {
      return unavailableResult("platform_unsupported", {
        target,
        mediaKind,
        platformReason: `${mediaKind}_disabled_by_host`,
      });
    }
    return availableResult({ target, mediaKind, transport: "onebot" });
  }
  if (mediaKind === "audio") {
    return unavailableResult("platform_unsupported", {
      target,
      mediaKind,
      platformReason: "no_space_audio_publish",
    });
  }
  const caps = readEdgeCapabilities(edge);
  const operation = mediaKind === "image" ? "imagePublish" : "video";
  const capability = caps?.[operation] ?? null;
  if (!capability || capability.available !== true) {
    return unavailableResult("platform_unsupported", {
      target,
      mediaKind,
      platformReason: capability?.reason ?? "capability_missing",
      configuredBy: capability?.configuredBy ?? null,
    });
  }
  return availableResult({
    target,
    mediaKind,
    transport: capability.transport ?? "edge",
  });
}

/**
 * 生成前预检：同时满足“生成能力开启且配置齐全”和“目标平台可投递”。
 * 任一项不满足都必须在发起 provider 请求前拒绝。
 */
export function generationForDelivery({
  kind,
  target = "chat",
  config = null,
  channel = null,
  edge = null,
  budgetAvailable = true,
  chatCapabilities = {},
} = {}) {
  const generation = generationCapability({
    kind,
    config,
    channel,
    budgetAvailable,
  });
  const delivery = deliveryCapability({
    target,
    mediaKind: kind,
    config,
    channel,
    edge,
    chatCapabilities,
  });
  const available = generation.available && delivery.available;
  const first = generation.available ? delivery : generation;
  return {
    available,
    reason: available ? null : first.reason,
    message: available ? null : first.message,
    generation,
    delivery,
  };
}

function decoderState(decoder, config) {
  let enabled = false;
  try {
    enabled =
      typeof decoder.enabled === "function"
        ? decoder.enabled(config) === true
        : decoder.enabled === true;
  } catch {
    enabled = false;
  }
  if (!enabled) {
    return { enabled: false, reason: decoder.disabledReason ?? "decoder_disabled" };
  }
  if (typeof decoder.validate === "function") {
    try {
      const result = decoder.validate(config);
      if (result === false) return { enabled: false, reason: "invalid_config" };
      if (typeof result === "string") return { enabled: false, reason: result };
    } catch {
      return { enabled: false, reason: "decoder_error" };
    }
  }
  return { enabled: true, reason: null };
}

function baseInputProviderReason(provider, config, budgetAvailable) {
  if (!config?.inputMedia) return "disabled";
  if (config.inputMedia.enabled !== true) return "disabled";
  const reason = configuredReason(provider, config, { requireEnabled: true });
  if (reason) return reason;
  return budgetReason(budgetAvailable, config);
}

/**
 * 输入解析/派生能力。`mime` 必须是可信检测结果（如资源服务检测出的 MIME），
 * `declaredExtension` 仅作说明，不能单独让某个解析器命中。
 */
export function inputCapability({
  capability = "typed",
  mediaKind = null,
  mime = null,
  declaredExtension = null,
  config = null,
  budgetAvailable = true,
  decoders = [],
} = {}) {
  const declaredIgnored =
    typeof declaredExtension === "string" && declaredExtension.length > 0;
  if (capability === "typed") {
    return availableResult({
      capability,
      mediaKind: "text",
      providerId: "typed",
      mode: "typed",
      paid: false,
      requiresConfirmation: false,
    });
  }
  const normalizedMime =
    typeof mime === "string" ? mime.trim().toLowerCase() : null;
  const matching = Array.isArray(decoders)
    ? decoders.filter(
        (decoder) =>
          decoder?.capability === capability &&
          (mediaKind === null || decoder.mediaKind === mediaKind || decoder.mediaKind === "any"),
      )
    : [];
  const mimeMatches = matching.filter(
    (decoder) =>
      normalizedMime !== null &&
      Array.isArray(decoder.supports) &&
      decoder.supports.includes(normalizedMime),
  );
  const enabledDecoder = mimeMatches.find(
    (decoder) => decoderState(decoder, config).enabled,
  );
  if (enabledDecoder) {
    return availableResult({
      capability,
      mediaKind: enabledDecoder.mediaKind,
      providerId: enabledDecoder.providerId ?? enabledDecoder.id,
      providerRevision: enabledDecoder.providerRevision ?? "1",
      mode: "decoder",
      paid: enabledDecoder.paid !== false,
      requiresConfirmation: true,
      declaredExtensionIgnored: declaredIgnored,
    });
  }
  if (!DECODER_CAPABILITIES.has(capability)) {
    return unavailableResult("invalid_media", {
      capability,
      declaredExtensionIgnored: declaredIgnored,
    });
  }
  if (capability === "vision" || capability === "asr") {
    const provider = config?.inputMedia?.[capability] ?? null;
    if (
      capability === "asr" &&
      normalizedMime !== null &&
      !PCM_WAV_MIMES.has(normalizedMime) &&
      mimeMatches.length === 0
    ) {
      return unavailableResult("unsupported_format", {
        capability,
        mediaKind: mediaKind ?? "audio",
        declaredExtensionIgnored: declaredIgnored,
      });
    }
    const reason = baseInputProviderReason(provider, config, budgetAvailable);
    if (reason) {
      return unavailableResult(reason, {
        capability,
        mediaKind: mediaKind ?? (capability === "asr" ? "audio" : "image"),
        declaredExtensionIgnored: declaredIgnored,
      });
    }
    return availableResult({
      capability,
      mediaKind: mediaKind ?? (capability === "asr" ? "audio" : "image"),
      providerId: `input-media-${capability}`,
      providerRevision: "1",
      mode: capability === "asr" ? "pcm-wav" : "vision",
      paid: true,
      requiresConfirmation: true,
      declaredExtensionIgnored: declaredIgnored,
    });
  }
  // OCR / 其他音频解码 / 视频理解只有注册且启用的解析器才可用。
  if (mimeMatches.length > 0) {
    const state = decoderState(mimeMatches[0], config);
    return unavailableResult(state.reason ?? "decoder_disabled", {
      capability,
      mediaKind: mimeMatches[0].mediaKind,
      declaredExtensionIgnored: declaredIgnored,
    });
  }
  if (normalizedMime === null && declaredIgnored) {
    // 只有发送者声明的扩展名，没有可信 MIME：不能据此启用解析器。
    return unavailableResult("unsupported_format", {
      capability,
      mediaKind,
      declaredExtensionIgnored: true,
    });
  }
  if (matching.length > 0) {
    return unavailableResult("unsupported_format", {
      capability,
      mediaKind,
      declaredExtensionIgnored: declaredIgnored,
    });
  }
  return unavailableResult("decoder_disabled", {
    capability,
    mediaKind,
    declaredExtensionIgnored: declaredIgnored,
  });
}

export class MediaCapabilityRegistry {
  #decoders = new Map();
  #chatCapabilities;

  constructor({ decoders = [], chatCapabilities = {} } = {}) {
    this.#chatCapabilities = { ...chatCapabilities };
    for (const decoder of Array.isArray(decoders) ? decoders : []) {
      this.registerDecoder(decoder);
    }
  }

  registerDecoder(descriptor = {}) {
    if (!descriptor || typeof descriptor !== "object") {
      throw new TypeError("媒体解析器描述必须是对象");
    }
    const id = String(descriptor.id ?? "").trim();
    if (!/^[A-Za-z0-9_.:-]{1,80}$/u.test(id)) {
      throw new TypeError("媒体解析器 id 无效");
    }
    const capability = String(descriptor.capability ?? "").trim();
    if (!DECODER_CAPABILITIES.has(capability)) {
      throw new TypeError(`媒体解析器 capability 无效：${capability}`);
    }
    const mediaKind = String(descriptor.mediaKind ?? "").trim();
    if (mediaKind !== "any" && !MEDIA_KINDS.has(mediaKind)) {
      throw new TypeError(`媒体解析器 mediaKind 无效：${mediaKind}`);
    }
    const supports = Array.isArray(descriptor.supports) ? descriptor.supports : [];
    const normalizedSupports = [];
    for (const item of supports) {
      const mime = String(item ?? "").trim().toLowerCase();
      if (!MIME_PATTERN.test(mime)) {
        throw new TypeError(`媒体解析器 supports 含无效 MIME：${item}`);
      }
      if (!normalizedSupports.includes(mime)) normalizedSupports.push(mime);
    }
    if (normalizedSupports.length === 0) {
      throw new TypeError("媒体解析器必须显式声明 supports MIME 列表");
    }
    const normalized = Object.freeze({
      ...descriptor,
      id,
      capability,
      mediaKind,
      supports: Object.freeze(normalizedSupports),
    });
    this.#decoders.set(id, normalized);
    return this.getDecoder(id);
  }

  getDecoder(id) {
    const decoder = this.#decoders.get(String(id));
    if (!decoder) return null;
    return { ...decoder, supports: [...decoder.supports] };
  }

  listDecoders() {
    return [...this.#decoders.values()].map((decoder) => ({
      ...decoder,
      supports: [...decoder.supports],
    }));
  }

  input(options = {}) {
    return inputCapability({ ...options, decoders: this.listDecoders() });
  }

  generation(options = {}) {
    return generationCapability(options);
  }

  delivery(options = {}) {
    return deliveryCapability({
      ...options,
      chatCapabilities: {
        ...this.#chatCapabilities,
        ...(options.chatCapabilities ?? {}),
      },
    });
  }

  generationForDelivery(options = {}) {
    return generationForDelivery({
      ...options,
      chatCapabilities: {
        ...this.#chatCapabilities,
        ...(options.chatCapabilities ?? {}),
      },
    });
  }

  describe({ config = null, channel = null, edge = null, mime = null } = {}) {
    return {
      inputs: {
        typed: this.input({ capability: "typed", config }),
        vision: this.input({ capability: "vision", mediaKind: "image", mime, config }),
        asr: this.input({ capability: "asr", mediaKind: "audio", mime, config }),
        ocr: this.input({ capability: "ocr", mediaKind: "image", mime, config }),
        videoUnderstanding: this.input({
          capability: "video_understanding",
          mediaKind: "video",
          mime,
          config,
        }),
      },
      generations: {
        image: this.generation({ kind: "image", config, channel }),
        audio: this.generation({ kind: "audio", config, channel }),
        video: this.generation({ kind: "video", config, channel }),
      },
      deliveries: {
        chat: {
          image: this.delivery({ target: "chat", mediaKind: "image", config, channel, edge }),
          audio: this.delivery({ target: "chat", mediaKind: "audio", config, channel, edge }),
          video: this.delivery({ target: "chat", mediaKind: "video", config, channel, edge }),
        },
        space: {
          image: this.delivery({ target: "space", mediaKind: "image", config, channel, edge }),
          audio: this.delivery({ target: "space", mediaKind: "audio", config, channel, edge }),
          video: this.delivery({ target: "space", mediaKind: "video", config, channel, edge }),
        },
      },
    };
  }
}

export function createMediaCapabilityRegistry(options) {
  return new MediaCapabilityRegistry(options);
}
