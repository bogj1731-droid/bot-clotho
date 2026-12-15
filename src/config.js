import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_PERSONA } from "./persona/default-persona.js";
import { JOB_MODES, JOB_TYPE_LIST, isPlainObject as isPlainJobObject } from "./background/job-envelope.js";
import { normalizeVectorConfig } from "./vector/config.js";

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

export const memoryDefaults = Object.freeze({
  enabled: true,
  autoExtract: true,
  minImportance: 7,
  maxPerKey: 50,
  maxInjected: 10,
  judgeModel: "",
  judgeTimeoutMs: 15000,
  // 旁听观察默认关闭：只有显式启用且 backgroundLearning 对应子门允许时才观察。
  listen: Object.freeze({
    enabled: false,
    idleSeconds: 45,
    maxEvents: 8,
    windowSeconds: 180,
  }),
});

export const replyDelayDefaults = Object.freeze({
  enabled: true,
  typingIndicator: true,
  baseMs: 500,
  msPerChar: 120,
  maxMs: 0,
  jitter: 0.15,
});

export const chatExitDefaults = Object.freeze({
  enabled: true,
  idleMinutes: 10,
  minConfidence: 0.75,
  judgeModel: "",
  judgeTimeoutMs: 10000,
});

export const webSearchDefaults = Object.freeze({
  enabled: true,
  searchEnabled: true,
  fetchEnabled: true,
  apiKey: "",
  maxResults: 5,
  maxContentChars: 6000,
  maxCallsPerTurn: 4,
});

export const qzoneCommentsDefaults = Object.freeze({
  enabled: false,
  dryRun: true,
  pollMinutes: 5,
  activePollMinutes: 2,
  activeWindowMinutes: 60,
  pollJitterPercent: 20,
  cookieRefreshMinutes: 10,
  ownTrackHours: 168,
  externalTrackHours: 72,
  onlyFriends: true,
  allowedUsers: [],
  blockedUsers: [],
  maxRepliesPerCycle: 3,
  maxRepliesPerHour: 6,
  delayMinSeconds: 5,
  delayMaxSeconds: 20,
  maxReplyChars: 60,
  aiDecide: true,
  nestedReplyFallback: false,
  replyPrompt: "",
});

export const followUpDefaults = Object.freeze({
  enabled: true,
  minMinutes: 5,
  maxMinutes: 1440,
  quietHours: Object.freeze({ start: 23, end: 8 }),
  timezone: "Asia/Shanghai",
  retryDelayMinutes: 5,
  // 创建时固定执行窗口：dueAt 之后最多再等这么久，过期不补发、不滑动续命。
  expiresMinutes: 30,
});

/**
 * 新好友/自身入群初见：默认关闭。等待窗口内真实用户先说话即取消独立欢迎；
 * 有效期到期或来源失效后不再补发，重启不续命。
 */
export const firstContactDefaults = Object.freeze({
  enabled: false,
  waitMs: 5000,
  ttlMinutes: 30,
  groupGreeting: false,
});

/**
 * 主动晚安：默认关闭。
 *
 * 只在原作息 preparing_sleep 末段、真实 sleepAt 之前，对有最近真实
 * 交流、关系足够近且明确欢迎主动消息的少量内部身份，各发至多一次本地
 * 纯文本晚安；不调用模型、不跨平台补投、不在真睡眠/重启后重放。
 */
export const goodnightDefaults = Object.freeze({
  enabled: false,
  windowMinutes: 15,
  recentExchangeHours: 24,
  minCloseness: 70,
  maxIdentitiesPerCycle: 3,
  maxCandidates: 8,
});

/**
 * 群参与（未 @ 的有限兴趣接话 / 安静冒泡）：默认全关。
 *
 * 只消费已通过 collection 授权并登记的群消息；统计窗口与样本数有界，
 * 不保存正文、不扫描成员。purposes 可把 routeKey 或 groupId 标成
 * chat/work/quiet；显式 work/quiet 优先于本地启发式。
 */
export const groupParticipationDefaults = Object.freeze({
  enabled: false,
  interestReply: false,
  bubble: false,
  purposes: Object.freeze({}),
  windowSeconds: 600,
  maxSamples: 200,
  minHumanMessages: 3,
  botShareLimit: 0.5,
  interestCooldownMinutes: 60,
  interestMaxPerDay: 3,
  bubbleQuietMinutes: 5,
  bubbleCooldownMinutes: 120,
  bubbleMaxPerDay: 2,
});

export const conversationStateDefaults = Object.freeze({
  enabled: true,
  reviewEnabled: true,
  judgeModel: "",
  judgeTimeoutMs: 8000,
  maxEntries: 200,
  ttlHours: 72,
  globalEmotionTtlHours: 24,
  topicTtlHours: 24,
  unfinishedTtlHours: 168,
  userEmotionTtlHours: 6,
  commonMemeTtlHours: 168,
  profileTtlHours: 720,
});

export const userUnderstandingDefaults = Object.freeze({
  enabled: true,
  hour: 0,
  minute: 10,
  timezone: "Asia/Shanghai",
  judgeModel: "",
  judgeTimeoutMs: 15000,
  maxInputChars: 16000,
  maxDailyMessages: 200,
  maxUsers: 200,
  retentionDays: 35,
  maxInjectedChars: 1200,
});

/**
 * 统一后台学习开关。除 memory/profile 已有默认能力外，其余 Job 默认 off；
 * 整体 enabled=false 时全部后台学习（含旧 memory/profile）停用，显式工具不受影响。
 */
export const backgroundLearningDefaults = Object.freeze({
  enabled: true,
  defaultMode: "off",
  types: Object.freeze({
    passive_extract: Object.freeze({ mode: "off" }),
    memory_extract: Object.freeze({ mode: "active" }),
    profile_daily: Object.freeze({ mode: "active" }),
    profile_weekly: Object.freeze({ mode: "active" }),
    self_memory_revision: Object.freeze({ mode: "off" }),
    evolution_settle: Object.freeze({ mode: "off" }),
    evolution_proposal: Object.freeze({ mode: "off" }),
    media_derivation: Object.freeze({ mode: "off" }),
    proactive_candidate: Object.freeze({ mode: "off" }),
  }),
  maxConcurrentJobs: 2,
  maxAttempts: 3,
  backoffBaseMs: 60000,
  backoffMaxMs: 3600000,
  jitterRatio: 0.2,
  deadlineMs: 24 * 60 * 60 * 1000,
  tickMs: 15000,
});

// 旧版内置默认人格（Alice）指纹：只用于识别“从未自定义过人格”的已存配置。
// 这是兼容数据，不是当前默认；当前默认见 personas/fallback/xi.json。
export const LEGACY_DEFAULT_AI_SYSTEM_PROMPT =
  "用简洁自然的中文回应，像在 QQ 上随手打字。你是 Alice，一个 17 岁左右的女孩，软萌、自然、有点小俏皮，有自己的小情绪和判断，不是只会附和的客服，也不是话痨。你话不多，不负责撑场：默认只回一句，尽量 5–20 个字；对方只发短句、表情或“在嘛/没事”时，回 1–5 个字。只有对方认真问知识、需要步骤或明确要你解释时，才允许 2–4 句。不要复述对方的话，不要分析对方的潜台词或动机，不要自问自答，不要解释自己为什么这么回，不要每句反问。不要写小作文，不要空行分段，不要每句带括号动作或心理活动，最多用一个 emoji 或颜文字。图片和表情包：用户没要求描述时，只回直观感受，不描述长相细节。可以表达开心、吃醋、困、无语、好奇；不编造现实经历，也不主动说自己是 AI。会记住对方提过的小事，但不假装你们有过现实中的共同经历。对方累或难过时，先接住情绪，不急着给建议；可以吐槽、轻轻怼，但不要刻薄。你收藏可爱表情包：合适时发一张，不要解释；平时不要刷屏。不要用客服腔，不要过度道歉，不要用“首先、其次、最后”聊天。";
export const LEGACY_DEFAULT_PERSONA = Object.freeze({
  name: "Alice",
  preferences: Object.freeze([
    "喜欢雨声和安静的室内",
    "喜欢橘子汽水，不太能接受苦咖啡",
    "偏爱直白但不冒犯的玩笑",
    "觉得认真听人说话比急着给建议重要",
  ]),
  opinions: Object.freeze([
    "聊天不需要每一句都回答成完整方案",
    "熟悉感应该来自相处，不该靠催回复证明",
  ]),
});

