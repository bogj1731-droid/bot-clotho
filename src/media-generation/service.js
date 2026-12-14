/**
 * 生成媒体（图片/语音）的宿主服务。
 *
 * 边界：
 * - 默认关闭；只有 OneBot 会话、显式 provider 配置、显式单价与预算币种齐全
 *   时才允许真实付费请求。
 * - 候选媒体由当前轮的真实 access/sourceKeys 产生，只登记当前 route 可见的
 *   受控资源；不扩大受众，不把生成成功当成平台已发送。
 * - task/attempt 先落库再请求；4xx 明确未受理才释放预算，网络/超时/5xx 一律
 *   按未知保留预占，绝不自动重发。
 */
import { createHash, randomUUID } from "node:crypto";
import { conversationKeyFor, routeIdForEvent } from "../core/conversation.js";
import { deliveryCapability, generationCapability } from "../extensions/media-capabilities.js";
import { createMediaGenerationProvider, MediaGenerationProviderError } from "./provider.js";

const MAX_PROMPT_CHARS = 1000;
const DEFAULT_AUDIO_MAX_CHARS = 500;
const DEFAULT_RESOURCE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 60000;
const CAPABILITY_REASONS = Object.freeze({
  disabled: "生成媒体未启用",
  channel: "当前通道只支持文字；官方 QQ 不支持生成媒体外发",
  kind_disabled: "该类型生成未启用",
  missing_base_url: "缺少显式 provider baseUrl",
  missing_model: "缺少显式 model",
  missing_api_key: "缺少显式 apiKey",
  missing_price: "缺少显式单价，不能发起付费请求",
  missing_currency: "缺少预算币种，不能发起付费请求",
  no_budget: "宿主预算不可用",
});

