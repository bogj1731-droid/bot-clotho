/**
 * P4 managed Bridge fleet.
 *
 * 这是配置驱动的多实例门面：每个配置实例仍是同一个 OneBotAdapter（同一
 * WebSocket/echo/发送实现），这里只增加实例选择、真实账号 owner、人工切换
 * 与精确实例目标校验。它不是第二套传输、消息账本或预算。
 */
import { AdapterError } from "../adapters/shared.js";
import { unsupportedCapability } from "../adapters/interaction-capabilities.js";
import { createBridgeProfileFor } from "./registry.js";

const SWITCH_POLL_MS = 25;
const DEFAULT_SWITCH_TIMEOUT_MS = 5_000;

function normalizeExpectedAccountId(value) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
}

function accountKeyOf(namespace, accountId) {
  const ns = String(namespace ?? "default").trim() || "default";
  const account = String(accountId ?? "").trim();
  return account ? `${ns}:${account}` : null;
}

function targetError(code, message, category = "state") {
  return new AdapterError(message, code, { category, retryable: false });
}

function readManagedConfig(getConfig) {
  const config = getConfig() ?? {};
  const bridges = config.bridges ?? {};
  if (bridges.mode !== "managed") return null;
  const instances = Array.isArray(bridges.instances) ? bridges.instances : [];
  return {
    instances,
    qzoneInstanceId: String(bridges.qzoneInstanceId ?? "").trim() || null,
  };
}

/**
 * 目标绑定空间句柄。只包装当前 owner 的 NapCat 实例，不改变 Cookie 边界；
 * 当当前 owner 不是配置的 NapCat 实例时，调用会以零请求失败。
 */
export class BridgeQzoneHandle {
  #fleet;

  constructor(fleet) {
    this.#fleet = fleet;
  }

  get provider() {
    return "napcat";
  }

  get instanceId() {
    const entry = this.#fleet.qzoneEntry();
    return entry?.instanceId ?? null;
  }

  get selfId() {
    try {
      return this.#fleet.qzoneEntry()?.adapter.selfId ?? null;
    } catch {
      return null;
    }
  }

  status() {
    try {
      const entry = this.#fleet.qzoneEntry();
      return {
        ...entry.adapter.status(),
        provider: "napcat",
        qzoneInstanceId: entry.instanceId,
      };
    } catch (error) {
      return {
        channel: "onebot",
        provider: "napcat",
        ready: false,
        state: "qzone-provider-unavailable",
        reason: error?.code ?? "QZONE_PROVIDER_UNAVAILABLE",
        qzoneInstanceId: null,
      };
    }
  }

  sessionScope() {
    const entry = this.#fleet.qzoneEntry();
    return `${entry.instanceId}:${entry.adapter.connectionGeneration}:${entry.adapter.observedAccountId ?? ""}:${entry.adapter.processEpoch}`;
  }

  target() {
    const entry = this.#fleet.qzoneEntry();
    return {
      instanceId: entry.instanceId,
      moduleId: entry.moduleId,
      namespace: entry.namespace,
      accountId: entry.adapter.observedAccountId,
      generation: entry.adapter.connectionGeneration,
      epoch: entry.adapter.processEpoch,
      domain: "napcat",
    };
  }

  async call(action, params = {}, options = {}) {
    const name = String(action ?? "").trim();
    if (
      ![
        "get_cookies",
        "send_qzone_msg",
        "get_login_info",
        "get_status",
        "get_friend_list",
      ].includes(name)
    ) {
      throw targetError(
        "QZONE_ACTION_NOT_ALLOWED",
        "Qzone 绑定句柄只允许空间登录/发布所需的只读或空间动作",
        "unsupported",
      );
    }
    const captured = options?.target ?? null;
    if (captured) {
      const current = this.target();
      if (
        captured.instanceId !== current.instanceId ||
        captured.moduleId !== current.moduleId
      ) {
        throw targetError(
          "QZONE_TARGET_MISMATCH",
          "空间发布目标实例已变化，旧工作不得改投其他实现",
          "account",
        );
      }
      if (
        captured.generation !== current.generation ||
        captured.epoch !== current.epoch ||
        String(captured.accountId ?? "") !== String(current.accountId ?? "")
      ) {
        throw targetError(
          "QZONE_TARGET_STALE",
          "空间发布目标连接代次已失效；旧工作不得改投新连接",
          "state",
        );
      }
    }
    const entry = this.#fleet.qzoneEntry();
    return entry.adapter.call(name, params, options);
  }
}