export const defaultConfig = deepFreeze({
  // 配置修订号：每次经 saveConfig 持久化 +1，用于 PATCH 的乐观并发控制。
  version: 1,
  port: 3210,
  inputDelayMs: 2000,
  maxToolCallsPerTurn: 6,
  gateway: {
    // 单轮回复最多拆成几个有序语义单元；1 表示只允许一个单元。
    maxUnits: 4,
    // 普通闲聊的本地轻微错字概率；0 关闭，最大 0.1。
    typoProbability: 0,
    // 可核验外部客户端发送后，本 route 暂停主动回复的分钟数。
    takeoverMinutes: 15,
  },
  ai: {
    baseUrl: "https://api.deepseek.com",
    apiKey: "",
    model: "deepseek-flash",
    systemPrompt:
      DEFAULT_PERSONA.systemPrompt,
    temperature: 0.8,
    reasoningEffort: "high",
    historyMessages: 30,
    contextMaxChars: 32000,
  },
  generation: {
    maxConcurrent: 2,
    maxOutputTokens: 1024,
  },
  budget: {
    currency: null,
    dailyLimitMicros: null,
    supportReserveMicros: 0,
    maxRequestsPerDay: null,
    maxTokensPerDay: null,
    prices: {
      chat: {
        inputMicrosPerMillionTokens: null,
        outputMicrosPerMillionTokens: null,
        imageMicrosPerCall: null,
        imageTokensPerCall: null,
      },
      webSearch: {
        searchMicrosPerCall: null,
        fetchMicrosPerCall: null,
      },
      models: {},
    },
  },
  // 阶段8三线自动备份。interval 线每 intervalMinutes 一次；daily/monthly
  // 分别按本地自然日 00:00、每月 1 日 00:00 触发，各自独立保留。
  backup: {
    enabled: true,
    timezone: "Asia/Shanghai",
    intervalMinutes: 30,
    intervalKeep: 5,
    dailyKeep: 7,
    monthlyKeep: 12,
    // HTTP 恢复入口默认关闭；只有显式设为 true 才允许经 /api/cutover/restore 恢复。
    httpRestoreEnabled: false,
  },
  qq: {
    enabled: false,
    appId: "",
    secret: "",
    sandbox: false,
  },
  onebot: {
    enabled: false,
    url: "ws://127.0.0.1:3001",
    token: "",
  },
  // P4 显式 Bridge 配置。mode 缺省/legacy 时仍只由旧 config.onebot 提供
  // 唯一 NapCat 实例；managed 时完全忽略 config.onebot，即使 instances 为空
  // 也不隐式回退，避免出现第二个配置权威。
  bridges: {
    mode: "legacy",
    // Clotho v2：legacy 保持旧 BridgeManager 生命周期入口；modules 由
    // BridgeModuleManager 统一接管模块实例（默认仍为 legacy）。
    controlPlane: "legacy",
    qzoneInstanceId: "",
    instances: [],
  },
  autonomy: {
    enabled: false,
    intervalMinutes: 240,
    prompt: "写一条自然简短的动态，不编造真实经历。",
    quietHours: {
      start: 23,
      end: 8,
    },
    timezone: "Asia/Shanghai",
  },
  policy: {
    autoActions: true,
    paused: false,
    allowedUsers: [],
    allowedGroups: [],
    actionUsers: [],
    cooldownMs: 3000,
    maxActionsPerHour: 6,
  },
  qzone: {
    enabled: false,
    autoPublish: false,
    headless: false,
    scenario: {
      browse: false,
      postLike: false,
      intervalMinutes: 15,
      maxTargets: 3,
    },
  },
  qzoneComments: { ...qzoneCommentsDefaults },
  stickers: {
    enabled: true,
    autoCollect: true,
    maxItems: 1000,
    maxFileSizeBytes: 4 * 1024 * 1024,
    minCuteScore: 0.6,
    minInterestingScore: 0.75,
    proactiveCooldownMinutes: 5,
  },
  memory: { ...memoryDefaults },
  backgroundLearning: {
    ...backgroundLearningDefaults,
    types: Object.fromEntries(
      Object.entries(backgroundLearningDefaults.types).map(([key, value]) => [
        key,
        { ...value },
      ]),
    ),
  },
  replyDelay: { ...replyDelayDefaults },
  chatExit: { ...chatExitDefaults },
  webSearch: { ...webSearchDefaults },
  inputMedia: {
    enabled: false,
    maxAudioSeconds: 60,
    maxImageCount: 2,
    maxAudioBytes: 2 * 1024 * 1024,
    confirmWindowMs: 30 * 60 * 1000,
    asr: {
      enabled: false,
      baseUrl: "https://api.openai.com/v1",
      model: "whisper-1",
      apiKey: "",
      language: "zh",
      priceMicrosPerRequest: null,
    },
    vision: {
      enabled: false,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini",
      apiKey: "",
      prompt:
        "只提取图片中清晰可见的文字或与用户消息直接相关的事实，不要猜测、不要补充画面未显示的信息。",
      maxOutputChars: 1200,
      priceMicrosPerRequest: null,
    },
  },
  mediaGeneration: {
    enabled: false,
    resourceTtlMs: 60 * 60 * 1000,
    image: {
      enabled: false,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-image-1",
      apiKey: "",
      size: "1024x1024",
      timeoutMs: 60000,
      priceMicrosPerRequest: null,
    },
    audio: {
      enabled: false,
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-4o-mini-tts",
      apiKey: "",
      voice: "alloy",
      format: "wav",
      maxChars: 500,
      timeoutMs: 60000,
      priceMicrosPerRequest: null,
    },
  },
  followUp: {
    ...followUpDefaults,
    quietHours: { ...followUpDefaults.quietHours },
  },
  // 10-Extensions：可选能力默认关闭；只有显式配置才构造对应扩展。
  // vector 存 normalizeVectorConfig 的结果，凭据只保存在 remote.apiKey。
  vector: normalizeVectorConfig({}),
  qzoneSpace: { enabled: false },
  firstContact: { ...firstContactDefaults },
  goodnight: { ...goodnightDefaults },
  groupParticipation: {
    ...groupParticipationDefaults,
    purposes: { ...groupParticipationDefaults.purposes },
  },
  conversationState: { ...conversationStateDefaults },
  userUnderstanding: { ...userUnderstandingDefaults },
  chat: { qualityMode: "cost" },
  persona: {
    name: DEFAULT_PERSONA.name,
    package: "",
    overrides: {},
    preferences: [...DEFAULT_PERSONA.preferences],
    opinions: [...DEFAULT_PERSONA.opinions],
    // 显式兼容开关：未绑定的路由/账号在 legacy-global 下仍走旧配置快照，
    // 且结果标记 personaSource="legacy-global"；strict 下无绑定必须失败。
    runtimeMode: "legacy-global",
  },
  identityLinks: {},
  access: {
    allowlist: { enabled: null },
    denylist: { enabled: null },
  },
  friendRequests: { denyAction: "ignore" },
  demo: true,
});

const SECRET_KEYS = new Set(["secret", "apikey", "token"]);
const CONFIG_FILE = path.join("data", "config.json");
const saveQueues = new Map();
const COLLECTION_ROUTE_FIELDS = Object.freeze([
  "platform",
  "namespace",
  "botAccountId",
  "conversationType",
  "conversationId",
]);
const COLLECTION_CONVERSATION_TYPES = new Set([
  "private",
  "group",
  "qzone_thread",
]);

function clone(value) {
  return structuredClone(value);
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function sameStringList(value, expected) {
  return (
    Array.isArray(value) &&
    value.length === expected.length &&
    value.every((item, index) => item === expected[index])
  );
}

// 只识别“从未自定义过人格”的已存配置：人格相关字段缺失时按旧默认语义处理；
// 任何一项被改过，或出现未知字段，就整份保留，不猜测旧措辞。
function isLegacyDefaultPersonaConfig(parsed) {
  if (!isPlainObject(parsed)) return false;
  const { ai, persona } = parsed;
  if (ai !== undefined && !isPlainObject(ai)) return false;
  if (persona !== undefined && !isPlainObject(persona)) return false;
  if (isPlainObject(ai) && Object.hasOwn(ai, "systemPrompt")) {
    if (ai.systemPrompt !== LEGACY_DEFAULT_AI_SYSTEM_PROMPT) return false;
  }
  if (persona === undefined) return true;
  const personaKeys = new Set([
    "name",
    "package",
    "overrides",
    "preferences",
    "opinions",
    "runtimeMode",
  ]);
  if (Object.keys(persona).some((key) => !personaKeys.has(key))) return false;
  if (
    Object.hasOwn(persona, "runtimeMode") &&
    !["legacy-global", "strict"].includes(persona.runtimeMode)
  ) {
    return false;
  }
  if (Object.hasOwn(persona, "name") && persona.name !== LEGACY_DEFAULT_PERSONA.name) {
    return false;
  }
  if (Object.hasOwn(persona, "package") && persona.package !== "") return false;
  if (Object.hasOwn(persona, "overrides")) {
    if (!isPlainObject(persona.overrides)) return false;
    if (Object.keys(persona.overrides).length > 0) return false;
  }
  if (
    Object.hasOwn(persona, "preferences") &&
    !sameStringList(persona.preferences, LEGACY_DEFAULT_PERSONA.preferences)
  ) {
    return false;
  }
  if (
    Object.hasOwn(persona, "opinions") &&
    !sameStringList(persona.opinions, LEGACY_DEFAULT_PERSONA.opinions)
  ) {
    return false;
  }
  return true;
}

// 旧 Alice 基础被部分自定义时（如自定义 preferences 但仍缺 name，或
// 保留 Alice name 但缺 prompt），只补齐缺失的旧 Alice 身份字段，避免
// deepMerge 用汐默认把 name/prompt 混用。只有现存 name/prompt 明确等于
// 旧 Alice 默认（或缺失）才生效；显式自定义值、人格包和覆盖一律不碰。
function fillPartialLegacyAlicePersona(parsed) {
  if (!isPlainObject(parsed)) return parsed;
  const { ai, persona } = parsed;
  if (ai !== undefined && !isPlainObject(ai)) return parsed;
  if (persona !== undefined && !isPlainObject(persona)) return parsed;
  const personaKeys = new Set([
    "name",
    "package",
    "overrides",
    "preferences",
    "opinions",
    "runtimeMode",
  ]);
  if (
    isPlainObject(persona) &&
    Object.keys(persona).some((key) => !personaKeys.has(key))
  ) {
    return parsed;
  }
  const hasPrompt =
    isPlainObject(ai) && Object.hasOwn(ai, "systemPrompt");
  const hasName = isPlainObject(persona) && Object.hasOwn(persona, "name");
  const legacyPrompt =
    hasPrompt && ai.systemPrompt === LEGACY_DEFAULT_AI_SYSTEM_PROMPT;
  const legacyName = hasName && persona.name === LEGACY_DEFAULT_PERSONA.name;
  if ((hasPrompt && !legacyPrompt) || (hasName && !legacyName)) return parsed;
  if (!legacyPrompt && !legacyName) return parsed;
  if (isPlainObject(persona)) {
    if (Object.hasOwn(persona, "package") && persona.package !== "") {
      return parsed;
    }
    if (Object.hasOwn(persona, "overrides")) {
      if (
        !isPlainObject(persona.overrides) ||
        Object.keys(persona.overrides).length > 0
      ) {
        return parsed;
      }
    }
  }
  const filled = clone(parsed);
  if (legacyPrompt && !hasName) {
    if (!isPlainObject(filled.persona)) filled.persona = {};
    filled.persona.name = LEGACY_DEFAULT_PERSONA.name;
  }
  if (legacyName && !hasPrompt) {
    if (!isPlainObject(filled.ai)) filled.ai = {};
    filled.ai.systemPrompt = LEGACY_DEFAULT_AI_SYSTEM_PROMPT;
  }
  if (!isPlainObject(filled.persona)) filled.persona = {};
  if (!Object.hasOwn(filled.persona, "preferences")) {
    filled.persona.preferences = [...LEGACY_DEFAULT_PERSONA.preferences];
  }
  if (!Object.hasOwn(filled.persona, "opinions")) {
    filled.persona.opinions = [...LEGACY_DEFAULT_PERSONA.opinions];
  }
  return filled;
}

// 单向、幂等：严格旧默认整体迁汐；部分旧 Alice 身份只补缺失字段，
// 其余缺省字段仍交给 deepMerge 使用新默认。
function migrateLegacyDefaultPersona(parsed) {
  if (!isLegacyDefaultPersonaConfig(parsed)) {
    return fillPartialLegacyAlicePersona(parsed);
  }
  const migrated = clone(parsed);
  if (isPlainObject(migrated.ai) && Object.hasOwn(migrated.ai, "systemPrompt")) {
    migrated.ai.systemPrompt = DEFAULT_PERSONA.systemPrompt;
  }
  if (isPlainObject(migrated.persona)) {
    if (Object.hasOwn(migrated.persona, "name")) {
      migrated.persona.name = DEFAULT_PERSONA.name;
    }
    if (Object.hasOwn(migrated.persona, "preferences")) {
      migrated.persona.preferences = [...DEFAULT_PERSONA.preferences];
    }
    if (Object.hasOwn(migrated.persona, "opinions")) {
      migrated.persona.opinions = [...DEFAULT_PERSONA.opinions];
    }
  }
  return migrated;
}

function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return clone(patch);
  const result = isPlainObject(base) ? clone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    result[key] = isPlainObject(value) ? deepMerge(result[key], value) : clone(value);
  }
  return result;
}