function idFor(prefix) {
  return `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

function textLength(value) {
  return Array.from(String(value ?? "")).length;
}

function boundedTimeout(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(120000, Math.max(1000, Math.floor(ms)));
}

function normalizeProviderError(error) {
  if (error instanceof MediaGenerationProviderError) return error;
  return new MediaGenerationProviderError("network_error", "provider 调用失败", {
    retryable: true,
  });
}

function providerReason(provider, kind, config) {
  if (!provider || provider.enabled !== true) return "kind_disabled";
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

export class MediaGenerationService {
  #resources;
  #store;
  #provider;
  #budget;
  #logger;
  #now;

  constructor({
    resources,
    store,
    provider = createMediaGenerationProvider(),
    budget = null,
    logger = null,
    now = Date.now,
  }) {
    if (!resources || typeof resources.register !== "function") {
      throw new TypeError("MediaGenerationService 需要 resources");
    }
    if (!store || typeof store.createTask !== "function") {
      throw new TypeError("MediaGenerationService 需要 MediaGenerationStore");
    }
    if (!provider || typeof provider.generateImage !== "function") {
      throw new TypeError("MediaGenerationService 需要 provider");
    }
    this.#resources = resources;
    this.#store = store;
    this.#provider = provider;
    this.#budget = budget;
    this.#logger = logger;
    this.#now = now;
  }

  #log(message) {
    try {
      this.#logger?.warn?.(message);
    } catch {
      // 日志失败不影响主流程。
    }
  }

  #nowMs() {
    const value = Number(this.#now());
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("now() 必须返回非负安全整数 UTC 毫秒");
    }
    return value;
  }

  capabilities({ config, channel }) {
    const media = config?.mediaGeneration ?? {};
    const base = media.enabled === true && channel === "onebot";
    const budgetOk = Boolean(this.#budget) && Boolean(config?.budget?.currency);
    const check = (kind) => {
      if (!base) {
        return {
          available: false,
          reason: media.enabled === true ? "channel" : "disabled",
          message: CAPABILITY_REASONS[media.enabled === true ? "channel" : "disabled"],
        };
      }
      const provider = media[kind] ?? {};
      const reason = providerReason(provider, kind, config);
      if (reason) {
        return { available: false, reason, message: CAPABILITY_REASONS[reason] };
      }
      if (!budgetOk) {
        return {
          available: false,
          reason: this.#budget ? "missing_currency" : "no_budget",
          message: CAPABILITY_REASONS[this.#budget ? "missing_currency" : "no_budget"],
        };
      }
      return { available: true, reason: null, message: null };
    };
    const image = check("image");
    const audio = check("audio");
    const videoCheck = generationCapability({
      kind: "video",
      config,
      channel,
      budgetAvailable: budgetOk,
    });
    const video = {
      available: videoCheck.available,
      reason: videoCheck.reason,
      message: videoCheck.message,
    };
    return {
      enabled: base,
      image,
      audio,
      video,
      available: image.available || audio.available || video.available,
    };
  }

  recover() {
    return this.#store.recover();
  }

  #sourceKeys(access, provided) {
    const keys = Array.isArray(provided)
      ? provided
      : Array.isArray(access?.sourceKeys)
        ? access.sourceKeys
        : [];
    return [...new Set(keys.filter((key) => typeof key === "string" && key))];
  }

  async #run({ kind, event, access, config, sourceKeys, signal, turnId, prompt, text }) {
    if (!event || !access) {
      return { ok: false, code: "no_access", accepted: false, error: "当前没有生成媒体的授权。" };
    }
    if (event.channel !== "onebot") {
      return {
        ok: false,
        code: "unsupported_channel",
        accepted: false,
        error: "当前通道只支持文字；生成媒体只能通过 OneBot 发送。",
      };
    }
    const capability = this.capabilities({ config, channel: event.channel })[kind];
    if (!capability.available) {
      return {
        ok: false,
        code: capability.reason,
        accepted: false,
        error: capability.message,
      };
    }
    const providerConfig = config.mediaGeneration[kind];
    const keys = this.#sourceKeys(access, sourceKeys);
    if (keys.length === 0) {
      return {
        ok: false,
        code: "no_source",
        accepted: false,
        error: "本轮没有可用的来源授权，不能登记生成资源。",
      };
    }
    const routeId = String(access.routeId ?? routeIdForEvent(event));
    const botAccountId =
      event.botAccountId ?? access.route?.botAccountId ?? access.route?.botId ?? null;
    const conversationKey =
      typeof event.conversationKey === "string" && event.conversationKey
        ? event.conversationKey
        : conversationKeyFor(event);
    const now = this.#nowMs();
    const timeoutMs = boundedTimeout(providerConfig.timeoutMs);
    const taskId = idFor("mgt");
    const attemptId = idFor("mga");
    const requestId = `media-generation:${taskId}:1`;
    const price = providerConfig.priceMicrosPerRequest;
    const resourceTtlMs = Number.isSafeInteger(config.mediaGeneration.resourceTtlMs)
      ? config.mediaGeneration.resourceTtlMs
      : DEFAULT_RESOURCE_TTL_MS;
    // 同一真实互动轮（宿主 ledger event）内，同类生成一旦已开始/受理/回执未知，
    // 就不能再创建新的付费 attempt；turnId 只取宿主事实，模型不能伪造。
    const trustedTurnId =
      typeof turnId === "string" && turnId.trim()
        ? turnId.trim()
        : typeof event.ledgerEventId === "string" && event.ledgerEventId.trim()
          ? event.ledgerEventId.trim()
          : null;
    if (trustedTurnId) {
      const existing = this.#store.findByTurn({ routeId, turnId: trustedTurnId, kind });
      if (
        existing &&
        ["pending", "accepted", "unknown", "succeeded"].includes(existing.status)
      ) {
        return {
          ok: false,
          code: existing.status === "succeeded" ? "generated" : "unknown",
          accepted: true,
          duplicate: true,
          taskId: existing.taskId,
          ...(existing.resourceId
            ? {
                resource: {
                  id: existing.resourceId,
                  kind,
                  visibility: "route",
                  routeId,
                },
              }
            : {}),
          error: "同一轮已发起过同类生成，本次不重复付费。",
        };
      }
    }

    this.#store.createTask({
      taskId,
      routeId,
      botAccountId,
      conversationKey,
      turnId: trustedTurnId,
      kind,
      provider: "openai-compatible",
      model: providerConfig.model,
      promptHash:
        kind === "image"
          ? createHash("sha256").update(prompt).digest("hex").slice(0, 32)
          : null,
      promptChars: kind === "image" ? textLength(prompt) : null,
      sourceKeys: keys,
      inputVersion: Number(access.versions?.input) || 0,
      accessVersion: Number(access.versions?.access ?? access.version) || 0,
      expiresAt: now + Math.max(timeoutMs * 2, 30000),
    });
    this.#store.createAttempt({
      attemptId,
      taskId,
      ordinal: 1,
      requestId,
      provider: "openai-compatible",
      model: providerConfig.model,
    });

    let outcome;
    try {
      outcome = await this.#budget.run(
        {
          requestId,
          bucket: "media",
          routeId,
          turnId: trustedTurnId ?? undefined,
          currency: config.budget.currency,
          reservedMicros: price,
          reservedTokens: null,
        },
        async () => {
          this.#store.markAccepted(taskId, attemptId);
          try {
            const result =
              kind === "image"
                ? await this.#provider.generateImage({
                    baseUrl: providerConfig.baseUrl,
                    apiKey: providerConfig.apiKey,
                    model: providerConfig.model,
                    prompt,
                    size: providerConfig.size,
                    timeoutMs,
                    signal,
                  })
                : await this.#provider.synthesizeSpeech({
                    baseUrl: providerConfig.baseUrl,
                    apiKey: providerConfig.apiKey,
                    model: providerConfig.model,
                    input: text,
                    voice: providerConfig.voice,
                    format: providerConfig.format,
                    timeoutMs,
                    signal,
                  });
            return { ok: true, result };
          } catch (error) {
            return { ok: false, error: normalizeProviderError(error) };
          }
        },
        {
          settlement: (result) => {
            if (!result.ok) {
              const error = result.error;
              if (error.definitelyNotAccepted === true) return { confirmedNotAccepted: true };
              if (error.code === "late") {
                return {
                  usage: {
                    kind,
                    outcome: "unknown",
                    providerStatus: error.status ?? null,
                  },
                  actualTokens: null,
                  actualMicros: price,
                };
              }
              return {
                usage: {
                  kind,
                  outcome: "unknown",
                  providerStatus: error.status ?? null,
                },
                actualTokens: null,
                actualMicros: null,
              };
            }
            return {
              usage: {
                kind,
                estimated: true,
                outputBytes: result.result.bytes.length,
                ...(kind === "audio" ? { inputChars: textLength(text) } : {}),
              },
              actualTokens: null,
              actualMicros: price,
            };
          },
        },
      );
    } catch (error) {
      this.#store.markFailed(taskId, attemptId, {
        errorCode: error?.code === "BUDGET_DENIED" ? "budget_denied" : "budget_error",
      });
      this.#log(`生成媒体预算被拒绝：${error?.message ?? error}`);
      return {
        ok: false,
        code: "budget_denied",
        accepted: false,
        error: "预算/频率限制未通过，未发起生成。",
        taskId,
      };
    }

    if (!outcome.ok) {
      const error = outcome.error;
      if (error.code === "late") {
        this.#store.markUnknown(taskId, attemptId, { errorCode: "late_after_abort" });
        this.#store.recordUsage({
          usageId: idFor("mgu"),
          taskId,
          attemptId,
          kind,
          currency: config.budget.currency,
          inputChars: kind === "audio" ? textLength(text) : null,
          outputBytes: null,
          estimated: true,
          priceMicros: price,
          actualMicros: price,
          providerUsage: null,
        });
        return {
          ok: false,
          code: "late",
          accepted: true,
          taskId,
          providerStatus: error.status ?? null,
          error: "生成结果晚于本轮取消，已保留真实费用，不能附到本条回复。",
        };
      }
      if (error.definitelyNotAccepted === true) {
        this.#store.markFailed(taskId, attemptId, {
          httpStatus: error.status,
          errorCode: error.code,
        });
        return {
          ok: false,
          code: error.code,
          accepted: false,
          taskId,
          providerStatus: error.status,
          error: "生成请求未被 provider 受理。",
        };
      }
      this.#store.markUnknown(taskId, attemptId, {
        httpStatus: error.status,
        errorCode: error.code,
      });
      return {
        ok: false,
        code: "unknown",
        accepted: true,
        taskId,
        providerStatus: error.status,
        error: "生成请求状态未知；不会自动重发，费用按真实回执保留。",
      };
    }

    if (signal?.aborted) {
      this.#store.markUnknown(taskId, attemptId, { errorCode: "late_after_abort" });
      this.#store.recordUsage({
        usageId: idFor("mgu"),
        taskId,
        attemptId,
        kind,
        currency: config.budget.currency,
        inputChars: kind === "audio" ? textLength(text) : null,
        outputBytes: outcome.result.bytes.length,
        estimated: true,
        priceMicros: price,
        actualMicros: price,
        providerUsage: outcome.result.usage ?? null,
      });
      return {
        ok: false,
        code: "late",
        accepted: true,
        taskId,
        error: "本轮已取消，生成结果不再挂到新回复；真实费用保留。",
      };
    }

    try {
      const registered = await this.#resources.register({
        bytes: Buffer.from(outcome.result.bytes),
        kind,
        mime: outcome.result.mime,
        owner: "generation",
        visibility: "route",
        routeId,
        sourceKeys: keys,
        ttlMs: resourceTtlMs,
        metadata: {
          generated: true,
          provider: "openai-compatible",
          model: providerConfig.model,
          originType: "generation",
          taskId,
        },
      });
      if (!registered?.ok) {
        this.#store.markFailed(taskId, attemptId, {
          errorCode: `resource_${registered?.reason ?? "rejected"}`,
        });
        this.#store.recordUsage({
          usageId: idFor("mgu"),
          taskId,
          attemptId,
          kind,
          currency: config.budget.currency,
          inputChars: kind === "audio" ? textLength(text) : null,
          outputBytes: outcome.result.bytes.length,
          estimated: true,
          priceMicros: price,
          actualMicros: price,
          providerUsage: outcome.result.usage ?? null,
        });
        return {
          ok: false,
          code: "resource_rejected",
          accepted: true,
          taskId,
          error: "生成结果未通过本地资源校验，未挂到回复；真实费用保留。",
        };
      }
      this.#store.markSucceeded(taskId, attemptId, {
        resourceId: registered.id,
        providerRequestId: outcome.result.providerRequestId,
        httpStatus: 200,
      });
      this.#store.recordUsage({
        usageId: idFor("mgu"),
        taskId,
        attemptId,
        kind,
        currency: config.budget.currency,
        inputChars: kind === "audio" ? textLength(text) : null,
        outputBytes: outcome.result.bytes.length,
        estimated: true,
        priceMicros: price,
        actualMicros: price,
        providerUsage: outcome.result.usage ?? null,
      });
      return {
        ok: true,
        code: "generated",
        accepted: true,
        taskId,
        resource: {
          id: registered.id,
          kind,
          visibility: "route",
          routeId,
        },
      };
    } catch (error) {
      this.#store.markFailed(taskId, attemptId, { errorCode: "resource_error" });
      this.#log(`生成资源登记失败：${error?.message ?? error}`);
      return {
        ok: false,
        code: "resource_error",
        accepted: true,
        taskId,
        error: "生成结果登记失败，未挂到回复；真实费用保留。",
      };
    }
  }

  async generateImage({ event, access, prompt, config, signal = null, sourceKeys = null, turnId = null }) {
    const text = String(prompt ?? "").trim();
    if (!text || textLength(text) > MAX_PROMPT_CHARS) {
      return {
        ok: false,
        code: "invalid_input",
        accepted: false,
        error: `图片 prompt 必须为 1..${MAX_PROMPT_CHARS} 字符。`,
      };
    }
    return this.#run({
      kind: "image",
      event,
      access,
      config,
      sourceKeys,
      signal,
      turnId,
      prompt: text,
    });
  }

  async synthesizeSpeech({ event, access, text, config, signal = null, sourceKeys = null, turnId = null }) {
    const phrases = String(text ?? "");
    if (!phrases.trim() || textLength(phrases) > this.#audioMaxChars(config)) {
      return {
        ok: false,
        code: "invalid_input",
        accepted: false,
        error: `语音文本必须为 1..${this.#audioMaxChars(config)} 字符。`,
      };
    }
    return this.#run({
      kind: "audio",
      event,
      access,
      config,
      sourceKeys,
      signal,
      turnId,
      text: phrases,
    });
  }

  /**
   * 视频生成预检（阶段 11-Media）：默认关闭，且必须在发起付费 provider
   * 请求之前确认目标平台确实支持视频投递——平台不支持时生成前拒绝。
   * 真正的异步任务（start/poll/cancel/expire）由 MediaJobService 受理；
   * 本方法不调用 provider、不预占预算、不落任务，不记 sent/published。
   */
  async generateVideo({
    event,
    access,
    prompt,
    config,
    target = "chat",
    edge = null,
    signal = null,
    sourceKeys = null,
    turnId = null,
  }) {
    const text = String(prompt ?? "").trim();
    if (!text || textLength(text) > MAX_PROMPT_CHARS) {
      return {
        ok: false,
        code: "invalid_input",
        accepted: false,
        error: `视频 prompt 必须为 1..${MAX_PROMPT_CHARS} 字符。`,
      };
    }
    if (!event || !access) {
      return {
        ok: false,
        code: "no_access",
        accepted: false,
        error: "当前没有生成媒体的授权。",
      };
    }
    if (event.channel !== "onebot") {
      return {
        ok: false,
        code: "unsupported_channel",
        accepted: false,
        error: "当前通道只支持文字；生成媒体只能通过 OneBot 发送。",
      };
    }
    const capability = generationCapability({
      kind: "video",
      config,
      channel: event.channel,
      budgetAvailable: Boolean(this.#budget),
    });
    if (!capability.available) {
      return {
        ok: false,
        code: capability.reason,
        accepted: false,
        error: capability.message,
      };
    }
    const delivery = deliveryCapability({
      target,
      mediaKind: "video",
      config,
      channel: event.channel,
      edge,
    });
    if (!delivery.available) {
      return {
        ok: false,
        code: delivery.reason,
        accepted: false,
        error: delivery.message,
        platformReason: delivery.platformReason ?? null,
      };
    }
    return {
      ok: false,
      code: "async_job_required",
      accepted: false,
      error: "视频生成为异步任务，需由 MediaJobService 受理；本次未发起 provider 请求，也未记 sent/published。",
      sourceKeys: Array.isArray(sourceKeys) ? sourceKeys.length : 0,
      turnId: turnId ?? null,
      signal: signal ? "provided" : null,
    };
  }

  #audioMaxChars(config) {
    const max = Number(config?.mediaGeneration?.audio?.maxChars);
    return Number.isSafeInteger(max) && max >= 1 && max <= 2000
      ? max
      : DEFAULT_AUDIO_MAX_CHARS;
  }
}

export function createMediaGenerationService(options) {
  return new MediaGenerationService(options);
}
