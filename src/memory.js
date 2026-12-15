import { createHash } from "node:crypto";

import { chat as defaultChat } from "./ai.js";
import { memoryDefaults } from "./config.js";
import { MEMORY_TYPES } from "./store.js";
import { understandingScopeKey } from "./user-understanding.js";
import { MemoryService } from "./memory/service.js";
import {
  createLegacyStoreMemoryService,
  legacyAccessForKey,
} from "./compat/memory.js";

const REMEMBER_PATTERN =
  /(?:帮我|请|麻烦|给我)?\s*(?:记住|记一下|记下来|别忘了|备注(?:一下)?|存一下)/u;
const FORGET_PATTERN =
  /(?:别记住|不用记|不要记|别记了|不用记住|不要记住|忘掉|忘记|删除.{0,8}记忆|清除.{0,8}记忆)/u;
const EXPLICIT_PREFIX = /^[\s:：,，。.!！?？、-]+/u;

export const MEMORY_JUDGE_SYSTEM_PROMPT = `你是一个严格的长期记忆筛选器，为角色判断用户消息是否包含值得长期记住的信息。

核心原则：长期记忆只保存稳定、持久、未来对话可以复用的信息。临时情绪、一次性抱怨、日常寒暄、重复内容一律不保存；但用户没有要求记忆，不代表本轮信息不值得保存。

闲聊中的隐含披露：
- 即使用户没有说“记住”、没有正式自我介绍，也要主动识别闲聊里无意透露且稳定、未来可复用的信息。
- 可保存：当前所在城市（仅城市级粗粒度）、本人拥有或长期使用的车辆、设备或其他个人资产、持续兴趣，以及已经明确完成并可能影响后续交流的事件。
- 可以结合最近对话补全省略的主语，但事实必须来自当前用户本人的明确陈述。角色的猜测或提问、用户只询问某地天气或某物情况、转述他人的内容、群成员资料，都不是用户本人事实。
- 区分“目前在 X”和“常住 X”，不得把短期到访或计划前往推断成居住地；只提到本人车辆/设备或“已上牌/已购买”时，不得补写车牌号、具体型号、住址等未明确信息。
- 否定和反事实不要记成用户已经具备、拥有或做过；计划、约定、待办或未完成事项若稳定且值得保存，content 必须保留“计划/待办/未完成”语义，不能改写成已发生、已拥有或已完成；他人的信息不要归给用户。

用户明确要求记忆（最高优先级）：
- 当消息包含“记住”、“记一下”、“记下来”、“帮我记住”、“别忘了”、“备注”、“存一下”等表达时，说明用户明确希望保存。
- 此时应当保存核心信息，重要度设为 9；除非同时出现“别记住”、“不用记”、“忘掉”等否定表达。
- content 要提炼用户要求记住的核心信息，使用第三人称简洁陈述。

值得保存的信息：
- 个人信息：姓名、年龄、生日、学校、工作、家庭构成等稳定信息。
- 稳定偏好：长期喜欢的食物、颜色、音乐、电影、游戏、品牌、兴趣等。
- 稳定事实：长期所在城市（粗粒度）、个人拥有或长期使用的车辆、设备、兴趣等会影响后续交流的信息。
- 重要事件：具体日期、计划、约定、纪念日、考试、出行安排等。
- 重大情感：持续的心理状态、重大人生事件带来的长期情绪、长期压力源。
- 重要事实：过敏、疾病、预算、设备型号等会影响后续交流的信息。

不值得保存的信息：
- 日常问候、寒暄、道别、纯粹的语气词或表情。
- 一次性请求、临时任务、无意义闲聊。
- 一次性的情绪抱怨、短暂身体不适、临时状态。
- 已经存在于“已保存的长期记忆”中的重复信息。
- 密码、令牌、验证码、银行卡、身份证号等凭证和敏感标识一律不保存；精确住址、联系方式、车牌号或设备序列号等可识别信息只在用户明确要求时保存。

群聊规则：
- 当前可能是群聊，记忆会被群内成员共享。
- 可以把稳定的群内信息、共同约定、成员公开提到的稳定偏好保存下来。
- 涉及具体成员时，用“群成员<QQ号>”指代，避免把不同成员的信息混在一起。
- 不要保存成员明确表示不要公开的隐私。
- 只可归因于当前说话人本人的明确陈述，其他成员资料不得混入当前用户事实。

重要性评分：
- 1-3：临时、琐碎、一次性，不应保存。
- 4-6：有一点参考价值，但通常不保存。
- 7-8：用户无意披露、稳定且未来可复用的个人信息或事实，例如粗粒度所在地、个人资产/设备、持续兴趣、明确完成的事件；这类信息通常应保存。
- 9-10：非常重要，核心个人信息、重大事件或用户明确要求。

输出要求：
- 同一消息包含多个相关且可确认的稳定事实时，可以合并成一条简洁 content；仍然只输出一个 JSON 对象，不要输出数组或多个对象。
- 只输出合法 JSON，不要 Markdown，不要额外解释。格式：
{
  "should_remember": true,
  "memory_type": "personal/preference/event/emotion/fact/none",
  "content": "第三人称简洁陈述",
  "importance": 1,
  "reason": "简短说明"
}`;

const STAGE3_SKIP_CODES = new Set([
  "STAGE3_BLOCKED",
  "STAGE3_SLEEP",
  "STAGE3_STALE",
  "STAGE3_CANCELLED",
  "STAGE3_NO_ROUTE",
]);

