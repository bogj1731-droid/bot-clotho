// 生成侧工具：工具清单、参数校验与受控执行。
// 只做“本回合之内”的装配与读操作；平台外发（like/publish_qzone）必须经
// 调用方注入的 planAction（Engine → Stage3Hub 受检查计划）执行，并在拿到
// 真实回执后才算成功。

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "recall",
      description:
        "当你不确定过去的事、缺少记忆，或用户追问以前说过什么、约定、偏好时，用简短关键词搜索当前会话。默认先搜长期记忆，没命中再搜当前会话聊天记录，仍未命中就必须承认忘记，不能编造。不要用它搜索其他用户或群。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", minLength: 1, maxLength: 200 },
          source: {
            type: "string",
            enum: ["auto", "memory", "history"],
            default: "auto",
          },
          limit: { type: "integer", minimum: 1, maximum: 20, default: 10 },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description:
        "在你确实不知道、需要最新外部信息，或用户明确要求搜索时，搜索公开网页。不要用于闲聊、情绪、玩笑、观点、私人往事，或本地记忆能回答的问题。群聊只有用户明确说“搜一下/查一下”等才可用。搜索完成后直接给最终答复，不要向用户播报搜索过程。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", minLength: 1, maxLength: 128 },
          count: { type: "integer", minimum: 1, maximum: 10 },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description:
        "抓取一个公开网页的正文。只在搜索摘要不够、用户明确要求查看某个网页，或需要核对原文时使用。只能抓取 HTTP/HTTPS 地址，不要抓取登录页或私密链接。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: { type: "string", minLength: 1, maxLength: 8192 },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remember",
      description: "保存一条用户明确希望长期记住的信息。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string", minLength: 1, maxLength: 2000 },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_face",
      description: "向当前会话发送一个 QQ 表情编号。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          faceId: { type: "integer", minimum: 0, maximum: 5000 },
        },
        required: ["faceId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_image",
      description: "把一张 HTTPS 图片加入本次回复。仅支持 local 和 OneBot 通道。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          url: { type: "string", pattern: "^https://" },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "generate_image",
      description:
        "按用户明确要求生成一张图片并加入本轮回复。只有宿主显式启用生成能力、且当前是 local/OneBot 会话时可用；不要用它发送任意图片链接或绕过已有表情资源。生成成功不等于平台已送达。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          prompt: { type: "string", minLength: 1, maxLength: 1000 },
        },
        required: ["prompt"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "send_voice",
      description:
        "按用户明确要求，把一段简短文字合成为语音并加入本轮回复。只有宿主显式启用语音合成、且当前是 local/OneBot 会话时可用；文字必须保持用户要说的原意，不要加戏。生成成功不等于平台已送达。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string", minLength: 1, maxLength: 2000 },
        },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "like",
      description: "通过 OneBot 点赞指定 QQ 用户。仅 onebot 通道可用。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          userId: { type: "string", pattern: "^[0-9]+$" },
          times: { type: "integer", minimum: 1, maximum: 10, default: 1 },
        },
        required: ["userId"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "publish_qzone",
      description: "发布一条 QQ 空间动态。只在当前会话拥有外部操作权限时使用。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          text: { type: "string", minLength: 1, maxLength: 5000 },
          images: {
            type: "array",
            maxItems: 4,
            items: { type: "string", pattern: "^https://" },
          },
        },
        required: ["text"],
      },
    },
  },
];

const WEB_TOOL_NAMES = new Set(["web_search", "web_fetch"]);

export function isWebTool(name) {
  return WEB_TOOL_NAMES.has(name);
}

export function cancelledError() {
  const error = new Error("操作已取消");
  error.name = "BatchCancelledError";
  error.code = "CANCELLED";
  return error;
}

export function isCancelled(error, signal) {
  return Boolean(signal?.aborted) || error?.code === "CANCELLED";
}

function stickerTool() {
  return {
    type: "function",
    function: {
      name: "send_sticker",
      description:
        "在气氛自然合适时发送一张本地收藏的表情包。主动发表情前先调用 sticker_catalog 获取全部标签，再从标签里选 mood；对方发来表情包或用户明确要表情时可以直接发送。一次回复只发一张，不要连续刷屏。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          mood: { type: "string", minLength: 1, maxLength: 30 },
          id: { type: "string", minLength: 1, maxLength: 40 },
        },
      },
    },
  };
}