export class BridgeFleet {
  constructor({
    getConfig,
    logger = console,
    socketFactory,
    timers,
    random,
    guardSend = null,
    guardAction = null,
    adapterFactory,
    projectInstance,
    switchTimeoutMs = DEFAULT_SWITCH_TIMEOUT_MS,
  }) {
    this.getConfig = getConfig;
    this.logger = logger;
    this.socketFactory = socketFactory;
    this.timers = timers ?? globalThis;
    this.random = random;
    this.guardSend = guardSend;
    this.guardAction = guardAction;
    this.adapterFactory = adapterFactory;
    this.projectInstance = projectInstance;
    this.switchTimeoutMs = switchTimeoutMs;
    this.instances = new Map();
    this.owners = new Map();
    this._onEvent = null;
    this._standardEventSink = null;
    this._onOwnerChange = null;
    this._onFence = null;
    this._running = false;
    this._friendRequestAdapters = new Map();
    this._friendRequestHandler = null;
    this._lastError = null;
    this._restartRequired = null;
    this._qzoneHandle = new BridgeQzoneHandle(this);
  }

  _config() {
    return readManagedConfig(this.getConfig);
  }

  _assertNoRestart() {
    if (this._restartRequired) {
      throw targetError(
        "BRIDGE_RESTART_REQUIRED",
        "Bridge 模式配置已变更，旧模式不再接受新工作；请手动重启服务后生效",
        "state",
      );
    }
  }

  _setError(error) {
    this._lastError = error ?? null;
  }

  _entry(instanceId) {
    return this.instances.get(String(instanceId)) ?? null;
  }

  _instanceConfig(instanceId) {
    const config = this._config();
    const source = config?.instances?.find(
      (item) => String(item?.instanceId ?? "") === String(instanceId),
    );
    if (!source) return { enabled: false };
    return this.projectInstance(source);
  }

  instanceConfig(instanceId) {
    const entry = this._entry(instanceId);
    if (!entry) {
      throw targetError("BRIDGE_INSTANCE_NOT_FOUND", "实例不存在", "config");
    }
    return entry.normalized;
  }

  _eventHandler(entry) {
    return (event) => this._handleEvent(entry, event);
  }

  async _handleEvent(entry, event) {
    if (!this._running) return;
    this._syncOwners();
    const accountId = String(event?.target?.accountId ?? "").trim();
    const namespace = String(event?.target?.namespace ?? entry.namespace ?? "default");
    const key = accountKeyOf(namespace, accountId);
    if (key) {
      const owner = this.owners.get(key);
      if (owner && owner !== entry.instanceId) {
        // 候选实例收到了同一真实账号的事实，但当前 owner 是另一个实例。
        // 事实必须丢弃，不能因为候选先到就抢 owner。
        return;
      }
      if (!owner) this._claimOwner(entry, { accountId, namespace });
    }
    if (event && typeof event === "object") {
      event.target = {
        ...(event.target ?? {}),
        instanceId: entry.instanceId,
        moduleId: entry.moduleId,
        namespace,
        generation: entry.adapter.connectionGeneration,
        epoch: entry.adapter.processEpoch,
      };
    }
    if (typeof this._standardEventSink === "function") {
      await this._standardEventSink(event);
      return;
    }
    if (this._onEvent) await this._onEvent(event);
  }

