import { randomUUID } from "node:crypto";
import { lstat, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { redactSecrets } from "../../adapters/shared.js";
import { discoverBridgeModules, BRIDGES_MODULES_DIR } from "./discovery.js";
import { BridgeModuleError, errorInfo, isRetryableFailure } from "./errors.js";
import {
  configuredSecrets,
  isPlainObject,
  normalizeSecretOps,
  normalizeSettings,
  restartAnalysis,
  validateRequiredSecrets,
} from "./schema.js";
import { BridgeStateStore } from "./state-store.js";

export const BRIDGE_MODULE_MANAGER_VERSION = "1.0.0";
export const DEFAULT_RETRY_DELAYS = Object.freeze([2000, 5000, 15000, 30000]);
// Keep the manager importable in isolation from the legacy static bridge registry
// (whose contract-v1 surface is owned by another module). NapCat is the legacy
// projection target for config.onebot, matching MODULE_IDS.NAPCAT.
const DEFAULT_MODULE_ID = "napcat";
const MODULE_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const INSTANCE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const LEGACY_SECRET_PATTERN = /^legacy:(onebot|qq)\.([A-Za-z][A-Za-z0-9_]*)$/;
const ALLOWED_INSTANCE_STATES = new Set([
  "stopped",
  "connecting",
  "online",
  "retrying",
  "error",
  "stopping",
]);

function validationError(message, errors = []) {
  return new BridgeModuleError("VALIDATION_ERROR", message, { status: 400, details: { errors } });
}

function requireRev(expectedRev, actualRev, label) {
  if (!Number.isInteger(expectedRev) || expectedRev < 0) {
    throw new BridgeModuleError("EXPECTED_REV_REQUIRED", `修改${label}需要 expectedRev`, { status: 400 });
  }
  if (expectedRev !== actualRev) {
    throw new BridgeModuleError("VERSION_CONFLICT", `${label}配置版本已变化，请刷新后重试`, {
      status: 409,
      details: { expectedRev, currentRev: actualRev },
    });
  }
}

function parseVersion(text) {
  return String(text)
    .split(".")
    .map((part) => Number.parseInt(part, 10) || 0);
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  const length = Math.max(a.length, b.length, 3);
  for (let index = 0; index < length; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

function normalizeInstanceId(value, fallback = null) {
  const id = value === undefined || value === null ? fallback : String(value).trim();
  if (!id || !INSTANCE_ID_PATTERN.test(id)) {
    throw new BridgeModuleError("INSTANCE_ID_INVALID", "实例 ID 必须是 1–64 位小写字母、数字、连字符或下划线", {
      status: 400,
    });
  }
  return id;
}

function normalizeLabel(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "string") throw validationError("实例名称必须是字符串", [{ code: "invalid_type", path: "label" }]);
  const label = value.trim();
  if (label.length > 120) {
    throw validationError("实例名称不能超过 120 个字符", [{ code: "too_long", path: "label" }]);
  }
  return label || fallback;
}

function normalizeStatus(raw) {
  let stateRaw = null;
  let errorRaw = null;
  if (typeof raw === "string") stateRaw = raw;
  else if (isPlainObject(raw)) {
    stateRaw = raw.state ?? raw.status ?? null;
    errorRaw = raw.error ?? null;
  }
  if (stateRaw === null || stateRaw === undefined) return { state: null, error: errorRaw ? errorInfo(errorRaw) : null };
  const lower = String(stateRaw).trim().toLowerCase();
  const aliases = {
    ready: "online",
    connected: "online",
    running: "online",
    started: "online",
    starting: "connecting",
    disconnected: "stopped",
    stopped: "stopped",
    failed: "error",
    failure: "error",
    reconnecting: "retrying",
  };
  const mapped = aliases[lower] ?? lower.slice(0, 32);
  return {
    state: ALLOWED_INSTANCE_STATES.has(mapped) ? mapped : "error",
    error: errorRaw ? errorInfo(errorRaw) : mapped === "error" ? { code: "INSTANCE_ERROR", message: "实例报告错误状态" } : null,
  };
}

function normalizeReportedAccounts(list) {
  if (!Array.isArray(list)) return [];
  const result = [];
  const seen = new Set();
  for (const item of list.slice(0, 100)) {
    let accountId;
    let platform = "unknown";
    let namespace = "default";
    let displayName = null;
    if (typeof item === "string") accountId = item;
    else if (isPlainObject(item)) {
      accountId = item.accountId ?? item.id ?? item.userId ?? item.uin;
      if (typeof item.platform === "string" && item.platform.trim()) platform = item.platform.trim().slice(0, 40);
      if (typeof item.namespace === "string" && item.namespace.trim()) namespace = item.namespace.trim().slice(0, 60);
      if (typeof item.displayName === "string" && item.displayName.trim()) displayName = item.displayName.trim().slice(0, 200);
    }
    if (typeof accountId !== "string" && typeof accountId !== "number") continue;
    const id = String(accountId).trim();
    if (!id || id.length > 128) continue;
    const key = `${namespace}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ accountKey: key, platform, namespace, accountId: id, displayName });
  }
  return result;
}

function cloneJson(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function normalizeModuleError(error, fallbackCode) {
  return new BridgeModuleError(
    error?.code ?? fallbackCode,
    redactSecrets(String(error?.message ?? error ?? fallbackCode)),
    { status: error?.status ?? 500, details: error?.details ?? null },
  );
}

export class MemorySecretStore {
  #values = new Map();
  #counter = 0;

  save({ field, value }) {
    const ref = `mem:${++this.#counter}:${field}:${randomUUID()}`;
    this.#values.set(ref, value);
    return ref;
  }

  read(ref) {
    return this.#values.get(ref) ?? null;
  }

  remove(ref) {
    this.#values.delete(ref);
  }
}

export class BridgeModuleManager {
  #runtime = new Map();
  #loadErrors = new Map();
  #accounts = new Map();
  #mutationQueue = Promise.resolve();
  #loadCounter = 0;

  constructor({
    modulesDir = BRIDGES_MODULES_DIR,
    statePath,
    rootDir,
    getConfig = () => ({}),
    secretStore = null,
    onEvent = null,
    onAccountClaim = null,
    logger = console,
    clock = () => Date.now(),
    retryDelays = DEFAULT_RETRY_DELAYS,
    timers = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
    managerVersion = BRIDGE_MODULE_MANAGER_VERSION,
  } = {}) {
    this.modulesDir = path.resolve(modulesDir);
    const resolvedStatePath = statePath ?? (rootDir ? path.join(rootDir, "bridge-modules.json") : null);
    if (!resolvedStatePath) throw new TypeError("BridgeModuleManager 需要 statePath 或 rootDir");
    this.store = new BridgeStateStore({ statePath: resolvedStatePath, clock });
    this.getConfig = typeof getConfig === "function" ? getConfig : () => ({});
    this.secretStore = secretStore ?? new MemorySecretStore();
    this.onEvent = typeof onEvent === "function" ? onEvent : null;
    // Clotho v2：模块确认平台账号后通知上层（只登记账号，不写人格绑定）。
    this.onAccountClaim = typeof onAccountClaim === "function" ? onAccountClaim : null;
    this.logger = logger;
    this.clock = clock;
    this.retryDelays = Array.isArray(retryDelays) ? retryDelays.filter((n) => Number.isFinite(n) && n >= 0) : [];
    this.timers = timers;
    this.managerVersion = String(managerVersion);
  }

  _now() {
    return this.clock();
  }

  _serialize(fn) {
    const run = this.#mutationQueue.then(fn, fn);
    this.#mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  // ---------------------------------------------------------------------------
  // Discovery / compatibility

  _applyManagerCompatibility(descriptor) {
    if (!descriptor.compatibility) return descriptor;
    if (descriptor.compatibility.minManager && compareVersions(this.managerVersion, descriptor.compatibility.minManager) < 0) {
      descriptor.compatibilityErrors.push({
        code: "manager_version_incompatible",
        message: `模块需要管理宿主至少 ${descriptor.compatibility.minManager}，当前 ${this.managerVersion}`,
      });
    }
    if (descriptor.compatibility.maxManager && compareVersions(this.managerVersion, descriptor.compatibility.maxManager) > 0) {
      descriptor.compatibilityErrors.push({
        code: "manager_version_incompatible",
        message: `模块仅支持管理宿主至多 ${descriptor.compatibility.maxManager}，当前 ${this.managerVersion}`,
      });
    }
    if (descriptor.compatibilityErrors.length > 0) descriptor.compatible = false;
    return descriptor;
  }

  async _scanDescriptors() {
    const scanned = await discoverBridgeModules({ modulesDir: this.modulesDir });
    for (const descriptor of scanned.modules) this._applyManagerCompatibility(descriptor);
    return scanned;
  }

  async _descriptorFor(moduleId) {
    this._assertModuleId(moduleId);
    const scanned = await this._scanDescriptors();
    const matches = scanned.modules.filter((descriptor) => descriptor.moduleId === moduleId);
    if (matches.length === 0) return null;
    if (matches.length > 1) {
      throw new BridgeModuleError("MODULE_ID_CONFLICT", `模块 ID ${moduleId} 存在多个受管安装项，不能静默选择`, {
        status: 409,
        details: { entries: matches.map((item) => item.entryRelative) },
      });
    }
    return matches[0];
  }

  _assertModuleId(moduleId) {
    if (typeof moduleId !== "string" || !MODULE_ID_PATTERN.test(moduleId)) {
      throw new BridgeModuleError("MODULE_ID_INVALID", "模块 ID 不合法", { status: 400 });
    }
  }

  async _requireDescriptor(moduleId, { requireCompatible = false, requireValid = true } = {}) {
    const descriptor = await this._descriptorFor(moduleId);
    if (!descriptor) {
      throw new BridgeModuleError("MODULE_NOT_FOUND", `未找到模块 ${moduleId}`, { status: 404 });
    }
    if (requireValid && !descriptor.valid) {
      throw new BridgeModuleError("MODULE_INVALID", descriptor.issues[0]?.message ?? "模块清单或入口无效", {
        status: 409,
        details: { issues: descriptor.issues },
      });
    }
    if (!descriptor.valid) descriptor.compatible = false;
    if (requireCompatible && !descriptor.compatible) {
      throw new BridgeModuleError(
        "MODULE_INCOMPATIBLE",
        descriptor.compatibilityErrors[0]?.message ?? "模块与当前 Bridge API 不兼容，不能启用",
        { status: 409, details: { compatibilityErrors: descriptor.compatibilityErrors } },
      );
    }
    return descriptor;
  }

  // ---------------------------------------------------------------------------
  // Snapshots

  _ensureRuntimeInstance(runtime, instanceId) {
    let rt = runtime.instances.get(instanceId);
    if (!rt) {
      rt = {
        instanceId,
        epoch: 0,
        activeEpoch: null,
        state: "stopped",
        error: null,
        instance: null,
        starting: null,
        stopping: null,
        retry: { timer: null, attempt: 0 },
        reportedStatus: null,
        capabilities: [],
        observedAccounts: new Set(),
      };
      runtime.instances.set(instanceId, rt);
    }
    return rt;
  }

  _accountSummary(record) {
    if (!record) return null;
    const claimants = [...record.claimants.values()].map((claim) => ({
      instanceId: claim.instanceId,
      epoch: claim.epoch,
      lastReportedAt: claim.lastReportedAt,
    }));
    const conflict = claimants.length > 1;
    return {
      accountKey: record.accountKey,
      platform: record.platform,
      namespace: record.namespace,
      accountId: record.accountId,
      ownerInstanceId: record.owner?.instanceId ?? null,
      ownerEpoch: record.owner?.epoch ?? null,
      state: record.owner ? (conflict ? "conflict" : "active") : claimants.length > 0 ? "conflict" : "unowned",
      conflict,
      claimants,
      accountRev: record.accountRev,
      lastReportedAt: record.lastReportedAt,
    };
  }

  _instanceSnapshot(moduleId, record, configSchema, runtime) {
    const rt = runtime?.instances.get(record.instanceId);
    const runtimeActive = runtime?.state === "enabled" || runtime?.state === "starting" || runtime?.state === "stopping" || runtime?.state === "error";
    const accounts = rt
      ? [...rt.observedAccounts]
          .map((key) => this._accountSummary(this.#accounts.get(key)))
          .filter(Boolean)
      : [];
    return {
      instanceId: record.instanceId,
      moduleId: record.moduleId,
      label: record.label ?? record.instanceId,
      desiredEnabled: record.desiredEnabled === true,
      configRev: record.configRev,
      settings: cloneJson(record.settings ?? {}),
      credentials: configuredSecrets(configSchema?.instance ?? {}, record.secretRefs ?? {}),
      legacySourceKey: record.legacySourceKey ?? null,
      confirmedAccounts: cloneJson(record.confirmedAccounts ?? []),
      createdAt: record.createdAt ?? null,
      updatedAt: record.updatedAt ?? null,
      state: rt?.state ?? "stopped",
      epoch: rt?.activeEpoch ?? null,
      runtimePresent: Boolean(rt?.instance),
      loadedByModule: runtimeActive ? Boolean(rt?.instance) : false,
      error: rt?.error ?? null,
      reportedStatus: rt?.reportedStatus ?? null,
      capabilities: cloneJson(rt?.capabilities ?? []),
      accounts,
    };
  }

  _syntheticDescriptor(moduleId, state, uninstalled) {
    const record = state.modules[moduleId];
    return {
      moduleId,
      name: moduleId,
      displayName: moduleId,
      version: record?.installedVersion ?? "",
      apiVersion: null,
      description: "",
      capabilities: [],
      compatibility: {},
      configSchema: { module: {}, instance: {} },
      sourceKind: "missing",
      sourcePath: null,
      manifestPath: null,
      entryPath: null,
      entryRelative: "",
      modulesDir: this.modulesDir,
      source: "managed",
      loaded: false,
      valid: false,
      compatible: false,
      issues: [
        {
          code: uninstalled ? "module_uninstalled" : "module_missing",
          message: uninstalled ? "模块程序已卸载，配置仍保留" : "受管模块目录中未找到该模块",
        },
      ],
      compatibilityErrors: [],
      synthetic: true,
    };
  }

  _moduleSnapshot(descriptor, state, uninstalled) {
    const moduleId = descriptor.moduleId;
    const record = state.modules[moduleId];
    const runtime = this.#runtime.get(moduleId);
    const schema = descriptor.configSchema ?? { module: {}, instance: {} };
    const installed = Boolean(descriptor.sourcePath && descriptor.valid && !descriptor.synthetic);
    let actualState;
    if (runtime?.state) actualState = runtime.state;
    else if (!descriptor.sourcePath) actualState = uninstalled ? "uninstalled" : "missing";
    else if (!descriptor.valid || !descriptor.compatible) actualState = "incompatible";
    else actualState = "disabled";
    const instanceRecords = Object.values(state.instances).filter((item) => item.moduleId === moduleId);
    const lastError = runtime?.error ?? this.#loadErrors.get(moduleId) ?? record?.lastError ?? null;
    return {
      moduleId,
      name: descriptor.name ?? moduleId,
      displayName: descriptor.displayName ?? descriptor.name ?? moduleId,
      version: descriptor.version || record?.installedVersion || "",
      installedVersion: installed ? descriptor.version : record?.installedVersion ?? null,
      apiVersion: descriptor.apiVersion ?? null,
      description: descriptor.description ?? "",
      capabilities: cloneJson(descriptor.capabilities ?? []),
      compatibility: cloneJson(descriptor.compatibility ?? {}),
      compatible: Boolean(descriptor.compatible),
      valid: Boolean(descriptor.valid),
      installed,
      issues: cloneJson(descriptor.issues ?? []),
      compatibilityErrors: cloneJson(descriptor.compatibilityErrors ?? []),
      sourceKind: descriptor.sourceKind,
      entryRelative: descriptor.entryRelative ?? "",
      configRev: record?.configRev ?? 0,
      desiredEnabled: record?.enabled === true,
      state: actualState,
      loaded: Boolean(runtime?.loaded),
      requiresRestart: record?.pendingRestart?.required === true,
      pendingRestart: cloneJson(record?.pendingRestart ?? null),
      lastError,
      settings: cloneJson(record?.settings ?? {}),
      credentials: configuredSecrets(schema.module, record?.secretRefs ?? {}),
      instances: instanceRecords.map((item) =>
        this._instanceSnapshot(moduleId, item, schema, runtime),
      ),
      previouslyUninstalled: Boolean(uninstalled),
      uninstalledAt: uninstalled?.uninstalledAt ?? null,
    };
  }

  async listModules() {
    const scanned = await this._scanDescriptors();
    const state = await this.store.snapshot();
    const results = [];
    const seenIds = new Set();
    for (const descriptor of scanned.modules) {
      results.push(this._moduleSnapshot(descriptor, state, state.uninstalled[descriptor.moduleId]));
      seenIds.add(descriptor.moduleId);
    }
    for (const moduleId of Object.keys(state.modules)) {
      if (seenIds.has(moduleId)) continue;
      results.push(
        this._moduleSnapshot(this._syntheticDescriptor(moduleId, state, state.uninstalled[moduleId]), state, state.uninstalled[moduleId]),
      );
    }
    for (const moduleId of Object.keys(state.uninstalled)) {
      if (seenIds.has(moduleId) || state.modules[moduleId]) continue;
      results.push(this._moduleSnapshot(this._syntheticDescriptor(moduleId, state, state.uninstalled[moduleId]), state, state.uninstalled[moduleId]));
    }
    results.sort((a, b) => a.moduleId.localeCompare(b.moduleId) || a.entryRelative.localeCompare(b.entryRelative));
    return results;
  }

  async getModule(moduleId) {
    this._assertModuleId(moduleId);
    const scanned = await this._scanDescriptors();
    const matches = scanned.modules.filter((descriptor) => descriptor.moduleId === moduleId);
    if (matches.length > 1) {
      throw new BridgeModuleError("MODULE_ID_CONFLICT", `模块 ID ${moduleId} 存在多个受管安装项`, { status: 409 });
    }
    const state = await this.store.snapshot();
    if (matches.length === 1) return this._moduleSnapshot(matches[0], state, state.uninstalled[moduleId]);
    if (!state.modules[moduleId] && !state.uninstalled[moduleId]) return null;
    return this._moduleSnapshot(this._syntheticDescriptor(moduleId, state, state.uninstalled[moduleId]), state, state.uninstalled[moduleId]);
  }

  async _refreshRuntimeInstance(runtime, rt) {
    if (!rt.instance) return;
    try {
      if (typeof rt.instance.getStatus === "function") {
        const raw = await rt.instance.getStatus();
        const normalized = normalizeStatus(raw);
        if (normalized.state && rt.state !== "stopping") {
          if (rt.state !== "error" || normalized.state !== "error") {
            rt.state = normalized.state;
          }
          rt.reportedStatus = normalized.state;
          if (normalized.state === "online") {
            rt.retry.attempt = 0;
            rt.error = null;
          } else if (normalized.state === "error") {
            rt.error = normalized.error ?? { code: "INSTANCE_ERROR", message: "实例报告错误状态" };
          }
        }
      }
      if (typeof rt.instance.getCapabilities === "function") {
        const caps = await rt.instance.getCapabilities();
        if (Array.isArray(caps)) {
          rt.capabilities = caps.filter((item) => typeof item === "string").slice(0, 100);
        }
      }
      if (typeof rt.instance.getAccounts === "function" && rt.activeEpoch !== null) {
        const accounts = await rt.instance.getAccounts();
        if (Array.isArray(accounts)) await this._reportAccounts(runtime, rt, rt.activeEpoch, accounts);
      }
    } catch (error) {
      rt.error = errorInfo(error, "INSTANCE_STATUS_FAILED");
      rt.state = "error";
    }
  }

  async listInstances(moduleId = null) {
    const state = await this.store.snapshot();
    const ids = moduleId === null
      ? [...new Set(Object.values(state.instances).map((item) => item.moduleId))]
      : [moduleId];
    const results = [];
    for (const id of ids) {
      let descriptor = null;
      try {
        descriptor = await this._descriptorFor(id);
      } catch {
        descriptor = null;
      }
      const schema = descriptor?.configSchema ?? { module: {}, instance: {} };
      const runtime = this.#runtime.get(id);
      const records = Object.values(state.instances)
        .filter((item) => item.moduleId === id)
        .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
      for (const record of records) {
        const rt = runtime?.instances.get(record.instanceId);
        if (rt) await this._refreshRuntimeInstance(runtime, rt);
        results.push(this._instanceSnapshot(id, record, schema, runtime));
      }
    }
    return results;
  }

  async getInstance(moduleId, instanceId) {
    this._assertModuleId(moduleId);
    const list = await this.listInstances(moduleId);
    return list.find((item) => item.instanceId === instanceId) ?? null;
  }

  // ---------------------------------------------------------------------------
  // Accounts / ownership

  _findInstanceRuntime(instanceId, epoch) {
    for (const runtime of this.#runtime.values()) {
      const rt = runtime.instances.get(instanceId);
      if (rt && rt.activeEpoch === epoch) return { runtime, rt };
    }
    return null;
  }

  _reportAccounts(runtime, rt, epoch, accounts) {
    if (runtime.state !== "enabled" && runtime.state !== "starting") return Promise.resolve([]);
    if (rt.activeEpoch !== epoch || rt.state === "stopping" || rt.state === "stopped") return Promise.resolve([]);
    const normalized = normalizeReportedAccounts(accounts);
    const newKeys = new Set(normalized.map((item) => item.accountKey));
    for (const oldKey of [...rt.observedAccounts]) {
      if (!newKeys.has(oldKey)) this._releaseAccountClaim(rt.instanceId, epoch, oldKey);
    }
    const now = this._now();
    const pending = [];
    for (const item of normalized) {
      let record = this.#accounts.get(item.accountKey);
      if (!record) {
        record = {
          accountKey: item.accountKey,
          platform: item.platform,
          namespace: item.namespace,
          accountId: item.accountId,
          displayName: null,
          owner: null,
          claimants: new Map(),
          accountRev: 0,
          lastReportedAt: now,
        };
        this.#accounts.set(item.accountKey, record);
      }
      record.platform = item.platform;
      if (item.displayName) record.displayName = item.displayName;
      record.lastReportedAt = now;
      let notify = false;
      const claimKey = `${rt.instanceId}@${epoch}`;
      if (!record.claimants.has(claimKey)) {
        record.claimants.set(claimKey, { instanceId: rt.instanceId, epoch, lastReportedAt: now });
        record.accountRev += 1;
        notify = true;
      } else {
        record.claimants.get(claimKey).lastReportedAt = now;
      }
      if (!record.owner) {
        record.owner = { instanceId: rt.instanceId, epoch };
        record.accountRev += 1;
        notify = true;
      } else if (record.owner.instanceId === rt.instanceId && record.owner.epoch !== epoch) {
        record.owner = { instanceId: rt.instanceId, epoch };
        record.accountRev += 1;
        notify = true;
      }
      rt.observedAccounts.add(item.accountKey);
      if (notify) {
        const result = this._notifyAccountClaim(runtime, record);
        if (result) pending.push(result);
      }
    }
    return Promise.allSettled(pending);
  }

  _notifyAccountClaim(runtime, record) {
    const hook = this.onAccountClaim;
    if (!hook || !record?.owner) return null;
    const payload = {
      platform: record.platform,
      namespace: record.namespace,
      accountId: record.accountId,
      nativeId: record.accountId,
      accountKey: record.accountKey,
      displayName: record.displayName ?? null,
      connectionInstanceId: record.owner.instanceId,
      instanceId: record.owner.instanceId,
      moduleId: runtime.moduleId,
      epoch: record.owner.epoch,
      accountRev: record.accountRev,
    };
    try {
      const result = hook(payload);
      if (result && typeof result.then === "function") {
        return Promise.resolve(result).then(
          (value) => {
            if (value && value.ok === false) {
              this.logger?.warn?.(`[bridge:${runtime.moduleId}] 账号登记未成功：${value.code ?? "UNKNOWN"}`);
            }
            return value;
          },
          (error) => {
            this.logger?.warn?.(`[bridge:${runtime.moduleId}] 账号登记失败：${error?.message ?? error}`);
            return null;
          },
        );
      }
    } catch (error) {
      this.logger?.warn?.(`[bridge:${runtime.moduleId}] 账号登记失败：${error?.message ?? error}`);
    }
    return null;
  }

  _releaseAccountClaim(instanceId, epoch, accountKey) {
    const record = this.#accounts.get(accountKey);
    if (!record) return;
    const claimKey = `${instanceId}@${epoch}`;
    if (!record.claimants.delete(claimKey)) return;
    if (record.owner && record.owner.instanceId === instanceId && record.owner.epoch === epoch) {
      record.owner = null;
    }
    record.accountRev += 1;
    record.lastReportedAt = this._now();
    // Remove claims that belong to no currently active runtime epoch.
    for (const claim of [...record.claimants.values()]) {
      const found = this._findInstanceRuntime(claim.instanceId, claim.epoch);
      if (!found) record.claimants.delete(`${claim.instanceId}@${claim.epoch}`);
    }
  }

  _releaseInstanceClaims(instanceId, epoch, observedKeys = null) {
    const keys = observedKeys ? [...observedKeys] : [...this.#accounts.keys()];
    for (const key of keys) {
      const record = this.#accounts.get(key);
      if (!record) continue;
      if (!record.claimants.has(`${instanceId}@${epoch}`)) continue;
      this._releaseAccountClaim(instanceId, epoch, key);
    }
  }

  _releaseAllInstanceClaims(instanceId) {
    for (const key of [...this.#accounts.keys()]) {
      const record = this.#accounts.get(key);
      if (!record) continue;
      let changed = false;
      for (const claim of [...record.claimants.values()]) {
        if (claim.instanceId === instanceId) {
          record.claimants.delete(`${claim.instanceId}@${claim.epoch}`);
          changed = true;
        }
      }
      if (record.owner?.instanceId === instanceId) {
        record.owner = null;
        changed = true;
      }
      if (changed) {
        record.accountRev += 1;
        record.lastReportedAt = this._now();
      }
    }
  }

  async listAccounts() {
    const items = [...this.#accounts.values()].map((record) => this._accountSummary(record));
    items.sort((a, b) => a.accountKey.localeCompare(b.accountKey));
    return items;
  }

  routeOwner(accountKey) {
    const record = this.#accounts.get(accountKey);
    if (!record?.owner) return null;
    return { accountKey, instanceId: record.owner.instanceId, epoch: record.owner.epoch };
  }

  async transferAccount(accountKey, { toInstanceId } = {}) {
    const record = this.#accounts.get(accountKey);
    if (!record) throw new BridgeModuleError("ACCOUNT_NOT_FOUND", "账号尚未被任何实例报告", { status: 404 });
    if (typeof toInstanceId !== "string") throw validationError("需要 toInstanceId");
    const claim = [...record.claimants.values()].find((item) => item.instanceId === toInstanceId);
    if (!claim) {
      throw new BridgeModuleError("ACCOUNT_NOT_CLAIMED", "目标实例当前没有报告该账号，不能交接路由", { status: 409 });
    }
    const found = this._findInstanceRuntime(claim.instanceId, claim.epoch);
    if (!found) {
      throw new BridgeModuleError("ACCOUNT_NOT_ACTIVE", "目标实例当前 epoch 不活跃，不能交接路由", { status: 409 });
    }
    if (record.owner?.instanceId === claim.instanceId && record.owner?.epoch === claim.epoch) {
      return { ok: true, unchanged: true, account: this._accountSummary(record) };
    }
    record.owner = { instanceId: claim.instanceId, epoch: claim.epoch };
    record.accountRev += 1;
    record.lastReportedAt = this._now();
    // 交接所有权后同样只通知“账号归属连接实例”，不触碰人格绑定。
    const runtime = found.runtime;
    const notified = this._notifyAccountClaim(runtime, record);
    if (notified) await notified;
    return { ok: true, account: this._accountSummary(record) };
  }

  // ---------------------------------------------------------------------------
  // Secret store helpers

  async _vaultSave(scope, field, value) {
    const store = this.secretStore;
    const fn = store?.save ?? store?.write ?? store?.set;
    if (typeof fn !== "function") {
      throw new BridgeModuleError("SECRET_STORE_UNAVAILABLE", "未配置可写的密钥存储", { status: 500 });
    }
    let ref;
    try {
      ref = await fn.call(store, { ...scope, field, value });
    } catch (error) {
      throw new BridgeModuleError("SECRET_STORE_FAILED", `保存密钥失败: ${redactSecrets(String(error?.message ?? error))}`, {
        status: 500,
      });
    }
    if (typeof ref !== "string" || !ref) {
      throw new BridgeModuleError("SECRET_STORE_FAILED", "密钥存储未返回有效引用", { status: 500 });
    }
    return ref;
  }

  async _vaultRead(ref) {
    if (typeof ref !== "string" || !ref) return null;
    const legacy = LEGACY_SECRET_PATTERN.exec(ref);
    if (legacy) {
      try {
        const config = await Promise.resolve(this.getConfig());
        const value = config?.[legacy[1]]?.[legacy[2]];
        return typeof value === "string" && value.length > 0 ? value : null;
      } catch {
        return null;
      }
    }
    const store = this.secretStore;
    const fn = store?.read ?? store?.get;
    if (typeof fn !== "function") return null;
    try {
      const value = await fn.call(store, ref);
      return typeof value === "string" && value.length > 0 ? value : null;
    } catch {
      return null;
    }
  }

  async _vaultRemove(ref) {
    if (typeof ref !== "string" || !ref || LEGACY_SECRET_PATTERN.test(ref)) return;
    const store = this.secretStore;
    const fn = store?.remove ?? store?.delete;
    if (typeof fn !== "function") return;
    await fn.call(store, ref);
  }

  async _applySecretOps(scope, ops, oldRefs = {}) {
    const newRefs = { ...oldRefs };
    const created = [];
    const obsolete = [];
    try {
      for (const op of ops) {
        if (op.op === "clear") {
          if (newRefs[op.field]) {
            obsolete.push(newRefs[op.field]);
            delete newRefs[op.field];
          }
          continue;
        }
        const ref = await this._vaultSave(scope, op.field, op.value);
        created.push(ref);
        if (op.op === "replace" && newRefs[op.field]) obsolete.push(newRefs[op.field]);
        newRefs[op.field] = ref;
      }
    } catch (error) {
      for (const ref of created) await this._vaultRemove(ref).catch(() => {});
      throw error instanceof BridgeModuleError
        ? error
        : new BridgeModuleError("SECRET_STORE_FAILED", "保存密钥操作失败", { status: 500 });
    }
    return { newRefs, created, obsolete };
  }

  async _discardCreated(ho) {
    if (!ho) return;
    for (const ref of ho.created) await this._vaultRemove(ref).catch(() => {});
  }

  async _discardObsolete(ho) {
    if (!ho) return [];
    const failures = [];
    for (const ref of ho.obsolete) {
      try {
        await this._vaultRemove(ref);
      } catch (error) {
        failures.push(errorInfo(error, "SECRET_CLEANUP_FAILED"));
      }
    }
    return failures;
  }

  async _resolveSecretValues(schema, refs = {}) {
    const values = {};
    const errors = [];
    for (const [field, descriptor] of Object.entries(schema)) {
      if (descriptor.type !== "secret") continue;
      const ref = refs[field];
      if (!ref) {
        if (descriptor.required === true) {
          errors.push({ code: "required_secret_missing", path: field, message: `缺少必填密钥 ${field}` });
        }
        continue;
      }
      const value = await this._vaultRead(ref);
      if (typeof value !== "string" || !value) {
        errors.push({ code: "secret_unresolvable", path: field, message: `无法解析密钥 ${field}` });
        continue;
      }
      values[field] = value;
    }
    return { ok: errors.length === 0, errors, values };
  }

  async _resolvedInstanceConfig(descriptor, record) {
    const resolved = await this._resolveSecretValues(descriptor.configSchema.instance, record.secretRefs ?? {});
    if (!resolved.ok) {
      throw new BridgeModuleError("INSTANCE_CONFIG_INVALID", "实例密钥配置不完整", {
        status: 409,
        details: { errors: resolved.errors },
      });
    }
    return { ...(record.settings ?? {}), ...resolved.values };
  }

  // ---------------------------------------------------------------------------
  // Module host and runtime lifecycle

  _createHost(runtime) {
    const manager = this;
    const safeLog = (level, args) => {
      const text = redactSecrets(args.map((item) => (typeof item === "string" ? item : String(item))).join(" ")).slice(0, 2000);
      const fn = typeof manager.logger?.[level] === "function" ? manager.logger[level].bind(manager.logger) : manager.logger?.log?.bind(manager.logger);
      try {
        fn?.(`[bridge:${runtime.moduleId}] ${text}`);
      } catch {
        // logging must never break a module callback
      }
    };
    const make = (instanceId = null, epoch = null) => {
      const bound = instanceId !== null && epoch !== null;
      const resolveTarget = (meta) => {
        if (bound) return { instanceId, epoch };
        if (isPlainObject(meta) && typeof meta.instanceId === "string" && Number.isInteger(meta.epoch)) {
          return { instanceId: meta.instanceId, epoch: meta.epoch };
        }
        return null;
      };
      return {
        moduleId: runtime.moduleId,
        settings: cloneJson(runtime.settings ?? {}),
        log(level, ...args) {
          if (["debug", "info", "warn", "error"].includes(level)) safeLog(level, args);
          else safeLog("info", [level, ...args]);
        },
        emit(event, meta) {
          const target = resolveTarget(meta);
          if (bound && target.instanceId !== instanceId) return;
          if (target) {
            const rt = runtime.instances.get(target.instanceId);
            if (!rt || rt.activeEpoch !== target.epoch || !["enabled", "starting"].includes(runtime.state)) return;
          }
          if (manager.onEvent) {
            try {
              manager.onEvent({
                moduleId: runtime.moduleId,
                instanceId: target?.instanceId ?? null,
                epoch: target?.epoch ?? null,
                event,
              });
            } catch {
              // downstream consumers must not break module callbacks
            }
          }
        },
        reportStatus(status, meta) {
          const target = resolveTarget(meta);
          if (!target) {
            runtime.moduleStatus = normalizeStatus(status);
            return;
          }
          const rt = runtime.instances.get(target.instanceId);
          if (!rt || rt.activeEpoch !== target.epoch) return;
          if (!["enabled", "starting"].includes(runtime.state) || rt.state === "stopping" || rt.state === "stopped") return;
          const normalized = normalizeStatus(status);
          if (!normalized.state) return;
          rt.reportedStatus = normalized.state;
          if (rt.state !== "stopping") rt.state = normalized.state;
          if (normalized.state === "error") {
            rt.error = normalized.error ?? { code: "INSTANCE_ERROR", message: "实例报告错误状态" };
          } else if (normalized.state === "online") {
            rt.error = null;
            rt.retry.attempt = 0;
          }
          if (["connecting", "online", "retrying", "stopped"].includes(normalized.state)) {
            manager._cancelRetry(rt);
          }
        },
        reportAccounts(accounts, meta) {
          const target = resolveTarget(meta);
          if (!target) return;
          const rt = runtime.instances.get(target.instanceId);
          if (!rt || rt.activeEpoch !== target.epoch) return;
          return manager._reportAccounts(runtime, rt, target.epoch, accounts);
        },
        forInstance(instanceId, epoch) {
          const rt = runtime.instances.get(instanceId);
          if (!rt || rt.activeEpoch !== epoch) {
            return make(instanceId, epoch);
          }
          return make(instanceId, epoch);
        },
      };
    };
    const host = make();
    host.forInstance = (instanceId, epoch) => make(instanceId, epoch);
    return host;
  }

  _cancelRetry(rt) {
    if (rt.retry.timer !== null) {
      try {
        this.timers.clearTimeout(rt.retry.timer);
      } catch {
        // ignore timer cleanup failure
      }
      rt.retry.timer = null;
    }
  }

  _scheduleRetry(runtime, rt, info) {
    if (!rt.desiredEnabled || runtime.state !== "enabled") return;
    if (!isRetryableFailure(info)) return;
    if (this.retryDelays.length === 0) return;
    if (rt.retry.timer !== null) return;
    const index = Math.min(rt.retry.attempt, this.retryDelays.length - 1);
    const delay = this.retryDelays[index];
    rt.retry.attempt += 1;
    const timer = this.timers.setTimeout(() => {
      rt.retry.timer = null;
      if (!this.#runtime.has(runtime.moduleId) || runtime.state !== "enabled") return;
      const current = this.#runtime.get(runtime.moduleId)?.instances.get(rt.instanceId);
      if (!current || current !== rt || !current.desiredEnabled) return;
      this._startRuntimeInstance(runtime, rt).catch(() => {});
    }, delay);
    if (timer && typeof timer.unref === "function") timer.unref();
    rt.retry.timer = timer;
  }

  async _loadModuleRuntime(descriptor, moduleSettings) {
    const runtime = {
      moduleId: descriptor.moduleId,
      descriptor,
      state: "starting",
      error: null,
      loaded: false,
      module: null,
      host: null,
      settings: cloneJson(moduleSettings ?? {}),
      instances: new Map(),
      moduleStatus: null,
    };
    let candidates;
    try {
      const info = await lstat(descriptor.entryPath);
      if (!info.isFile()) {
        throw new BridgeModuleError("MODULE_INVALID", "模块入口不是常规文件", { status: 409 });
      }
      const rootRelative = path.relative(this.modulesDir, descriptor.entryPath);
      if (!rootRelative || rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
        throw new BridgeModuleError("MODULE_INVALID", "模块入口不在受管 bridges 根内", { status: 409 });
      }
      const url = `${pathToFileURL(descriptor.entryPath).href}?v=${Math.trunc(info.mtimeMs)}-${info.size}&g=${++this.#loadCounter}`;
      candidates = await import(url);
    } catch (error) {
      if (error instanceof BridgeModuleError) throw error;
      throw new BridgeModuleError("MODULE_LOAD_FAILED", `加载模块入口失败: ${redactSecrets(String(error?.message ?? error))}`, {
        status: 409,
      });
    }
    const defaultExport = candidates?.default && (typeof candidates.default === "object" || typeof candidates.default === "function")
      ? candidates.default
      : null;
    const sources = [defaultExport, candidates].filter((source) => source !== null && source !== undefined);
    const pick = (name) => {
      for (const source of sources) {
        if (typeof source[name] === "function") return source[name].bind(source);
      }
      return null;
    };
    const contract = {
      initialize: pick("initialize"),
      createInstance: pick("createInstance"),
      dispose: pick("dispose"),
    };
    const missing = Object.entries(contract).filter(([, fn]) => typeof fn !== "function").map(([name]) => name);
    if (missing.length > 0) {
      throw new BridgeModuleError("MODULE_CONTRACT_INVALID", `模块缺少必要导出: ${missing.join(", ")}`, {
        status: 409,
        details: { missing },
      });
    }
    runtime.module = contract;
    runtime.host = this._createHost(runtime);
    this.#runtime.set(runtime.moduleId, runtime);
    try {
      await contract.initialize(runtime.host);
    } catch (error) {
      this.#runtime.delete(runtime.moduleId);
      const info = errorInfo(error, "MODULE_INIT_FAILED");
      this.#loadErrors.set(runtime.moduleId, info);
      throw new BridgeModuleError("MODULE_INIT_FAILED", `模块初始化失败: ${info.message}`, {
        status: 500,
        details: { error: info },
      });
    }
    runtime.loaded = true;
    runtime.state = "enabled";
    this.#loadErrors.delete(runtime.moduleId);
    runtime.descriptor = descriptor;
    return runtime;
  }

  async _startRuntimeInstance(runtime, rt) {
    if (rt.starting) return rt.starting;
    if (runtime.state !== "enabled" && runtime.state !== "starting") {
      return { ok: false, state: rt.state, error: { code: "MODULE_NOT_ENABLED", message: "模块未启用" } };
    }
    if (rt.instance && rt.activeEpoch !== null && !["error", "stopped", "stopping"].includes(rt.state)) {
      return { ok: true, unchanged: true, state: rt.state, error: null };
    }
    rt.starting = (async () => {
      this._cancelRetry(rt);
      let descriptor;
      let record;
      try {
        const snapshot = await this.store.snapshot();
        record = snapshot.instances[rt.instanceId];
        if (!record || record.moduleId !== runtime.moduleId) {
          throw new BridgeModuleError("INSTANCE_NOT_FOUND", "实例配置不存在", { status: 404 });
        }
        descriptor = runtime.descriptor ?? (await this._descriptorFor(runtime.moduleId));
        if (!descriptor) throw new BridgeModuleError("MODULE_NOT_FOUND", "模块未找到", { status: 404 });
      } catch (error) {
        rt.error = errorInfo(error, "INSTANCE_START_FAILED");
        rt.state = "error";
        return { ok: false, state: rt.state, error: rt.error };
      }
      if (rt.instance) {
        // A previous instance may still exist after an error state (for
        // example a status report error). Stop it before starting a new epoch
        // so the old transport is never leaked or double-reporting.
        const stopOld = await this._stopRuntimeInstance(runtime, rt);
        if (!stopOld.ok) {
          rt.error = stopOld.error;
          rt.state = "error";
          return { ok: false, state: rt.state, error: rt.error };
        }
      }
      let previousObserved = rt.observedAccounts;
      let oldActiveEpoch = rt.activeEpoch;
      if (oldActiveEpoch !== null) {
        this._releaseInstanceClaims(rt.instanceId, oldActiveEpoch, previousObserved);
        rt.observedAccounts = new Set();
      }
      rt.epoch += 1;
      const epoch = rt.epoch;
      rt.state = "connecting";
      rt.error = null;
      rt.capabilities = [];
      rt.activeEpoch = epoch;
      let instance = null;
      try {
        const config = await this._resolvedInstanceConfig(descriptor, record);
        const boundHost = runtime.host.forInstance(rt.instanceId, epoch);
        instance = await runtime.module.createInstance({
          instanceId: rt.instanceId,
          config,
          epoch,
          host: boundHost,
        });
        if (!instance || typeof instance.start !== "function" || typeof instance.stop !== "function") {
          throw new BridgeModuleError("MODULE_CONTRACT_INVALID", "createInstance 必须返回含 start/stop 的实例对象", {
            status: 409,
          });
        }
        rt.instance = instance;
        await instance.start();
        if (rt.state === "connecting") rt.state = "online";
        await this._refreshRuntimeInstance(runtime, rt);
        rt.retry.attempt = 0;
        return { ok: true, state: rt.state, error: null };
      } catch (error) {
        const info = errorInfo(error, "INSTANCE_START_FAILED");
        rt.error = info;
        rt.state = "error";
        if (instance && typeof instance.stop === "function") {
          try {
            await instance.stop();
          } catch {
            // best effort cleanup after a failed start
          }
        }
        rt.instance = null;
        rt.activeEpoch = null;
        this._releaseInstanceClaims(rt.instanceId, epoch, rt.observedAccounts);
        rt.observedAccounts = new Set();
        this._scheduleRetry(runtime, rt, info);
        return { ok: false, state: rt.state, error: info };
      }
    })();
    try {
      return await rt.starting;
    } finally {
      rt.starting = null;
    }
  }

  async _stopRuntimeInstance(runtime, rt) {
    if (rt.stopping) return rt.stopping;
    this._cancelRetry(rt);
    if (!rt.instance && rt.activeEpoch === null) {
      rt.state = "stopped";
      rt.error = null;
      return { ok: true, state: "stopped" };
    }
    rt.stopping = (async () => {
      const epoch = rt.activeEpoch;
      const previousState = rt.state;
      rt.state = "stopping";
      try {
        if (rt.instance && typeof rt.instance.stop === "function") await rt.instance.stop();
      } catch (error) {
        const info = errorInfo(error, "INSTANCE_STOP_FAILED");
        rt.error = info;
        rt.state = "error";
        return { ok: false, state: rt.state, error: info };
      }
      rt.instance = null;
      rt.activeEpoch = null;
      rt.state = "stopped";
      rt.error = null;
      rt.capabilities = [];
      rt.reportedStatus = null;
      if (epoch !== null) {
        this._releaseInstanceClaims(rt.instanceId, epoch, rt.observedAccounts);
        rt.observedAccounts = new Set();
      }
      if (previousState === "stopped") rt.state = "stopped";
      return { ok: true, state: "stopped" };
    })();
    try {
      return await rt.stopping;
    } finally {
      rt.stopping = null;
    }
  }

  async _teardownRuntime(runtime) {
    const instanceResults = [];
    let failed = false;
    for (const rt of runtime.instances.values()) {
      if (rt.instance || rt.activeEpoch !== null || rt.retry.timer !== null || rt.state !== "stopped") {
        const result = await this._stopRuntimeInstance(runtime, rt);
        instanceResults.push({ instanceId: rt.instanceId, ...result });
        if (!result.ok) failed = true;
      }
    }
    if (failed) {
      runtime.state = "error";
      runtime.error = { code: "MODULE_STOP_FAILED", message: "部分实例停止失败，未释放模块" };
      return { ok: false, instanceResults, error: runtime.error };
    }
    try {
      await runtime.module.dispose();
    } catch (error) {
      const info = errorInfo(error, "MODULE_DISPOSE_FAILED");
      runtime.state = "error";
      runtime.error = info;
      return { ok: false, instanceResults, error: info };
    }
    runtime.loaded = false;
    runtime.state = "disabled";
    runtime.error = null;
    this.#runtime.delete(runtime.moduleId);
    return { ok: true, instanceResults };
  }

  // ---------------------------------------------------------------------------
  // Module mutations

  _ensureModuleRecord(draft, moduleId, descriptor, now) {
    let record = draft.modules[moduleId];
    if (!record) {
      record = {
        moduleId,
        installedVersion: descriptor?.version ?? null,
        enabled: false,
        configRev: 0,
        settings: {},
        secretRefs: {},
        pendingRestart: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      };
      draft.modules[moduleId] = record;
    }
    if (descriptor?.version && record.installedVersion !== descriptor.version) record.installedVersion = descriptor.version;
    if (!isPlainObject(record.settings)) record.settings = {};
    if (!isPlainObject(record.secretRefs)) record.secretRefs = {};
    return record;
  }

  _moduleDefaults(schema) {
    const defaults = {};
    for (const [field, descriptor] of Object.entries(schema)) {
      if (descriptor.type !== "secret" && descriptor.default !== undefined) defaults[field] = cloneJson(descriptor.default);
    }
    return defaults;
  }

  async enableModule(moduleId, { expectedRev } = {}) {
    return this._serialize(async () => {
      const descriptor = await this._requireDescriptor(moduleId, { requireCompatible: true });
      const snapshot = await this.store.snapshot();
      const existing = snapshot.modules[moduleId];
      const currentRev = existing?.configRev ?? 0;
      requireRev(expectedRev, currentRev, "模块");
      const runtimeRegistered = this.#runtime.get(moduleId);
      if (existing?.enabled === true && runtimeRegistered?.state === "enabled" && runtimeRegistered.loaded) {
        const schema = descriptor.configSchema;
        const instanceRecords = Object.values(snapshot.instances).filter((item) => item.moduleId === moduleId);
        const instanceResults = instanceRecords.map((record) => {
          const rt = runtimeRegistered.instances.get(record.instanceId);
          return { instanceId: record.instanceId, ok: !rt?.error, state: rt?.state ?? "stopped", error: rt?.error ?? null };
        });
        return {
          ok: true,
          unchanged: true,
          module: this._moduleSnapshot(descriptor, snapshot, snapshot.uninstalled[moduleId]),
          instanceResults,
          schema: undefined,
        };
      }
      const schema = descriptor.configSchema;
      const baseSettings = { ...this._moduleDefaults(schema.module), ...(existing?.settings ?? {}) };
      const settingsResult = normalizeSettings(schema.module, baseSettings, { partial: false });
      if (!settingsResult.ok) throw validationError("模块设置无效", settingsResult.errors);
      const secretErrors = validateRequiredSecrets(schema.module, existing?.secretRefs ?? {});
      if (secretErrors.length > 0) throw validationError("模块缺少必填密钥", secretErrors);

      if (runtimeRegistered) {
        const teardown = await this._teardownRuntime(runtimeRegistered);
        if (!teardown.ok) {
          throw new BridgeModuleError("MODULE_STOP_FAILED", "重新启用前停止旧模块运行时失败", {
            status: 409,
            details: { instanceResults: teardown.instanceResults, error: teardown.error },
          });
        }
      }
      let runtime;
      try {
        runtime = await this._loadModuleRuntime(descriptor, settingsResult.value);
      } catch (error) {
        throw normalizeModuleError(error, "MODULE_ENABLE_FAILED");
      }
      const now = this._now();
      try {
        await this.store.mutate((draft) => {
          const current = draft.modules[moduleId]?.configRev ?? 0;
          if (current !== currentRev) {
            throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
          }
          const record = this._ensureModuleRecord(draft, moduleId, descriptor, now);
          record.settings = settingsResult.value;
          record.enabled = true;
          record.installedVersion = descriptor.version;
          record.lastError = null;
          record.updatedAt = now;
          record.configRev = currentRev + 1;
          if (draft.uninstalled[moduleId]) delete draft.uninstalled[moduleId];
        });
      } catch (error) {
        try {
          await runtime.module.dispose();
        } catch {
          // ignore rollback dispose failure; runtime never persisted as enabled
        }
        this.#runtime.delete(moduleId);
        throw error;
      }
      const after = await this.store.snapshot();
      const instanceRecords = Object.values(after.instances)
        .filter((item) => item.moduleId === moduleId && item.desiredEnabled === true)
        .sort((a, b) => a.instanceId.localeCompare(b.instanceId));
      const instanceResults = [];
      for (const record of instanceRecords) {
        const rt = this._ensureRuntimeInstance(runtime, record.instanceId);
        rt.desiredEnabled = true;
        const result = await this._startRuntimeInstance(runtime, rt);
        instanceResults.push({ instanceId: record.instanceId, ...result });
      }
      return {
        ok: true,
        module: this._moduleSnapshot(descriptor, after, after.uninstalled[moduleId]),
        instanceResults,
      };
    });
  }

  async disableModule(moduleId, { expectedRev } = {}) {
    return this._serialize(async () => {
      this._assertModuleId(moduleId);
      const snapshot = await this.store.snapshot();
      const record = snapshot.modules[moduleId];
      const currentRev = record?.configRev ?? 0;
      requireRev(expectedRev, currentRev, "模块");
      if (!record?.enabled) {
        const runtime = this.#runtime.get(moduleId);
        if (!runtime) {
          const descriptor = await this._descriptorFor(moduleId).catch(() => null);
          return {
            ok: true,
            unchanged: true,
            module: descriptor
              ? this._moduleSnapshot(descriptor, snapshot, snapshot.uninstalled[moduleId])
              : this._moduleSnapshot(this._syntheticDescriptor(moduleId, snapshot, snapshot.uninstalled[moduleId]), snapshot, snapshot.uninstalled[moduleId]),
            instanceResults: [],
          };
        }
        // A prior disable may have persisted enabled=false but failed while
        // stopping/disposing. Retry the teardown without bumping the config
        // revision again; idempotent disable must be able to finish cleanup.
        const teardown = await this._teardownRuntime(runtime);
        const afterRetry = await this.store.snapshot();
        const retryDescriptor = await this._descriptorFor(moduleId).catch(() => null);
        return {
          ok: teardown.ok,
          unchanged: teardown.ok,
          reconciled: true,
          module: retryDescriptor
            ? this._moduleSnapshot(retryDescriptor, afterRetry, afterRetry.uninstalled[moduleId])
            : this._moduleSnapshot(this._syntheticDescriptor(moduleId, afterRetry, afterRetry.uninstalled[moduleId]), afterRetry, afterRetry.uninstalled[moduleId]),
          instanceResults: teardown.instanceResults,
          ...(teardown.error ? { error: teardown.error } : {}),
        };
      }
      const now = this._now();
      await this.store.mutate((draft) => {
        const current = draft.modules[moduleId]?.configRev ?? 0;
        if (current !== currentRev) throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
        const rec = this._ensureModuleRecord(draft, moduleId, null, now);
        rec.enabled = false;
        rec.updatedAt = now;
        rec.configRev = currentRev + 1;
      });
      const runtime = this.#runtime.get(moduleId);
      let instanceResults = [];
      let ok = true;
      let error = null;
      if (runtime) {
        const teardown = await this._teardownRuntime(runtime);
        instanceResults = teardown.instanceResults;
        ok = teardown.ok;
        error = teardown.error ?? null;
      }
      const after = await this.store.snapshot();
      const descriptor = await this._descriptorFor(moduleId).catch(() => null);
      const moduleSnapshot = descriptor
        ? this._moduleSnapshot(descriptor, after, after.uninstalled[moduleId])
        : this._moduleSnapshot(this._syntheticDescriptor(moduleId, after, after.uninstalled[moduleId]), after, after.uninstalled[moduleId]);
      return { ok, module: moduleSnapshot, instanceResults, ...(error ? { error } : {}) };
    });
  }

  async updateModule(moduleId, patch = {}) {
    return this._serialize(async () => {
      this._assertModuleId(moduleId);
      if (!isPlainObject(patch)) throw validationError("请求体必须是对象");
      if (patch.personaId !== undefined) {
        throw validationError("不接受 personaId；账号人格绑定由身份模块管理", [
          { code: "persona_field_not_accepted", path: "personaId" },
        ]);
      }
      const descriptor = await this._requireDescriptor(moduleId, { requireCompatible: false });
      const snapshot = await this.store.snapshot();
      const existing = snapshot.modules[moduleId];
      const currentRev = existing?.configRev ?? 0;
      const expectedRev = patch.expectedRev;
      requireRev(expectedRev, currentRev, "模块");
      const schema = descriptor.configSchema.module;
      const baseSettings = { ...this._moduleDefaults(schema), ...(existing?.settings ?? {}) };
      const settingsResult = normalizeSettings(schema, patch.settings ?? {}, { partial: true, current: baseSettings });
      if (!settingsResult.ok) throw validationError("模块设置无效", settingsResult.errors);
      const oldRefs = existing?.secretRefs ?? {};
      const opsResult = normalizeSecretOps(schema, patch.secrets ?? {}, { configured: configuredSecrets(schema, oldRefs) });
      if (!opsResult.ok) throw validationError("模块密钥操作无效", opsResult.errors);
      const simulatedRefs = { ...oldRefs };
      for (const op of opsResult.ops) {
        if (op.op === "clear") delete simulatedRefs[op.field];
        else simulatedRefs[op.field] = "pending";
      }
      if (opsResult.ops.length > 0) {
        const secretErrors = validateRequiredSecrets(schema, simulatedRefs);
        if (secretErrors.length > 0) throw validationError("模块缺少必填密钥", secretErrors);
      }
      const ho = await this._applySecretOps({ kind: "module", moduleId }, opsResult.ops, oldRefs);
      const simulation = restartAnalysis(schema, existing?.settings ?? {}, settingsResult.value, oldRefs, simulatedRefs);
      const now = this._now();
      try {
        await this.store.mutate((draft) => {
          const current = draft.modules[moduleId]?.configRev ?? 0;
          if (current !== currentRev) throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
          const rec = this._ensureModuleRecord(draft, moduleId, descriptor, now);
          rec.settings = settingsResult.value;
          rec.secretRefs = ho.newRefs;
          rec.configRev = currentRev + 1;
          rec.updatedAt = now;
          const runtime = this.#runtime.get(moduleId);
          if (runtime) {
            runtime.settings = cloneJson(settingsResult.value);
            runtime.host = this._createHost(runtime);
          }
          if (rec.enabled && simulation.requiresRestart) {
            rec.pendingRestart = {
              required: true,
              fields: simulation.restartFields,
              since: now,
            };
          }
        });
      } catch (error) {
        await this._discardCreated(ho);
        throw error;
      }
      const cleanupErrors = await this._discardObsolete(ho);
      const after = await this.store.snapshot();
      return {
        ok: true,
        applied: simulation.requiresRestart ? "restart_required" : "saved",
        requiresRestart: simulation.requiresRestart,
        restartFields: simulation.restartFields,
        changedFields: simulation.settingKeys,
        changedCredentialFields: simulation.secretKeys,
        ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
        module: this._moduleSnapshot(descriptor, after, after.uninstalled[moduleId]),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Instance mutations

  async createInstance(moduleId, input = {}, options = {}) {
    return this._serialize(async () => {
      this._assertModuleId(moduleId);
      if (!isPlainObject(input)) throw validationError("请求体必须是对象");
      if (input.personaId !== undefined) {
        throw validationError("不接受 personaId；账号人格绑定由身份模块管理", [
          { code: "persona_field_not_accepted", path: "personaId" },
        ]);
      }
      const descriptor = await this._requireDescriptor(moduleId, { requireCompatible: false });
      const snapshot = await this.store.snapshot();
      const existing = snapshot.modules[moduleId];
      const currentRev = existing?.configRev ?? 0;
      const expectedRev = options.expectedRev ?? input.expectedRev;
      requireRev(expectedRev, currentRev, "模块");
      const instanceId = normalizeInstanceId(input.instanceId, `inst-${randomUUID().slice(0, 8)}`);
      if (snapshot.instances[instanceId]) {
        throw new BridgeModuleError("INSTANCE_EXISTS", `实例 ${instanceId} 已存在`, { status: 409 });
      }
      if (input.desiredEnabled !== undefined && typeof input.desiredEnabled !== "boolean") {
        throw validationError("desiredEnabled 必须是布尔值", [{ code: "invalid_type", path: "desiredEnabled" }]);
      }
      const desiredEnabled = input.desiredEnabled === true;
      const label = normalizeLabel(input.label, instanceId);
      const schema = descriptor.configSchema.instance;
      const settingsResult = normalizeSettings(schema, input.settings ?? {}, { partial: false });
      if (!settingsResult.ok) throw validationError("实例设置无效", settingsResult.errors);
      const opsResult = normalizeSecretOps(schema, input.secrets ?? {}, { configured: {} });
      if (!opsResult.ok) throw validationError("实例密钥操作无效", opsResult.errors);
      const simulatedRefs = {};
      for (const op of opsResult.ops) {
        if (op.op !== "clear") simulatedRefs[op.field] = "pending";
      }
      const secretErrors = validateRequiredSecrets(schema, simulatedRefs);
      if (secretErrors.length > 0) throw validationError("实例缺少必填密钥", secretErrors);
      const ho = await this._applySecretOps({ kind: "instance", moduleId, instanceId }, opsResult.ops, {});
      const now = this._now();
      const record = {
        instanceId,
        moduleId,
        label,
        desiredEnabled,
        configRev: 1,
        settings: settingsResult.value,
        secretRefs: ho.newRefs,
        legacySourceKey: null,
        confirmedAccounts: [],
        createdAt: now,
        updatedAt: now,
      };
      try {
        await this.store.mutate((draft) => {
          const current = draft.modules[moduleId]?.configRev ?? 0;
          if (current !== currentRev) throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
          if (draft.instances[instanceId]) throw new BridgeModuleError("INSTANCE_EXISTS", `实例 ${instanceId} 已存在`, { status: 409 });
          const rec = this._ensureModuleRecord(draft, moduleId, descriptor, now);
          rec.configRev = currentRev + 1;
          rec.updatedAt = now;
          draft.instances[instanceId] = record;
        });
      } catch (error) {
        await this._discardCreated(ho);
        throw error;
      }
      const runtime = this.#runtime.get(moduleId);
      let startResult = null;
      if (runtime?.state === "enabled" && desiredEnabled) {
        const rt = this._ensureRuntimeInstance(runtime, instanceId);
        rt.desiredEnabled = true;
        startResult = await this._startRuntimeInstance(runtime, rt);
      }
      return {
        ok: true,
        instance: await this.getInstance(moduleId, instanceId),
        ...(startResult ? { startResult } : {}),
      };
    });
  }

  async _persistInstanceUpdate(moduleId, instanceId, oldRecord, newRecord, oldModuleRev, newModuleRev, descriptor) {
    const now = this._now();
    await this.store.mutate((draft) => {
      const current = draft.instances[instanceId];
      if (!current || current.configRev !== oldRecord.configRev) {
        throw new BridgeModuleError("VERSION_CONFLICT", "实例配置版本已变化，请刷新后重试", { status: 409 });
      }
      const moduleRev = draft.modules[moduleId]?.configRev ?? 0;
      if (moduleRev !== oldModuleRev) {
        throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
      }
      const moduleRecord = this._ensureModuleRecord(draft, moduleId, descriptor, now);
      moduleRecord.configRev = newModuleRev;
      moduleRecord.updatedAt = now;
      draft.instances[instanceId] = newRecord;
    });
  }

  async updateInstance(moduleId, instanceId, patch = {}, options = {}) {
    return this._serialize(async () => {
      this._assertModuleId(moduleId);
      if (!isPlainObject(patch)) throw validationError("请求体必须是对象");
      if (patch.personaId !== undefined) {
        throw validationError("不接受 personaId；账号人格绑定由身份模块管理", [
          { code: "persona_field_not_accepted", path: "personaId" },
        ]);
      }
      const descriptor = await this._requireDescriptor(moduleId, { requireCompatible: false });
      const snapshot = await this.store.snapshot();
      const record = snapshot.instances[instanceId];
      if (!record || record.moduleId !== moduleId) {
        throw new BridgeModuleError("INSTANCE_NOT_FOUND", `未找到实例 ${instanceId}`, { status: 404 });
      }
      const expectedRev = options.expectedRev ?? patch.expectedRev;
      requireRev(expectedRev, record.configRev, "实例");
      const moduleOldRev = snapshot.modules[moduleId]?.configRev ?? 0;
      const schema = descriptor.configSchema.instance;
      const label = patch.label !== undefined ? normalizeLabel(patch.label, record.label ?? instanceId) : record.label ?? instanceId;
      let desiredEnabled = record.desiredEnabled === true;
      if (patch.desiredEnabled !== undefined) {
        if (typeof patch.desiredEnabled !== "boolean") {
          throw validationError("desiredEnabled 必须是布尔值", [{ code: "invalid_type", path: "desiredEnabled" }]);
        }
        desiredEnabled = patch.desiredEnabled;
      }
      const settingsResult = normalizeSettings(schema, patch.settings ?? {}, { partial: true, current: record.settings ?? {} });
      if (!settingsResult.ok) throw validationError("实例设置无效", settingsResult.errors);
      const oldRefs = record.secretRefs ?? {};
      const opsResult = normalizeSecretOps(schema, patch.secrets ?? {}, { configured: configuredSecrets(schema, oldRefs) });
      if (!opsResult.ok) throw validationError("实例密钥操作无效", opsResult.errors);
      const simulatedRefs = { ...oldRefs };
      for (const op of opsResult.ops) {
        if (op.op === "clear") delete simulatedRefs[op.field];
        else simulatedRefs[op.field] = "pending";
      }
      const secretErrors = validateRequiredSecrets(schema, simulatedRefs);
      if (secretErrors.length > 0) throw validationError("实例缺少必填密钥", secretErrors);
      const analysis = restartAnalysis(schema, record.settings ?? {}, settingsResult.value, oldRefs, simulatedRefs);
      const configChanged = analysis.settingKeys.length > 0 || opsResult.ops.length > 0;
      const ho = await this._applySecretOps({ kind: "instance", moduleId, instanceId }, opsResult.ops, oldRefs);
      const now = this._now();
      const newRecord = {
        ...record,
        label,
        desiredEnabled,
        configRev: record.configRev + 1,
        settings: settingsResult.value,
        secretRefs: ho.newRefs,
        updatedAt: now,
      };
      const runtime = this.#runtime.get(moduleId);
      const moduleRunning = runtime?.state === "enabled";
      const rt = runtime?.instances.get(instanceId);
      const wasRunning = Boolean(rt && (rt.instance || rt.activeEpoch !== null));
      let applied = "saved";
      let startResult = null;
      let committed = false;
      try {
        if (moduleRunning && configChanged && wasRunning) {
          let restartNeeded = analysis.requiresRestart || !desiredEnabled;
          if (!restartNeeded && typeof rt.instance?.updateConfig === "function") {
            const resolved = await this._resolvedInstanceConfig(descriptor, newRecord);
            let hotResult;
            try {
              hotResult = await rt.instance.updateConfig(resolved);
            } catch (error) {
              throw new BridgeModuleError("INSTANCE_UPDATE_FAILED", `热更新实例配置失败: ${redactSecrets(String(error?.message ?? error))}`, {
                status: 409,
                details: { error: errorInfo(error, "INSTANCE_UPDATE_FAILED") },
              });
            }
            if (hotResult === "restart_required") restartNeeded = true;
            else applied = "hot";
          } else if (!restartNeeded) {
            restartNeeded = true;
          }
          if (restartNeeded) {
            const stopRes = await this._stopRuntimeInstance(runtime, rt);
            if (!stopRes.ok) {
              throw new BridgeModuleError("INSTANCE_STOP_FAILED", "更新配置前停止旧实例失败", {
                status: 409,
                details: { error: stopRes.error },
              });
            }
            const newModuleRev = moduleOldRev + 1;
            await this._persistInstanceUpdate(moduleId, instanceId, record, newRecord, moduleOldRev, newModuleRev, descriptor);
            committed = true;
            rt.desiredEnabled = desiredEnabled;
            if (desiredEnabled) {
              startResult = await this._startRuntimeInstance(runtime, rt);
              if (!startResult.ok) {
                // Restore previous config so the failed switch leaves a recoverable state.
                await this.store.mutate((draft) => {
                  const current = draft.instances[instanceId];
                  if (!current || current.configRev !== newRecord.configRev) return;
                  draft.instances[instanceId] = record;
                  const moduleRecord = draft.modules[moduleId];
                  if (moduleRecord) moduleRecord.configRev = moduleOldRev;
                });
                committed = false;
                await this._discardCreated(ho);
                rt.desiredEnabled = record.desiredEnabled === true;
                if (record.desiredEnabled === true) await this._startRuntimeInstance(runtime, rt).catch(() => {});
                throw new BridgeModuleError("INSTANCE_RECONFIGURE_FAILED", "新配置启动失败，已保留上一份配置", {
                  status: 409,
                  details: { error: startResult.error },
                });
              }
            }
            applied = "restarted";
          } else {
            await this._persistInstanceUpdate(moduleId, instanceId, record, newRecord, moduleOldRev, moduleOldRev + 1, descriptor);
            committed = true;
            applied = "hot";
          }
        } else {
          await this._persistInstanceUpdate(moduleId, instanceId, record, newRecord, moduleOldRev, moduleOldRev + 1, descriptor);
          committed = true;
          if (moduleRunning) {
            if (desiredEnabled) {
              const targetRt = rt ?? this._ensureRuntimeInstance(runtime, instanceId);
              if (!targetRt.instance && targetRt.activeEpoch === null) {
                targetRt.desiredEnabled = true;
                startResult = await this._startRuntimeInstance(runtime, targetRt);
              }
            } else if (rt && (rt.instance || rt.activeEpoch !== null)) {
              const stopRes = await this._stopRuntimeInstance(runtime, rt);
              if (!stopRes.ok) {
                throw new BridgeModuleError("INSTANCE_STOP_FAILED", "停止实例失败", {
                  status: 409,
                  details: { error: stopRes.error },
                });
              }
            }
            if (rt) rt.desiredEnabled = desiredEnabled;
          }
        }
      } catch (error) {
        if (!committed) await this._discardCreated(ho);
        throw error;
      }
      const cleanupErrors = await this._discardObsolete(ho);
      return {
        ok: true,
        applied,
        requiresRestart: analysis.requiresRestart || applied === "restarted",
        restartFields: analysis.restartFields,
        changedFields: analysis.settingKeys,
        changedCredentialFields: analysis.secretKeys,
        ...(startResult ? { startResult } : {}),
        ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
        instance: await this.getInstance(moduleId, instanceId),
      };
    });
  }

  async deleteInstance(moduleId, instanceId, { expectedRev } = {}) {
    return this._serialize(async () => {
      this._assertModuleId(moduleId);
      const snapshot = await this.store.snapshot();
      const record = snapshot.instances[instanceId];
      if (!record || record.moduleId !== moduleId) {
        throw new BridgeModuleError("INSTANCE_NOT_FOUND", `未找到实例 ${instanceId}`, { status: 404 });
      }
      requireRev(expectedRev, record.configRev, "实例");
      const moduleOldRev = snapshot.modules[moduleId]?.configRev ?? 0;
      const runtime = this.#runtime.get(moduleId);
      const rt = runtime?.instances.get(instanceId);
      if (rt && (rt.instance || rt.activeEpoch !== null || rt.state !== "stopped")) {
        const stopRes = await this._stopRuntimeInstance(runtime, rt);
        if (!stopRes.ok) {
          throw new BridgeModuleError("INSTANCE_STOP_FAILED", "删除前停止实例失败，未删除配置", {
            status: 409,
            details: { error: stopRes.error },
          });
        }
      }
      if (runtime) {
        runtime.instances.delete(instanceId);
      }
      const now = this._now();
      await this.store.mutate((draft) => {
        const current = draft.instances[instanceId];
        if (!current || current.configRev !== record.configRev) {
          throw new BridgeModuleError("VERSION_CONFLICT", "实例配置版本已变化，请刷新后重试", { status: 409 });
        }
        delete draft.instances[instanceId];
        const moduleRecord = draft.modules[moduleId];
        if (moduleRecord) {
          moduleRecord.configRev = moduleOldRev + 1;
          moduleRecord.updatedAt = now;
        }
      });
      this._releaseAllInstanceClaims(instanceId);
      const cleanupErrors = [];
      for (const ref of Object.values(record.secretRefs ?? {})) {
        try {
          await this._vaultRemove(ref);
        } catch (error) {
          cleanupErrors.push(errorInfo(error, "SECRET_CLEANUP_FAILED"));
        }
      }
      return {
        ok: true,
        removed: true,
        instanceId,
        configRemoved: true,
        ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Uninstall

  async previewUninstall(moduleId) {
    this._assertModuleId(moduleId);
    const descriptor = await this._descriptorFor(moduleId);
    if (!descriptor) throw new BridgeModuleError("MODULE_NOT_FOUND", `未找到模块 ${moduleId}`, { status: 404 });
    const snapshot = await this.store.snapshot();
    const record = snapshot.modules[moduleId];
    const instances = Object.values(snapshot.instances).filter((item) => item.moduleId === moduleId);
    const instanceIds = new Set(instances.map((item) => item.instanceId));
    const accounts = [...this.#accounts.values()]
      .filter((account) =>
        account.owner ? instanceIds.has(account.owner.instanceId) : [...account.claimants.values()].some((claim) => instanceIds.has(claim.instanceId)),
      )
      .map((account) => this._accountSummary(account));
    const runtime = this.#runtime.get(moduleId);
    const schema = descriptor.configSchema;
    return {
      moduleId,
      preview: true,
      confirmRequired: true,
      configRev: record?.configRev ?? 0,
      installed: Boolean(descriptor.sourcePath && descriptor.valid),
      enabled: record?.enabled === true,
      running: runtime?.state === "enabled",
      instances: instances.map((item) => ({
        instanceId: item.instanceId,
        label: item.label ?? item.instanceId,
        desiredEnabled: item.desiredEnabled === true,
        running: Boolean(runtime?.instances.get(item.instanceId)?.instance),
      })),
      accounts,
      config: {
        settings: cloneJson(record?.settings ?? {}),
        credentials: configuredSecrets(schema.module, record?.secretRefs ?? {}),
        instances: instances.map((item) => ({
          instanceId: item.instanceId,
          settings: cloneJson(item.settings ?? {}),
          credentials: configuredSecrets(schema.instance, item.secretRefs ?? {}),
        })),
      },
      keepConfigDefault: true,
      clearConfigRequiresExplicitChoice: true,
    };
  }

  async _removeModuleFiles(descriptor) {
    const sourcePath = descriptor.sourcePath;
    if (!sourcePath) throw new BridgeModuleError("MODULE_NOT_FOUND", "模块程序不存在", { status: 404 });
    const rootRelative = path.relative(this.modulesDir, sourcePath);
    if (!rootRelative || rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
      throw new BridgeModuleError("MODULE_INVALID", "拒绝移除受管 bridges 根之外的路径", { status: 409 });
    }
    const info = await lstat(sourcePath);
    if (info.isSymbolicLink()) {
      throw new BridgeModuleError("MODULE_INVALID", "拒绝移除符号链接模块", { status: 409 });
    }
    if (descriptor.sourceKind === "single-file") {
      if (!info.isFile()) throw new BridgeModuleError("MODULE_INVALID", "单文件模块不是常规文件", { status: 409 });
      await unlink(sourcePath);
      return;
    }
    if (!info.isDirectory()) throw new BridgeModuleError("MODULE_INVALID", "目录模块不是目录", { status: 409 });
    const manifestInfo = await lstat(path.join(sourcePath, "manifest.json")).catch(() => null);
    if (manifestInfo?.isSymbolicLink()) {
      throw new BridgeModuleError("MODULE_INVALID", "拒绝移除含符号链接清单的模块", { status: 409 });
    }
    await rm(sourcePath, { recursive: true, force: false });
  }

  async uninstallModule(moduleId, { expectedRev, confirm = false, keepConfig = true, purgeConfig = false } = {}) {
    return this._serialize(async () => {
      this._assertModuleId(moduleId);
      if (purgeConfig === true && keepConfig !== false) {
        throw new BridgeModuleError("VALIDATION_ERROR", "清除配置必须显式同时传 keepConfig=false 与 purgeConfig=true", {
          status: 400,
        });
      }
      if (keepConfig === false && purgeConfig !== true) {
        throw new BridgeModuleError("VALIDATION_ERROR", "清除配置需要再次明确确认 purgeConfig=true", { status: 400 });
      }
      const descriptor = await this._descriptorFor(moduleId);
      if (!descriptor) throw new BridgeModuleError("MODULE_NOT_FOUND", `未找到模块 ${moduleId}`, { status: 404 });
      if (!confirm) {
        return this.previewUninstall(moduleId);
      }
      const snapshot = await this.store.snapshot();
      const currentRev = snapshot.modules[moduleId]?.configRev ?? 0;
      requireRev(expectedRev, currentRev, "模块");
      const runtime = this.#runtime.get(moduleId);
      if (runtime) {
        const teardown = await this._teardownRuntime(runtime);
        if (!teardown.ok) {
          throw new BridgeModuleError("MODULE_STOP_FAILED", "停止或释放模块失败，未卸载", {
            status: 409,
            details: { instanceResults: teardown.instanceResults, error: teardown.error },
          });
        }
      }
      const now = this._now();
      const instances = Object.values(snapshot.instances).filter((item) => item.moduleId === moduleId);
      const secretRefsToRemove = [];
      if (purgeConfig) {
        for (const ref of Object.values(snapshot.modules[moduleId]?.secretRefs ?? {})) secretRefsToRemove.push(ref);
        for (const record of instances) {
          for (const ref of Object.values(record.secretRefs ?? {})) secretRefsToRemove.push(ref);
        }
      }
      let removedFiles = false;
      try {
        // Persist intent only after runtime is stopped and disposed; files removed before state records it.
        await this._removeModuleFiles(descriptor);
        removedFiles = true;
        await this.store.mutate((draft) => {
          const current = draft.modules[moduleId]?.configRev ?? 0;
          if (current !== currentRev) throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
          if (purgeConfig) {
            delete draft.modules[moduleId];
            for (const record of instances) delete draft.instances[record.instanceId];
          } else {
            const rec = this._ensureModuleRecord(draft, moduleId, null, now);
            rec.enabled = false;
            rec.configRev = currentRev + 1;
            rec.updatedAt = now;
            rec.installedVersion = null;
          }
          draft.uninstalled[moduleId] = {
            moduleId,
            version: descriptor.version,
            uninstalledAt: now,
            keepConfig: !purgeConfig,
            configRev: purgeConfig ? 0 : currentRev + 1,
          };
        });
      } catch (error) {
        if (!removedFiles) {
          // Files still present; surface the failure without claiming uninstalled.
        }
        throw error;
      }
      if (purgeConfig) {
        for (const record of instances) this._releaseAllInstanceClaims(record.instanceId);
      }
      const cleanupErrors = [];
      for (const ref of secretRefsToRemove) {
        try {
          await this._vaultRemove(ref);
        } catch (error) {
          cleanupErrors.push(errorInfo(error, "SECRET_CLEANUP_FAILED"));
        }
      }
      return {
        ok: true,
        moduleId,
        uninstalled: true,
        keepConfig: !purgeConfig,
        configRemoved: purgeConfig === true,
        removedInstances: purgeConfig ? instances.map((item) => item.instanceId) : [],
        removedFiles,
        ...(cleanupErrors.length > 0 ? { cleanupErrors } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Legacy import previews and execution

  _legacyDefinitions() {
    return [
      {
        sourceKey: "onebot",
        moduleId: DEFAULT_MODULE_ID,
        suggestedInstanceId: "legacy-onebot",
        label: "旧 OneBot 设置",
        source: "config.onebot",
        configKey: "onebot",
        settingAliases: {
          endpoint: ["endpoint", "url", "wsUrl"],
          url: ["url", "endpoint", "wsUrl"],
          wsUrl: ["wsUrl", "url", "endpoint"],
        },
        secretFieldAliases: ["token", "accessToken"],
        legacySecretField: "token",
      },
      {
        sourceKey: "qq",
        moduleId: "qq-official",
        suggestedInstanceId: "legacy-qq",
        label: "旧官方 QQ 设置",
        source: "config.qq",
        configKey: "qq",
        settingAliases: {
          appId: ["appId", "appid", "botId"],
          sandbox: ["sandbox"],
        },
        secretFieldAliases: ["secret", "clientSecret", "token"],
        legacySecretField: "secret",
      },
    ];
  }

  _mapLegacySource(definition, legacyConfig, descriptor) {
    const blocked = [];
    const notes = [];
    const mappedSettings = {};
    const mappedSecretRefs = {};
    const source = isPlainObject(legacyConfig) ? legacyConfig : {};
    if (!source || Object.keys(source).length === 0) {
      notes.push(`旧配置 ${definition.source} 不存在或为空`);
    }
    if (!descriptor) {
      blocked.push({
        code: "MODULE_MISSING",
        message: `目标模块 ${definition.moduleId} 未安装，无法导入`,
      });
      return { blocked, notes, settings: {}, secretRefs: {}, schema: { module: {}, instance: {} } };
    }
    if (!descriptor.valid) {
      blocked.push({ code: "MODULE_INVALID", message: `目标模块 ${definition.moduleId} 清单或入口无效` });
    }
    if (!descriptor.compatible) {
      blocked.push({ code: "MODULE_INCOMPATIBLE", message: `目标模块 ${definition.moduleId} 与当前 API 不兼容` });
    }
    const schema = descriptor.configSchema.instance;
    for (const [field, fieldSchema] of Object.entries(schema)) {
      if (fieldSchema.type === "secret") {
        const sourceField = definition.secretFieldAliases.find((candidate) => candidate in source);
        if (sourceField && fieldSchema === schema[field]) {
          const value = source[sourceField];
          if (typeof value === "string" && value.length > 0) {
            mappedSecretRefs[field] = `legacy:${definition.sourceKey}.${sourceField}`;
            notes.push(`密钥字段 ${field} 使用旧配置指针，不输出明文`);
          } else {
            notes.push(`旧配置 ${sourceField} 为空，密钥 ${field} 保持未配置`);
          }
        } else if (fieldSchema.required === true) {
          blocked.push({ code: "SCHEMA_MAPPING_REQUIRED", message: `必填密钥字段 ${field} 无法从旧配置映射` });
        }
      } else {
        const candidates = [field, ...(definition.settingAliases[field] ?? [])];
        const sourceKey = candidates.find(
          (candidate) => Object.prototype.hasOwnProperty.call(source, candidate) && source[candidate] !== undefined,
        );
        if (sourceKey !== undefined) {
          mappedSettings[field] = cloneJson(source[sourceKey]);
          notes.push(`字段 ${field} ← ${definition.source}.${sourceKey}`);
        } else if (fieldSchema.required === true && fieldSchema.default === undefined) {
          blocked.push({ code: "SCHEMA_MAPPING_REQUIRED", message: `必填字段 ${field} 无法从旧配置映射` });
        }
      }
    }
    const normalized = normalizeSettings(schema, mappedSettings, { partial: false });
    if (!normalized.ok) {
      for (const error of normalized.errors) {
        blocked.push({ code: "SCHEMA_VALIDATION_FAILED", message: `${error.path}: ${error.message}` });
      }
    }
    const secretErrors = validateRequiredSecrets(schema, mappedSecretRefs);
    for (const error of secretErrors) {
      blocked.push({ code: "REQUIRED_SECRET_MISSING", message: error.message });
    }
    return {
      blocked,
      notes,
      settings: normalized.ok ? normalized.value : mappedSettings,
      secretRefs: mappedSecretRefs,
      schema,
    };
  }

  async previewLegacyImport() {
    let config;
    try {
      config = await Promise.resolve(this.getConfig());
    } catch {
      config = {};
    }
    const state = await this.store.snapshot();
    const scanned = await this._scanDescriptors();
    const previews = [];
    for (const definition of this._legacyDefinitions()) {
      const matches = scanned.modules.filter((descriptor) => descriptor.moduleId === definition.moduleId);
      const descriptor = matches.length === 1 ? matches[0] : null;
      const legacyConfig = config?.[definition.configKey] ?? {};
      const mapped = this._mapLegacySource(definition, legacyConfig, descriptor);
      const existing = Object.values(state.instances).find((item) => item.legacySourceKey === definition.sourceKey) ?? null;
      const moduleRecord = state.modules[definition.moduleId] ?? null;
      const secretFields = {};
      for (const field of Object.keys(mapped.schema)) {
        if (mapped.schema[field].type === "secret") secretFields[field] = Boolean(mapped.secretRefs[field]);
      }
      previews.push({
        legacySourceKey: definition.sourceKey,
        moduleId: definition.moduleId,
        suggestedInstanceId: definition.suggestedInstanceId,
        label: definition.label,
        source: definition.source,
        status: existing ? "imported" : mapped.blocked.length > 0 ? "blocked" : "ready",
        alreadyImported: Boolean(existing),
        existingInstanceId: existing?.instanceId ?? null,
        configRev: moduleRecord?.configRev ?? 0,
        mapped: {
          settings: cloneJson(mapped.settings),
          credentials: secretFields,
        },
        confirmedAccounts: [],
        accountState: "pending_identity",
        desiredEnabled: legacyConfig?.enabled === true,
        blockedReasons: mapped.blocked,
        notes: [
          ...mapped.notes,
          "历史上只有连接地址，不把地址当作账号；导入后等待实际身份就绪再由身份模块确认",
          "保留原开关与名单；第一次迁移不自动启用模块或打开原本关闭的连接",
        ],
        module: {
          moduleId: definition.moduleId,
          installed: Boolean(descriptor?.sourcePath && descriptor?.valid),
          compatible: Boolean(descriptor?.compatible),
          version: descriptor?.version ?? null,
        },
      });
    }
    return { previews };
  }

  async importLegacy(legacySourceKey, { expectedRev, confirm = false, instanceId } = {}) {
    return this._serialize(async () => {
      const definition = this._legacyDefinitions().find((item) => item.sourceKey === legacySourceKey);
      if (!definition) {
        throw new BridgeModuleError("LEGACY_SOURCE_UNKNOWN", `未知旧配置来源 ${String(legacySourceKey)}`, { status: 400 });
      }
      let config;
      try {
        config = await Promise.resolve(this.getConfig());
      } catch {
        config = {};
      }
      const snapshot = await this.store.snapshot();
      const existing = Object.values(snapshot.instances).find((item) => item.legacySourceKey === legacySourceKey);
      if (existing) {
        return {
          ok: true,
          alreadyImported: true,
          legacySourceKey,
          instanceId: existing.instanceId,
          instance: await this.getInstance(existing.moduleId, existing.instanceId),
        };
      }
      const descriptor = await this._descriptorFor(definition.moduleId).catch(() => null);
      const legacyConfig = config?.[definition.configKey] ?? {};
      const mapped = this._mapLegacySource(definition, legacyConfig, descriptor);
      const moduleRecord = snapshot.modules[definition.moduleId];
      const currentRev = moduleRecord?.configRev ?? 0;
      if (!confirm) {
        const previews = await this.previewLegacyImport();
        const preview = previews.previews.find((item) => item.legacySourceKey === legacySourceKey);
        return { ...preview, preview: true, confirmRequired: true };
      }
      requireRev(expectedRev, currentRev, "模块");
      if (mapped.blocked.length > 0) {
        throw new BridgeModuleError("LEGACY_IMPORT_BLOCKED", mapped.blocked[0].message, {
          status: 409,
          details: { blockedReasons: mapped.blocked },
        });
      }
      const targetInstanceId = normalizeInstanceId(instanceId, definition.suggestedInstanceId);
      if (snapshot.instances[targetInstanceId]) {
        throw new BridgeModuleError("INSTANCE_EXISTS", `实例 ${targetInstanceId} 已存在`, { status: 409 });
      }
      const now = this._now();
      const record = {
        instanceId: targetInstanceId,
        moduleId: definition.moduleId,
        label: definition.label,
        desiredEnabled: legacyConfig?.enabled === true,
        configRev: 1,
        settings: mapped.settings,
        secretRefs: mapped.secretRefs,
        legacySourceKey,
        legacySource: definition.source,
        confirmedAccounts: [],
        createdAt: now,
        updatedAt: now,
      };
      await this.store.mutate((draft) => {
        const current = draft.modules[definition.moduleId]?.configRev ?? 0;
        if (current !== currentRev) throw new BridgeModuleError("VERSION_CONFLICT", "模块配置版本已变化，请刷新后重试", { status: 409 });
        if (draft.instances[targetInstanceId]) throw new BridgeModuleError("INSTANCE_EXISTS", `实例 ${targetInstanceId} 已存在`, { status: 409 });
        if (Object.values(draft.instances).some((item) => item.legacySourceKey === legacySourceKey)) {
          throw new BridgeModuleError("LEGACY_ALREADY_IMPORTED", "旧配置已被导入，请刷新", { status: 409 });
        }
        const rec = this._ensureModuleRecord(draft, definition.moduleId, descriptor, now);
        // First migration never enables the module or flips a closed legacy connection on.
        rec.enabled = rec.enabled === true;
        rec.configRev = currentRev + 1;
        rec.updatedAt = now;
        draft.instances[targetInstanceId] = record;
      });
      return {
        ok: true,
        imported: true,
        legacySourceKey,
        instanceId: targetInstanceId,
        instance: await this.getInstance(definition.moduleId, targetInstanceId),
        confirmedAccounts: [],
        accountState: "pending_identity",
        note: "旧配置仅迁移非秘密设置与密钥指针；原配置未被改写，实际账号待身份模块确认",
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Reconcile

  async reconcile() {
    return this._serialize(async () => {
      const snapshot = await this.store.snapshot();
      const results = [];
      for (const [moduleId, record] of Object.entries(snapshot.modules)) {
        if (record.enabled !== true) continue;
        try {
          const descriptor = await this._requireDescriptor(moduleId, { requireCompatible: true });
          let runtime = this.#runtime.get(moduleId);
          if (!runtime || !runtime.loaded || runtime.state !== "enabled") {
            if (runtime) {
              const teardown = await this._teardownRuntime(runtime);
              if (!teardown.ok) {
                results.push({ moduleId, ok: false, error: teardown.error });
                continue;
              }
            }
            const schema = descriptor.configSchema;
            const base = { ...this._moduleDefaults(schema.module), ...(record.settings ?? {}) };
            const normalized = normalizeSettings(schema.module, base, { partial: false });
            if (!normalized.ok) {
              results.push({ moduleId, ok: false, error: { code: "VALIDATION_ERROR", message: "模块设置无效" } });
              continue;
            }
            runtime = await this._loadModuleRuntime(descriptor, normalized.value);
          }
          const instanceResults = [];
          for (const instanceRecord of Object.values(snapshot.instances).filter((item) => item.moduleId === moduleId && item.desiredEnabled === true)) {
            const rt = this._ensureRuntimeInstance(runtime, instanceRecord.instanceId);
            rt.desiredEnabled = true;
            if (rt.instance || rt.activeEpoch !== null) {
              instanceResults.push({ instanceId: instanceRecord.instanceId, ok: true, state: rt.state, unchanged: true });
              continue;
            }
            const res = await this._startRuntimeInstance(runtime, rt);
            instanceResults.push({ instanceId: instanceRecord.instanceId, ...res });
          }
          results.push({ moduleId, ok: true, instanceResults });
        } catch (error) {
          this.#loadErrors.set(moduleId, errorInfo(error, "MODULE_RECONCILE_FAILED"));
          results.push({ moduleId, ok: false, error: this.#loadErrors.get(moduleId) });
        }
      }
      return { ok: results.every((item) => item.ok !== false), modules: results };
    });
  }

  async close() {
    // 关闭管理器：停止全部运行实例、释放模块并落盘当前状态。停止失败不抛出，
    // 但在返回值中明确标出，避免 close 被误当作“已完全停止”。
    for (const runtime of this.#runtime.values()) {
      for (const rt of runtime.instances.values()) this._cancelRetry(rt);
    }
    return this._serialize(async () => {
      const modules = [];
      for (const runtime of [...this.#runtime.values()]) {
        let result;
        try {
          result = await this._teardownRuntime(runtime);
        } catch (error) {
          result = { ok: false, error: errorInfo(error, "MODULE_CLOSE_FAILED") };
        }
        modules.push({
          moduleId: runtime.moduleId,
          ok: result?.ok !== false,
          ...(result?.error ? { error: result.error } : {}),
        });
      }
      try {
        await this.store.mutate(() => {});
      } catch (error) {
        modules.push({ moduleId: null, ok: false, error: errorInfo(error, "STATE_PERSIST_FAILED") });
      }
      return { ok: modules.every((item) => item.ok), modules };
    });
  }
}

export function createBridgeModuleManager(options) {
  return new BridgeModuleManager(options);
}
