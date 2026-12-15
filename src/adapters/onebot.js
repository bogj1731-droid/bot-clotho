import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import {
  AdapterError,
  asAdapterError,
  bodyFromOneBotReply,
  logSafely,
  maskId,
  normalizeOneBotId,
  normalizePolicy,
  oneBotEchoMatches,
  parseOneBotMessage,
  policyReason,
  redactSecrets,
} from "./shared.js";
import { normalizeOneBotEvent, normalizeOneBotFriendRequest } from "./onebot-normalize.js";
import { interactionCapabilities, unsupportedCapability } from "./interaction-capabilities.js";
import { napcatProfile } from "../bridges/napcat.js";
import {
  claimAccountOwner,
  releaseAccountOwner,
  releaseAllAccountOwners,
} from "../bridges/account-lock.js";

const RECONNECT_DELAYS = [1_000, 2_000, 5_000, 10_000, 30_000];
const RATE_LIMIT_BLOCK_MS = 60_000;
const HISTORY_PAGE_SIZE = 100;
const HISTORY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const READ_ONLY_ACTIONS = new Set(["get_status", "get_login_info"]);
const CHAT_ACTION_POLICY = new Set([
  "send_private_msg",
  "send_group_msg",
  "send_like",
  "delete_msg",
  "set_input_status",
  "set_friend_add_request",
  "friend_poke",
  "group_poke",
  "set_msg_emoji_like",
]);
const FRIEND_REQUEST_TTL_MS = 24 * 60 * 60 * 1_000;
const FRIEND_REQUEST_MEMORY_LIMIT = 256;
const RESTRICTION_RANK = { "rate-limit": 1, "permission-disabled": 2, "risk-control": 3 };
/**
 * 已知的 NapCat 扩展动作。非 extension 动作（OneBot 标准查询/发送）不受
 * profile 白名单限制；未知后端不能借 call() 继承这些扩展。
 */
const BRIDGE_EXTENSION_ACTIONS = new Set([
  "set_input_status",
  "delete_msg",
  "friend_poke",
  "group_poke",
  "set_msg_emoji_like",
  "get_friend_msg_history",
  "get_group_msg_history",
  "send_qzone_msg",
  "get_cookies",
  "send_like",
  "set_friend_add_request",
]);

export class OneBotAdapter {
  constructor({
    getConfig,
    logger = console,
    socketFactory = (url, options) => new WebSocket(url, options),
    timers = globalThis,
    random = Math.random,
    guardSend = null,
    guardAction = null,
    profile = null,
    moduleId = null,
    instanceId = null,
    instanceConfig = null,
    onStateChange = null,
  } = {}) {
    if (typeof getConfig !== "function") throw new TypeError("getConfig must be a function");
    if (guardSend !== null && typeof guardSend !== "function") {
      throw new TypeError("guardSend must be a function or null");
    }
    if (guardAction !== null && typeof guardAction !== "function") {
      throw new TypeError("guardAction must be a function or null");
    }
    if (typeof socketFactory !== "function") throw new TypeError("socketFactory must be a function");
    if (onStateChange !== null && typeof onStateChange !== "function") {
      throw new TypeError("onStateChange must be a function or null");
    }
    if (
      profile !== null &&
      (typeof profile !== "object" || typeof profile.interactionCapabilities !== "function")
    ) {
      throw new TypeError("profile must be a bridge profile object or null");
    }
    if (
      instanceConfig !== null &&
      typeof instanceConfig !== "function" &&
      typeof instanceConfig !== "object"
    ) {
      throw new TypeError("instanceConfig must be an object, a function or null");
    }

    this.getConfig = getConfig;
    this.logger = logger;
    this.guardSend = guardSend;
    this.guardAction = guardAction;
    this.socketFactory = socketFactory;
    this.timers = timers;
    this.random = random;
    this.profile = profile ?? napcatProfile;
    this.moduleId = moduleId ?? this.profile.moduleId ?? "napcat";
    this.instanceId = instanceId ?? null;
    this._instanceConfig = instanceConfig;
    this._onStateChange = onStateChange;
    this._running = false;
    this._state = "stopped";
    this._connected = false;
    this._online = null;
    this._good = null;
    this._socketOpenedAt = 0;
    this._socket = null;
    this._onMessage = null;
    this._generation = 0;
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._lastError = null;
    this._lastEventAt = null;
    this._lastConfig = null;
    this._selfId = null;
    this._pending = new Map();
    this._echoCounter = 0;
    this._actionBlocked = false;
    this._blockedReason = null;
    this._blockedUntil = null;
    this._namespace = "default";
    this._verification = {
      required: false,
      expectedAccountId: null,
      state: "not-required",
      verified: true,
      observedAccountId: null,
      mismatch: false,
      error: null,
    };
    this._epoch = randomUUID();
    this._ownerToken = randomUUID();
    this._fenced = false;
    this._sentMessageIds = new Set();
    this._sentMessageOrder = [];
    this._sequence = 0;
    this._friendRequests = new Map();
    this._onFriendRequest = null;
  }

  get connectionGeneration() {
    return this._generation;
  }

  get processEpoch() {
    return this._epoch;
  }

  get observedAccountId() {
    return this._verification.verified === true && this._selfId ? String(this._selfId) : null;
  }

  get accountKey() {
    const accountId = this.observedAccountId;
    if (!accountId) return null;
    return `${this._namespace}:${accountId}`;
  }

  /**
   * Trusted target snapshot for work created against this adapter. The
   * generation changes on every real reconnect, so queued work captured with
   * this snapshot cannot silently move to a newer connection.
   */
  target() {
    return {
      instanceId: this.instanceId,
      moduleId: this.moduleId,
      namespace: this._namespace,
      accountId: this.observedAccountId,
      generation: this._generation,
      epoch: this._epoch,
      domain: this._messageDomain(),
    };
  }

  sessionScope() {
    return [
      this.instanceId ?? this.moduleId,
      this._generation,
      this.observedAccountId ?? "",
      this._epoch,
    ].join(":");
  }

  get supportsFriendRequests() {
    return this.profile?.friendRequestsSupported !== false;
  }

  /** 该实例声明的完整能力表（旧消费者仍走 interactionCapabilities）。 */
  capabilities() {
    return this.profile.capabilities();
  }