  _claimOwner(entry, identity) {
    const key = accountKeyOf(identity.namespace, identity.accountId);
    if (!key) return false;
    const current = this.owners.get(key);
    if (current && current !== entry.instanceId) return false;
    const previousInstanceId = entry.ownerAccount ? entry.instanceId : null;
    this.owners.set(key, entry.instanceId);
    entry.ownerAccount = String(identity.accountId);
    entry.ownerNamespace = String(identity.namespace ?? entry.namespace ?? "default");
    if (previousInstanceId !== entry.instanceId && this._onOwnerChange) {
      this._onOwnerChange({
        accountId: entry.ownerAccount,
        namespace: entry.ownerNamespace,
        instanceId: entry.instanceId,
        moduleId: entry.moduleId,
        previousInstanceId: null,
      });
    }
    return true;
  }

  _releaseEntryOwner(entry) {
    if (!entry?.ownerAccount) return;
    const key = accountKeyOf(entry.ownerNamespace, entry.ownerAccount);
    if (key && this.owners.get(key) === entry.instanceId) this.owners.delete(key);
    const accountId = entry.ownerAccount;
    const namespace = entry.ownerNamespace;
    entry.ownerAccount = null;
    entry.ownerNamespace = null;
    if (this._onOwnerChange) {
      this._onOwnerChange({
        accountId,
        namespace,
        instanceId: null,
        moduleId: entry.moduleId,
        previousInstanceId: entry.instanceId,
      });
    }
  }

  _syncOwners() {
    for (const entry of this.instances.values()) {
      const status = entry.adapter.status();
      const accountId = entry.adapter.observedAccountId;
      if (!status.ready || !accountId) continue;
      if (entry.ownerAccount && String(entry.ownerAccount) !== String(accountId)) {
        this._releaseEntryOwner(entry);
      }
      const key = accountKeyOf(entry.namespace, accountId);
      if (!key) continue;
      const current = this.owners.get(key);
      if (!current) {
        this._claimOwner(entry, { accountId, namespace: entry.namespace });
      } else if (current === entry.instanceId && !entry.ownerAccount) {
        entry.ownerAccount = String(accountId);
        entry.ownerNamespace = entry.namespace;
      }
    }
  }

  _ownerEntry(namespace, accountId) {
    const key = accountKeyOf(namespace, accountId);
    if (!key) return null;
    const instanceId = this.owners.get(key);
    return instanceId ? this._entry(instanceId) : null;
  }

  _uniqueOwnerEntry() {
    this._syncOwners();
    const active = [...this.instances.values()].filter(
      (entry) => entry.ownerAccount && entry.adapter.status().ready,
    );
    return active.length === 1 ? active[0] : null;
  }

  _entryForEvent(event, { required = true } = {}) {
    this._assertNoRestart();
    this._syncOwners();
    const target = event?.target;
    if (!target) {
      if (!required) return this._uniqueOwnerEntry();
      throw targetError(
        "BRIDGE_TARGET_MISSING",
        "managed Bridge 发送必须携带创建时捕获的目标，不能在发送时选择默认实例",
      );
    }
    const entry = this._entry(target.instanceId);
    if (!entry) {
      throw targetError(
        "BRIDGE_TARGET_STALE",
        "目标实例已不在当前配置中，旧工作在 managed 模式不得改投新实例",
      );
    }
    if (target.moduleId && String(target.moduleId) !== entry.moduleId) {
      throw targetError(
        "BRIDGE_TARGET_MISMATCH",
        "目标实现与实例配置不一致",
        "account",
      );
    }
    const stale =
      target.generation !== entry.adapter.connectionGeneration ||
      target.epoch !== entry.adapter.processEpoch;
    if (stale) {
      throw targetError(
        "BRIDGE_TARGET_STALE",
        "目标连接代次已失效；旧工作不得重发到新连接",
      );
    }
    const status = entry.adapter.status();
    if (!status.ready) {
      throw targetError(
        "BRIDGE_TARGET_NOT_READY",
        "目标实例当前未通过真实账号核验，不能接收/发送",
        "account",
      );
    }
    const accountId = entry.adapter.observedAccountId;
    if (!target.accountId || !accountId || String(target.accountId) !== String(accountId)) {
      throw targetError(
        "BRIDGE_TARGET_MISMATCH",
        "目标账号与实例真实登录账号不一致",
        "account",
      );
    }
    const owner = this._ownerEntry(
      target.namespace ?? entry.namespace,
      target.accountId,
    );
    if (owner && owner.instanceId !== entry.instanceId) {
      throw targetError(
        "BRIDGE_MESSAGE_ID_DOMAIN_MISMATCH",
        "目标属于非当前 owner 的实现，旧消息 ID 不可跨实现操作",
        "unsupported",
      );
    }
    if (!owner && entry.adapter.status().ready) {
      this._claimOwner(entry, {
        accountId,
        namespace: target.namespace ?? entry.namespace,
      });
    }
    return entry;
  }