function isStage3Skip(error) {
  return Boolean(error && STAGE3_SKIP_CODES.has(error.code));
}

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function truncate(value, max) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function balancedJson(text) {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

export function extractJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  const trimmed = text.trim();
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    // Continue with extraction below.
  }

  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(trimmed);
  if (fenced) {
    try {
      const parsed = JSON.parse(fenced[1].trim());
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // Try the balanced object next.
    }
  }

  const candidate = balancedJson(trimmed);
  if (!candidate) return null;
  try {
    const parsed = JSON.parse(candidate);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function explicitMemoryDirective(text) {
  const value = String(text ?? "").trim();
  if (!value || FORGET_PATTERN.test(value)) {
    return { kind: "forget", content: "" };
  }
  const match = REMEMBER_PATTERN.exec(value);
  if (!match) return { kind: null, content: "" };
  const content = value
    .slice((match.index ?? 0) + match[0].length)
    .replace(EXPLICIT_PREFIX, "")
    .trim()
    .slice(0, 500);
  return { kind: "remember", content };
}

export function parseMemoryDecision(text) {
  const parsed = extractJson(text);
  if (!parsed) return null;
  const shouldRemember =
    parsed.should_remember === true ||
    parsed.shouldRemember === true ||
    parsed.should_memory === true;
  const rawType = parsed.memory_type ?? parsed.memoryType ?? parsed.type;
  const type = MEMORY_TYPES.includes(rawType) ? rawType : "fact";
  const numericImportance = Number(parsed.importance);
  const importance = Number.isFinite(numericImportance)
    ? Math.min(10, Math.max(1, Math.round(numericImportance)))
    : 5;
  const content = typeof parsed.content === "string" ? parsed.content.trim().slice(0, 500) : "";
  const reason = typeof parsed.reason === "string" ? parsed.reason.trim().slice(0, 300) : "";
  return {
    shouldRemember,
    type,
    content,
    importance,
    reason,
  };
}

export function buildJudgeMessages({
  text,
  history = [],
  existing = [],
  scope = "private",
  groupId,
  userId,
}) {
  const recent = history
    .slice(-6)
    .map((message) => {
      const role = message.role === "user" ? "用户" : "角色";
      return `${role}：${truncate(message.content, 300)}`;
    })
    .join("\n");
  const saved = existing
    .slice(0, 20)
    .map((memory, index) => `${index + 1}. [${memory.type}] ${truncate(memory.text, 200)}`)
    .join("\n");
  const context = [
    scope === "group"
      ? `当前场景：群聊（群号 ${groupId || "未知"}）`
      : "当前场景：私聊",
    `说话人 QQ：${userId || "未知"}`,
    `最近对话：\n${recent || "（无）"}`,
    `已保存的长期记忆（不要重复保存）：\n${saved || "（无）"}`,
    `当前用户消息：\n${text}`,
    "请判断是否要保存。只输出 JSON，不要其他内容。",
  ].join("\n\n");
  return [
    { role: "system", content: MEMORY_JUDGE_SYSTEM_PROMPT },
    { role: "user", content: context },
  ];
}

export class MemoryManager {
  constructor({
    getConfig,
    store,
    chat = defaultChat,
    logger = console,
    fetchImpl,
    stage3 = null,
    learning = null,
    sources = null,
    readGate = null,
    memoryService = null,
    backgroundScheduler = null,
    now = () => Date.now(),
  } = {}) {
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (!store) throw new TypeError("store 不能为空");
    if (
      stage3 !== null &&
      stage3 !== undefined &&
      (typeof stage3.captureWork !== "function" ||
        typeof stage3.runWork !== "function" ||
        typeof stage3.canLearn !== "function")
    ) {
      throw new TypeError("stage3 必须提供 captureWork/runWork/canLearn");
    }
    if (
      learning !== null &&
      learning !== undefined &&
      (typeof learning.getEpoch !== "function" ||
        typeof learning.registerInput !== "function" ||
        typeof learning.pendingInputs !== "function" ||
        typeof learning.claimJob !== "function")
    ) {
      throw new TypeError("learning 必须提供增量学习仓库接口");
    }
    this.getConfig = getConfig;
    this.store = store;
    this.chat = chat;
    this.logger = logger;
    this.fetchImpl = fetchImpl;
    this.stage3 = stage3 ?? null;
    this.learning = learning ?? null;
    this.sources = sources ?? null;
    this.readGate = readGate ?? null;
    if (
      memoryService !== null &&
      memoryService !== undefined &&
      (typeof memoryService.read !== "function" ||
        typeof memoryService.apply !== "function")
    ) {
      throw new TypeError("memoryService 必须提供 read/apply 接口");
    }
    this.memoryService = memoryService ?? null;
    // 仅当未接入 MemoryService（旧测试/无 SqliteStorage 注入）时使用显式兼容适配。
    this._legacyMemoryService = createLegacyStoreMemoryService(store);
    this.now = typeof now === "function" ? now : () => Date.now();
    this._queues = new Map();
    this._pending = new Set();
    this.backgroundScheduler = null;
    this.setBackgroundScheduler(backgroundScheduler);
  }

  /** 注入统一后台 Job runner；只做非阻塞唤醒，不在提交路径执行学习。 */
  setBackgroundScheduler(scheduler) {
    if (scheduler === null || scheduler === undefined) {
      this.backgroundScheduler = null;
      return;
    }
    if (typeof scheduler.kick !== "function") {
      throw new TypeError("backgroundScheduler 必须提供 kick");
    }
    this.backgroundScheduler = scheduler;
  }

  _stage3Options(origin, fields = {}) {
    const options = {
      type: "memory",
      joinExisting: false,
      origin,
    };
    if (fields.event) options.event = fields.event;
    if (fields.route) options.route = fields.route;
    if (fields.access) options.access = fields.access;
    if (Array.isArray(fields.sourceEventIds) && fields.sourceEventIds.length) {
      options.sourceEventIds = fields.sourceEventIds;
    }
    if (fields.sourceSnapshot) options.sourceSnapshot = fields.sourceSnapshot;
    return options;
  }

  async _canLearnInStage3(origin) {
    if (!this.stage3 || !origin) return true;
    try {
      return (await this.stage3.canLearn(origin)) === true;
    } catch {
      return false;
    }
  }

  async _commitGate(scope) {
    if (!scope || typeof scope.beforeCommit !== "function") return true;
    try {
      await scope.beforeCommit();
      return true;
    } catch {
      return false;
    }
  }

  _enqueue(key, operation) {
    const previous = this._queues.get(key) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    const settled = current.then(
      () => undefined,
      () => undefined,
    );
    this._queues.set(key, settled);
    settled.finally(() => {
      if (this._queues.get(key) === settled) this._queues.delete(key);
    });
    return current;
  }

  afterTurn({
    event,
    memoryKey,
    history = [],
    config,
    access = null,
    readGate = null,
    audience = { kind: "none" },
    sourceEventIds = [],
    evidenceKeys = [],
    evidenceSnapshot = null,
    commitCheck = null,
    attachEvidence = null,
    allowModel = true,
  }) {
    let origin = null;
    if (this.stage3) {
      try {
        // 调度点立即捕获来源/调试归属；延迟启动时不再读取当时状态。
        origin = this.stage3.captureWork({
          type: "memory",
          event,
          ...(event?.fact?.route ? { route: event.fact.route } : {}),
          ...(access ? { access } : {}),
          ...(sourceEventIds.length ? { sourceEventIds } : {}),
          ...(evidenceSnapshot ? { sourceSnapshot: evidenceSnapshot } : {}),
        });
      } catch (error) {
        this._warn("记忆工作来源捕获失败，跳过", event, error);
        return Promise.resolve(null);
      }
    }
    const operation = this._enqueue(memoryKey, () =>
      this._processTurn({
        event,
        memoryKey,
        history,
        config,
        access,
        readGate,
        audience,
        sourceEventIds,
        evidenceKeys,
        evidenceSnapshot,
        commitCheck,
        attachEvidence,
        origin,
        allowModel,
      }),
    ).catch((error) => {
      try {
        this.logger?.warn?.(
          "Long-term memory extraction failed",
          String(error?.message ?? error).slice(0, 300),
        );
      } catch {
        // Logging must not affect replies.
      }
      return null;
    });
    this._pending.add(operation);
    operation.finally(() => this._pending.delete(operation));
    return operation;
  }

  async _processTurn({
    event,
    memoryKey,
    history,
    config,
    access = null,
    readGate = null,
    audience = { kind: "none" },
    sourceEventIds = [],
    evidenceKeys = [],
    evidenceSnapshot = null,
    commitCheck = null,
    attachEvidence = null,
    origin = null,
    allowModel = true,
  }) {
    const memory = { ...memoryDefaults, ...(config.memory ?? {}) };
    if (!memory.enabled || !memory.autoExtract) return null;
    if (config.demo || !config.ai?.apiKey) return null;
    if (commitCheck) {
      try {
        if (!(await commitCheck())) return null;
      } catch {
        return null;
      }
    }

    const text = String(event.text ?? "").trim();
    if (!text) return null;
    const explicit = explicitMemoryDirective(text);
    if (explicit.kind === "forget") return null;

    // 调试/来源失效的 origin 在最贵的判断甚至本地登记前就被跳过。
    if (this.stage3 && origin && !(await this._canLearnInStage3(origin))) {
      return null;
    }

    if (this.learning) {
      const registered = await this._registerMaterial({
        event,
        memoryKey,
        history,
        config,
        access,
        audience,
        sourceEventIds,
        evidenceKeys,
        evidenceSnapshot,
        explicit,
      });
      if (!registered) return null;
      if (explicit.kind === "remember") {
        return this._saveExplicitLearning(registered.input, { config, memory, readGate, access, audience });
      }
      if (!allowModel) return null;
      if (this.backgroundScheduler) {
        // 统一后台 Job 路径：提交后仅登记材料并唤醒 runner，不在本轮等待模型。
        try {
          this.backgroundScheduler.kick("memory_extract");
        } catch {
          // 调度失败不影响已登记输入，后续 tick 仍可处理。
        }
        return null;
      }
      await this._drainLearning({ memoryKey, config, readGate, access });
      return null;
    }

    // cost 档不调用记忆判定模型；只有用户明确要求记住时走本地 explicit 路径。
    if (!allowModel && explicit.kind !== "remember") return null;

    const learn = (scope) =>
      this._learnTurn({
        event,
        memoryKey,
        history,
        config,
        memory,
        access,
        readGate,
        audience,
        sourceEventIds,
        evidenceKeys,
        evidenceSnapshot,
        commitCheck,
        attachEvidence,
        text,
        explicit,
        origin,
        scope,
      });
    if (!this.stage3 || !origin) return learn(null);
    try {
      return await this.stage3.runWork(
        this._stage3Options(origin, {
          event,
          route: event?.fact?.route ?? null,
          access,
          sourceEventIds,
          sourceSnapshot: evidenceSnapshot,
        }),
        learn,
      );
    } catch (error) {
      if (isStage3Skip(error)) {
        this._warn("记忆工作被来源/调试门跳过", event, error);
        return null;
      }
      throw error;
    }
  }

  async _registerMaterial({
    event,
    memoryKey,
    history,
    config,
    access,
    audience,
    sourceEventIds,
    evidenceKeys,
    evidenceSnapshot,
    explicit,
  }) {
    if (!this.learning || !event) return null;
    const text = String(event.text ?? "").trim();
    if (!text) return null;
    const sourceEventId = sourceEventIds[0] ?? null;
    const sourceKey = this._learningSourceKey(event, text, sourceEventId);
    const profileScope = understandingScopeKey(event, config);
    const payload = {
      event: this._serializableEvent(event),
      memoryKey,
      profileScope,
      text,
      history: Array.isArray(history) ? history.slice(-6) : [],
      access: access ?? null,
      audience: audience ?? { kind: "none" },
      sourceEventIds: [...sourceEventIds],
      evidenceKeys: [...evidenceKeys],
      evidenceSnapshot: evidenceSnapshot ?? null,
      sourceKeys: this._payloadSourceKeys(evidenceKeys, evidenceSnapshot),
      profileSourceKeys: this._payloadSourceKeys(evidenceKeys, evidenceSnapshot),
      explicitKind: explicit.kind,
      epochs: {
        memory: this.learning.getEpoch(this._memoryEpochScope(memoryKey)),
        profile: this.learning.getEpoch(profileScope),
      },
      registeredAt: this.now(),
    };
    const result = await this.learning.registerInput({
      pipeline: "memory",
      scopeKey: memoryKey,
      day: this._dayKey(),
      sourceKey,
      sourceVersion: 1,
      sourceEventId,
      payload,
    });
    if (!result?.id) return null;
    if (!result.inserted) {
      // 同一材料重复登记时沿用已存 payload/epoch，避免用新 epoch 洗白旧任务。
      const stored = this.learning.getInput?.(result.id);
      if (stored) return { input: stored, inserted: false };
    }
    return { input: { id: result.id, payload, scopeKey: memoryKey }, inserted: result.inserted };
  }

  _learningSourceKey(event, text, sourceEventId) {
    if (sourceEventId) return `event:${sourceEventId}`;
    const base = [
      event?.channel ?? "local",
      event?.scope ?? "",
      event?.userId ?? "",
      event?.timestamp ?? "",
      text,
    ].join("\u0000");
    return `turn:${this._fingerprint(base)}`;
  }

  _serializableEvent(event) {
    try {
      return JSON.parse(JSON.stringify(event));
    } catch {
      return {
        id: event?.id ?? null,
        channel: event?.channel ?? null,
        scope: event?.scope ?? null,
        userId: event?.userId ?? null,
        groupId: event?.groupId ?? null,
        conversationId: event?.conversationId ?? null,
        text: event?.text ?? "",
        timestamp: event?.timestamp ?? null,
        fact: event?.fact?.route ? { route: event.fact.route } : {},
      };
    }
  }

  _payloadSourceKeys(evidenceKeys, evidenceSnapshot) {
    const keys = new Set(
      (Array.isArray(evidenceKeys) ? evidenceKeys : []).filter(
        (key) => typeof key === "string" && key,
      ),
    );
    for (const key of evidenceSnapshot?.keys ?? []) {
      if (typeof key === "string" && key) keys.add(key);
    }
    return [...keys];
  }

  async _readExistingMemories(access, memoryKey, limit = 20) {
    if (this.memoryService && access) {
      const result = await this.memoryService.read(access, {
        keys: [memoryKey],
        limit,
        includeCandidate: true,
      });
      return (result?.items ?? []).map((item) => ({
        ...item,
        id: item.memoryId ?? item.id,
        text: item.text ?? item.content ?? "",
      }));
    }
    const legacyAccess = legacyAccessForKey(memoryKey, { purpose: "memory" });
    const result = await this._legacyMemoryService.read(legacyAccess, {
      keys: [memoryKey],
      limit,
      includeCandidate: true,
    });
    return result?.items ?? [];
  }

  _memoryOpId({ memoryKey, event, sourceEventIds, decision, explicitKind }) {
    const origin =
      event?.ledgerEventId ??
      event?.id ??
      sourceEventIds?.[0] ??
      `${event?.channel ?? "local"}:${event?.scope ?? ""}:${event?.timestamp ?? ""}:${event?.userId ?? ""}`;
    return `memory:${memoryKey}:${origin}:${explicitKind ?? "auto"}:${this._fingerprint(decision.content)}`;
  }

  _evidenceForMemory(evidenceKeys, evidenceSnapshot) {
    const keys = new Set(
      (Array.isArray(evidenceKeys) ? evidenceKeys : []).filter(
        (key) => typeof key === "string" && key,
      ),
    );
    const sources = Array.isArray(evidenceSnapshot?.sources)
      ? evidenceSnapshot.sources.filter(
          (entry) => entry && typeof entry.key === "string" && keys.has(entry.key),
        )
      : [];
    if (!sources.length) return null;
    return {
      locators: sources.map((entry) => ({
        sourceKey: entry.key,
        sourceVersion: entry.version,
      })),
      sourceSnapshot: {
        sources: sources.map((entry) => ({ key: entry.key, version: entry.version })),
      },
    };
  }

  _memoryEpochScope(memoryKey) {
    return `memory:${memoryKey}`;
  }

  _dayKey() {
    return new Date(this.now()).toISOString().slice(0, 10);
  }

  _fingerprint(value) {
    return createHash("sha256").update(String(value)).digest("hex").slice(0, 32);
  }

  async _materialCurrent(payload, readGate = this.readGate) {
    const access = payload?.access;
    if (access && readGate?.access) {
      try {
        const fresh = await readGate.access({
          event: payload.event,
          purpose: "memory",
        });
        if (!fresh) return false;
        if ((access.routeId ?? null) !== (fresh.routeId ?? null)) return false;
        if ((access.identityVersion ?? null) !== (fresh.identityVersion ?? null)) {
          return false;
        }
        if ((access.permissionVersion ?? null) !== (fresh.permissionVersion ?? null)) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (payload?.sourceEventIds?.length && readGate?.isCurrentForEventIds) {
      try {
        if (!(await readGate.isCurrentForEventIds(payload.sourceEventIds))) {
          return false;
        }
      } catch {
        return false;
      }
    }
    if (payload?.evidenceSnapshot && readGate?.snapshotIsCurrent) {
      try {
        if (!(await readGate.snapshotIsCurrent(payload.evidenceSnapshot))) {
          return false;
        }
      } catch {
        return false;
      }
    }
    return true;
  }

  async _learningCommitCurrent(payload) {
    try {
      const epochs = this.learning.getEpochs([
        this._memoryEpochScope(payload.memoryKey),
        payload.profileScope,
      ]);
      if (
        !payload.epochs ||
        epochs[this._memoryEpochScope(payload.memoryKey)] !== payload.epochs.memory ||
        epochs[payload.profileScope] !== payload.epochs.profile
      ) {
        return false;
      }
      return this._materialCurrent(payload);
    } catch {
      return false;
    }
  }

  /**
   * 由统一 runner 的 memory_extract 处理器调用：消费所有 scope 的 pending
   * memory 输入；预算 bucket 由调用方 runtime context 固定为 background。
   */
  async processBackgroundLearning({ config = null, readGate = null } = {}) {
    if (!this.learning) return { processed: 0, saved: 0 };
    const resolvedConfig = config ?? (await this.getConfig());
    const memory = { ...memoryDefaults, ...(resolvedConfig.memory ?? {}) };
    if (!memory.enabled || !memory.autoExtract) return { processed: 0, saved: 0 };
    if (resolvedConfig.demo || !resolvedConfig.ai?.apiKey) {
      return { processed: 0, saved: 0 };
    }
    const effectiveReadGate = readGate ?? this.readGate;
    const inputs = this.learning.pendingInputs({
      pipeline: "memory",
      limit: 10,
    });
    let processed = 0;
    let saved = 0;
    for (const input of inputs) {
      const result = await this._processLearningInput(
        input,
        resolvedConfig,
        effectiveReadGate,
      );
      processed += 1;
      if (result) saved += 1;
    }
    return { processed, saved };
  }

  async _drainLearning({ memoryKey, config, readGate, access }) {
    if (!this.learning) return null;
    const inputs = this.learning.pendingInputs({
      pipeline: "memory",
      scopeKey: memoryKey,
      limit: 10,
    });
    let saved = null;
    for (const input of inputs) {
      const result = await this._processLearningInput(input, config, readGate);
      if (result) saved = result;
    }
    return saved;
  }

  async _processLearningInput(input, config, readGate) {
    const payload = input?.payload ?? {};
    const memoryKey = payload.memoryKey ?? input?.scopeKey;
    if (!memoryKey) return null;
    const memory = { ...memoryDefaults, ...(config.memory ?? {}) };
    if (!memory.enabled || !memory.autoExtract) return null;
    if (payload.explicitKind === "remember") {
      // 明确“记住”只做本地保存；崩溃后遗留的待处理输入也不改走模型。
      return this._saveExplicitLearning(input, {
        config,
        memory,
        readGate,
        access: payload.access ?? null,
        audience: payload.audience,
      });
    }
    const epochs = {
      memory: this.learning.getEpoch(this._memoryEpochScope(memoryKey)),
      profile: this.learning.getEpoch(payload.profileScope ?? ""),
    };
    if (
      !payload.epochs ||
      epochs.memory !== payload.epochs.memory ||
      epochs.profile !== payload.epochs.profile
    ) {
      await this._markInput(input.id, "skipped");
      return null;
    }
    if (!(await this._materialCurrent(payload, readGate))) {
      await this._markInput(input.id, "skipped");
      return null;
    }
    const jobKey = this._learningJobKey({
      pipeline: "memory",
      scopeKey: memoryKey,
      epochs,
      inputIds: [input.id],
      payload,
    });
    const existing = this.learning.getJob(jobKey);
    if (existing) {
      await this._markInput(input.id, existing.status === "committed" ? "processed" : "skipped");
      return null;
    }
    const claimed = await this.learning.claimJob({
      jobKey,
      pipeline: "memory",
      scopeKey: memoryKey,
      epochs,
      inputHash: this._fingerprint(JSON.stringify(payload)),
    });
    if (!claimed) {
      await this._markInput(input.id, "skipped");
      return null;
    }
    let outcome;
    try {
      outcome = await this._runLearningWork(payload, config, jobKey);
    } catch (error) {
      await this.learning.finishJob(jobKey, "unknown");
      await this._markInput(input.id, "skipped");
      this._warn("增量记忆判断失败，保留已登记事实不回放", payload.event, error);
      return null;
    }
    if (outcome?.status === "saved" || outcome?.status === "no-memory") {
      await this.learning.finishJob(jobKey, "committed", {
        status: outcome.status,
        memoryId: outcome.saved?.id ?? null,
      });
      await this._markInput(input.id, "processed");
      await this.learning.setWatermark("memory", memoryKey, {
        lastInputId: input.id,
        lastSourceKey: input.sourceKey,
        lastSourceVersion: input.sourceVersion,
        processedAt: this.now(),
        status: outcome.status,
      });
      return outcome.saved ?? null;
    }
    await this.learning.finishJob(jobKey, "skipped");
    await this._markInput(input.id, "skipped");
    return null;
  }

  async _markInput(id, status) {
    try {
      await this.learning.markInputs([id], status);
    } catch {
      // 状态记录失败不会把已完成的判断重新变成可重放。
    }
  }

  _learningJobKey({ pipeline, scopeKey, epochs, inputIds, payload }) {
    return this._fingerprint(
      JSON.stringify({
        pipeline,
        scopeKey,
        epochs,
        inputIds: inputIds ?? [],
        payload: payload?.sourceEventIds ?? [],
      }),
    );
  }

  async _saveExplicitLearning(input, { config, memory, readGate, access, audience }) {
    const payload = input?.payload ?? {};
    const memoryKey = payload.memoryKey ?? input?.scopeKey;
    if (!payload.explicitKind || !payload.text) {
      await this._markInput(input.id, "skipped");
      return null;
    }
    const content = explicitMemoryDirective(payload.text).content;
    if (!content) {
      await this._markInput(input.id, "skipped");
      return null;
    }
    const epochs = {
      memory: this.learning.getEpoch(this._memoryEpochScope(memoryKey)),
      profile: this.learning.getEpoch(payload.profileScope ?? ""),
    };
    const jobKey = this._learningJobKey({
      pipeline: "memory",
      scopeKey: memoryKey,
      epochs,
      inputIds: [input.id],
      payload,
    });
    const existing = this.learning.getJob(jobKey);
    if (existing) {
      await this._markInput(input.id, existing.status === "committed" ? "processed" : "skipped");
      return null;
    }
    const claimed = await this.learning.claimJob({
      jobKey,
      pipeline: "memory",
      scopeKey: memoryKey,
      epochs,
      inputHash: this._fingerprint(JSON.stringify(payload)),
    });
    if (!claimed) {
      await this._markInput(input.id, "skipped");
      return null;
    }
    if (!(await this._learningCommitCurrent(payload))) {
      await this.learning.finishJob(jobKey, "skipped");
      await this._markInput(input.id, "skipped");
      return null;
    }
    const decision = {
      shouldRemember: true,
      type: "fact",
      content,
      importance: 9,
      reason: "用户明确要求记住",
    };
    let saved = null;
    try {
      saved = await this._commitMemoryDecision({
        decision,
        memoryKey,
        memory,
        access: access ?? payload.access,
        readGate,
        audience: audience ?? payload.audience,
        sourceEventIds: payload.sourceEventIds,
        evidenceKeys: payload.evidenceKeys,
        evidenceSnapshot: payload.evidenceSnapshot,
        attachEvidence: this.sources?.attachEvidence
          ? (args) => this.sources.attachEvidence(args)
          : null,
        commitCheck: () => this._learningCommitCurrent(payload),
        event: payload.event,
        explicitKind: "remember",
      });
    } catch (error) {
      await this.learning.finishJob(jobKey, "unknown");
      await this._markInput(input.id, "skipped");
      this._warn("显式记忆写入失败", payload.event, error);
      return null;
    }
    if (saved) {
      await this.learning.finishJob(jobKey, "committed", { status: "explicit", memoryId: saved.id });
      await this._markInput(input.id, "processed");
      await this.learning.setWatermark("memory", memoryKey, {
        lastInputId: input.id,
        lastSourceKey: input.sourceKey,
        lastSourceVersion: input.sourceVersion,
        processedAt: this.now(),
        status: "explicit",
      });
    } else {
      await this.learning.finishJob(jobKey, "skipped");
      await this._markInput(input.id, "skipped");
    }
    return saved;
  }

  async _runLearningWork(payload, config, jobKey) {
    const memory = { ...memoryDefaults, ...(config.memory ?? {}) };
    let origin = null;
    if (this.stage3) {
      try {
        origin = this.stage3.captureWork({
          type: "memory",
          event: payload.event,
          ...(payload.access ? { access: payload.access } : {}),
          ...(payload.sourceEventIds?.length
            ? { sourceEventIds: payload.sourceEventIds }
            : {}),
          ...(payload.evidenceSnapshot
            ? { sourceSnapshot: payload.evidenceSnapshot }
            : {}),
        });
      } catch (error) {
        this._warn("增量记忆来源捕获失败", payload.event, error);
        return { status: "skipped" };
      }
      if (!(await this._canLearnInStage3(origin))) {
        return { status: "skipped" };
      }
    }
    const work = async (scope) => {
      if (!(await this._learningCommitCurrent(payload))) {
        return { status: "skipped" };
      }
      const decision = await this._judgeLearning(payload, config, memory, scope);
      if (!decision?.shouldRemember || !decision.content) {
        return { status: "no-memory" };
      }
      if (!(await this._learningCommitCurrent(payload))) {
        return { status: "skipped" };
      }
      const saved = await this._commitMemoryDecision({
        decision,
        memoryKey: payload.memoryKey,
        memory,
        access: payload.access,
        readGate: this.readGate,
        audience: payload.audience,
        sourceEventIds: payload.sourceEventIds,
        evidenceKeys: payload.evidenceKeys,
        evidenceSnapshot: payload.evidenceSnapshot,
        attachEvidence: this.sources?.attachEvidence
          ? (args) => this.sources.attachEvidence(args)
          : null,
        commitCheck: () => this._learningCommitCurrent(payload),
        origin,
        scope,
        event: payload.event,
        explicitKind: payload.explicitKind,
      });
      return saved ? { status: "saved", saved } : { status: "skipped" };
    };
    if (!this.stage3 || !origin) return work(null);
    try {
      return await this.stage3.runWork(
        {
          type: "memory",
          origin,
          event: payload.event,
          ...(payload.access ? { access: payload.access } : {}),
          ...(payload.sourceEventIds?.length
            ? { sourceEventIds: payload.sourceEventIds }
            : {}),
          ...(payload.evidenceSnapshot
            ? { sourceSnapshot: payload.evidenceSnapshot }
            : {}),
          dedupeKey: jobKey,
        },
        work,
      );
    } catch (error) {
      if (isStage3Skip(error)) return { status: "skipped" };
      throw error;
    }
  }

  async _judgeLearning(payload, config, memory, scope) {
    const plain = String(payload.text ?? "").replace(/[\s\p{P}\p{S}]/gu, "");
    if (plain.length < 2) return null;
    const existing = await this._readExistingMemories(
      payload.access,
      payload.memoryKey,
      20,
    );
    const messages = buildJudgeMessages({
      text: payload.text,
      history: payload.history,
      existing,
      scope: payload.event?.scope,
      groupId: payload.event?.groupId,
      userId: payload.event?.userId,
    });
    const request = {
      config: {
        ...config.ai,
        model: memory.judgeModel?.trim() || config.ai.model,
        temperature: 0.1,
      },
      messages,
      timeoutMs: memory.judgeTimeoutMs,
      maxTokens: 300,
      thinking: "disabled",
      fetchImpl: this.fetchImpl,
    };
    const reply = scope ? await scope.chat(request) : await this.chat(request);
    return parseMemoryDecision(reply.content);
  }

  /**
   * 明确纠正/忘记入口调用：持久提升记忆与画像 epoch，并作废尚未处理的旧材料。
   * 已完成处理的事实仍由原删除/墓碑语义负责，不会被重新学回来。
   */
  async noteCorrection({ memoryKey = null, profileScope = null, reason = "correction" } = {}) {
    if (!this.learning) return { ok: false, bumped: [] };
    const bumped = [];
    try {
      if (memoryKey) {
        const scope = this._memoryEpochScope(memoryKey);
        await this.learning.bumpEpoch(scope, reason);
        await this.learning.markInputsSupersededByScope({
          pipeline: "memory",
          scopeKey: memoryKey,
        });
        bumped.push(scope);
      }
      if (profileScope) {
        await this.learning.bumpEpoch(profileScope, reason);
        await this.learning.markInputsSupersededByScope({
          pipeline: "profile",
          scopeKey: profileScope.replace(/^profile:/u, ""),
        });
        bumped.push(profileScope);
      }
      return { ok: true, bumped };
    } catch {
      return { ok: false, bumped };
    }
  }

  async invalidateDerived({ sourceKeys = [] } = {}) {
    if (!this.learning || !sourceKeys.length) return 0;
    try {
      return await this.learning.markInputsSupersededBySources({
        pipeline: "memory",
        sourceKeys,
      });
    } catch {
      return 0;
    }
  }


  async _learnTurn({
    event,
    memoryKey,
    history,
    config,
    memory,
    access = null,
    readGate = null,
    audience = { kind: "none" },
    sourceEventIds = [],
    evidenceKeys = [],
    evidenceSnapshot = null,
    commitCheck = null,
    attachEvidence = null,
    text,
    explicit,
    origin = null,
    scope = null,
  }) {
    let decision;
    if (explicit.kind === "remember") {
      if (!explicit.content) return null;
      decision = {
        shouldRemember: true,
        type: "fact",
        content: explicit.content,
        importance: 9,
        reason: "用户明确要求记住",
      };
    } else {
      const plain = text.replace(/[\s\p{P}\p{S}]/gu, "");
      if (plain.length < 2) return null;
      const existing = await this._readExistingMemories(access, memoryKey, 20);
      const messages = buildJudgeMessages({
        text,
        history,
        existing,
        scope: event.scope,
        groupId: event.groupId,
        userId: event.userId,
      });
      const reply = scope
        ? await scope.chat({
            config: {
              ...config.ai,
              model: memory.judgeModel?.trim() || config.ai.model,
              temperature: 0.1,
            },
            messages,
            timeoutMs: memory.judgeTimeoutMs,
            maxTokens: 300,
            thinking: "disabled",
            fetchImpl: this.fetchImpl,
          })
        : await this.chat({
            config: {
              ...config.ai,
              model: memory.judgeModel?.trim() || config.ai.model,
              temperature: 0.1,
            },
            messages,
            timeoutMs: memory.judgeTimeoutMs,
            maxTokens: 300,
            thinking: "disabled",
            fetchImpl: this.fetchImpl,
          });
      decision = parseMemoryDecision(reply.content);
    }

    return this._commitMemoryDecision({
      decision,
      memoryKey,
      memory,
      access,
      readGate,
      audience,
      sourceEventIds,
      evidenceKeys,
      evidenceSnapshot,
      attachEvidence,
      commitCheck,
      origin,
      scope,
      event,
      explicitKind: explicit.kind,
    });
  }

  async _commitMemoryDecision({
    decision,
    memoryKey,
    memory,
    access = null,
    readGate = null,
    audience = { kind: "none" },
    sourceEventIds = [],
    evidenceKeys = [],
    evidenceSnapshot = null,
    attachEvidence = null,
    commitCheck = null,
    origin = null,
    scope = null,
    event = null,
    explicitKind = null,
  }) {
    if (!decision?.shouldRemember || !decision.content) return null;
    if (explicitKind !== "remember" && decision.importance < memory.minImportance) {
      return null;
    }
    if (commitCheck) {
      try {
        if (!(await commitCheck())) return null;
      } catch {
        return null;
      }
    }
    // 先用调度时捕获的 origin 复核来源/调试归属，再走工作作用域提交门；
    // 两次都通过才允许写正常长期记忆。
    if (this.stage3 && origin && !(await this._canLearnInStage3(origin))) {
      return null;
    }
    if (!(await this._commitGate(scope))) return null;

    const remoteAccess = Boolean(access && access.route?.platform !== "local");
    const requiresEvidence = Boolean(attachEvidence && remoteAccess);
    if (requiresEvidence && evidenceKeys.length === 0) {
      // 远端事实没有可核验来源时不发布 confirmed，避免假保护。
      this._warn("跳过无独立证据的自动记忆", event);
      return null;
    }
    if (requiresEvidence && readGate && evidenceSnapshot) {
      const current = await readGate.snapshotIsCurrent(evidenceSnapshot);
      if (!current) return null;
    }
    let saved = null;
    if (this.memoryService) {
      if (!access) {
        this._warn("缺少可信访问上下文，跳过长期记忆写入", event);
        return null;
      }
      const evidence = this._evidenceForMemory(evidenceKeys, evidenceSnapshot);
      const result = await this.memoryService.apply(access, {
        opId: this._memoryOpId({
          memoryKey,
          event,
          sourceEventIds,
          decision,
          explicitKind,
        }),
        key: memoryKey,
        memory: {
          content: decision.content,
          type: decision.type,
          importance: decision.importance,
          basisKind: explicitKind === "remember" ? "manual" : "self_statement",
          audience,
          ...(evidence ? { evidence: evidence.locators, sourceSnapshot: evidence.sourceSnapshot } : {}),
        },
        ...(evidence
          ? { evidence: evidence.locators, sourceSnapshot: evidence.sourceSnapshot }
          : {}),
        maxPerScope: memory.maxPerKey,
      });
      if (!result?.memoryId) return null;
      saved = {
        id: result.memoryId,
        content: decision.content,
        type: decision.type,
        importance: decision.importance,
        source: "auto",
        status: result.status === "applied" ? "confirmed" : "candidate",
        version: result.revision ?? null,
      };
      if (
        requiresEvidence &&
        !(result.status === "applied" && evidence)
      ) {
        // 保留 candidate（不可普通注入），绝不宣称已确认。
        this._warn("记忆证据未确认，保留 candidate", event);
      }
    } else {
      const legacyAccess = legacyAccessForKey(memoryKey, {
        purpose: "memory",
        write: true,
      });
      const result = await this._legacyMemoryService.apply(legacyAccess, {
        opId: this._memoryOpId({
          memoryKey,
          event,
          sourceEventIds,
          decision,
          explicitKind,
        }),
        key: memoryKey,
        memory: {
          content: decision.content,
          type: decision.type,
          importance: decision.importance,
          source: "auto",
          // 先写成不可注入 candidate，证据绑定成功后再由治理层发布 confirmed。
          factState: requiresEvidence ? "candidate" : "confirmed",
          audience,
        },
        maxMemories: memory.maxPerKey,
      });
      if (!result?.memoryId) return null;
      saved = {
        id: result.memoryId,
        content: decision.content,
        type: decision.type,
        importance: decision.importance,
        source: "auto",
        status: requiresEvidence ? "candidate" : "confirmed",
        version: result.revision ?? null,
      };
      if (attachEvidence && evidenceKeys.length) {
        try {
          if (requiresEvidence && readGate && evidenceSnapshot) {
            const stillCurrent = await readGate.snapshotIsCurrent(evidenceSnapshot);
            if (!stillCurrent) return saved;
          }
          const attached = await attachEvidence({
            memoryKey,
            memoryId: saved.id,
            sourceKeys: evidenceKeys,
            sourceEventIds,
          });
          if (
            requiresEvidence &&
            !(attached?.ok && attached.value?.status === "confirmed")
          ) {
            // 保留 candidate（不可普通注入），绝不宣称已确认。
            this._warn("记忆证据绑定未确认，保留 candidate", event);
          }
        } catch (error) {
          this._warn("记忆证据绑定失败，保留 candidate", event, error);
        }
      }
    }
    try {
      this.logger?.info?.(
        `Long-term memory saved [${decision.type}, ${decision.importance}]: ${truncate(
          decision.content,
          60,
        )}`,
      );
    } catch {
      // Logging must not affect replies.
    }
    return saved;
  }

  _warn(message, event, error = null) {
    try {
      this.logger?.warn?.(message, {
        routeId: event?.fact?.route?.routeId ?? null,
        message: error ? String(error.message ?? error).slice(0, 200) : undefined,
      });
    } catch {
      // Logging must not affect replies.
    }
  }

  pendingCount() {
    return this._pending.size;
  }

  async flush({ timeoutMs = 5000 } = {}) {
    const pending = [...this._pending];
    if (!pending.length) return true;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(100, timeoutMs));
      timer.unref?.();
    });
    try {
      const result = await Promise.race([
        Promise.allSettled(pending).then(() => true),
        timeout,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
    }
  }
}