  /**
   * Register a handler for minimal friend-request facts. The OneBot flag is
   * kept in this adapter's memory and is never included in the fact.
   */
  setFriendRequestHandler(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("friend request handler must be a function");
    }
    this._onFriendRequest = handler;
  }

  /**
   * Answer a previously received friend request. Callers must make this call
   * idempotent: a missing in-memory flag is a confirmed-not-executed failure,
   * never a reason to guess or resend.
   */
  async decideFriendRequest({ requestId, approve = false } = {}) {
    const id = String(requestId ?? "").trim();
    if (!id) {
      throw new AdapterError("Friend request id is required", "REQUEST_ID_INVALID", {
        category: "validation",
      });
    }
    const entry = this._friendRequests.get(id);
    if (!entry || typeof entry.flag !== "string" || !entry.flag) {
      throw new AdapterError(
        "Friend request flag is no longer available in memory",
        "FLAG_MISSING",
        { category: "validation" },
      );
    }
    await this.call("set_friend_add_request", {
      flag: entry.flag,
      approve: approve === true,
    });
    this._friendRequests.delete(id);
    return { requestId: id, approved: approve === true };
  }

  async start(onMessage) {
    if (typeof onMessage !== "function") throw new TypeError("onMessage must be a function");
    if (this._running) return;
    this._clearActionBlock();
    this._fenced = false;

    const config = this._readConfig();
    this._namespace = config.namespace;
    this._resetVerification(config);
    if (!config.enabled) {
      this._setState("disabled");
      return;
    }
    if (!config.url) {
      throw new AdapterError("OneBot URL is required", "ONEBOT_CONFIG_INVALID", {
        category: "config",
        fatal: true,
      });
    }

    this._lastConfig = config;
    this._onMessage = onMessage;
    this._running = true;
    this._generation += 1;
    this._reconnectAttempts = 0;
    this._socketOpenedAt = 0;
    this._setState("connecting");
    this._lastError = null;
    this._connect(this._generation);
  }

  async stop() {
    this._running = false;
    this._generation += 1;
    this._setState("stopped");
    this._fenced = false;
    this._connected = false;
    this._online = null;
    this._good = null;
    this._socketOpenedAt = 0;
    this._friendRequests.clear();
    releaseAllAccountOwners(this._ownerToken);
    this._verification = {
      ...this._verification,
      state: this._verification.required ? "pending" : "not-required",
      verified: this._verification.required !== true,
      observedAccountId: null,
      mismatch: false,
      error: null,
    };
    this._clearReconnectTimer();
    this._rejectPending(
      new AdapterError("OneBot adapter stopped", "ONEBOT_DISCONNECTED", {
        category: "state",
        retryable: true,
      }),
    );
    const socket = this._socket;
    this._socket = null;
    if (socket) {
      try {
        if (typeof socket.terminate === "function") socket.terminate();
        else if (typeof socket.close === "function") socket.close(1000, "adapter stopped");
      } catch (error) {
        logSafely(this.logger, "debug", `OneBot socket close failed: ${error?.message ?? error}`);
      }
    }
  }

  /**
   * 人工切换的旧实例围栏：拒绝新的入站、发送与扩展动作，但已经发出的 RPC
   * 继续保留原监听/原超时，由真实回执或 unknown 结束。围栏不撤销发送事实，
   * 也不代表传输已关闭。
   */
  fence() {
    this._fenced = true;
  }

  /**
   * 等待已发出 RPC 真实 settle（或各自原有超时）。只等待，不提前 reject、
   * 不重发。超时返回 false 时 in-flight 仍是 unknown。
   */
  async drain({ timeoutMs = 15_000 } = {}) {
    if (this._pending.size === 0) return true;
    const limit = Math.max(0, Number(timeoutMs) || 0);
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        if (this._pending.size === 0) {
          resolve(true);
          return;
        }
        if (Date.now() - startedAt >= limit) {
          resolve(false);
          return;
        }
        const timer = this.timers.setTimeout(tick, 25);
        timer?.unref?.();
      };
      tick();
    });
  }

  async send(event, reply) {
    if (!event || !["private", "group"].includes(event.scope)) {
      throw new AdapterError("Invalid OneBot event", "ONEBOT_EVENT_INVALID", {
        category: "validation",
      });
    }
    this._assertTarget(event);
    const policy = normalizePolicy(this._currentPolicy());
    if (policy.paused) {
      throw new AdapterError("OneBot policy is paused", "POLICY_PAUSED", { category: "policy" });
    }
    if (this.guardSend) {
      const decision = await this.guardSend(event, reply, { action: "send" });
      if (decision === false || decision?.allowed === false) {
        throw new AdapterError(
          "Send blocked by governance policy",
          "SEND_GOVERNANCE_BLOCKED",
          { category: "policy" },
        );
      }
    }

    const message = bodyFromOneBotReply(reply);
    if (event.scope === "private") {
      const result = await this.call("send_private_msg", {
        user_id: normalizeOneBotId(event.userId),
        message,
      }, { target: event.target });
      this._rememberSentMessageId(result);
      return this._deliveryReceipt(result, event);
    }
    const result = await this.call("send_group_msg", {
      group_id: normalizeOneBotId(event.groupId ?? event.conversationId),
      message,
    }, { target: event.target });
    this._rememberSentMessageId(result);
    return this._deliveryReceipt(result, event);
  }

  /**
   * Persisted delivery identities stay in this implementation's domain. Only
   * the platform receipt keeps the raw id for traceability; NapCat keeps its
   * historical raw receipt shape.
   */
  _deliveryReceipt(result, event) {
    if (this.moduleId === "napcat") return result;
    const raw = result?.message_id ?? result?.data?.message_id;
    if (raw === undefined || raw === null || raw === "") return result;
    const accountId =
      event?.route?.botAccountId || this.observedAccountId || this._selfId || "";
    const receipt = {
      ...result,
      message_id: `${this.moduleId}:${accountId}:${String(raw)}`,
      raw_message_id: String(raw),
    };
    if (result?.data && typeof result.data === "object") {
      receipt.data = { ...result.data, raw_message_id: String(raw) };
    }
    return receipt;
  }

  /**
   * 互动能力声明。具体声明由注入的 bridge profile 决定：默认 NapCat 保持
   * 旧声明，未知后端只能返回 unknown/unsupported，不能继承 NapCat 扩展。
   * 官方 QQ 走 QQAdapter 的全量 unsupported 声明。
   */
  interactionCapabilities(event) {
    if (event?.channel && event.channel !== "onebot") {
      const unsupported = (reason) => unsupportedCapability(reason, { label: "OneBot" });
      return interactionCapabilities({
        typing: unsupported("onebot_channel_mismatch"),
        recall: unsupported("onebot_channel_mismatch"),
        poke: unsupported("onebot_channel_mismatch"),
        reaction: unsupported("onebot_channel_mismatch"),
      });
    }
    return this.profile.interactionCapabilities(event);
  }

  /**
   * 自身消息撤回能力声明。delete_msg 是 OneBot 标准动作，但当前实际实现
   * 由 NapCat 提供；真实平台回执未在本阶段验证。
   */
  recallCapability(event) {
    return this.interactionCapabilities(event).recall;
  }

  /** 仅撤回当前 bot 自己已发送的消息；ID 必须来自持久投递单元。 */
  async recall(event, messageId) {
    this._assertTarget(event);
    if (event?.channel !== "onebot") {
      throw new AdapterError(
        "OneBot recall is not supported for this channel",
        "ONEBOT_RECALL_UNSUPPORTED",
        { category: "unsupported" },
      );
    }
    if (!this.recallCapability(event).supported) {
      throw new AdapterError(
        "OneBot recall is not supported by this bridge profile",
        "ONEBOT_RECALL_UNSUPPORTED",
        { category: "unsupported" },
      );
    }
    const raw = String(messageId ?? "").trim();
    if (!raw) {
      throw new AdapterError("OneBot recall needs a message id", "ONEBOT_RECALL_ID_INVALID", {
        category: "validation",
      });
    }
    const rawId = this._rawRecallId(raw);
    const numeric = /^\d+$/.test(rawId) ? Number(rawId) : NaN;
    const paramsId = Number.isSafeInteger(numeric) ? numeric : rawId;
    return this.call("delete_msg", { message_id: paramsId });
  }

  async setInputStatus(event) {
    if (!event || event.scope !== "private") return { status: "skipped" };
    this._assertTarget(event);
    if (event.channel && event.channel !== "onebot") return { status: "skipped" };
    if (!this.interactionCapabilities(event).typing.supported) {
      return { status: "unsupported" };
    }
    const policy = normalizePolicy(this._currentPolicy());
    if (policy.paused) return { status: "paused" };
    const userId = String(event.userId ?? "").trim();
    if (!/^\d+$/.test(userId)) return { status: "skipped" };
    return this.call(
      "set_input_status",
      { user_id: userId, event_type: 1 },
      { bestEffort: true },
    );
  }

  /**
   * NapCat 拍一拍（扩展动作）。targetId 默认是 event.userId，即拍回当前
   * 会话里真正发出 poke 的人；群聊需要完整 groupId。禁止拍自己，避免
   * 自己触发自己的循环。
   */
  async poke(event, targetId = event?.userId) {
    this._assertTarget(event);
    if (!event || event.channel !== "onebot") {
      throw new AdapterError(
        "OneBot poke is not supported for this channel",
        "ONEBOT_POKE_UNSUPPORTED",
        { category: "unsupported" },
      );
    }
    if (!this.interactionCapabilities(event).poke.supported) {
      throw new AdapterError(
        "OneBot poke is not supported by this bridge profile",
        "ONEBOT_POKE_UNSUPPORTED",
        { category: "unsupported" },
      );
    }
    if (!["private", "group"].includes(event.scope)) {
      throw new AdapterError("OneBot poke needs a private or group route", "ONEBOT_POKE_SCOPE_INVALID", {
        category: "validation",
      });
    }
    const target = normalizeOneBotId(targetId);
    if (target === "" || target === null) {
      throw new AdapterError("OneBot poke needs a target id", "ONEBOT_POKE_TARGET_INVALID", {
        category: "validation",
      });
    }
    if (this._selfId !== null && String(target) === String(this._selfId)) {
      throw new AdapterError("OneBot poke must not target the bot itself", "ONEBOT_POKE_SELF", {
        category: "control",
      });
    }
    if (event.scope === "private") {
      return this.call("friend_poke", { user_id: target });
    }
    const groupId = normalizeOneBotId(event.groupId ?? event.conversationId);
    if (groupId === "" || groupId === null) {
      throw new AdapterError("OneBot group poke needs a group id", "ONEBOT_POKE_GROUP_INVALID", {
        category: "validation",
      });
    }
    return this.call("group_poke", { group_id: groupId, user_id: target });
  }

  /**
   * NapCat 表情回应（扩展动作）。messageId 必须来自本程序已验证的来源
   * 消息，调用方不得用模型猜测的平台 ID。
   */
  async react(event, messageId, emojiId) {
    this._assertTarget(event);
    if (!event || event.channel !== "onebot") {
      throw new AdapterError(
        "OneBot reaction is not supported for this channel",
        "ONEBOT_REACTION_UNSUPPORTED",
        { category: "unsupported" },
      );
    }
    if (!this.interactionCapabilities(event).reaction.supported) {
      throw new AdapterError(
        "OneBot reaction is not supported by this bridge profile",
        "ONEBOT_REACTION_UNSUPPORTED",
        { category: "unsupported" },
      );
    }
    const raw = String(messageId ?? "").trim();
    const emoji = String(emojiId ?? "").trim();
    if (!raw || !/^\d+$/.test(emoji)) {
      throw new AdapterError("OneBot reaction needs a message id and numeric emoji id", "ONEBOT_REACTION_PARAMS_INVALID", {
        category: "validation",
      });
    }
    const numeric = /^\d+$/.test(raw) ? Number(raw) : NaN;
    const paramsId = Number.isSafeInteger(numeric) ? numeric : raw;
    return this.call("set_msg_emoji_like", {
      message_id: paramsId,
      emoji_id: emoji,
    });
  }

  async fetchHistory(
    event,
    {
      maxAgeMs = HISTORY_MAX_AGE_MS,
      pageSize = HISTORY_PAGE_SIZE,
      now = Date.now,
    } = {},
  ) {
    if (!event || event.channel !== "onebot") return [];
    this._assertTarget(event);
    if (!["private", "group"].includes(event.scope)) return [];
    if (this.capabilities().history.support !== "supported") return [];
    if (this._refreshRestrictionState()) return [];

    const currentTime = typeof now === "function" ? Number(now()) : Number(now);
    const cutoff = currentTime - Math.max(0, Number(maxAgeMs) || 0);
    const boundedPageSize =
      Number.isInteger(pageSize) && pageSize > 0 ? pageSize : HISTORY_PAGE_SIZE;
    const action =
      event.scope === "private" ? "get_friend_msg_history" : "get_group_msg_history";
    const target =
      event.scope === "private"
        ? { user_id: String(event.userId) }
        : { group_id: String(event.groupId ?? event.conversationId) };

    const fetchPage = async (messageSeq, reverseOrder) => {
      const params = {
        ...target,
        count: boundedPageSize,
        disable_get_url: true,
        parse_mult_msg: false,
      };
      if (messageSeq) {
        params.message_seq = String(messageSeq);
        params.reverse_order = reverseOrder === true;
      }
      const data = await this.call(action, params);
      return Array.isArray(data?.messages) ? data.messages : [];
    };

    const records = [];
    const seen = new Set();
    let messageSeq = null;
    let reverseOrder = true;
    let triedAlternative = false;
    let oldestTime = Infinity;

    for (;;) {
      const page = await fetchPage(messageSeq, reverseOrder);
      if (!page.length) break;

      let pageMinTime = Infinity;
      let pageOldestMessage = null;
      let hasNew = false;
      for (const message of page) {
        const id = historyMessageId(message);
        if (id) {
          if (seen.has(id)) continue;
          seen.add(id);
        }
        const time = historyMessageTime(message);
        if (time === null) continue;
        hasNew = true;
        if (time < pageMinTime) {
          pageMinTime = time;
          pageOldestMessage = message;
        }
        if (time < cutoff) continue;
        const normalized = normalizeHistoryMessage(message, time);
        if (normalized) records.push(normalized);
      }

      if (!hasNew || pageMinTime === Infinity) {
        if (messageSeq && !triedAlternative) {
          triedAlternative = true;
          reverseOrder = !reverseOrder;
          continue;
        }
        break;
      }
      if (pageMinTime < cutoff) break;
      if (pageMinTime >= oldestTime) {
        if (messageSeq && !triedAlternative) {
          triedAlternative = true;
          reverseOrder = !reverseOrder;
          continue;
        }
        break;
      }

      triedAlternative = false;
      oldestTime = pageMinTime;
      const nextSeq = historyMessageSeq(pageOldestMessage);
      if (!nextSeq) break;
      messageSeq = nextSeq;
      reverseOrder = true;
    }

    return records.sort((left, right) => right.time - left.time);
  }

  async like(userId, times = 1) {
    const policy = normalizePolicy(this._currentPolicy());
    if (policy.paused) {
      throw new AdapterError("OneBot actions are paused", "POLICY_PAUSED", {
        category: "policy",
      });
    }
    if (!policy.autoActions) {
      throw new AdapterError("OneBot automatic actions are disabled", "AUTO_ACTIONS_DISABLED", {
        category: "policy",
      });
    }
    const count = Number(times);
    if (!Number.isInteger(count) || count < 1 || count > 10) {
      throw new AdapterError(
        "OneBot like count must be an integer from 1 to 10",
        "ONEBOT_LIKE_ARGUMENT_INVALID",
        { category: "validation" },
      );
    }
    const target = String(userId ?? "").trim();
    const normalizedTarget = normalizeOneBotId(target);
    if (
      !/^\d+$/.test(target) ||
      (this._selfId && String(normalizedTarget) === this._selfId)
    ) {
      throw new AdapterError(
        "OneBot like target must be another QQ numeric user",
        "ONEBOT_LIKE_TARGET_INVALID",
        { category: "validation" },
      );
    }
    return this.call("send_like", {
      user_id: normalizedTarget,
      times: count,
    });
  }

  /**
   * Internal integration API. Callers trusted by the application may invoke
   * OneBot actions through the existing echo correlation and error checks.
   */
  async call(action, params = {}, { bestEffort = false, target = null } = {}) {
    const name = String(action ?? "").trim();
    if (!name) {
      throw new AdapterError("OneBot action is required", "ONEBOT_ACTION_INVALID", {
        category: "validation",
      });
    }
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      throw new AdapterError("OneBot params must be an object", "ONEBOT_PARAMS_INVALID", {
        category: "validation",
      });
    }
    if (this._fenced && !READ_ONLY_ACTIONS.has(name)) {
      throw new AdapterError(
        "OneBot instance is fenced for a manual owner switch",
        "ONEBOT_FENCED",
        { category: "state", retryable: false },
      );
    }
    this._assertProfileAction(name);
    if (this.guardAction) {
      const decision = await this.guardAction(name, params);
      if (decision === false || decision?.allowed === false) {
        throw new AdapterError(
          "OneBot action blocked by runtime governance",
          "ACTION_GOVERNANCE_BLOCKED",
          { category: "policy" },
        );
      }
    }
    this._assertActionAllowed(name);
    this._assertCallPolicy(name);
    if (!READ_ONLY_ACTIONS.has(name) && !this._accountAccessAllowed()) {
      throw new AdapterError(
        "OneBot account has not passed login verification; side-effect action is blocked",
        "ONEBOT_ACCOUNT_UNVERIFIED",
        { category: "account", retryable: true },
      );
    }
    if (!this._connected || !this._socket || this._socket.readyState !== 1) {
      throw new AdapterError("OneBot is not connected", "ONEBOT_DISCONNECTED", {
        category: "network",
        retryable: true,
      });
    }
    if (this._online === false) {
      throw new AdapterError(
        "OneBot WebSocket is connected but the QQ account is offline",
        "ONEBOT_ACCOUNT_OFFLINE",
        { category: "control", retryable: true },
      );
    }
    // Final target check immediately before dispatch. A work item captured on
    // an older connection/owner must fail here instead of reaching a new RPC.
    this._assertTarget({ target });

    const socket = this._socket;
    const echo = `ob-${(this._echoCounter += 1)}-${Math.floor(this.random() * 1_000_000)}`;
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        this._pending.delete(echo);
        reject(
          new AdapterError(
            `OneBot ${name} timed out after ${this._lastConfig.timeoutMs}ms`,
            "ONEBOT_API_TIMEOUT",
            { category: "network", retryable: true },
          ),
        );
      }, this._lastConfig.timeoutMs);
      timer?.unref?.();
      this._pending.set(echo, {
        resolve,
        reject,
        timer,
        action: name,
        bestEffort: bestEffort === true,
      });
      try {
        socket.send(JSON.stringify({ action: name, params, echo }));
      } catch (error) {
        this._pending.delete(echo);
        this._clearTimer("timeout", timer);
        reject(
          asAdapterError(error, "ONEBOT_SEND_FAILED", {
            category: "network",
            retryable: true,
          }),
        );
      }
    });
  }

  // 状态变化通知仅用于模块宿主持久化/上报状态；默认 null 保持既有调用方行为。
  _setState(next) {
    const changed = this._state !== next;
    this._state = next;
    if (!changed || typeof this._onStateChange !== "function") return;
    try {
      this._onStateChange({
        state: next,
        moduleId: this.moduleId,
        instanceId: this.instanceId,
      });
    } catch {
      // 状态监听失败不得影响连接生命周期
    }
  }

  // 只读暴露真实 bot 账号 id，供组装侧构造空间/后台工作 route。
  // Web status() 仍然输出掩码后的 selfId，避免把账号 id 带进接口。
  get selfId() {
    return this._selfId || null;
  }

  status() {
    const restricted = this._refreshRestrictionState();
    return {
      channel: "onebot",
      enabled: this._lastConfig?.enabled === true,
      running: this._running,
      state: this._state,
      transportConnected: this._connected,
      online: this._online,
      good: this._good,
      connected: this._connected && this._online === true,
      ready:
        this._connected &&
        this._online === true &&
        this._good !== false &&
        this._accountAccessAllowed(),
      restricted,
      actionBlocked: restricted,
      blockedReason: restricted ? this._blockedReason : null,
      blockedUntil: restricted ? this._blockedUntil : null,
      url: redactUrl(this._lastConfig?.url),
      hasToken: Boolean(this._lastConfig?.token),
      selfId: maskId(this._selfId),
      moduleId: this.moduleId,
      instanceId: this.instanceId,
      connectionGeneration: this._generation,
      epoch: this._epoch,
      fenced: this._fenced,
      account: {
        required: this._verification.required === true,
        verification: this._verification.state,
        verified: this._verification.verified === true,
        expectedId: maskId(this._verification.expectedAccountId),
        observedId: maskId(this._verification.observedAccountId),
        mismatch: this._verification.mismatch === true,
      },
      reconnectAttempts: this._reconnectAttempts,
      pendingRequests: this._pending.size,
      lastEventAt: this._lastEventAt,
      lastError: this._lastError
        ? {
            code: this._lastError.code,
            category: this._lastError.category,
            message: redactSecrets(this._lastError.message),
          }
        : null,
    };
  }

  _readConfig() {
    const config = this.getConfig() ?? {};
    const instance =
      typeof this._instanceConfig === "function"
        ? this._instanceConfig(config)
        : this._instanceConfig;
    if (instance) {
      const transport = instance.transport ?? {};
      return {
        enabled: instance.enabled === true,
        url: String(transport.url ?? "").trim(),
        token: String(transport.token ?? ""),
        timeoutMs: positive(instance.timeoutMs, 10_000),
        maxReconnectAttempts: nonNegative(instance.maxReconnectAttempts, 8),
        botUserIds: (Array.isArray(instance.botUserIds) ? instance.botUserIds : []).map(String),
        namespace: String(instance.namespace ?? "default"),
        verification: normalizeVerificationConfig(instance.verification),
        policy: config.policy ?? {},
      };
    }
    const onebot = config.onebot ?? {};
    return {
      enabled: onebot.enabled === true,
      url: String(onebot.url ?? "").trim(),
      token: String(onebot.token ?? ""),
      timeoutMs: positive(onebot.timeoutMs, 10_000),
      maxReconnectAttempts: nonNegative(onebot.maxReconnectAttempts, 8),
      botUserIds: (Array.isArray(onebot.botUserIds) ? onebot.botUserIds : []).map(String),
      namespace: "default",
      verification: { required: false, expectedAccountId: null },
      policy: config.policy ?? {},
    };
  }

  _currentPolicy() {
    return this.getConfig()?.policy ?? this._lastConfig?.policy ?? {};
  }

  _connect(generation) {
    if (!this._running || generation !== this._generation) return;
    this._setState("connecting");

    let socket;
    try {
      const config = this._lastConfig;
      const headers = { "User-Agent": "bot-clotho/0.2.0" };
      if (config.token) headers.Authorization = `Bearer ${config.token}`;
      socket = this.socketFactory(config.url, {
        headers,
        handshakeTimeout: config.timeoutMs,
      });
    } catch (error) {
      const adapterError = asAdapterError(error, "ONEBOT_CONNECT_FAILED", {
        category: "network",
        retryable: true,
      });
      this._reportError(adapterError);
      this._scheduleReconnect(generation);
      return;
    }

    this._socket = socket;
    socket.on("open", () => {
      if (!this._ownsSocket(socket, generation)) return;
      this._connected = true;
      this._online = null;
      this._good = null;
      this._socketOpenedAt = Date.now();
      this._setState("transport-connected");
      this._refreshOnlineStatus(generation).catch((error) => {
        this._reportError(error);
      });
    });
    socket.on("message", (data) => {
      if (!this._ownsSocket(socket, generation)) return;
      try {
        this._handleMessage(data);
      } catch (error) {
        this._reportError(
          asAdapterError(error, "ONEBOT_MESSAGE_INVALID", { category: "protocol" }),
        );
      }
    });
    socket.on("error", (error) => {
      if (!this._ownsSocket(socket, generation)) return;
      this._reportError(
        asAdapterError(error, "ONEBOT_SOCKET_ERROR", {
          category: "network",
          retryable: true,
        }),
      );
    });
    socket.on("close", () => {
      if (!this._ownsSocket(socket, generation)) return;
      this._socket = null;
      this._connected = false;
      this._online = null;
      this._good = null;
      this._verification = {
        ...this._verification,
        state: this._verification.required ? "pending" : "not-required",
        verified: this._verification.required !== true,
        observedAccountId: null,
        mismatch: false,
        error: null,
      };
      if (this._socketOpenedAt > 0 && Date.now() - this._socketOpenedAt >= 5_000) {
        this._reconnectAttempts = 0;
      }
      this._socketOpenedAt = 0;
      this._setState("disconnected");
      this._rejectPending(
        new AdapterError(
          "OneBot disconnected before the API response arrived",
          "ONEBOT_DISCONNECTED",
          { category: "network", retryable: true },
        ),
      );
      this._scheduleReconnect(generation);
    });
  }

  _handleMessage(raw) {
    const payload = JSON.parse(decodeSocketData(raw));
    if (!payload || typeof payload !== "object") {
      throw new AdapterError("OneBot payload must be an object", "ONEBOT_MESSAGE_INVALID", {
        category: "protocol",
      });
    }

    if (payload.echo !== undefined) {
      for (const [echo, pending] of this._pending) {
        if (!oneBotEchoMatches(payload.echo, echo)) continue;
        this._pending.delete(echo);
        this._clearTimer("timeout", pending.timer);
        if (Number(payload.retcode) === 0 || (payload.status === "ok" && payload.retcode == null)) {
          pending.resolve(payload.data ?? payload);
        } else {
          const failure = classifyOneBotResult(payload, pending.action);
          if (!pending.bestEffort) this._applyRestriction(failure);
          pending.reject(failure);
        }
        return;
      }
      logSafely(this.logger, "debug", "OneBot response had an unknown echo; ignored");
      return;
    }

    if (payload.post_type === "meta_event") {
      this._selfId = String(payload.self_id ?? this._selfId ?? "");
      this._applyAccountStatus(payload.status);
      return;
    }

    if (payload.post_type === "request") {
      this._handleFriendRequest(payload).catch((error) => {
        this._reportError(
          asAdapterError(error, "ONEBOT_FRIEND_REQUEST_FAILED", { category: "handler" }),
        );
      });
      return;
    }

    if (
      payload.post_type !== "message" &&
      payload.post_type !== "message_sent" &&
      payload.post_type !== "notice"
    ) {
      return;
    }
    if (
      payload.post_type !== "notice" &&
      !["private", "group"].includes(payload.message_type)
    ) {
      return;
    }
    this._handleEvent(payload).catch((error) => {
      this._reportError(
        asAdapterError(error, "ONEBOT_ON_MESSAGE_FAILED", { category: "handler" }),
      );
    });
  }

  async _handleEvent(payload) {
    this._selfId = String(payload.self_id ?? this._selfId ?? "");
    if (this._fenced) {
      logSafely(this.logger, "debug", "OneBot inbound fact dropped: instance is fenced");
      return;
    }
    // 账号未通过只读登录核验前，事实不能进入业务层；连接本身不算 ready。
    if (!this._accountAccessAllowed()) {
      logSafely(this.logger, "debug", "OneBot inbound fact dropped: account is not verified");
      return;
    }
    // Restriction gates stay transport-level: no fact is emitted while a
    // side-effect ban is active, matching the existing action-block behavior.
    if (this._refreshRestrictionState()) return;

    const sequence = this._sequence + 1;
    const fact = normalizeOneBotEvent(payload, {
      namespace: this._namespace,
      epoch: this._epoch,
      sequence,
      receivedAt: Date.now(),
    });
    if (!fact) return;
    this._applyMessageDomain(fact);
    this._sequence = sequence;
    this._lastEventAt = new Date().toISOString();

    const policy = normalizePolicy(this._currentPolicy());
    // 只有普通入站消息可能触发聊天互动；poke / message_sent / recall 是
    // 平台事实，不会被当成新的用户指令或学习材料。
    const interactionEligible =
      fact.kind === "message" ? this._isInteractionEligible(fact, payload, policy) : false;
    const event =
      fact.kind === "recall"
        ? this._recallLegacyEvent(fact)
        : fact.kind === "message"
          ? this._messageLegacyEvent(fact, payload)
          : this._factLegacyEvent(fact);
    event.fact = fact;
    event.interactionEligible = interactionEligible;
    event.target = this._targetFor(fact);
    event.rawMessageId =
      fact.metadata?.rawPlatformEventId ?? fact.platformEventId ?? null;
    event.messageDomain = event.target.domain;
    if (!interactionEligible) {
      logSafely(
        this.logger,
        "debug",
        `OneBot inbound fact delivered without interaction: ${fact.kind}`,
      );
    }
    await this._onMessage(event);
  }

  async _handleFriendRequest(payload) {
    this._selfId = String(payload.self_id ?? this._selfId ?? "");
    if (!this._accountAccessAllowed()) {
      logSafely(this.logger, "debug", "OneBot friend request dropped: account is not verified");
      return;
    }
    if (this._refreshRestrictionState()) return;
    const fact = normalizeOneBotFriendRequest(payload, {
      namespace: this._namespace,
      receivedAt: Date.now(),
    });
    if (!fact) return;
    fact.target = this._targetFor(fact);
    this._lastEventAt = new Date().toISOString();
    const flag = typeof payload.flag === "string" && payload.flag ? payload.flag : null;
    this._rememberFriendRequest(fact.requestId, flag);
    if (!this._onFriendRequest) return;
    await this._onFriendRequest(fact);
  }

  _rememberFriendRequest(requestId, flag) {
    const now = Date.now();
    for (const [id, entry] of this._friendRequests) {
      if (now - entry.at > FRIEND_REQUEST_TTL_MS) this._friendRequests.delete(id);
    }
    this._friendRequests.delete(requestId);
    this._friendRequests.set(requestId, { flag, at: now });
    while (this._friendRequests.size > FRIEND_REQUEST_MEMORY_LIMIT) {
      const oldest = this._friendRequests.keys().next().value;
      this._friendRequests.delete(oldest);
    }
  }

  /**
   * 新后端的稳定 ID 域：内部 dedupe/source 用带实现的域 ID，调用 OneBot API
   * 时永远还原为 raw message_id。NapCat 保持旧 raw ID（不改旧 dedupe/history
   * 键），其他实现才编码。连接代次不进 ID 域，重连不改变持久去重域。
   */
  _applyMessageDomain(fact) {
    if (!fact || this.moduleId === "napcat") return fact;
    const raw = fact.platformEventId;
    if (raw === null || raw === undefined || String(raw) === "") return fact;
    const accountId = fact.route?.botAccountId || this._selfId || "";
    fact.metadata = {
      ...(fact.metadata ?? {}),
      rawPlatformEventId: String(raw),
    };
    fact.platformEventId = `${this.moduleId}:${accountId}:${raw}`;
    if (fact.replyToKey !== null && fact.replyToKey !== undefined) {
      fact.metadata.rawReplyToKey = String(fact.replyToKey);
      fact.replyToKey = `${this.moduleId}:${accountId}:${fact.replyToKey}`;
    }
    return fact;
  }

  _messageDomain(accountId = this.observedAccountId) {
    if (this.moduleId === "napcat") return "napcat";
    return `${this.moduleId}:${accountId ?? ""}`;
  }

  _targetFor(fact) {
    const accountId = fact?.route?.botAccountId || this.observedAccountId || null;
    const namespace = fact?.route?.namespace || this._namespace;
    return {
      instanceId: this.instanceId,
      moduleId: this.moduleId,
      namespace,
      accountId,
      generation: this._generation,
      epoch: this._epoch,
      domain: this._messageDomain(accountId),
    };
  }

  _assertTarget(event) {
    if (this._fenced) {
      throw new AdapterError(
        "OneBot instance is fenced for a manual owner switch",
        "ONEBOT_FENCED",
        { category: "state", retryable: false },
      );
    }
    const target = event?.target;
    if (!target) return;
    if (
      target.instanceId !== this.instanceId ||
      target.moduleId !== this.moduleId
    ) {
      throw new AdapterError(
        "Bridge target belongs to another instance",
        "ONEBOT_TARGET_MISMATCH",
        { category: "state", retryable: false },
      );
    }
    if (
      target.generation !== this._generation ||
      target.epoch !== this._epoch
    ) {
      throw new AdapterError(
        "Bridge target is stale after reconnect or owner change",
        "ONEBOT_TARGET_STALE",
        { category: "state", retryable: false },
      );
    }
    const observed = this.observedAccountId;
    if (target.accountId && observed && String(target.accountId) !== String(observed)) {
      throw new AdapterError(
        "Bridge target account is not the verified account",
        "ONEBOT_TARGET_MISMATCH",
        { category: "account", retryable: false },
      );
    }
  }

  _rawRecallId(messageId) {
    const value = String(messageId ?? "").trim();
    if (this.moduleId === "napcat") {
      if (/^(luckylillia|lagrange):/.test(value)) {
        throw new AdapterError(
          "Message id belongs to a different implementation and cannot be recalled via NapCat",
          "ONEBOT_MESSAGE_ID_DOMAIN_MISMATCH",
          { category: "unsupported" },
        );
      }
      return value;
    }
    const accountId = this.observedAccountId ?? "";
    const prefix = `${this.moduleId}:${accountId}:`;
    if (value.startsWith(prefix)) {
      const raw = value.slice(prefix.length);
      if (raw) return raw;
    }
    if (this._sentMessageIds.has(value)) return value;
    throw new AdapterError(
      "Message id is not in this implementation/account domain or a verified sent message",
      "ONEBOT_MESSAGE_ID_DOMAIN_MISMATCH",
      { category: "unsupported" },
    );
  }

  _rememberSentMessageId(result) {
    const raw = result?.message_id ?? result?.data?.message_id;
    if (raw === null || raw === undefined || String(raw) === "") return;
    const value = String(raw);
    this._sentMessageIds.add(value);
    this._sentMessageOrder.push(value);
    while (this._sentMessageOrder.length > 256) {
      const oldest = this._sentMessageOrder.shift();
      this._sentMessageIds.delete(oldest);
    }
  }

  /**
   * Preserve the historical callback fields event consumers already use while
   * the normalized fact is the durable representation.
   */
  _messageLegacyEvent(fact, payload) {
    const parsed = parseOneBotMessage(payload.message);
    const rawMessage = String(payload.raw_message ?? "");
    const groupId =
      fact.route.conversationType === "group" ? fact.route.conversationId : undefined;
    return {
      id: fact.platformEventId ?? String(payload.message_id ?? ""),
      channel: "onebot",
      userId: fact.senderId ?? "",
      scope: fact.route.conversationType,
      conversationId: fact.route.conversationId,
      ...(groupId ? { groupId } : {}),
      text: parsed.text || (Array.isArray(payload.message) ? "" : rawMessage),
      attachments: parsed.attachments,
      ...(Array.isArray(parsed.media) && parsed.media.length
        ? { inputMedia: parsed.media }
        : {}),
      links: Array.isArray(parsed.links) ? parsed.links : [],
      timestamp: new Date(fact.occurredAt).toISOString(),
    };
  }

  _recallLegacyEvent(fact) {
    const groupId =
      fact.route.conversationType === "group" ? fact.route.conversationId : undefined;
    return {
      id: fact.platformEventId ?? "",
      channel: "onebot",
      userId: fact.senderId ?? "",
      scope: fact.route.conversationType,
      conversationId: fact.route.conversationId,
      ...(groupId ? { groupId } : {}),
      text: "",
      attachments: [],
      links: [],
      timestamp: new Date(fact.occurredAt).toISOString(),
    };
  }

  /**
   * 非聊天事实（poke / message_sent）的兼容事件外壳。正文一律为空：
   * 这些事实永远不会被当成用户输入或助手输出。
   */
  _factLegacyEvent(fact) {
    const groupId =
      fact.route.conversationType === "group" ? fact.route.conversationId : undefined;
    return {
      id: fact.platformEventId ?? "",
      channel: "onebot",
      userId: fact.senderId ?? "",
      scope: fact.route.conversationType,
      conversationId: fact.route.conversationId,
      ...(groupId ? { groupId } : {}),
      text: "",
      attachments: [],
      links: [],
      timestamp: new Date(fact.occurredAt).toISOString(),
    };
  }

  _isInteractionEligible(fact, payload, policy) {
    if (fact.kind !== "message") return false;
    if (fact.direction !== "in" || fact.metadata?.selfMessage === true) return false;
    if (
      payload.sender?.is_bot === true ||
      payload.sender?.bot === true ||
      payload.sender?.role === "bot"
    ) {
      return false;
    }
    const botUserIds = this._lastConfig?.botUserIds ?? [];
    if (fact.senderId && botUserIds.includes(fact.senderId)) return false;
    if (fact.route.conversationType === "group" && fact.metadata?.mentionedSelf !== true) {
      return false;
    }
    const reason = policyReason(
      {
        userId: fact.senderId ?? "",
        scope: fact.route.conversationType,
        groupId:
          fact.route.conversationType === "group" ? fact.route.conversationId : undefined,
      },
      policy,
    );
    return !reason;
  }

  async _refreshOnlineStatus(generation = this._generation) {
    try {
      const data = await this.call("get_status", {});
      this._applyAccountStatus(data);
    } catch (error) {
      this._online = null;
      this._good = null;
      if (this._verification.required) this._failVerification(error);
      if (!["ONEBOT_API_ERROR", "ONEBOT_API_TIMEOUT"].includes(error?.code)) throw error;
      return;
    }
    if (this._verification.required) await this._verifyAccount(generation);
  }

  /**
   * 账号核验只读：get_login_info 返回的 user_id 必须存在；配置了预期账号时
   * 必须完全一致。核验完成前 ready=false、入站事实丢弃、非只读动作被拒绝。
   */
  async _verifyAccount(generation) {
    const verification = this._verification;
    if (!verification.required || verification.verified) return;
    if (!this._running || generation !== this._generation) return;
    verification.state = "verifying";

    let data;
    try {
      data = await this.call("get_login_info", {});
    } catch (error) {
      if (!this._running || generation !== this._generation) return;
      this._failVerification(error);
      if (error?.code !== "ONEBOT_ACCOUNT_OFFLINE") {
        this._reportError(
          asAdapterError(error, "ONEBOT_ACCOUNT_VERIFICATION_FAILED", { category: "account" }),
        );
      }
      return;
    }
    if (!this._running || generation !== this._generation) return;

    const observed = data?.user_id;
    if (observed === undefined || observed === null || String(observed).trim() === "") {
      this._failVerification(
        new AdapterError(
          "OneBot get_login_info did not return a user id",
          "ONEBOT_ACCOUNT_UNVERIFIED",
          { category: "account" },
        ),
      );
      if (this._verification.error) this._reportError(this._verification.error);
      return;
    }

    verification.observedAccountId = String(observed);
    this._selfId = verification.observedAccountId;
    if (
      verification.expectedAccountId &&
      verification.observedAccountId !== verification.expectedAccountId
    ) {
      verification.state = "mismatch";
      verification.mismatch = true;
      verification.verified = false;
      releaseAllAccountOwners(this._ownerToken);
      if (this._connected) this._setState("account-mismatch");
      this._reportError(
        new AdapterError(
          "OneBot login account does not match the configured account binding",
          "ONEBOT_ACCOUNT_MISMATCH",
          { category: "account" },
        ),
      );
      return;
    }

    releaseAllAccountOwners(this._ownerToken);
    const claimed = claimAccountOwner(this._ownerToken, {
      namespace: this._namespace,
      accountId: verification.observedAccountId,
    });
    if (!claimed) {
      verification.state = "account-in-use";
      verification.verified = false;
      if (this._connected) this._setState("account-in-use");
      this._reportError(
        new AdapterError(
          "Another active bridge instance already owns this real account",
          "ONEBOT_ACCOUNT_IN_USE",
          { category: "account", retryable: false },
        ),
      );
      return;
    }

    verification.verified = true;
    verification.state = "verified";
    verification.error = null;
    this._applyAccountStatus({ online: this._online, good: this._good });
  }

  _failVerification(error) {
    const verification = this._verification;
    if (!verification.required) return;
    verification.state = "failed";
    verification.verified = false;
    verification.error = error ?? null;
    if (this._connected && this._online !== false) {
      this._setState("account-verification-failed");
    }
  }

  _resetVerification(config) {
    const required = config.verification?.required === true;
    this._verification = {
      required,
      expectedAccountId: config.verification?.expectedAccountId ?? null,
      state: required ? "pending" : "not-required",
      verified: !required,
      observedAccountId: null,
      mismatch: false,
      error: null,
    };
  }

  _accountAccessAllowed() {
    return this._verification.required !== true || this._verification.verified === true;
  }

  _assertProfileAction(action) {
    if (!BRIDGE_EXTENSION_ACTIONS.has(action)) return;
    if (typeof this.profile?.allowsAction !== "function") return;
    if (this.profile.allowsAction(action)) return;
    throw new AdapterError(
      `OneBot extension action ${action} is not declared by module ${this.moduleId}`,
      "ONEBOT_CAPABILITY_UNAVAILABLE",
      { category: "unsupported" },
    );
  }

  _applyAccountStatus(status) {
    if (!status || typeof status !== "object") return;
    if (typeof status.online === "boolean") this._online = status.online;
    if (typeof status.good === "boolean") this._good = status.good;
    if (!this._connected) return;
    if (this._online === false) {
      this._setState("account-offline");
    } else if (this._online === true) {
      if (this._verification.required && !this._verification.verified) {
        this._setState(adapterStateForVerification(this._verification.state));
      } else {
        this._setState(this._good === false ? "account-unhealthy" : "ready");
      }
    } else {
      this._setState("transport-connected");
    }
  }

  _assertActionAllowed(action) {
    if (READ_ONLY_ACTIONS.has(action) || !this._refreshRestrictionState()) return;
    throw new AdapterError(
      `OneBot side-effect action ${action} is blocked: ${this._blockedReason}`,
      "ONEBOT_ACTION_BLOCKED",
      {
        category: "restriction",
        retryable: this._blockedUntil !== null,
      },
    );
  }

  _assertCallPolicy(action) {
    if (!CHAT_ACTION_POLICY.has(action)) return;
    const policy = normalizePolicy(this._currentPolicy());
    if (policy.paused) {
      throw new AdapterError("OneBot policy is paused", "POLICY_PAUSED", {
        category: "policy",
      });
    }
    if (action === "send_like" && !policy.autoActions) {
      throw new AdapterError("OneBot automatic actions are disabled", "AUTO_ACTIONS_DISABLED", {
        category: "policy",
      });
    }
  }

  _applyRestriction(error) {
    const restriction = error?.restriction;
    if (!restriction) return;
    const permanent = restriction !== "rate-limit";
    const currentRank = RESTRICTION_RANK[this._blockedReason] ?? 0;
    const nextRank = RESTRICTION_RANK[restriction] ?? 0;
    if (!this._actionBlocked || nextRank > currentRank || (!permanent && currentRank === nextRank)) {
      this._actionBlocked = true;
      this._blockedReason = restriction;
      this._blockedUntil = permanent ? null : Date.now() + RATE_LIMIT_BLOCK_MS;
    }
    this._reportError(error);
  }

  _refreshRestrictionState() {
    if (
      this._actionBlocked &&
      this._blockedUntil !== null &&
      Date.now() >= this._blockedUntil
    ) {
      this._clearActionBlock();
    }
    return this._actionBlocked;
  }

  _clearActionBlock() {
    this._actionBlocked = false;
    this._blockedReason = null;
    this._blockedUntil = null;
  }

  _scheduleReconnect(generation) {
    if (!this._running || generation !== this._generation || this._reconnectTimer) return;
    if (this._reconnectAttempts >= this._lastConfig.maxReconnectAttempts) {
      this._reportError(
        new AdapterError(
          `OneBot reconnect attempts exhausted (${this._lastConfig.maxReconnectAttempts})`,
          "ONEBOT_RETRY_EXHAUSTED",
          { category: "network", fatal: true },
        ),
      );
      this._running = false;
      this._setState("fatal");
      return;
    }

    const delay =
      RECONNECT_DELAYS[Math.min(this._reconnectAttempts, RECONNECT_DELAYS.length - 1)];
    this._reconnectAttempts += 1;
    this._setState("reconnecting");
    this._reconnectTimer = this.timers.setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._running || generation !== this._generation) return;
      // A real new socket is a new connection generation. Work captured with
      // the previous generation must fail _assertTarget, not reach this link.
      this._generation += 1;
      this._connect(this._generation);
    }, delay);
    this._reconnectTimer?.unref?.();
  }

  _rejectPending(error) {
    for (const pending of this._pending.values()) {
      this._clearTimer("timeout", pending.timer);
      pending.reject(error);
    }
    this._pending.clear();
  }

  _ownsSocket(socket, generation) {
    return this._running && generation === this._generation && socket === this._socket;
  }

  _reportError(error) {
    this._lastError = error;
    logSafely(
      this.logger,
      error.retryable || error.category === "handler" ? "warn" : "error",
      `OneBot adapter: ${error.message}`,
      { code: error.code, category: error.category },
    );
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) this._clearTimer("timeout", this._reconnectTimer);
    this._reconnectTimer = null;
  }

  _clearTimer(kind, timer) {
    const clear = kind === "interval" ? this.timers.clearInterval : this.timers.clearTimeout;
    if (typeof clear === "function") clear.call(this.timers, timer);
  }
}