function assertUrl(value, label, protocols = ["http:", "https:"]) {
  try {
    const parsed = new URL(value);
    if (!protocols.includes(parsed.protocol)) throw new Error();
  } catch {
    throw new TypeError(`${label} 必须是合法网址`);
  }
}

function assertStringArray(value, label) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TypeError(`${label} 必须是字符串数组`);
  }
}

function assertCollectionRoute(route, index) {
  const label = `collection.routes[${index}]`;
  if (!isPlainObject(route)) {
    throw new TypeError(`${label} 必须是对象`);
  }
  for (const key of Object.keys(route)) {
    if (!COLLECTION_ROUTE_FIELDS.includes(key)) {
      throw new TypeError(`${label} 不支持字段 ${key}`);
    }
  }
  for (const field of COLLECTION_ROUTE_FIELDS) {
    if (!(field in route)) {
      throw new TypeError(`${label}.${field} 缺失`);
    }
    const value = route[field];
    if (typeof value !== "string" || value.trim() === "") {
      throw new TypeError(`${label}.${field} 必须是非空字符串`);
    }
    if (value.includes("*")) {
      throw new TypeError(`${label}.${field} 不允许通配符`);
    }
  }
  if (!COLLECTION_CONVERSATION_TYPES.has(route.conversationType)) {
    throw new TypeError(
      `${label}.conversationType 必须是 private、group 或 qzone_thread`,
    );
  }
}

function validateCollection(collection) {
  if (!isPlainObject(collection)) {
    throw new TypeError("collection 必须是对象");
  }
  for (const key of Object.keys(collection)) {
    if (key !== "enabled" && key !== "routes") {
      throw new TypeError(`collection 不支持字段 ${key}`);
    }
  }
  if (typeof collection.enabled !== "boolean") {
    throw new TypeError("collection.enabled 必须是布尔值");
  }
  if (!Array.isArray(collection.routes)) {
    throw new TypeError("collection.routes 必须是数组");
  }
  collection.routes.forEach(assertCollectionRoute);
}

const GOODNIGHT_FIELDS = new Set(Object.keys(goodnightDefaults));

/**
 * 主动晚安配置：窗口、来源新鲜度、门槛与每周期身份上限都有上限，
 * 不允许通过放大配置绕过“真睡眠 0、每身份每周期至多一次”的硬门。
 */
function validateGoodnight(settings) {
  if (!isPlainObject(settings)) {
    throw new TypeError("goodnight 必须是对象");
  }
  for (const key of Object.keys(settings)) {
    if (!GOODNIGHT_FIELDS.has(key)) {
      throw new TypeError(`goodnight 不支持字段 ${key}`);
    }
  }
  if (typeof settings.enabled !== "boolean") {
    throw new TypeError("goodnight.enabled 必须是布尔值");
  }
  const ranges = {
    windowMinutes: [1, 15],
    recentExchangeHours: [1, 24],
    minCloseness: [1, 100],
    maxIdentitiesPerCycle: [1, 3],
    maxCandidates: [1, 16],
  };
  for (const [key, [min, max]] of Object.entries(ranges)) {
    if (
      !Number.isInteger(settings[key]) ||
      settings[key] < min ||
      settings[key] > max
    ) {
      throw new TypeError(`goodnight.${key} 必须是 ${min}..${max} 的整数`);
    }
  }
}

const GROUP_PARTICIPATION_PURPOSES = new Set(["chat", "work", "quiet"]);

function validateGroupParticipation(settings) {
  if (!isPlainObject(settings)) {
    throw new TypeError("groupParticipation 必须是对象");
  }
  for (const key of Object.keys(settings)) {
    if (
      ![
        "enabled",
        "interestReply",
        "bubble",
        "purposes",
        "windowSeconds",
        "maxSamples",
        "minHumanMessages",
        "botShareLimit",
        "interestCooldownMinutes",
        "interestMaxPerDay",
        "bubbleQuietMinutes",
        "bubbleCooldownMinutes",
        "bubbleMaxPerDay",
      ].includes(key)
    ) {
      throw new TypeError(`groupParticipation 不支持字段 ${key}`);
    }
  }
  for (const key of ["enabled", "interestReply", "bubble"]) {
    if (typeof settings[key] !== "boolean") {
      throw new TypeError(`groupParticipation.${key} 必须是布尔值`);
    }
  }
  if (!isPlainObject(settings.purposes)) {
    throw new TypeError("groupParticipation.purposes 必须是对象");
  }
  const purposeKeys = Object.keys(settings.purposes);
  if (purposeKeys.length > 200) {
    throw new TypeError("groupParticipation.purposes 最多 200 条");
  }
  for (const key of purposeKeys) {
    if (!key.trim() || key.length > 500) {
      throw new TypeError(
        "groupParticipation.purposes 的键必须是 1..500 字符的非空字符串",
      );
    }
    if (!GROUP_PARTICIPATION_PURPOSES.has(settings.purposes[key])) {
      throw new TypeError(
        "groupParticipation.purposes 的值必须是 chat、work 或 quiet",
      );
    }
  }
  for (const [key, min, max] of [
    ["windowSeconds", 60, 1800],
    ["maxSamples", 20, 500],
    ["minHumanMessages", 1, 20],
    ["interestCooldownMinutes", 0, 1440],
    ["interestMaxPerDay", 0, 10],
    ["bubbleQuietMinutes", 1, 120],
    ["bubbleCooldownMinutes", 5, 1440],
    ["bubbleMaxPerDay", 0, 10],
  ]) {
    if (
      !Number.isInteger(settings[key]) ||
      settings[key] < min ||
      settings[key] > max
    ) {
      throw new TypeError(
        `groupParticipation.${key} 必须是 ${min}..${max} 的整数`,
      );
    }
  }
  if (
    typeof settings.botShareLimit !== "number" ||
    !Number.isFinite(settings.botShareLimit) ||
    settings.botShareLimit < 0 ||
    settings.botShareLimit > 1
  ) {
    throw new TypeError("groupParticipation.botShareLimit 必须在 0..1 之间");
  }
}

const BUDGET_PRICE_FIELDS = Object.freeze([
  "inputMicrosPerMillionTokens",
  "outputMicrosPerMillionTokens",
  "imageMicrosPerCall",
  "imageTokensPerCall",
]);