function stickerCatalogTool() {
  return {
    type: "function",
    function: {
      name: "sticker_catalog",
      description:
        "获取本地表情库的全部标签。准备主动发表情时先调用它，再从返回的标签里挑一个作为 send_sticker 的 mood。不需要发表情时不要调用。",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
  };
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function validHttpsUrl(value) {
  if (typeof value !== "string") return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function validHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return (
      ["http:", "https:"].includes(parsed.protocol) &&
      Boolean(parsed.host) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function validHttpsList(values, max) {
  return (
    Array.isArray(values) &&
    values.length <= max &&
    values.every(validHttpsUrl)
  );
}

export function validateToolArguments(name, args) {
  if (!isPlainObject(args)) throw new TypeError("工具参数必须是对象");
  if (name === "recall") {
    if (typeof args.query !== "string" || !args.query.trim() || args.query.length > 200) {
      throw new TypeError("recall.query 必须为 1..200 字符");
    }
    const source = args.source ?? "auto";
    if (!["auto", "memory", "history"].includes(source)) {
      throw new TypeError("recall.source 必须是 auto、memory 或 history");
    }
    const limit = args.limit ?? 10;
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new TypeError("recall.limit 必须是 1..20 的整数");
    }
    return { query: args.query.trim(), source, limit };
  }
  if (name === "web_search") {
    if (
      typeof args.query !== "string" ||
      !args.query.trim() ||
      Array.from(args.query.trim()).length > 128
    ) {
      throw new TypeError("web_search.query 必须为 1..128 字符");
    }
    const count = args.count ?? 5;
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw new TypeError("web_search.count 必须是 1..10 的整数");
    }
    return { query: args.query.trim(), count };
  }
  if (name === "web_fetch") {
    if (
      typeof args.url !== "string" ||
      !args.url.trim() ||
      args.url.length > 8192 ||
      !validHttpUrl(args.url.trim())
    ) {
      throw new TypeError("web_fetch.url 必须是合法的 HTTP/HTTPS 地址");
    }
    return { url: args.url.trim() };
  }
  if (name === "remember") {
    if (typeof args.text !== "string" || !args.text.trim() || args.text.length > 2000) {
      throw new TypeError("remember.text 必须为 1..2000 字符");
    }
    return { text: args.text.trim() };
  }
  if (name === "send_face") {
    if (!Number.isInteger(args.faceId) || args.faceId < 0 || args.faceId > 5000) {
      throw new TypeError("send_face.faceId 必须是 0..5000 的整数");
    }
    return { faceId: args.faceId };
  }
  if (name === "send_image") {
    if (!validHttpsUrl(args.url)) {
      throw new TypeError("send_image.url 必须是合法 HTTPS URL");
    }
    return { url: args.url };
  }
  if (name === "generate_image") {
    if (
      typeof args.prompt !== "string" ||
      !args.prompt.trim() ||
      args.prompt.length > 1000
    ) {
      throw new TypeError("generate_image.prompt 必须为 1..1000 字符");
    }
    return { prompt: args.prompt.trim() };
  }
  if (name === "send_voice") {
    if (
      typeof args.text !== "string" ||
      !args.text.trim() ||
      args.text.length > 2000
    ) {
      throw new TypeError("send_voice.text 必须为 1..2000 字符");
    }
    return { text: args.text.trim() };
  }
  if (name === "sticker_catalog") {
    return {};
  }
  if (name === "send_sticker") {
    const result = {};
    if (args.mood !== undefined) {
      if (typeof args.mood !== "string" || !args.mood.trim() || args.mood.length > 30) {
        throw new TypeError("send_sticker.mood 必须为 1..30 字符");
      }
      result.mood = args.mood.trim();
    }
    if (args.id !== undefined) {
      if (typeof args.id !== "string" || !args.id.trim() || args.id.length > 40) {
        throw new TypeError("send_sticker.id 必须为 1..40 字符");
      }
      result.id = args.id.trim();
    }
    return result;
  }
  if (name === "like") {
    const times = args.times ?? 1;
    if (
      typeof args.userId !== "string" ||
      !/^\d+$/.test(args.userId.trim()) ||
      !Number.isInteger(times) ||
      times < 1 ||
      times > 10
    ) {
      throw new TypeError("like 参数无效");
    }
    return { userId: args.userId.trim(), times };
  }
  if (name === "publish_qzone") {
    if (typeof args.text !== "string" || !args.text.trim() || args.text.length > 5000) {
      throw new TypeError("publish_qzone.text 必须为 1..5000 字符");
    }
    const images = args.images ?? [];
    if (!validHttpsList(images, 4)) {
      throw new TypeError("publish_qzone.images 必须是最多 4 个 HTTPS URL");
    }
    return { text: args.text.trim(), images: [...images] };
  }
  throw new TypeError(`未知工具：${name}`);
}

// 角色可见的工具清单由通道/配置决定；scope?.webSearch 为 Hub 预算内实现。
export function resolveTools({
  event,
  config,
  scope = null,
  stickers = null,
  webSearch = null,
  generation = null,
}) {
  if (!isPlainObject(event) || !isPlainObject(config)) {
    throw new TypeError("resolveTools 需要合法的 event 与 config");
  }
  const webSearchProvider = scope?.webSearch ?? webSearch;
  const webSearchEnabled =
    Boolean(webSearchProvider) && config?.webSearch?.enabled !== false;
  let generationCapabilities = null;
  if (generation && typeof generation.capabilities === "function") {
    try {
      generationCapabilities = generation.capabilities({
        config,
        channel: event.channel,
      });
    } catch {
      generationCapabilities = null;
    }
  }
  const tools = TOOL_DEFINITIONS.filter((tool) => {
    if (tool.function.name === "send_face") {
      return event.channel === "local" || event.channel === "onebot";
    }
    // 阶段 5 A5：send_image 只接受模型给的任意 HTTPS URL，当前没有可信的
    // 资源解析/登记边界能证明它属于本会话；先不再广告，运行时也明确拒绝。
    if (tool.function.name === "send_image") return false;
    // 生成工具只在宿主显式配置了对应能力且当前通道可送达时广告。
    if (tool.function.name === "generate_image") {
      return generationCapabilities?.image?.available === true;
    }
    if (tool.function.name === "send_voice") {
      return generationCapabilities?.audio?.available === true;
    }
    if (tool.function.name === "like") return event.channel === "onebot";
    if (tool.function.name === "publish_qzone") return event.channel !== "qq";
    if (tool.function.name === "web_search") {
      return webSearchEnabled && config?.webSearch?.searchEnabled !== false;
    }
    if (tool.function.name === "web_fetch") {
      return webSearchEnabled && config?.webSearch?.fetchEnabled !== false;
    }
    return true;
  });
  if (
    stickers &&
    (event.channel === "local" || event.channel === "onebot") &&
    config?.stickers?.enabled !== false
  ) {
    tools.push(stickerCatalogTool(), stickerTool());
  }
  return tools;
}

// 一回合之内的工具执行器。只持有本回合状态，不写历史、不写关系分、
// 不直接调用平台；like/publish_qzone 交给宿主注入的 planAction。
export function createToolRuntime({
  event,
  config,
  access = null,
  signal = null,
  conversationKey,
  stickers = null,
  webSearch = null,
  readAllowed = true,
  explicitWebSearch = true,
  incomingSticker = false,
  explicitSticker = false,
  limits = {},
  execution = { attempted: false, succeeded: false },
  sourceSnapshot = null,
  generation = null,
  sourceKeys = [],
  weakMedia = false,
  hooks = {},
}) {
  if (!isPlainObject(event) || !isPlainObject(config)) {
    throw new TypeError("createToolRuntime 需要合法的 event 与 config");
  }
  const maxToolCalls = Number.isInteger(limits.maxToolCalls)
    ? limits.maxToolCalls
    : 6;
  const maxWebCalls = Number.isInteger(limits.maxWebCalls) ? limits.maxWebCalls : 4;
  const state = {
    toolCalls: 0,
    webCalls: 0,
    recallUsed: false,
    webUsed: false,
    stickerSent: false,
    stickerCatalogLoaded: false,
    rememberedThisTurn: false,
    faces: [],
    images: [],
    // media 与 images 平行：只有经过授权入口（表情库 claim）的图片才带
    // resource 引用；旧发送器继续读 images，表达计划优先读 media。
    media: [],
    generatedMedia: { image: 0, audio: 0 },
    actionResults: [],
    // 04：工具只声明动作/候选材料，由 Coordinator 在生成后提交或执行；
    // 工具本身没有 transport/历史/存储写入入口。
    actions: [],
    candidates: { memory: [] },
    toolTrace: [],
    sourceSnapshot,
    execution,
  };

  async function runWeb(call, args) {
    if (!webSearch || config.webSearch?.enabled === false) {
      throw new Error("联网搜索未启用或不可用");
    }
    if (call.name === "web_search" && config.webSearch?.searchEnabled === false) {
      throw new Error("联网 Search 已关闭");
    }
    if (call.name === "web_fetch" && config.webSearch?.fetchEnabled === false) {
      throw new Error("联网 Fetch 已关闭");
    }
    if (event.scope === "group" && !explicitWebSearch) {
      throw new Error("群聊里只有用户明确要求搜索时才联网");
    }
    if (call.name === "web_search") {
      const configuredMax = Number.isInteger(config.webSearch?.maxResults)
        ? config.webSearch.maxResults
        : 5;
      const result = await webSearch.search({
        query: args.query,
        count: Math.min(args.count, configuredMax),
        oriQuestion: event.text,
        signal,
      });
      return result.found
        ? result
        : {
            ...result,
            hint: "没有搜到相关结果。请如实说没查到，不要猜测或编造。",
          };
    }
    return webSearch.fetch({ url: args.url, signal });
  }

  async function executeTool(call) {
    if (signal?.aborted) throw cancelledError();
    const name = call?.name;
    if (state.toolCalls >= maxToolCalls) {
      throw new Error(`本轮工具调用次数已达上限（${maxToolCalls}）`);
    }
    state.toolCalls += 1;
    const args = validateToolArguments(name, call?.arguments);
    if (isWebTool(name)) {
      state.webUsed = true;
      if (state.webCalls >= maxWebCalls) {
        throw new Error(`本轮联网调用次数已达上限（${maxWebCalls}）`);
      }
      state.webCalls += 1;
      return runWeb(call, args);
    }
    if (name === "recall") {
      state.recallUsed = true;
      if (typeof hooks.recall !== "function") throw new Error("当前不可搜索记忆");
      const content = await hooks.recall(args);
      if (content && typeof content === "object" && content.__sourceSnapshot) {
        if (typeof hooks.mergeEvidence === "function") {
          state.sourceSnapshot = hooks.mergeEvidence(
            state.sourceSnapshot,
            content.__sourceSnapshot,
          );
        }
      }
      // 03 回忆服务把完整宿主结果（id/rev/路径/证据组）保存在不可枚举的
      // __recallView 内；给模型的始终是受限视图（短文本、角色、时态、why）。
      // 旧 engine/自定义 hook 没有 __recallView 时保持原样回传，兼容旧调用。
      if (content && typeof content === "object" && content.__recallView) {
        return content.__recallView;
      }
      return content;
    }
    if (name === "remember") {
      if (typeof hooks.remember !== "function") {
        return { ok: false, error: "当前没有写入记忆的权限。" };
      }
      const result = await hooks.remember({ args, readAllowed });
      state.rememberedThisTurn = Boolean(result?.remembered);
      if (result?.noted) state.actionResults.push("已写入一条长期记忆。");
      // 04 候选模式：生成阶段只登记候选，提交阶段由服务经权限复核后写入；
      // 不得在生成中用 actionResults 声称“已写入”。
      if (result?.candidate) {
        state.candidates.memory.push({
          type: "remember",
          text: args.text,
          access: result.candidate.access ?? null,
          sourceSnapshot: state.sourceSnapshot,
          status: "candidate",
        });
        if (!result.noted) state.actionResults.push("已记录一条待提交的长期记忆候选。");
      }
      return result?.content ?? { ok: false, error: "记忆写入没有返回结果。" };
    }
    if (name === "send_face") {
      if (event.channel !== "local" && event.channel !== "onebot") {
        throw new Error("当前通道不支持发送表情");
      }
      state.faces.push(args.faceId);
      state.actionResults.push(`已加入本次回复：表情 ${args.faceId}。`);
      return { ok: true, appliedToReply: true, faceId: args.faceId };
    }
    if (name === "send_image") {
      if (event.channel !== "local" && event.channel !== "onebot") {
        throw new Error("当前通道不支持发送图片");
      }
      // 不新增任意 URL 下载器，也不把裸 URL 传给发送器；无法证明资源归属
      // 时明确拒绝，让模型改用已授权的表情库或只发文字。
      return {
        ok: false,
        appliedToReply: false,
        reason: "untrusted_media_url",
        error: "当前只能发送已授权的本地表情资源，不能发送任意图片链接。",
      };
    }
    if (name === "generate_image" || name === "send_voice") {
      const kind = name === "generate_image" ? "image" : "audio";
      // 未确认的 ASR/视觉提取是弱上下文，不能因为模型“看到”它就直接付费
      // 生成或外发媒体；确认后同一来源才恢复。
      if (weakMedia === true) {
        return {
          ok: false,
          appliedToReply: false,
          reason: "weak_media",
          error: "本轮含未确认的媒体派生，不能生成或外发媒体。",
        };
      }
      if (!generation || typeof generation.capabilities !== "function") {
        throw new Error("生成媒体能力未配置");
      }
      const capabilities = generation.capabilities({
        config,
        channel: event.channel,
      });
      const capability = capabilities?.[kind];
      if (capability?.available !== true) {
        return {
          ok: false,
          appliedToReply: false,
          reason: capability?.reason ?? "generation_unavailable",
          error: capability?.message ?? "当前不能生成这类媒体。",
        };
      }
      if (state.generatedMedia[kind] >= 1) {
        return {
          ok: false,
          appliedToReply: false,
          reason: "turn_limit",
          error:
            kind === "image"
              ? "本次回复已经生成过一张图片，不能重复生成。"
              : "本次回复已经生成过一段语音，不能重复生成。",
        };
      }
      if (!access) throw new Error("当前缺少会话授权，不能生成媒体");
      const keys = Array.isArray(sourceKeys)
        ? sourceKeys.filter((key) => typeof key === "string" && key.trim() !== "")
        : [];
      if (keys.length === 0) {
        return {
          ok: false,
          appliedToReply: false,
          reason: "no_source_keys",
          error: "当前轮没有可继承的来源授权，不能生成或发送媒体。",
        };
      }
      const result =
        kind === "image"
          ? await generation.generateImage({
              event,
              access,
              prompt: args.prompt,
              config,
              signal,
              sourceKeys: keys,
              turnId: hooks.turnId ?? null,
            })
          : await generation.synthesizeSpeech({
              event,
              access,
              text: args.text,
              config,
              signal,
              sourceKeys: keys,
              turnId: hooks.turnId ?? null,
            });
      if (!result?.ok) {
        const reason = result?.code ?? "generation_failed";
        const message =
          reason === "unknown"
            ? "生成请求结果未知，已保留真实费用记录；不能自动重试。"
            : reason === "late"
              ? "生成结果晚于本轮取消，已保留真实费用，不能附到本条回复。"
              : "媒体生成没有成功。";
        state.actionResults.push(message);
        return {
          ok: false,
          appliedToReply: false,
          reason,
          accepted: result?.accepted === true,
          error: message,
        };
      }
      state.generatedMedia[kind] += 1;
      state.media.push({ resource: result.resource });
      state.actionResults.push(
        kind === "image"
          ? "已生成一张图片，将随本条回复发送。"
          : "已生成一段语音，将随本条回复发送。",
      );
      return {
        ok: true,
        appliedToReply: true,
        kind,
        resourceId: result.resource?.id ?? null,
        taskStatus: "generated",
        hint: "生成成功不等于平台已送达；不要重复调用同一生成工具。",
      };
    }
    if (name === "sticker_catalog") {
      if (!stickers || typeof stickers.allTags !== "function") {
        throw new Error("本地表情库不可用");
      }
      const catalog = await stickers.allTags({ access });
      state.stickerCatalogLoaded = true;
      return {
        ok: true,
        count: catalog.count,
        tags: catalog.tags,
        hint: "从这些标签里挑一个作为 mood，再调用 send_sticker。",
      };
    }
    if (name === "send_sticker") {
      if (event.channel !== "local" && event.channel !== "onebot") {
        throw new Error("当前通道不支持发送表情包");
      }
      if (state.images.length >= 4) {
        throw new Error("本次回复最多加入 4 张图片");
      }
      if (state.stickerSent) throw new Error("本次回复已经发过表情包");
      if (!stickers || typeof stickers.claim !== "function") {
        throw new Error("本地表情库不可用");
      }
      if (!explicitSticker && !incomingSticker && !state.stickerCatalogLoaded) {
        const catalog = await stickers.allTags({ access });
        state.stickerCatalogLoaded = true;
        return {
          ok: false,
          reason: "need_catalog",
          error: "主动发表情前要先看全部标签。",
          count: catalog.count,
          tags: catalog.tags,
          hint: "从这些标签里挑一个作为 mood，再调用 send_sticker。",
        };
      }
      const claimed = await stickers.claim({
        conversationKey,
        explicit: explicitSticker,
        allowFallback: incomingSticker || explicitSticker,
        mood: args.mood,
        id: args.id,
        config,
        access,
      });
      if (!claimed.ok) {
        return {
          ok: false,
          error: claimed.message ?? "现在不适合发表情",
          reason: claimed.reason,
          availableTags: claimed.tags ?? [],
        };
      }
      state.images.push(claimed.dataUrl);
      state.media.push({
        dataUrl: claimed.dataUrl,
        resource: claimed.resource ?? null,
      });
      state.stickerSent = true;
      state.actionResults.push(`已加入本次回复：表情包（${claimed.entry.summary}）。`);
      return {
        ok: true,
        appliedToReply: true,
        id: claimed.entry.id,
        summary: claimed.entry.summary,
        tags: claimed.entry.tags,
      };
    }
    if (name === "like") {
      if (typeof hooks.planAction !== "function") {
        throw new Error("当前没有可用的外发计划入口");
      }
      const content = await hooks.planAction({
        action: "like",
        params: { userId: args.userId, times: args.times },
        sourceSnapshot: state.sourceSnapshot,
      });
      state.actions.push({
        type: "like",
        params: { userId: args.userId, times: args.times },
        sourceSnapshot: state.sourceSnapshot,
        status: content?.requested === true ? "requested" : content?.ok === false ? "failed" : "executed",
      });
      if (content?.requested === true) {
        state.actionResults.push("已登记点赞动作，待提交前复核执行。");
      } else {
        state.actionResults.push("已提交点赞操作。");
      }
      return content;
    }
    if (name === "publish_qzone") {
      if (typeof hooks.planAction !== "function") {
        throw new Error("当前没有可用的外发计划入口");
      }
      const content = await hooks.planAction({
        action: "publish_qzone",
        params: { text: args.text, images: args.images },
        sourceSnapshot: state.sourceSnapshot,
      });
      state.actions.push({
        type: "publish_qzone",
        params: { text: args.text, images: args.images },
        sourceSnapshot: state.sourceSnapshot,
        status: content?.requested === true ? "requested" : content?.ok === false ? "failed" : "executed",
      });
      if (content?.requested === true) {
        state.actionResults.push("已登记空间动态动作，待提交前复核执行。");
      } else {
        state.actionResults.push("已提交空间动态。");
      }
      return content;
    }
    // validateToolArguments 已对未知工具抛错，这里只防御未来新增清单遗漏。
    throw new Error(`未知工具：${name}`);
  }

  async function run(call) {
    const name = typeof call?.name === "string" && call.name ? call.name : "unknown";
    try {
      const result = await executeTool(call);
      const ok = !(result && typeof result === "object" && result.ok === false);
      state.toolTrace.push({
        tool: name,
        ok,
        ...(ok ? {} : { code: typeof result?.reason === "string" ? result.reason : "failed" }),
        ...(ok ? {} : { summary: typeof result?.error === "string" ? result.error.slice(0, 200) : "工具未成功" }),
      });
      return result;
    } catch (error) {
      state.toolTrace.push({
        tool: name,
        ok: false,
        code: error?.code ?? "error",
        summary: String(error?.message ?? error).slice(0, 200),
      });
      throw error;
    }
  }

  return { run, state };
}