function historyMessageId(message) {
  const value =
    message?.message_id ?? message?.message_seq ?? message?.real_id ?? message?.id;
  return value === undefined || value === null ? "" : String(value);
}

function historyMessageSeq(message) {
  const value =
    message?.message_seq ?? message?.message_id ?? message?.real_id ?? message?.id;
  return value === undefined || value === null ? "" : String(value);
}

function historyMessageTime(message) {
  const raw = Number(message?.time);
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return raw > 1e12 ? raw : raw * 1_000;
}

function normalizeHistoryMessage(message, time) {
  const parsed = parseOneBotMessage(message?.message ?? message?.raw_message ?? "");
  const text =
    String(parsed?.text ?? "").trim() || String(message?.raw_message ?? "").trim();
  if (!text) return null;
  const selfId = String(message?.self_id ?? "");
  const senderId = String(message?.sender?.user_id ?? message?.user_id ?? "");
  const role =
    message?.message_sent_type === "self" || (selfId && senderId === selfId)
      ? "assistant"
      : "user";
  const messageId = historyMessageId(message);
  return {
    role,
    text: text.slice(0, 1_000),
    time,
    ...(messageId ? { messageId } : {}),
  };
}

function classifyOneBotResult(payload, action) {
  const retcode = Number(payload.retcode);
  const message = String(
    payload.message || payload.wording || payload.msg || payload.error || "OneBot API failed",
  );
  const compact = message.toLowerCase();
  const riskControl =
    /风控|封禁|冻结|risk\s*control|account\s+(?:is\s+)?(?:banned|frozen)/i.test(message);
  if (riskControl) {
    return new AdapterError(`OneBot ${action} was blocked by risk control: ${message}`, "ONEBOT_RISK_CONTROL", {
      category: "restriction",
      bizCode: retcode,
      restriction: "risk-control",
    });
  }
  const permissionDenied =
    retcode === 1401 ||
    retcode === 1403 ||
    /permission\s+denied|forbidden|access\s+denied|not\s+allowed|permission.*disabled|disabled.*permission|action\s+(?:is\s+)?disabled|feature\s+(?:is\s+)?disabled|account\s+(?:is\s+)?disabled|权限不足|无权限|没有权限|功能已禁用|操作已禁用/i.test(
      compact,
    );
  if (permissionDenied) {
    return new AdapterError(
      `OneBot ${action} was denied: ${message}`,
      "ONEBOT_PERMISSION_DENIED",
      {
        category: "permission",
        bizCode: retcode,
        fatal: true,
        restriction: "permission-disabled",
      },
    );
  }
  if (/rate[\s_-]*limit|too many requests|too frequent|频繁|限流|请求过快/i.test(compact)) {
    return new AdapterError(
      `OneBot ${action} was rate limited: ${message}`,
      "ONEBOT_RATE_LIMITED",
      {
        category: "rate-limit",
        bizCode: retcode,
        retryable: true,
        restriction: "rate-limit",
      },
    );
  }
  return new AdapterError(`OneBot ${action} failed: ${message}`, "ONEBOT_API_ERROR", {
    category: "api",
    bizCode: retcode,
  });
}

function decodeSocketData(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  return String(data ?? "");
}

function redactUrl(value) {
  if (!value) return "";
  try {
    const url = new URL(value);
    for (const key of ["access_token", "token"]) {
      if (url.searchParams.has(key)) url.searchParams.set(key, "[redacted]");
    }
    return url.toString();
  } catch {
    return String(value).replace(/(access_token=)[^&\s]+/gi, "$1[redacted]");
  }
}

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function nonNegative(value, fallback) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 ? number : fallback;
}

function normalizeVerificationConfig(value) {
  if (!value || value.required !== true) {
    return { required: false, expectedAccountId: null };
  }
  const raw = value.expectedAccountId;
  const expected = raw === null || raw === undefined ? null : String(raw).trim() || null;
  return { required: true, expectedAccountId: expected };
}

function adapterStateForVerification(state) {
  if (state === "mismatch") return "account-mismatch";
  if (state === "failed") return "account-verification-failed";
  if (state === "account-in-use") return "account-in-use";
  return "account-verifying";
}