  _adapterForEvent(event, options) {
    return this._entryForEvent(event, options).adapter;
  }

  async sync({ start = true } = {}) {
    const config = this._config();
    if (!config) {
      await this.stop();
      return;
    }
    const nextIds = new Set();
    for (const source of config.instances) {
      const instanceId = String(source?.instanceId ?? "").trim();
      if (!instanceId) continue;
      let normalized;
      try {
        normalized = this.projectInstance(source);
      } catch (error) {
        this._setError(error);
        continue;
      }
      nextIds.add(instanceId);
      const existing = this.instances.get(instanceId);
      const same =
        existing &&
        existing.configKey === JSON.stringify(normalized);
      if (same) {
        existing.normalized = normalized;
        if (start && normalized.enabled && this._running && !existing.started) {
          await this._startEntry(existing);
        }
        if (start && !normalized.enabled && existing.started) {
          await this._stopEntry(existing);
        }
        continue;
      }
      if (existing) await this._stopEntry(existing);
      const entry = {
        instanceId,
        moduleId: normalized.moduleId,
        namespace: normalized.namespace,
        normalized,
        configKey: JSON.stringify(normalized),
        profile: createBridgeProfileFor(normalized.moduleId),
        adapter: null,
        started: false,
        ownerAccount: null,
        ownerNamespace: null,
      };
      entry.adapter = this.adapterFactory({
        getConfig: this.getConfig,
        logger: this.logger,
        socketFactory: this.socketFactory,
        timers: this.timers,
        random: this.random,
        guardSend: this.guardSend,
        guardAction: this.guardAction,
        profile: entry.profile,
        moduleId: entry.moduleId,
        instanceId,
        instanceConfig: () => this._instanceConfig(instanceId),
      });
      this.instances.set(instanceId, entry);
      if (start && normalized.enabled && this._running) await this._startEntry(entry);
    }
    for (const [instanceId, entry] of [...this.instances]) {
      if (nextIds.has(instanceId)) continue;
      await this._stopEntry(entry);
      this.instances.delete(instanceId);
    }
  }

  async _startEntry(entry) {
    try {
      entry.adapter.setFriendRequestHandler?.((fact) => this._handleFriendRequest(entry, fact));
      await entry.adapter.start(this._eventHandler(entry));
      entry.started = true;
    } catch (error) {
      this._setError(error);
      entry.started = false;
    }
  }

  async _stopEntry(entry) {
    try {
      await entry.adapter.stop();
    } catch (error) {
      this._setError(error);
    }
    this._releaseEntryOwner(entry);
    entry.started = false;
  }

  setStandardEventSink(sink) {
    if (
      sink !== null &&
      sink !== undefined &&
      typeof sink !== "function"
    ) {
      throw new TypeError("standard event sink 必须是函数或 null");
    }
    this._standardEventSink = typeof sink === "function" ? sink : null;
    return this;
  }

  async start(onEvent) {
    const hasSink = typeof this._standardEventSink === "function";
    if (onEvent !== null && onEvent !== undefined && typeof onEvent !== "function") {
      throw new TypeError("onEvent must be a function");
    }
    if (!hasSink && typeof onEvent !== "function") {
      throw new TypeError("onEvent must be a function");
    }
    this._onEvent = typeof onEvent === "function" ? onEvent : null;
    this._running = true;
    await this.sync({ start: true });
  }