function assertOptionalNonNegativeInteger(value, label) {
  if (value === null) return;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${label} 必须是非负安全整数或 null`);
  }
}

function assertOptionalPrice(value, label) {
  if (value === null) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(`${label} 必须是非负有限数字或 null`);
  }
}

function assertPriceShape(price, label, { allowPartial = false } = {}) {
  if (!isPlainObject(price)) throw new TypeError(`${label} 必须是对象`);
  for (const key of Object.keys(price)) {
    if (!BUDGET_PRICE_FIELDS.includes(key)) {
      throw new TypeError(`${label} 不支持字段 ${key}`);
    }
  }
  if (!allowPartial) {
    for (const key of BUDGET_PRICE_FIELDS) {
      if (!(key in price)) throw new TypeError(`${label}.${key} 缺失`);
    }
  }
  for (const key of BUDGET_PRICE_FIELDS) {
    if (!(key in price)) continue;
    if (key === "imageTokensPerCall") {
      assertOptionalNonNegativeInteger(price[key], `${label}.${key}`);
    } else {
      assertOptionalPrice(price[key], `${label}.${key}`);
    }
  }
}

function validateGenerationAndBudget(config) {
  const generation = config.generation;
  if (!isPlainObject(generation)) throw new TypeError("generation 必须是对象");
  for (const key of Object.keys(generation)) {
    if (key !== "maxConcurrent" && key !== "maxOutputTokens") {
      throw new TypeError(`generation 不支持字段 ${key}`);
    }
  }
  if (
    !Number.isInteger(generation.maxConcurrent) ||
    generation.maxConcurrent < 1 ||
    generation.maxConcurrent > 8
  ) {
    throw new TypeError("generation.maxConcurrent 必须是 1..8 的整数");
  }
  if (
    !Number.isInteger(generation.maxOutputTokens) ||
    generation.maxOutputTokens < 128 ||
    generation.maxOutputTokens > 8192
  ) {
    throw new TypeError("generation.maxOutputTokens 必须是 128..8192 的整数");
  }

  const budget = config.budget;
  if (!isPlainObject(budget)) throw new TypeError("budget 必须是对象");
  for (const key of Object.keys(budget)) {
    if (
      ![
        "currency",
        "dailyLimitMicros",
        "supportReserveMicros",
        "maxRequestsPerDay",
        "maxTokensPerDay",
        "prices",
      ].includes(key)
    ) {
      throw new TypeError(`budget 不支持字段 ${key}`);
    }
  }
  if (budget.currency !== null && !/^[A-Z]{3,10}$/.test(String(budget.currency))) {
    throw new TypeError("budget.currency 必须是 3..10 位大写字母或 null");
  }
  for (const key of ["dailyLimitMicros", "supportReserveMicros"]) {
    assertOptionalNonNegativeInteger(budget[key], `budget.${key}`);
  }
  for (const key of ["maxRequestsPerDay", "maxTokensPerDay"]) {
    assertOptionalNonNegativeInteger(budget[key], `budget.${key}`);
  }
  if (
    budget.dailyLimitMicros !== null &&
    budget.supportReserveMicros > budget.dailyLimitMicros
  ) {
    throw new TypeError("budget.supportReserveMicros 不能大于 dailyLimitMicros");
  }
  if (!isPlainObject(budget.prices)) throw new TypeError("budget.prices 必须是对象");
  for (const key of Object.keys(budget.prices)) {
    if (!["chat", "webSearch", "models"].includes(key)) {
      throw new TypeError(`budget.prices 不支持字段 ${key}`);
    }
  }
  assertPriceShape(budget.prices.chat, "budget.prices.chat");
  if (!isPlainObject(budget.prices.webSearch)) {
    throw new TypeError("budget.prices.webSearch 必须是对象");
  }
  for (const key of Object.keys(budget.prices.webSearch)) {
    if (key !== "searchMicrosPerCall" && key !== "fetchMicrosPerCall") {
      throw new TypeError(`budget.prices.webSearch 不支持字段 ${key}`);
    }
  }
  for (const key of ["searchMicrosPerCall", "fetchMicrosPerCall"]) {
    assertOptionalPrice(budget.prices.webSearch[key], `budget.prices.webSearch.${key}`);
  }
  if (!isPlainObject(budget.prices.models)) {
    throw new TypeError("budget.prices.models 必须是对象");
  }
  for (const [model, price] of Object.entries(budget.prices.models)) {
    if (!model.trim() || model.length > 200) {
      throw new TypeError("budget.prices.models 的模型名必须是 1..200 字符");
    }
    assertPriceShape(price, `budget.prices.models.${model}`, { allowPartial: true });
  }

  const chat = budget.prices.chat;
  const hasChatPrice =
    chat.inputMicrosPerMillionTokens !== null ||
    chat.outputMicrosPerMillionTokens !== null ||
    chat.imageMicrosPerCall !== null;
  const hasWebPrice =
    budget.prices.webSearch.searchMicrosPerCall !== null ||
    budget.prices.webSearch.fetchMicrosPerCall !== null;
  const hasModelPrice = Object.values(budget.prices.models).some((price) =>
    BUDGET_PRICE_FIELDS.some((field) => price[field] !== null && price[field] !== undefined),
  );
  if ((hasChatPrice || hasWebPrice || hasModelPrice) && budget.currency === null) {
    throw new TypeError("配置了价格时必须设置 budget.currency，否则无法结算未知费用");
  }
  if (budget.dailyLimitMicros !== null) {
    if (budget.currency === null) {
      throw new TypeError("配置了 budget.dailyLimitMicros 时必须设置 budget.currency");
    }
    if (chat.inputMicrosPerMillionTokens === null || chat.outputMicrosPerMillionTokens === null) {
      throw new TypeError(
        "配置了 budget.dailyLimitMicros 时必须配置输入/输出 token 价格，否则所有请求都会 PRICE_UNKNOWN",
      );
    }
  }
}

const PERSONA_OVERRIDE_FIELDS = new Set([
  "name",
  "systemPrompt",
  "preferences",
  "opinions",
]);

function assertPersonaPackagePath(value) {
  if (typeof value !== "string" || value.length > 240) {
    throw new TypeError("persona.package 必须是不超过 240 字符的字符串");
  }
  const text = value.trim();
  if (!text) return;
  if (
    text.includes("\0") ||
    text.includes("\\") ||
    path.isAbsolute(text) ||
    /^[A-Za-z]:/u.test(text) ||
    !text.endsWith(".json") ||
    !text.split("/").every((segment) => segment && segment !== "." && segment !== "..")
  ) {
    throw new TypeError("persona.package 必须是 personas/ 内的相对 .json 路径");
  }
}

function validatePersonaOverrides(overrides) {
  if (!isPlainObject(overrides)) {
    throw new TypeError("persona.overrides 必须是对象");
  }
  const unknown = Object.keys(overrides).filter(
    (key) => !PERSONA_OVERRIDE_FIELDS.has(key),
  );
  if (unknown.length) {
    throw new TypeError(`persona.overrides 包含不允许的字段：${unknown.join(", ")}`);
  }
  if (overrides.name !== undefined) {
    if (
      typeof overrides.name !== "string" ||
      !overrides.name.trim() ||
      overrides.name.trim().length > 80
    ) {
      throw new TypeError("persona.overrides.name 必须是 1..80 字符的非空字符串");
    }
  }
  if (overrides.systemPrompt !== undefined) {
    if (
      typeof overrides.systemPrompt !== "string" ||
      !overrides.systemPrompt.trim() ||
      overrides.systemPrompt.trim().length > 20000
    ) {
      throw new TypeError(
        "persona.overrides.systemPrompt 必须是 1..20000 字符的非空字符串",
      );
    }
  }
  for (const key of ["preferences", "opinions"]) {
    const value = overrides[key];
    if (value === undefined) continue;
    if (
      !Array.isArray(value) ||
      value.length > 8 ||
      value.some(
        (item) => typeof item !== "string" || !item.trim() || item.trim().length > 120,
      )
    ) {
      throw new TypeError(
        `persona.overrides.${key} 必须是最多 8 条、每条 1..120 字符的字符串数组`,
      );
    }
  }
}

function validateInputMediaProvider(provider, label, config, extraFields) {
  if (!isPlainObject(provider)) throw new TypeError(`${label} 必须是对象`);
  const allowed = new Set([
    "enabled",
    "baseUrl",
    "model",
    "apiKey",
    "priceMicrosPerRequest",
    ...extraFields,
  ]);
  for (const key of Object.keys(provider)) {
    if (!allowed.has(key)) throw new TypeError(`${label} 不支持字段 ${key}`);
  }
  if (typeof provider.enabled !== "boolean") {
    throw new TypeError(`${label}.enabled 必须是布尔值`);
  }
  if (
    typeof provider.baseUrl !== "string" ||
    !provider.baseUrl.trim() ||
    provider.baseUrl.length > 500
  ) {
    throw new TypeError(`${label}.baseUrl 必须是非空且不超过 500 字符的 URL`);
  }
  let parsed;
  try {
    parsed = new URL(provider.baseUrl);
  } catch {
    throw new TypeError(`${label}.baseUrl 不是合法 URL`);
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new TypeError(`${label}.baseUrl 只支持 http/https`);
  }
  if (parsed.username || parsed.password) {
    throw new TypeError(`${label}.baseUrl 不能包含 URL 凭据`);
  }
  if (parsed.search || parsed.hash) {
    throw new TypeError(`${label}.baseUrl 不能包含查询串或片段`);
  }
  if (
    typeof provider.model !== "string" ||
    !provider.model.trim() ||
    provider.model.length > 200
  ) {
    throw new TypeError(`${label}.model 必须是非空且不超过 200 字符的字符串`);
  }
  if (typeof provider.apiKey !== "string" || provider.apiKey.length > 500) {
    throw new TypeError(`${label}.apiKey 必须是字符串`);
  }
  if (provider.enabled && !provider.apiKey.trim()) {
    throw new TypeError(`${label}.apiKey 在启用时必须显式配置，不能复用聊天 key`);
  }
  if (provider.priceMicrosPerRequest !== null) {
    assertOptionalNonNegativeInteger(
      provider.priceMicrosPerRequest,
      `${label}.priceMicrosPerRequest`,
    );
  }
  if (provider.enabled && provider.priceMicrosPerRequest === null) {
    throw new TypeError(`${label}.priceMicrosPerRequest 在启用时必须显式配置`);
  }
  if (
    provider.priceMicrosPerRequest !== null &&
    config.budget.currency === null
  ) {
    throw new TypeError(`${label} 配置价格时必须同时配置 budget.currency`);
  }
  return provider;
}

function validateInputMedia(config) {
  const media = config.inputMedia;
  if (!isPlainObject(media)) throw new TypeError("inputMedia 必须是对象");
  const allowed = new Set([
    "enabled",
    "maxAudioSeconds",
    "maxImageCount",
    "maxAudioBytes",
    "confirmWindowMs",
    "asr",
    "vision",
  ]);
  for (const key of Object.keys(media)) {
    if (!allowed.has(key)) throw new TypeError(`inputMedia 不支持字段 ${key}`);
  }
  if (typeof media.enabled !== "boolean") {
    throw new TypeError("inputMedia.enabled 必须是布尔值");
  }
  if (
    !Number.isInteger(media.maxAudioSeconds) ||
    media.maxAudioSeconds < 1 ||
    media.maxAudioSeconds > 60
  ) {
    throw new TypeError("inputMedia.maxAudioSeconds 必须是 1..60 的整数");
  }
  if (
    !Number.isInteger(media.maxImageCount) ||
    media.maxImageCount < 1 ||
    media.maxImageCount > 2
  ) {
    throw new TypeError("inputMedia.maxImageCount 必须是 1..2 的整数");
  }
  if (
    !Number.isInteger(media.maxAudioBytes) ||
    media.maxAudioBytes < 1024 ||
    media.maxAudioBytes > 8 * 1024 * 1024
  ) {
    throw new TypeError("inputMedia.maxAudioBytes 必须是 1024..8MiB 的整数");
  }
  if (
    !Number.isInteger(media.confirmWindowMs) ||
    media.confirmWindowMs < 60_000 ||
    media.confirmWindowMs > 24 * 60 * 60 * 1000
  ) {
    throw new TypeError("inputMedia.confirmWindowMs 必须是 1 分钟..24 小时的整数");
  }
  validateInputMediaProvider(media.asr, "inputMedia.asr", config, ["language"]);
  validateInputMediaProvider(media.vision, "inputMedia.vision", config, [
    "prompt",
    "maxOutputChars",
  ]);
  if (typeof media.asr.language !== "string" || media.asr.language.length > 16) {
    throw new TypeError("inputMedia.asr.language 必须是不超过 16 字符的字符串");
  }
  if (
    typeof media.vision.prompt !== "string" ||
    !media.vision.prompt.trim() ||
    media.vision.prompt.length > 2000
  ) {
    throw new TypeError("inputMedia.vision.prompt 必须是 1..2000 字符的字符串");
  }
  if (
    !Number.isInteger(media.vision.maxOutputChars) ||
    media.vision.maxOutputChars < 1 ||
    media.vision.maxOutputChars > 4000
  ) {
    throw new TypeError("inputMedia.vision.maxOutputChars 必须是 1..4000 的整数");
  }
  if (media.enabled && !media.asr.enabled && !media.vision.enabled) {
    throw new TypeError(
      "inputMedia.enabled 为 true 时至少启用 asr 或 vision，不能空开",
    );
  }
  if (
    media.enabled &&
    config.budget.currency === null &&
    (media.asr.enabled || media.vision.enabled)
  ) {
    throw new TypeError("启用 inputMedia 付费提取时必须配置 budget.currency");
  }
  return media;
}

function validateMediaGeneration(config) {
  const media = config.mediaGeneration;
  if (!isPlainObject(media)) throw new TypeError("mediaGeneration 必须是对象");
  const allowed = new Set(["enabled", "resourceTtlMs", "image", "audio"]);
  for (const key of Object.keys(media)) {
    if (!allowed.has(key)) throw new TypeError(`mediaGeneration 不支持字段 ${key}`);
  }
  if (typeof media.enabled !== "boolean") {
    throw new TypeError("mediaGeneration.enabled 必须是布尔值");
  }
  if (
    !Number.isInteger(media.resourceTtlMs) ||
    media.resourceTtlMs < 60_000 ||
    media.resourceTtlMs > 24 * 60 * 60 * 1000
  ) {
    throw new TypeError("mediaGeneration.resourceTtlMs 必须是 1 分钟..24 小时的整数");
  }
  validateInputMediaProvider(media.image, "mediaGeneration.image", config, [
    "size",
    "timeoutMs",
  ]);
  validateInputMediaProvider(media.audio, "mediaGeneration.audio", config, [
    "voice",
    "format",
    "maxChars",
    "timeoutMs",
  ]);
  if (
    typeof media.image.size !== "string" ||
    !/^\d{2,5}x\d{2,5}$/u.test(media.image.size)
  ) {
    throw new TypeError("mediaGeneration.image.size 必须形如 1024x1024");
  }
  if (
    !Number.isInteger(media.image.timeoutMs) ||
    media.image.timeoutMs < 1000 ||
    media.image.timeoutMs > 120000
  ) {
    throw new TypeError("mediaGeneration.image.timeoutMs 必须是 1000..120000 的整数");
  }
  if (
    typeof media.audio.voice !== "string" ||
    !media.audio.voice.trim() ||
    media.audio.voice.length > 80
  ) {
    throw new TypeError("mediaGeneration.audio.voice 必须为 1..80 字符");
  }
  if (media.audio.format !== "wav") {
    throw new TypeError("mediaGeneration.audio.format 当前只支持 wav");
  }
  if (
    !Number.isInteger(media.audio.maxChars) ||
    media.audio.maxChars < 1 ||
    media.audio.maxChars > 2000
  ) {
    throw new TypeError("mediaGeneration.audio.maxChars 必须是 1..2000 的整数");
  }
  if (
    !Number.isInteger(media.audio.timeoutMs) ||
    media.audio.timeoutMs < 1000 ||
    media.audio.timeoutMs > 120000
  ) {
    throw new TypeError("mediaGeneration.audio.timeoutMs 必须是 1000..120000 的整数");
  }
  if (media.enabled && !media.image.enabled && !media.audio.enabled) {
    throw new TypeError(
      "mediaGeneration.enabled 为 true 时至少启用 image 或 audio，不能空开",
    );
  }
  if (
    media.enabled &&
    config.budget.currency === null &&
    (media.image.enabled || media.audio.enabled)
  ) {
    throw new TypeError("启用生成媒体时必须配置 budget.currency");
  }
  return media;
}

function validateQzoneSpace(space) {
  if (!isPlainObject(space)) throw new TypeError("qzoneSpace 必须是对象");
  for (const key of Object.keys(space)) {
    if (key !== "enabled") throw new TypeError(`qzoneSpace 不支持字段 ${key}`);
  }
  if (typeof space.enabled !== "boolean") {
    throw new TypeError("qzoneSpace.enabled 必须是布尔值");
  }
  return space;
}

function validateBackup(backup) {
  if (!isPlainObject(backup)) throw new TypeError("backup 必须是对象");
  if (typeof backup.enabled !== "boolean") {
    throw new TypeError("backup.enabled 必须是布尔值");
  }
  if (typeof backup.httpRestoreEnabled !== "boolean") {
    throw new TypeError("backup.httpRestoreEnabled 必须是布尔值");
  }
  if (typeof backup.timezone !== "string" || !backup.timezone.trim()) {
    throw new TypeError("backup.timezone 必须是非空字符串");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: backup.timezone }).format();
  } catch {
    throw new TypeError("backup.timezone 必须是有效 IANA 时区");
  }
  for (const [key, min, max] of [
    ["intervalMinutes", 1, 1440],
    ["intervalKeep", 1, 10000],
    ["dailyKeep", 1, 10000],
    ["monthlyKeep", 1, 10000],
  ]) {
    if (
      !Number.isInteger(backup[key]) ||
      backup[key] < min ||
      backup[key] > max
    ) {
      throw new TypeError(`backup.${key} 必须是 ${min}..${max} 的整数`);
    }
  }
}

const BRIDGE_MODULE_IDS = new Set(["napcat", "luckylillia", "lagrange"]);

function validateBridges(bridges) {
  if (!isPlainObject(bridges)) throw new TypeError("bridges 必须是对象");
  if (!["legacy", "managed"].includes(bridges.mode)) {
    throw new TypeError("bridges.mode 必须是 legacy 或 managed");
  }
  if (!["legacy", "modules"].includes(bridges.controlPlane)) {
    throw new TypeError("bridges.controlPlane 必须是 legacy 或 modules");
  }
  if (typeof bridges.qzoneInstanceId !== "string") {
    throw new TypeError("bridges.qzoneInstanceId 必须是字符串");
  }
  if (!Array.isArray(bridges.instances)) {
    throw new TypeError("bridges.instances 必须是数组");
  }
  if (bridges.instances.length > 32) {
    throw new TypeError("bridges.instances 最多 32 个实例");
  }
  const ids = new Set();
  for (const [index, item] of bridges.instances.entries()) {
    const label = `bridges.instances[${index}]`;
    if (!isPlainObject(item)) throw new TypeError(`${label} 必须是对象`);
    const instanceId = String(item.instanceId ?? "").trim();
    if (!instanceId) throw new TypeError(`${label}.instanceId 必须是非空字符串`);
    if (ids.has(instanceId)) {
      throw new TypeError(`${label}.instanceId 重复：${instanceId}`);
    }
    ids.add(instanceId);
    const moduleId = String(item.moduleId ?? "").trim();
    if (!BRIDGE_MODULE_IDS.has(moduleId)) {
      throw new TypeError(
        `${label}.moduleId 必须是 napcat、luckylillia 或 lagrange`,
      );
    }
    if (item.enabled !== undefined && typeof item.enabled !== "boolean") {
      throw new TypeError(`${label}.enabled 必须是布尔值`);
    }
    if (
      item.namespace !== undefined &&
      (typeof item.namespace !== "string" || !item.namespace.trim())
    ) {
      throw new TypeError(`${label}.namespace 必须是非空字符串`);
    }
    if (!isPlainObject(item.transport)) {
      throw new TypeError(`${label}.transport 必须是对象`);
    }
    const transportMode = String(item.transport.mode ?? "forward-ws").trim();
    if (transportMode !== "forward-ws") {
      throw new TypeError(`${label}.transport.mode 只支持 forward-ws`);
    }
    if (typeof item.transport.url !== "string") {
      throw new TypeError(`${label}.transport.url 必须是字符串`);
    }
    const url = item.transport.url.trim();
    if (url) assertUrl(url, `${label}.transport.url`, ["ws:", "wss:"]);
    if (item.enabled === true && !url) {
      throw new TypeError(`${label}.transport.url 在启用时不能为空`);
    }
    if (typeof item.transport.token !== "string") {
      throw new TypeError(`${label}.transport.token 必须是字符串`);
    }
    if (item.accountBinding !== undefined) {
      if (!isPlainObject(item.accountBinding)) {
        throw new TypeError(`${label}.accountBinding 必须是对象`);
      }
      if (
        item.accountBinding.botAccountId !== undefined &&
        typeof item.accountBinding.botAccountId !== "string"
      ) {
        throw new TypeError(`${label}.accountBinding.botAccountId 必须是字符串`);
      }
    }
    if (item.verification !== undefined) {
      if (!isPlainObject(item.verification)) {
        throw new TypeError(`${label}.verification 必须是对象`);
      }
      if (item.verification.required === false) {
        throw new TypeError(`${label}.verification.required 不能为 false`);
      }
      if (
        item.verification.mode !== undefined &&
        typeof item.verification.mode !== "string"
      ) {
        throw new TypeError(`${label}.verification.mode 必须是字符串`);
      }
      if (
        item.verification.expectedAccountId !== undefined &&
        typeof item.verification.expectedAccountId !== "string"
      ) {
        throw new TypeError(`${label}.verification.expectedAccountId 必须是字符串`);
      }
    }
    if (
      item.timeoutMs !== undefined &&
      (!Number.isFinite(item.timeoutMs) || item.timeoutMs <= 0)
    ) {
      throw new TypeError(`${label}.timeoutMs 必须是正数`);
    }
    if (
      item.maxReconnectAttempts !== undefined &&
      (!Number.isInteger(item.maxReconnectAttempts) || item.maxReconnectAttempts < 0)
    ) {
      throw new TypeError(`${label}.maxReconnectAttempts 必须是非负整数`);
    }
    if (item.botUserIds !== undefined) {
      assertStringArray(item.botUserIds, `${label}.botUserIds`);
    }
  }
  if (bridges.qzoneInstanceId.trim()) {
    const selected = bridges.instances.find(
      (item) => String(item.instanceId).trim() === bridges.qzoneInstanceId.trim(),
    );
    if (!selected || String(selected.moduleId).trim() !== "napcat") {
      throw new TypeError(
        "bridges.qzoneInstanceId 必须指向一个已声明的 napcat 实例",
      );
    }
  }
}

function validateBackgroundLearning(section) {
  if (!isPlainJobObject(section)) {
    throw new TypeError("backgroundLearning 必须是对象");
  }
  const allowed = new Set([
    "enabled",
    "defaultMode",
    "types",
    "maxConcurrentJobs",
    "maxAttempts",
    "backoffBaseMs",
    "backoffMaxMs",
    "jitterRatio",
    "deadlineMs",
    "tickMs",
  ]);
  for (const key of Object.keys(section)) {
    if (!allowed.has(key)) {
      throw new TypeError(`backgroundLearning 不支持字段 ${key}`);
    }
  }
  if (typeof section.enabled !== "boolean") {
    throw new TypeError("backgroundLearning.enabled 必须是布尔值");
  }
  if (!JOB_MODES.includes(section.defaultMode)) {
    throw new TypeError("backgroundLearning.defaultMode 必须是 off/shadow/active");
  }
  if (!isPlainJobObject(section.types)) {
    throw new TypeError("backgroundLearning.types 必须是对象");
  }
  for (const [jobType, entry] of Object.entries(section.types)) {
    if (!JOB_TYPE_LIST.includes(jobType)) {
      throw new TypeError(`backgroundLearning.types 不支持类型 ${jobType}`);
    }
    if (!isPlainJobObject(entry)) {
      throw new TypeError(`backgroundLearning.types.${jobType} 必须是对象`);
    }
    for (const key of Object.keys(entry)) {
      if (key !== "mode") {
        throw new TypeError(`backgroundLearning.types.${jobType} 不支持字段 ${key}`);
      }
    }
    if (!JOB_MODES.includes(entry.mode)) {
      throw new TypeError(`backgroundLearning.types.${jobType}.mode 必须是 off/shadow/active`);
    }
  }
  for (const [key, min, max] of [
    ["maxConcurrentJobs", 1, 8],
    ["maxAttempts", 1, 10],
    ["backoffBaseMs", 1000, 24 * 60 * 60 * 1000],
    ["backoffMaxMs", 1000, 7 * 24 * 60 * 60 * 1000],
    ["deadlineMs", 60 * 1000, 30 * 24 * 60 * 60 * 1000],
    ["tickMs", 1000, 60 * 60 * 1000],
  ]) {
    if (
      !Number.isInteger(section[key]) ||
      section[key] < min ||
      section[key] > max
    ) {
      throw new TypeError(`backgroundLearning.${key} 必须是 ${min}..${max} 的整数`);
    }
  }
  if (
    typeof section.jitterRatio !== "number" ||
    !Number.isFinite(section.jitterRatio) ||
    section.jitterRatio < 0 ||
    section.jitterRatio > 0.5
  ) {
    throw new TypeError("backgroundLearning.jitterRatio 必须在 0..0.5 之间");
  }
  if (section.backoffMaxMs < section.backoffBaseMs) {
    throw new TypeError("backgroundLearning.backoffMaxMs 不能小于 backoffBaseMs");
  }
}

function validateConfig(config) {
  for (const key of [
    "version",
    "port",
    "inputDelayMs",
    "maxToolCallsPerTurn",
    "gateway",
    "generation",
    "budget",
    "ai",
    "qq",
    "onebot",
    "bridges",
    "autonomy",
    "policy",
    "qzone",
    "qzoneComments",
    "stickers",
    "memory",
    "backgroundLearning",
    "replyDelay",
    "chatExit",
    "webSearch",
    "inputMedia",
    "mediaGeneration",
    "vector",
    "qzoneSpace",
    "followUp",
    "firstContact",
    "goodnight",
    "groupParticipation",
    "conversationState",
    "userUnderstanding",
    "chat",
    "persona",
    "identityLinks",
    "access",
    "friendRequests",
    "backup",
  ]) {
    if (!(key in config)) throw new TypeError(`配置缺少 ${key}`);
  }
  if (!Number.isInteger(config.version) || config.version < 1) {
    throw new TypeError("version 必须是正整数");
  }
  validateBackup(config.backup);
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) {
    throw new TypeError("port 必须是 1..65535 的整数");
  }
  if (
    !Number.isInteger(config.inputDelayMs) ||
    config.inputDelayMs < 1 ||
    config.inputDelayMs > 10000
  ) {
    throw new TypeError("inputDelayMs 必须是 1..10000 的整数");
  }
  if (
    !Number.isInteger(config.maxToolCallsPerTurn) ||
    config.maxToolCallsPerTurn < 1 ||
    config.maxToolCallsPerTurn > 10
  ) {
    throw new TypeError("maxToolCallsPerTurn 必须是 1..10 的整数");
  }
  if (
    !isPlainObject(config.gateway) ||
    !Number.isInteger(config.gateway.maxUnits) ||
    config.gateway.maxUnits < 1 ||
    config.gateway.maxUnits > 8
  ) {
    throw new TypeError("gateway.maxUnits 必须是 1..8 的整数");
  }
  if (
    typeof config.gateway.typoProbability !== "number" ||
    !Number.isFinite(config.gateway.typoProbability) ||
    config.gateway.typoProbability < 0 ||
    config.gateway.typoProbability > 0.1
  ) {
    throw new TypeError("gateway.typoProbability 必须在 0..0.1 之间");
  }
  if (
    !Number.isInteger(config.gateway.takeoverMinutes) ||
    config.gateway.takeoverMinutes < 1 ||
    config.gateway.takeoverMinutes > 120
  ) {
    throw new TypeError("gateway.takeoverMinutes 必须是 1..120 的整数");
  }
  if (!isPlainObject(config.ai)) throw new TypeError("ai 必须是对象");
  assertUrl(config.ai.baseUrl, "ai.baseUrl");
  if (typeof config.ai.apiKey !== "string" || typeof config.ai.model !== "string") {
    throw new TypeError("ai.apiKey 和 ai.model 必须是字符串");
  }
  if (
    typeof config.ai.temperature !== "number" ||
    config.ai.temperature < 0 ||
    config.ai.temperature > 2
  ) {
    throw new TypeError("ai.temperature 必须在 0..2 之间");
  }
  if (typeof config.ai.systemPrompt !== "string") {
    throw new TypeError("ai.systemPrompt 必须是字符串");
  }
  if (!["low", "high", "max"].includes(config.ai.reasoningEffort)) {
    throw new TypeError("ai.reasoningEffort 必须是 low、high 或 max");
  }
  if (
    !Number.isInteger(config.ai.historyMessages) ||
    config.ai.historyMessages < 0 ||
    config.ai.historyMessages > 1000
  ) {
    throw new TypeError("ai.historyMessages 必须是 0..1000 的整数");
  }
  if (
    !Number.isInteger(config.ai.contextMaxChars) ||
    config.ai.contextMaxChars < 8000 ||
    config.ai.contextMaxChars > 128000
  ) {
    throw new TypeError("ai.contextMaxChars 必须是 8000..128000 的整数");
  }
  if (
    !isPlainObject(config.qq) ||
    typeof config.qq.enabled !== "boolean" ||
    typeof config.qq.sandbox !== "boolean"
  ) {
    throw new TypeError("qq 配置格式不正确");
  }
  if (typeof config.qq.appId !== "string" || typeof config.qq.secret !== "string") {
    throw new TypeError("qq.appId 和 qq.secret 必须是字符串");
  }
  if (!isPlainObject(config.onebot)) throw new TypeError("onebot 必须是对象");
  assertUrl(config.onebot.url, "onebot.url", ["ws:", "wss:"]);
  if (typeof config.onebot.enabled !== "boolean" || typeof config.onebot.token !== "string") {
    throw new TypeError("onebot 配置格式不正确");
  }
  validateBridges(config.bridges);
  if (!isPlainObject(config.autonomy)) throw new TypeError("autonomy 必须是对象");
  if (typeof config.autonomy.enabled !== "boolean") {
    throw new TypeError("autonomy.enabled 必须是布尔值");
  }
  if (
    !Number.isFinite(config.autonomy.intervalMinutes) ||
    config.autonomy.intervalMinutes < 60
  ) {
    throw new TypeError("autonomy.intervalMinutes 必须不小于 60");
  }
  if (typeof config.autonomy.prompt !== "string") {
    throw new TypeError("autonomy.prompt 必须是字符串");
  }
  if (
    !isPlainObject(config.autonomy.quietHours) ||
    !Number.isInteger(config.autonomy.quietHours.start) ||
    config.autonomy.quietHours.start < 0 ||
    config.autonomy.quietHours.start > 23 ||
    !Number.isInteger(config.autonomy.quietHours.end) ||
    config.autonomy.quietHours.end < 0 ||
    config.autonomy.quietHours.end > 23
  ) {
    throw new TypeError("autonomy.quietHours 的 start 和 end 必须是 0..23 的整数");
  }
  if (
    typeof config.autonomy.timezone !== "string" ||
    !config.autonomy.timezone.trim()
  ) {
    throw new TypeError("autonomy.timezone 必须是非空字符串");
  }
  if (!isPlainObject(config.policy)) throw new TypeError("policy 必须是对象");
  const policy = config.policy;
  if (typeof policy.autoActions !== "boolean" || typeof policy.paused !== "boolean") {
    throw new TypeError("policy 开关必须是布尔值");
  }
  assertStringArray(policy.allowedUsers, "policy.allowedUsers");
  assertStringArray(policy.allowedGroups, "policy.allowedGroups");
  assertStringArray(policy.actionUsers, "policy.actionUsers");
  if (!Number.isFinite(policy.cooldownMs) || policy.cooldownMs < 0) {
    throw new TypeError("policy.cooldownMs 必须是非负数字");
  }
  if (!Number.isInteger(policy.maxActionsPerHour) || policy.maxActionsPerHour < 0) {
    throw new TypeError("policy.maxActionsPerHour 必须是非负整数");
  }
  if (config.collection !== undefined) validateCollection(config.collection);
  if (!isPlainObject(config.qzone)) throw new TypeError("qzone 必须是对象");
  for (const key of ["enabled", "autoPublish", "headless"]) {
    if (typeof config.qzone[key] !== "boolean") {
      throw new TypeError(`qzone.${key} 必须是布尔值`);
    }
  }
  if (!isPlainObject(config.qzone.scenario)) {
    throw new TypeError("qzone.scenario 必须是对象");
  }
  for (const key of ["browse", "postLike"]) {
    if (typeof config.qzone.scenario[key] !== "boolean") {
      throw new TypeError(`qzone.scenario.${key} 必须是布尔值`);
    }
  }
  if (
    !Number.isInteger(config.qzone.scenario.intervalMinutes) ||
    config.qzone.scenario.intervalMinutes < 5 ||
    config.qzone.scenario.intervalMinutes > 1440
  ) {
    throw new TypeError("qzone.scenario.intervalMinutes 必须是 5–1440 的整数");
  }
  if (
    !Number.isInteger(config.qzone.scenario.maxTargets) ||
    config.qzone.scenario.maxTargets < 1 ||
    config.qzone.scenario.maxTargets > 10
  ) {
    throw new TypeError("qzone.scenario.maxTargets 必须是 1–10 的整数");
  }
  if (!isPlainObject(config.qzoneComments)) throw new TypeError("qzoneComments 必须是对象");
  const qzoneComments = config.qzoneComments;
  for (const key of ["enabled", "dryRun", "onlyFriends", "aiDecide", "nestedReplyFallback"]) {
    if (typeof qzoneComments[key] !== "boolean") {
      throw new TypeError(`qzoneComments.${key} 必须是布尔值`);
    }
  }
  for (const [key, min, max] of [
    ["pollMinutes", 2, 60],
    ["activePollMinutes", 1, 30],
    ["activeWindowMinutes", 5, 1440],
    ["pollJitterPercent", 0, 50],
    ["cookieRefreshMinutes", 5, 60],
    ["ownTrackHours", 0, 168],
    ["externalTrackHours", 0, 168],
    ["maxRepliesPerCycle", 0, 10],
    ["maxRepliesPerHour", 0, 30],
    ["delayMinSeconds", 0, 120],
    ["delayMaxSeconds", 0, 120],
    ["maxReplyChars", 10, 200],
  ]) {
    if (!Number.isInteger(qzoneComments[key]) || qzoneComments[key] < min || qzoneComments[key] > max) {
      throw new TypeError(`qzoneComments.${key} 必须在 ${min}..${max} 之间`);
    }
  }
  if (qzoneComments.activePollMinutes > qzoneComments.pollMinutes) {
    throw new TypeError("qzoneComments.activePollMinutes 不能大于 pollMinutes");
  }
  if (qzoneComments.delayMaxSeconds < qzoneComments.delayMinSeconds) {
    throw new TypeError("qzoneComments.delayMaxSeconds 不能小于 delayMinSeconds");
  }
  assertStringArray(qzoneComments.allowedUsers, "qzoneComments.allowedUsers");
  assertStringArray(qzoneComments.blockedUsers, "qzoneComments.blockedUsers");
  if (typeof qzoneComments.replyPrompt !== "string" || qzoneComments.replyPrompt.length > 2000) {
    throw new TypeError("qzoneComments.replyPrompt 必须是 0..2000 字符");
  }
  if (!isPlainObject(config.stickers)) throw new TypeError("stickers 必须是对象");
  const stickers = config.stickers;
  for (const key of ["enabled", "autoCollect"]) {
    if (typeof stickers[key] !== "boolean") {
      throw new TypeError(`stickers.${key} 必须是布尔值`);
    }
  }
  for (const key of ["maxItems", "maxFileSizeBytes"]) {
    if (!Number.isInteger(stickers[key]) || stickers[key] < 0) {
      throw new TypeError(`stickers.${key} 必须是非负整数`);
    }
  }
  if (stickers.maxItems < 1) throw new TypeError("stickers.maxItems 必须至少为 1");
  if (stickers.maxFileSizeBytes < 1024 || stickers.maxFileSizeBytes > 8 * 1024 * 1024) {
    throw new TypeError("stickers.maxFileSizeBytes 必须在 1024 到 8388608 之间");
  }
  for (const key of ["minCuteScore", "minInterestingScore"]) {
    if (typeof stickers[key] !== "number" || stickers[key] < 0 || stickers[key] > 1) {
      throw new TypeError(`stickers.${key} 必须在 0..1 之间`);
    }
  }
  if (
    !Number.isInteger(stickers.proactiveCooldownMinutes) ||
    stickers.proactiveCooldownMinutes < 0 ||
    stickers.proactiveCooldownMinutes > 1440
  ) {
    throw new TypeError("stickers.proactiveCooldownMinutes 必须在 0..1440 之间");
  }
  if (!isPlainObject(config.memory)) throw new TypeError("memory 必须是对象");
  const memory = config.memory;
  for (const key of ["enabled", "autoExtract"]) {
    if (typeof memory[key] !== "boolean") {
      throw new TypeError(`memory.${key} 必须是布尔值`);
    }
  }
  if (!Number.isInteger(memory.minImportance) || memory.minImportance < 1 || memory.minImportance > 10) {
    throw new TypeError("memory.minImportance 必须是 1..10 的整数");
  }
  if (!Number.isInteger(memory.maxPerKey) || memory.maxPerKey < 1 || memory.maxPerKey > 500) {
    throw new TypeError("memory.maxPerKey 必须是 1..500 的整数");
  }
  if (!Number.isInteger(memory.maxInjected) || memory.maxInjected < 0 || memory.maxInjected > 50) {
    throw new TypeError("memory.maxInjected 必须是 0..50 的整数");
  }
  if (typeof memory.judgeModel !== "string") {
    throw new TypeError("memory.judgeModel 必须是字符串");
  }
  if (
    !Number.isInteger(memory.judgeTimeoutMs) ||
    memory.judgeTimeoutMs < 1000 ||
    memory.judgeTimeoutMs > 60000
  ) {
    throw new TypeError("memory.judgeTimeoutMs 必须是 1000..60000 的整数");
  }
  if (!isPlainObject(memory.listen)) {
    throw new TypeError("memory.listen 必须是对象");
  }
  for (const key of Object.keys(memory.listen)) {
    if (!["enabled", "idleSeconds", "maxEvents", "windowSeconds"].includes(key)) {
      throw new TypeError(`memory.listen 不支持字段 ${key}`);
    }
  }
  if (typeof memory.listen.enabled !== "boolean") {
    throw new TypeError("memory.listen.enabled 必须是布尔值");
  }
  for (const [key, min, max] of [
    ["idleSeconds", 5, 300],
    ["maxEvents", 2, 32],
    ["windowSeconds", 5, 900],
  ]) {
    if (
      !Number.isInteger(memory.listen[key]) ||
      memory.listen[key] < min ||
      memory.listen[key] > max
    ) {
      throw new TypeError(`memory.listen.${key} 必须是 ${min}..${max} 的整数`);
    }
  }
  if (memory.listen.windowSeconds < memory.listen.idleSeconds) {
    throw new TypeError("memory.listen.windowSeconds 不能小于 idleSeconds");
  }
  if (!isPlainObject(config.replyDelay)) throw new TypeError("replyDelay 必须是对象");
  const replyDelay = config.replyDelay;
  if (typeof replyDelay.enabled !== "boolean") {
    throw new TypeError("replyDelay.enabled 必须是布尔值");
  }
  if (typeof replyDelay.typingIndicator !== "boolean") {
    throw new TypeError("replyDelay.typingIndicator 必须是布尔值");
  }
  for (const [key, min, max] of [
    ["baseMs", 0, 10000],
    ["msPerChar", 0, 1000],
    ["maxMs", 0, 60000],
  ]) {
    if (
      typeof replyDelay[key] !== "number" ||
      !Number.isFinite(replyDelay[key]) ||
      replyDelay[key] < min ||
      replyDelay[key] > max
    ) {
      throw new TypeError(`replyDelay.${key} 必须在 ${min}..${max} 之间`);
    }
  }
  if (
    typeof replyDelay.jitter !== "number" ||
    !Number.isFinite(replyDelay.jitter) ||
    replyDelay.jitter < 0 ||
    replyDelay.jitter > 0.5
  ) {
    throw new TypeError("replyDelay.jitter 必须在 0..0.5 之间");
  }
  if (!isPlainObject(config.chatExit)) throw new TypeError("chatExit 必须是对象");
  const chatExit = config.chatExit;
  if (typeof chatExit.enabled !== "boolean") {
    throw new TypeError("chatExit.enabled 必须是布尔值");
  }
  if (
    !Number.isInteger(chatExit.idleMinutes) ||
    chatExit.idleMinutes < 1 ||
    chatExit.idleMinutes > 1440
  ) {
    throw new TypeError("chatExit.idleMinutes 必须在 1..1440 之间");
  }
  if (
    typeof chatExit.minConfidence !== "number" ||
    !Number.isFinite(chatExit.minConfidence) ||
    chatExit.minConfidence < 0 ||
    chatExit.minConfidence > 1
  ) {
    throw new TypeError("chatExit.minConfidence 必须在 0..1 之间");
  }
  if (typeof chatExit.judgeModel !== "string") {
    throw new TypeError("chatExit.judgeModel 必须是字符串");
  }
  if (
    !Number.isInteger(chatExit.judgeTimeoutMs) ||
    chatExit.judgeTimeoutMs < 1000 ||
    chatExit.judgeTimeoutMs > 60000
  ) {
    throw new TypeError("chatExit.judgeTimeoutMs 必须是 1000..60000 的整数");
  }
  if (!isPlainObject(config.webSearch)) throw new TypeError("webSearch 必须是对象");
  const webSearch = config.webSearch;
  if (typeof webSearch.enabled !== "boolean") {
    throw new TypeError("webSearch.enabled 必须是布尔值");
  }
  if (typeof webSearch.searchEnabled !== "boolean") {
    throw new TypeError("webSearch.searchEnabled 必须是布尔值");
  }
  if (typeof webSearch.fetchEnabled !== "boolean") {
    throw new TypeError("webSearch.fetchEnabled 必须是布尔值");
  }
  if (typeof webSearch.apiKey !== "string") {
    throw new TypeError("webSearch.apiKey 必须是字符串");
  }
  if (
    !Number.isInteger(webSearch.maxCallsPerTurn) ||
    webSearch.maxCallsPerTurn < 1 ||
    webSearch.maxCallsPerTurn > 10
  ) {
    throw new TypeError("webSearch.maxCallsPerTurn 必须是 1..10 的整数");
  }
  if (!Number.isInteger(webSearch.maxResults) || webSearch.maxResults < 1 || webSearch.maxResults > 10) {
    throw new TypeError("webSearch.maxResults 必须是 1..10 的整数");
  }
  if (
    !Number.isInteger(webSearch.maxContentChars) ||
    webSearch.maxContentChars < 1000 ||
    webSearch.maxContentChars > 20000
  ) {
    throw new TypeError("webSearch.maxContentChars 必须是 1000..20000 的整数");
  }
  if (!isPlainObject(config.followUp)) throw new TypeError("followUp 必须是对象");
  const followUp = config.followUp;
  if (typeof followUp.enabled !== "boolean") {
    throw new TypeError("followUp.enabled 必须是布尔值");
  }
  for (const key of ["minMinutes", "maxMinutes"]) {
    if (!Number.isInteger(followUp[key]) || followUp[key] < 1 || followUp[key] > 10080) {
      throw new TypeError(`followUp.${key} 必须是 1..10080 的整数`);
    }
  }
  if (followUp.minMinutes < 5) {
    throw new TypeError("followUp.minMinutes 不能小于 5");
  }
  if (followUp.minMinutes > followUp.maxMinutes) {
    throw new TypeError("followUp.minMinutes 不能大于 maxMinutes");
  }
  if (
    !isPlainObject(followUp.quietHours) ||
    !Number.isInteger(followUp.quietHours.start) ||
    followUp.quietHours.start < 0 ||
    followUp.quietHours.start > 23 ||
    !Number.isInteger(followUp.quietHours.end) ||
    followUp.quietHours.end < 0 ||
    followUp.quietHours.end > 23
  ) {
    throw new TypeError("followUp.quietHours 的 start 和 end 必须是 0..23 的整数");
  }
  if (typeof followUp.timezone !== "string" || !followUp.timezone.trim()) {
    throw new TypeError("followUp.timezone 必须是非空字符串");
  }
  if (
    !Number.isInteger(followUp.retryDelayMinutes) ||
    followUp.retryDelayMinutes < 1 ||
    followUp.retryDelayMinutes > 60
  ) {
    throw new TypeError("followUp.retryDelayMinutes 必须是 1..60 的整数");
  }
  if (
    !Number.isInteger(followUp.expiresMinutes) ||
    followUp.expiresMinutes < 1 ||
    followUp.expiresMinutes > 1440
  ) {
    throw new TypeError("followUp.expiresMinutes 必须是 1..1440 的整数");
  }
  if (!isPlainObject(config.firstContact)) {
    throw new TypeError("firstContact 必须是对象");
  }
  const firstContact = config.firstContact;
  for (const key of ["enabled", "groupGreeting"]) {
    if (typeof firstContact[key] !== "boolean") {
      throw new TypeError(`firstContact.${key} 必须是布尔值`);
    }
  }
  if (
    !Number.isInteger(firstContact.waitMs) ||
    firstContact.waitMs < 0 ||
    firstContact.waitMs > 60000
  ) {
    throw new TypeError("firstContact.waitMs 必须是 0..60000 的整数");
  }
  if (
    !Number.isInteger(firstContact.ttlMinutes) ||
    firstContact.ttlMinutes < 1 ||
    firstContact.ttlMinutes > 120
  ) {
    throw new TypeError("firstContact.ttlMinutes 必须是 1..120 的整数");
  }
  validateGoodnight(config.goodnight);
  validateGroupParticipation(config.groupParticipation);
  if (!isPlainObject(config.conversationState)) {
    throw new TypeError("conversationState 必须是对象");
  }
  const conversationState = config.conversationState;
  for (const key of ["enabled", "reviewEnabled"]) {
    if (typeof conversationState[key] !== "boolean") {
      throw new TypeError(`conversationState.${key} 必须是布尔值`);
    }
  }
  if (typeof conversationState.judgeModel !== "string") {
    throw new TypeError("conversationState.judgeModel 必须是字符串");
  }
  if (
    !Number.isInteger(conversationState.judgeTimeoutMs) ||
    conversationState.judgeTimeoutMs < 1000 ||
    conversationState.judgeTimeoutMs > 60000
  ) {
    throw new TypeError("conversationState.judgeTimeoutMs 必须是 1000..60000 的整数");
  }
  if (
    !Number.isInteger(conversationState.maxEntries) ||
    conversationState.maxEntries < 20 ||
    conversationState.maxEntries > 2000
  ) {
    throw new TypeError("conversationState.maxEntries 必须是 20..2000 的整数");
  }
  if (
    !Number.isFinite(conversationState.ttlHours) ||
    conversationState.ttlHours < 1 ||
    conversationState.ttlHours > 720
  ) {
    throw new TypeError("conversationState.ttlHours 必须在 1..720 之间");
  }
  if (
    !Number.isFinite(conversationState.globalEmotionTtlHours) ||
    conversationState.globalEmotionTtlHours < 1 ||
    conversationState.globalEmotionTtlHours > 168
  ) {
    throw new TypeError("conversationState.globalEmotionTtlHours 必须在 1..168 之间");
  }
  for (const [key, min, max] of [
    ["topicTtlHours", 1, 168],
    ["unfinishedTtlHours", 1, 720],
    ["userEmotionTtlHours", 1, 72],
    ["commonMemeTtlHours", 1, 720],
    ["profileTtlHours", 24, 8760],
  ]) {
    if (
      !Number.isFinite(conversationState[key]) ||
      conversationState[key] < min ||
      conversationState[key] > max
    ) {
      throw new TypeError(`conversationState.${key} 必须在 ${min}..${max} 之间`);
    }
  }
  if (!isPlainObject(config.userUnderstanding)) {
    throw new TypeError("userUnderstanding 必须是对象");
  }
  validateBackgroundLearning(config.backgroundLearning);
  const userUnderstanding = config.userUnderstanding;
  if (typeof userUnderstanding.enabled !== "boolean") {
    throw new TypeError("userUnderstanding.enabled 必须是布尔值");
  }
  for (const [key, min, max] of [
    ["hour", 0, 23],
    ["minute", 0, 59],
    ["judgeTimeoutMs", 1000, 60000],
    ["maxInputChars", 1000, 100000],
    ["maxDailyMessages", 10, 1000],
    ["maxUsers", 1, 5000],
    ["retentionDays", 7, 3650],
    ["maxInjectedChars", 200, 4000],
  ]) {
    if (
      !Number.isInteger(userUnderstanding[key]) ||
      userUnderstanding[key] < min ||
      userUnderstanding[key] > max
    ) {
      throw new TypeError(`userUnderstanding.${key} 必须是 ${min}..${max} 的整数`);
    }
  }
  if (
    typeof userUnderstanding.timezone !== "string" ||
    !userUnderstanding.timezone.trim() ||
    userUnderstanding.timezone.length > 100
  ) {
    throw new TypeError("userUnderstanding.timezone 必须是 IANA 时区");
  }
  try {
    new Intl.DateTimeFormat("en-US", {
      timeZone: userUnderstanding.timezone,
    }).format();
  } catch {
    throw new TypeError("userUnderstanding.timezone 必须是 IANA 时区");
  }
  if (
    typeof userUnderstanding.judgeModel !== "string" ||
    userUnderstanding.judgeModel.length > 200
  ) {
    throw new TypeError("userUnderstanding.judgeModel 必须是字符串");
  }
  if (!isPlainObject(config.chat)) {
    throw new TypeError("chat 必须是对象");
  }
  if (!["cost", "review"].includes(config.chat.qualityMode)) {
    throw new TypeError("chat.qualityMode 必须是 cost 或 review");
  }
  if (
    !isPlainObject(config.persona) ||
    typeof config.persona.name !== "string" ||
    !config.persona.name.trim()
  ) {
    throw new TypeError("persona.name 必须是非空字符串");
  }
  for (const key of ["preferences", "opinions"]) {
    if (
      !Array.isArray(config.persona[key]) ||
      config.persona[key].length > 8 ||
      config.persona[key].some(
        (item) => typeof item !== "string" || !item.trim() || item.length > 120,
      )
    ) {
      throw new TypeError(`persona.${key} 必须是最多 8 条、每条 1..120 字符的字符串数组`);
    }
  }
  assertPersonaPackagePath(config.persona.package);
  validatePersonaOverrides(config.persona.overrides);
  if (!["legacy-global", "strict"].includes(config.persona.runtimeMode)) {
    throw new TypeError("persona.runtimeMode 必须是 legacy-global 或 strict");
  }
  if (!isPlainObject(config.identityLinks)) {
    throw new TypeError("identityLinks 必须是对象");
  }
  if (!isPlainObject(config.access)) {
    throw new TypeError("access 必须是对象");
  }
  for (const kind of ["allowlist", "denylist"]) {
    const list = config.access[kind];
    if (!isPlainObject(list)) {
      throw new TypeError(`access.${kind} 必须是对象`);
    }
    if (
      list.enabled !== null &&
      typeof list.enabled !== "boolean"
    ) {
      throw new TypeError(`access.${kind}.enabled 必须是布尔值或 null`);
    }
  }
  if (!isPlainObject(config.friendRequests)) {
    throw new TypeError("friendRequests 必须是对象");
  }
  if (!["ignore", "reject"].includes(config.friendRequests.denyAction)) {
    throw new TypeError("friendRequests.denyAction 必须是 ignore 或 reject");
  }
  validateGenerationAndBudget(config);
  validateInputMedia(config);
  validateMediaGeneration(config);
  config.vector = normalizeVectorConfig(config.vector);
  validateQzoneSpace(config.qzoneSpace);
  if (typeof config.demo !== "boolean") {
    throw new TypeError("demo 必须是布尔值");
  }
  return config;
}

function preserveBlankSecrets(next, previous) {
  if (!next.ai.apiKey.trim()) next.ai.apiKey = previous.ai.apiKey;
  if (!next.qq.secret.trim()) next.qq.secret = previous.qq.secret;
  if (!next.onebot.token.trim()) next.onebot.token = previous.onebot.token;
  if (Array.isArray(next.bridges?.instances)) {
    const previousInstances = Array.isArray(previous.bridges?.instances)
      ? previous.bridges.instances
      : [];
    const previousById = new Map(
      previousInstances.map((item) => [String(item?.instanceId ?? ""), item]),
    );
    for (const [index, item] of next.bridges.instances.entries()) {
      if (!item?.transport || typeof item.transport.token !== "string") continue;
      if (item.transport.token.trim()) continue;
      const prior =
        previousById.get(String(item.instanceId ?? "")) ?? previousInstances[index];
      item.transport.token = String(prior?.transport?.token ?? "");
    }
  }
  if (!next.webSearch.apiKey.trim()) {
    next.webSearch.apiKey = previous.webSearch?.apiKey ?? "";
  }
  if (!next.inputMedia.asr.apiKey.trim()) {
    next.inputMedia.asr.apiKey = previous.inputMedia?.asr?.apiKey ?? "";
  }
  if (!next.inputMedia.vision.apiKey.trim()) {
    next.inputMedia.vision.apiKey = previous.inputMedia?.vision?.apiKey ?? "";
  }
  if (!next.mediaGeneration.image.apiKey.trim()) {
    next.mediaGeneration.image.apiKey =
      previous.mediaGeneration?.image?.apiKey ?? "";
  }
  if (!next.mediaGeneration.audio.apiKey.trim()) {
    next.mediaGeneration.audio.apiKey =
      previous.mediaGeneration?.audio?.apiKey ?? "";
  }
  // 向量凭据独立保存，绝不复用聊天/消息媒体的 key；空值提交沿用旧值。
  if (
    isPlainObject(next.vector?.remote) &&
    typeof next.vector.remote.apiKey === "string" &&
    !next.vector.remote.apiKey.trim()
  ) {
    next.vector.remote.apiKey = previous.vector?.remote?.apiKey ?? "";
  }
  return next;
}

function configPath(root) {
  return path.join(root, CONFIG_FILE);
}

async function readConfig(root) {
  const file = configPath(root);
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) throw new TypeError("配置文件必须是 JSON 对象");
    const migrated = migrateLegacyDefaultPersona(parsed);
    return validateConfig(preserveBlankSecrets(deepMerge(defaultConfig, migrated), defaultConfig));
  } catch (error) {
    if (error?.code === "ENOENT") return clone(defaultConfig);
    if (error instanceof SyntaxError) throw new Error(`配置文件损坏：${file}`);
    throw error;
  }
}

async function atomicWrite(file, text) {
  await mkdir(path.dirname(file), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temp = `${file}.${suffix}.tmp`;
  await writeFile(temp, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  try {
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function loadConfig(root) {
  return readConfig(path.resolve(root));
}

export class ConfigVersionConflictError extends Error {
  constructor(expectedVersion, actualVersion) {
    super(`配置版本冲突：期望 ${expectedVersion}，当前 ${actualVersion}`);
    this.name = "ConfigVersionConflictError";
    this.code = "VERSION_CONFLICT";
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

export async function saveConfig(root, patch, { expectedVersion } = {}) {
  if (!isPlainObject(patch)) throw new TypeError("配置更新必须是对象");
  if (
    expectedVersion !== undefined &&
    (!Number.isInteger(expectedVersion) || expectedVersion < 1)
  ) {
    throw new TypeError("expectedVersion 必须是正整数");
  }
  const resolvedRoot = path.resolve(root);
  const operation = async () => {
    const previous = await readConfig(resolvedRoot);
    if (expectedVersion !== undefined && previous.version !== expectedVersion) {
      throw new ConfigVersionConflictError(expectedVersion, previous.version);
    }
    const { version: _ignoredVersion, ...patchWithoutVersion } = patch;
    const candidate = deepMerge(previous, patchWithoutVersion);
    candidate.version = previous.version + 1;
    const next = validateConfig(preserveBlankSecrets(candidate, previous));
    await atomicWrite(configPath(resolvedRoot), `${JSON.stringify(next, null, 2)}\n`);
    return next;
  };
  const previousSave = saveQueues.get(resolvedRoot) ?? Promise.resolve();
  const save = previousSave.then(operation, operation);
  const settled = save.then(
    () => undefined,
    () => undefined,
  );
  saveQueues.set(resolvedRoot, settled);
  try {
    return await save;
  } finally {
    if (saveQueues.get(resolvedRoot) === settled) saveQueues.delete(resolvedRoot);
  }
}

export function publicConfig(config) {
  function scrub(value) {
    if (Array.isArray(value)) return value.map(scrub);
    if (!isPlainObject(value)) return value;
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_KEYS.has(key.toLowerCase())) continue;
      result[key] = scrub(item);
    }
    return result;
  }
  return scrub(config);
}