  async stop() {
    this._running = false;
    for (const entry of this.instances.values()) await this._stopEntry(entry);
    this.instances.clear();
    this.owners.clear();
    this._friendRequestAdapters.clear();
    this._onEvent = null;
  }

  async reconcile() {
    await this.sync({ start: true });
  }

  /**
   * Configuration saved a different Bridge mode while this process still owns
   * the old mode. Stop accepting new work, let already-sent RPCs settle or
   * time out on their original connection, then stop the old mode. The real
   * switch happens only by restarting the process.
   */
  async requireRestart(configuredMode = "legacy") {
    this._restartRequired = {
      effectiveMode: "managed",
      configuredMode: configuredMode === "managed" ? "managed" : "legacy",
    };
    for (const entry of this.instances.values()) {
      entry.adapter.fence?.();
      const timeoutMs =
        Math.max(1_000, Number(entry.normalized?.timeoutMs) || 10_000) + 1_000;
      await entry.adapter.drain?.({ timeoutMs });
    }
    await this.stop();
    return this.status();
  }

  async startInstance(instanceId) {
    this._assertNoRestart();
    const entry = this._entry(instanceId);
    if (!entry) throw targetError("BRIDGE_INSTANCE_NOT_FOUND", "实例不存在", "config");
    if (!entry.normalized.enabled) {
      throw targetError("BRIDGE_INSTANCE_DISABLED", "实例未启用", "config");
    }
    await this._startEntry(entry);
    return this.status();
  }

  async stopInstance(instanceId) {
    this._assertNoRestart();
    const entry = this._entry(instanceId);
    if (!entry) throw targetError("BRIDGE_INSTANCE_NOT_FOUND", "实例不存在", "config");
    await this._stopEntry(entry);
    return this.status();
  }

  async switchTo(instanceId, { expectedAccountId = null, timeoutMs = null } = {}) {
    this._assertNoRestart();
    await this.sync({ start: false });
    this._syncOwners();
    const target = this._entry(instanceId);
    if (!target) throw targetError("BRIDGE_INSTANCE_NOT_FOUND", "目标实例不存在", "config");
    if (!target.normalized.enabled) {
      throw targetError("BRIDGE_SWITCH_TARGET_DISABLED", "目标实例必须先显式启用", "config");
    }
    const old = this._uniqueOwnerEntry();
    if (!old) {
      throw targetError(
        "BRIDGE_SWITCH_NO_ACTIVE_OWNER",
        "当前没有可切换的活动 owner；如需首次启动请显式 startInstance",
      );
    }
    if (old.instanceId === target.instanceId) {
      return { status: "already-owner", accountId: old.adapter.observedAccountId, instanceId: old.instanceId };
    }
    const accountId = old.adapter.observedAccountId;
    if (!accountId) {
      throw targetError("BRIDGE_SWITCH_NO_ACCOUNT", "旧 owner 尚未通过真实账号核验");
    }
    const expected = normalizeExpectedAccountId(expectedAccountId);
    if (expected && expected !== String(accountId)) {
      throw targetError(
        "BRIDGE_SWITCH_ACCOUNT_MISMATCH",
        "人工切换不允许更换真实账号；目标账号必须与旧 owner 一致",
        "account",
      );
    }

    old.adapter.fence();
    if (this._onFence) {
      await this._onFence({
        accountId,
        namespace: old.namespace,
        fromInstanceId: old.instanceId,
        toInstanceId: target.instanceId,
      });
    }
    const drainTimeout =
      Math.max(1_000, Number(old.normalized.timeoutMs) || 10_000) + 1_000;
    const drained = await old.adapter.drain({ timeoutMs: drainTimeout });
    await old.adapter.stop();
    this._releaseEntryOwner(old);

    // 目标可能已作为候选在运行（核验时被旧 owner 的账号锁挡下）。旧 owner
    // 释放后必须重启目标，让真实 get_login_info 与账号锁重新核验，避免
    // 带着 account-in-use 状态假装切换成功。
    if (target.started || target.adapter.status().running) {
      await this._stopEntry(target);
    }
    await this._startEntry(target);
    const ready = await this._waitFor(
      () => target.adapter.status().ready,
      Math.max(1_000, Number(timeoutMs) || this.switchTimeoutMs),
    );
    if (!ready) {
      const reason =
        target.adapter.status().lastError?.code ??
        target.adapter.status().state ??
        "BRIDGE_SWITCH_TARGET_NOT_READY";
      await this._stopEntry(target);
      return {
        status: "failed",
        accountId,
        fromInstanceId: old.instanceId,
        toInstanceId: target.instanceId,
        reason,
        oldInFlightUnknown: !drained,
      };
    }
    const observed = target.adapter.observedAccountId;
    if (String(observed ?? "") !== String(accountId)) {
      await this._stopEntry(target);
      return {
        status: "failed",
        accountId,
        fromInstanceId: old.instanceId,
        toInstanceId: target.instanceId,
        reason: "BRIDGE_SWITCH_ACCOUNT_MISMATCH",
        oldInFlightUnknown: !drained,
      };
    }
    const key = accountKeyOf(target.namespace, observed);
    if (key) {
      this.owners.set(key, target.instanceId);
      target.ownerAccount = String(observed);
      target.ownerNamespace = target.namespace;
      if (this._onOwnerChange) {
        this._onOwnerChange({
          accountId: String(observed),
          namespace: target.namespace,
          instanceId: target.instanceId,
          moduleId: target.moduleId,
          previousInstanceId: old.instanceId,
        });
      }
    }
    return {
      status: "switched",
      accountId,
      fromInstanceId: old.instanceId,
      toInstanceId: target.instanceId,
      oldInFlightUnknown: !drained,
    };
  }

  _waitFor(predicate, timeoutMs) {
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const tick = () => {
        let value = false;
        try {
          value = predicate() === true;
        } catch {
          value = false;
        }
        if (value) {
          resolve(true);
          return;
        }
        if (Date.now() - startedAt >= timeoutMs) {
          resolve(false);
          return;
        }
        const timer = this.timers.setTimeout(tick, SWITCH_POLL_MS);
        timer?.unref?.();
      };
      tick();
    });
  }

  async _handleFriendRequest(entry, fact) {
    this._friendRequestAdapters.set(String(fact.requestId), entry);
    if (this._friendRequestHandler) await this._friendRequestHandler(fact);
  }

  setFriendRequestHandler(handler) {
    this._friendRequestHandler = handler;
    for (const entry of this.instances.values()) {
      entry.adapter.setFriendRequestHandler?.((fact) => this._handleFriendRequest(entry, fact));
    }
  }

  async decideFriendRequest(options = {}) {
    const entry = this._friendRequestAdapters.get(String(options.requestId));
    if (!entry) {
      throw targetError(
        "FLAG_MISSING",
        "好友申请 flag 不在本进程内存中，不能猜测或重发",
        "validation",
      );
    }
    return entry.adapter.decideFriendRequest(options);
  }

  get supportsFriendRequests() {
    return [...this.instances.values()].some(
      (entry) => entry.adapter.supportsFriendRequests !== false,
    );
  }

  send(event, reply) {
    try {
      return this._adapterForEvent(event).send(event, reply);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  recall(event, messageId) {
    try {
      return this._adapterForEvent(event).recall(event, messageId);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  fetchHistory(event, options) {
    try {
      return this._adapterForEvent(event).fetchHistory(event, options);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  setInputStatus(event) {
    try {
      return this._adapterForEvent(event).setInputStatus(event);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  poke(event, targetId) {
    try {
      return this._adapterForEvent(event).poke(event, targetId);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  react(event, messageId, emojiId) {
    try {
      return this._adapterForEvent(event).react(event, messageId, emojiId);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  like(userId, times) {
    const entry = this._uniqueOwnerEntry();
    if (!entry) {
      return Promise.reject(
        targetError(
          "BRIDGE_TARGET_REQUIRED",
          "managed 模式没有唯一活动 owner，拒绝隐式选择 liked 目标实例",
        ),
      );
    }
    return entry.adapter.like(userId, times);
  }

  call(action, params, options) {
    const entry = this._uniqueOwnerEntry();
    if (!entry) {
      return Promise.reject(
        targetError(
          "BRIDGE_TARGET_REQUIRED",
          "managed 模式没有唯一活动 owner，拒绝隐式选择动作目标实例",
        ),
      );
    }
    return entry.adapter.call(action, params, options);
  }

  interactionCapabilities(event) {
    try {
      return this._adapterForEvent(event, { required: false }).interactionCapabilities(event);
    } catch {
      const unsupported = (reason) => unsupportedCapability(reason, { label: "OneBot" });
      return {
        typing: unsupported("bridge_target_missing"),
        recall: unsupported("bridge_target_missing"),
        poke: unsupported("bridge_target_missing"),
        reaction: unsupported("bridge_target_missing"),
      };
    }
  }

  recallCapability(event) {
    return this.interactionCapabilities(event).recall;
  }

  get selfId() {
    try {
      return this.qzoneEntry()?.adapter.selfId ?? null;
    } catch {
      return null;
    }
  }

  get connectionGeneration() {
    return this.qzoneEntry()?.adapter.connectionGeneration ?? 0;
  }

  get processEpoch() {
    return this.qzoneEntry()?.adapter.processEpoch ?? null;
  }

  qzoneEntry() {
    this._assertNoRestart();
    this._syncOwners();
    const config = this._config();
    if (!config) {
      throw targetError(
        "QZONE_PROVIDER_UNAVAILABLE",
        "managed 配置不存在，空间 provider 不可用",
        "unsupported",
      );
    }
    const candidates = [...this.instances.values()].filter(
      (entry) => entry.moduleId === "napcat" && entry.normalized.enabled,
    );
    let chosen = null;
    if (config.qzoneInstanceId) {
      chosen = candidates.find((entry) => entry.instanceId === config.qzoneInstanceId) ?? null;
    } else if (candidates.length === 1) {
      chosen = candidates[0];
    }
    if (!chosen) {
      throw targetError(
        "QZONE_PROVIDER_UNAVAILABLE",
        candidates.length > 1
          ? "存在多个 NapCat 实例，必须显式配置 bridges.qzoneInstanceId"
          : "当前没有启用的 NapCat provider（LLBot/Lagrange 不继承空间扩展）",
        "unsupported",
      );
    }
    const owner = this._ownerEntry(chosen.namespace, chosen.adapter.observedAccountId);
    if (
      !chosen.adapter.status().ready ||
      !chosen.adapter.observedAccountId ||
      owner?.instanceId !== chosen.instanceId
    ) {
      throw targetError(
        "QZONE_PROVIDER_UNAVAILABLE",
        "配置的 NapCat 空间实例不是当前真实账号 owner",
        "unsupported",
      );
    }
    return chosen;
  }

  qzoneAdapter() {
    return this._qzoneHandle;
  }

  qzoneAccountId() {
    return this.qzoneAdapter().selfId;
  }

  canServe(route) {
    if (route?.platform !== "onebot") return false;
    this._syncOwners();
    const accountId = String(route.botAccountId ?? "").trim();
    if (!accountId) return false;
    const entry = this._ownerEntry(route.namespace ?? "default", accountId);
    return Boolean(entry && entry.adapter.status().ready);
  }

  configEffective() {
    const config = this._config();
    if (!config) return { mode: "managed", instances: [], qzoneInstanceId: null };
    return {
      mode: "managed",
      qzoneInstanceId: config.qzoneInstanceId,
      instances: config.instances.map((source) => {
        try {
          const normalized = this.projectInstance(source);
          return {
            instanceId: normalized.instanceId,
            moduleId: normalized.moduleId,
            enabled: normalized.enabled,
            namespace: normalized.namespace,
            transport: {
              mode: normalized.transport.mode,
              url: normalized.transport.url,
              hasToken: Boolean(normalized.transport.token),
            },
            accountBinding: normalized.accountBinding,
            verification: {
              required: normalized.verification.required,
              mode: normalized.verification.mode,
              expectedAccountIdConfigured: Boolean(
                normalized.verification.expectedAccountId,
              ),
            },
          };
        } catch (error) {
          return { error: error?.message ?? String(error) };
        }
      }),
    };
  }

  listInstances() {
    this._syncOwners();
    return [...this.instances.values()].map((entry) => this._instanceStatus(entry));
  }

  _instanceStatus(entry) {
    const status = entry.adapter.status();
    return {
      instanceId: entry.instanceId,
      moduleId: entry.moduleId,
      label: entry.profile?.label ?? entry.moduleId,
      enabled: entry.normalized.enabled,
      running: status.running,
      ready: status.ready,
      state: status.state,
      transportConnected: status.transportConnected,
      selfId: status.selfId,
      account: status.account,
      connectionGeneration: status.connectionGeneration,
      epoch: status.epoch,
      fenced: status.fenced,
      hasToken: status.hasToken,
      url: status.url,
      owner: Boolean(entry.ownerAccount) && this.owners.get(
        accountKeyOf(entry.ownerNamespace, entry.ownerAccount),
      ) === entry.instanceId,
      lastError: status.lastError,
      capabilities: entry.profile?.capabilities?.() ?? null,
    };
  }

  capabilities(instanceId = null) {
    if (instanceId) return this._entry(instanceId)?.profile?.capabilities?.() ?? null;
    return this.listInstances().map((item) => ({
      instanceId: item.instanceId,
      moduleId: item.moduleId,
      capabilities: item.capabilities,
    }));
  }

  descriptor(instanceId = null) {
    if (instanceId) {
      const entry = this._entry(instanceId);
      return entry ? {
        instanceId: entry.instanceId,
        moduleId: entry.moduleId,
        label: entry.profile?.label ?? entry.moduleId,
      } : null;
    }
    return this.listInstances().map((item) => ({
      instanceId: item.instanceId,
      moduleId: item.moduleId,
      label: item.label,
    }));
  }

  status() {
    this._syncOwners();
    const instances = this.listInstances();
    const active = instances.filter((item) => item.ready && item.owner);
    const pendingRequests = [...this.instances.values()].reduce(
      (sum, entry) => sum + (entry.adapter.status().pendingRequests ?? 0),
      0,
    );
    const lastError =
      instances.find((item) => item.lastError)?.lastError ?? this._lastError ?? null;
    const requiresRestart = Boolean(this._restartRequired);
    return {
      channel: "onebot",
      mode: "managed",
      effectiveMode: "managed",
      configuredMode: this._restartRequired?.configuredMode ?? "managed",
      requiresRestart,
      restartMessage: requiresRestart
        ? "Bridge 模式配置已保存但未生效；旧模式已停止接收新工作，请手动重启服务。"
        : null,
      running: !requiresRestart && instances.some((item) => item.running),
      ready: !requiresRestart && active.length > 0,
      connected: !requiresRestart && active.length > 0,
      state: requiresRestart ? "restart-required" : active.length > 0 ? "ready" : "stopped",
      selfId: !requiresRestart && active.length === 1 ? active[0].selfId : null,
      instances,
      activeAccounts: requiresRestart ? 0 : active.length,
      pendingRequests,
      qzoneInstanceId: this._config()?.qzoneInstanceId ?? null,
      lastError: lastError
        ? { code: lastError.code, category: lastError.category, message: lastError.message }
        : null,
    };
  }

  setOwnerChangeHandler(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("owner change handler must be a function");
    }
    this._onOwnerChange = handler;
  }

  setFenceHandler(handler) {
    if (handler !== null && typeof handler !== "function") {
      throw new TypeError("fence handler must be a function");
    }
    this._onFence = handler;
  }
}
