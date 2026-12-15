// Clotho 03 MemoryService：记忆读写的唯一业务门面。
// 读取顺序固定：服务内权限/来源/受众门 → 过滤 → 排序 → 预算截断。
// 写入统一走 MemoryStore（opId 幂等、CAS、证据/sourceSnapshot），不建立第二写源。
import { createHash } from "node:crypto";
import { routeKey } from "../core/keys.js";
import { normalizeAudience } from "../sources/keys.js";
import { canReadAudience } from "../memory-store/keys.js";
import { resolveAccess } from "../memory-store/access.js";
import { MemoryStoreError } from "../memory-store/errors.js";
import { createMemoryStore } from "../memory-store/service.js";

const SERVICE_PREDICATE_PREFIX = "svc:";
const WRITE_PURPOSES = new Set(["memory", "chat", "admin_audit"]);
const READ_PURPOSES = new Set(["chat", "recall", "memory", "media_prompt", "admin_audit"]);

export class MemoryServiceError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MemoryServiceError";
    this.code = code;
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function keyString(key) {
  if (Array.isArray(key)) return JSON.stringify(key);
  if (typeof key === "string") return key;
  return null;
}

export function normalizeMemoryKey(key) {
  if (typeof key !== "string" && !Array.isArray(key)) {
    throw new MemoryServiceError("INVALID_REQUEST", "memory key 必须是字符串或字符串数组");
  }
  const value = keyString(key);
  if (!value || value.length > 512) {
    throw new MemoryServiceError("INVALID_REQUEST", "memory key 无效或过长");
  }
  return value;
}

function legacyParts(key) {
  const text = keyString(key);
  if (!text || !text.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function keyTag(key) {
  const text = String(key);
  return text.length <= 156 ? `${SERVICE_PREDICATE_PREFIX}${text}` : `${SERVICE_PREDICATE_PREFIX}sha256:${createHash("sha256").update(text).digest("hex")}`;
}

function keyFromPredicate(predicate, value) {
  if (isRecord(value) && isRecord(value.typedValue) && typeof value.typedValue.memoryKey === "string") {
    return value.typedValue.memoryKey;
  }
  if (typeof predicate === "string" && predicate.startsWith(SERVICE_PREDICATE_PREFIX)) {
    const suffix = predicate.slice(SERVICE_PREDICATE_PREFIX.length);
    if (!suffix.startsWith("sha256:")) return suffix;
  }
  return typeof predicate === "string" ? predicate : null;
}

function actorIds(access) {
  const ids = new Set();
  const actor = isRecord(access?.actor) ? access.actor : {};
  for (const candidate of [actor.identityId, actor.id, actor.userId]) {
    if (typeof candidate === "string" && candidate) ids.add(candidate);
  }
  if (Array.isArray(actor.refs)) {
    for (const ref of actor.refs) {
      if (typeof ref === "string" && ref) {
        ids.add(ref);
        continue;
      }
      if (!isRecord(ref)) continue;
      for (const candidate of [ref.id, ref.externalId, ref.nativeId, ref.refId]) {
        if (typeof candidate === "string" && candidate) ids.add(candidate);
      }
    }
  }
  return ids;
}

function allowedOwnersForAccess(access, key) {
  const owners = new Set([...actorIds(access)].map((id) => `user:${id}`));
  const route = isRecord(access?.route) ? access.route : null;
  if (route?.conversationType === "group" && typeof route.conversationId === "string" && route.conversationId) {
    owners.add(`group:${route.conversationId}`);
  }
  const parts = legacyParts(key);
  const legacyKeys = Array.isArray(access?.legacyMemoryKeys) ? access.legacyMemoryKeys : [];
  const legacyAllowed = legacyKeys.includes(keyString(key));
  if (parts) {
    if (parts[0] === "private-memory" && parts[2] && route?.conversationId === parts[2]) {
      owners.add(`user:${String(parts[2])}`);
    }
    if (parts[0] === "group-memory" && parts[2]) {
      if (legacyAllowed || route?.conversationId === parts[2]) owners.add(`group:${String(parts[2])}`);
    }
    if (parts[0] === "identity-memory" && parts[1]) {
      if (legacyAllowed || actorIds(access).has(String(parts[1]))) owners.add(`user:${String(parts[1])}`);
    }
    // 控制台审计访问可管理任意旧键，但所有者仍由目标键推导，不因 admin 放大到全部 owner。
    if ((access?.purpose ?? "memory") === "admin_audit") {
      const derived = ownerFromKey(key);
      if (derived !== "self") owners.add(derived);
    }
  }
  // 调用方已有的 owner 限制只能进一步收窄，任何派生结果都不能越过它。
  if (Array.isArray(access?.allowedOwnerKeys)) {
    const restricted = new Set(access.allowedOwnerKeys.filter((id) => typeof id === "string" && id));
    for (const owner of [...owners]) {
      if (!restricted.has(owner)) owners.delete(owner);
    }
  }
  return owners;
}

function ownerScopeForAccess(access, requested = null) {
  const adminUnrestricted = (access?.purpose ?? "memory") === "admin_audit"
    && !Array.isArray(access?.allowedOwnerKeys);
  if (!requested) {
    return adminUnrestricted ? null : [...allowedOwnersForAccess(access, null)];
  }
  return [...new Set(requested.flatMap((key) => [...allowedOwnersForAccess(access, key)]))];
}

function canManageOwner(access, ownerKey) {
  if ((access?.purpose ?? "memory") === "admin_audit") return true;
  if (ownerKey === "self") return true;
  if (typeof ownerKey !== "string" || !ownerKey) return false;
  return allowedOwnersForAccess(access, null).has(ownerKey);
}

function ownerFromKey(key, fallbackActor = null) {
  const parts = legacyParts(key);
  if (parts) {
    if (parts[0] === "private-memory" && parts[2]) return `user:${String(parts[2])}`;
    if ((parts[0] === "group-memory" || parts[0] === "identity-memory") && parts[2]) {
      return parts[0] === "group-memory" ? `group:${String(parts[2])}` : `user:${String(parts[2])}`;
    }
    if (parts[0] === "identity-memory" && parts[1]) return `user:${String(parts[1])}`;
  }
  if (fallbackActor) return `user:${fallbackActor}`;
  return "self";
}

function defaultAudience(access, key) {
  const parts = legacyParts(key);
  const routeId = access?.routeId ?? "legacy:global";
  if (parts && parts[0] === "group-memory") {
    return routeId.startsWith("legacy:") ? { kind: "none" } : { kind: "group", routeId };
  }
  if (access?.route?.conversationType === "group") {
    return routeId.startsWith("legacy:") ? { kind: "none" } : { kind: "group", routeId };
  }
  return routeId.startsWith("legacy:") ? { kind: "none" } : { kind: "private", routeIds: [routeId] };
}

/**
 * 将旧 access/缺失人格的 legacy 路径投影为 MemoryStore 可解析的访问上下文。
 * 只读复制，不修改调用方冻结对象；legacy-global 是显式保守兼容人格，不伪造绑定。
 */
export function resolveServiceAccess(access, { write = false } = {}) {
  if (!isRecord(access)) throw new MemoryServiceError("read_denied", "缺少完整访问上下文");
  if (!isRecord(access.actor) || typeof access.actor.identityId !== "string" || !access.actor.identityId) {
    throw new MemoryServiceError("read_denied", "访问上下文缺少可信主体");
  }
  if (!isRecord(access.route)) {
    throw new MemoryServiceError("read_denied", "访问上下文缺少路由");
  }
  if (!Number.isSafeInteger(access.identityVersion) || access.identityVersion < 0
    || !Number.isSafeInteger(access.permissionVersion) || access.permissionVersion < 0) {
    throw new MemoryServiceError("read_denied", "访问上下文缺少身份/权限版本");
  }
  const routeId = typeof access.routeId === "string" && access.routeId
    ? access.routeId
    : (() => {
        try {
          return routeKey(access.route);
        } catch {
          return null;
        }
      })();
  if (!routeId) throw new MemoryServiceError("read_denied", "访问上下文缺少可解析路由");
  const purpose = access.purpose ?? "chat";
  if (!READ_PURPOSES.has(purpose)) throw new MemoryServiceError("read_denied", "访问用途不允许读取记忆");
  if (write && (!WRITE_PURPOSES.has(purpose) || access.writeAllowed === false || access.readOnly === true)) {
    throw new MemoryServiceError("read_denied", "当前访问上下文无记忆写入授权");
  }
  const personaId = access.personaId
    ?? (isRecord(access.persona) ? (access.persona.id ?? access.persona.personaId) : undefined)
    ?? (isRecord(access.identity) ? access.identity.personaId : undefined)
    ?? (isRecord(access.binding) ? access.binding.personaId : undefined)
    ?? (write ? "legacy-global" : "legacy-global");
  const raw = {
    ...access,
    personaId,
    routeId,
    purpose,
    writeAllowed: write,
    readOnly: !write,
  };
  try {
    return resolveAccess(raw);
  } catch (error) {
    throw new MemoryServiceError("read_denied", error.message);
  }
}

function decodeContent(value) {
  if (typeof value === "string") return value;
  if (isRecord(value)) {
    if (typeof value.text === "string") return value.text;
    if (typeof value.content === "string") return value.content;
    if (typeof value.typedValue === "string") return value.typedValue;
    if (isRecord(value.typedValue)) {
      if (typeof value.typedValue.text === "string") return value.typedValue.text;
      if (typeof value.typedValue.content === "string") return value.typedValue.content;
    }
  }
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return "";
  }
}

function sourceLocator(locator, snapshotMap) {
  if (typeof locator === "string") {
    return {
      sourceKey: locator,
      sourceVersion: snapshotMap.get(locator) ?? null,
      speakerRef: null,
      eventRef: null,
      unitRef: null,
      segmentIndex: null,
      quoteRange: null,
    };
  }
  if (!isRecord(locator)) throw new MemoryServiceError("INVALID_REQUEST", "evidence locator 无效");
  const sourceKey = locator.sourceKey ?? locator.key;
  if (typeof sourceKey !== "string" || !sourceKey) {
    throw new MemoryServiceError("INVALID_REQUEST", "evidence locator 缺少 sourceKey");
  }
  return {
    sourceKey,
    sourceVersion: locator.sourceVersion ?? locator.version ?? snapshotMap.get(sourceKey) ?? null,
    routeId: locator.routeId,
    speakerRef: locator.speakerRef ?? null,
    eventRef: locator.eventRef ?? null,
    unitRef: locator.unitRef ?? null,
    segmentIndex: locator.segmentIndex ?? null,
    quoteRange: locator.quoteRange ?? null,
  };
}

function buildSupportSets(evidence, audience, sourceSnapshot, access) {
  if (evidence === undefined || evidence === null) return [];
  const snapshotMap = new Map(
    (Array.isArray(sourceSnapshot?.sources) ? sourceSnapshot.sources : []).map((entry) => [entry.key, entry.version]),
  );
  let rawSets;
  if (Array.isArray(evidence)) {
    rawSets = evidence.length > 0 && evidence.every((item) => isRecord(item) && Array.isArray(item.locators))
      ? evidence
      : [{ locators: evidence }];
  } else if (isRecord(evidence)) {
    rawSets = Array.isArray(evidence.supportSets)
      ? evidence.supportSets
      : (Array.isArray(evidence.locators) ? [evidence] : []);
  } else {
    rawSets = [];
  }
  return rawSets.map((set, index) => {
    if (!isRecord(set) || !Array.isArray(set.locators) || set.locators.length === 0) {
      throw new MemoryServiceError("INVALID_REQUEST", "evidence 需要非空 locators");
    }
    const setAudience = normalizeAudience(set.audience ?? audience);
    const locators = set.locators.map((locator) => sourceLocator(locator, snapshotMap));
    const eventIds = locators.map((item) => item.eventRef).filter((item) => typeof item === "string" && item);
    return {
      setId: typeof set.setId === "string" && set.setId
        ? set.setId
        : `svc_${createHash("sha256").update(JSON.stringify({ index, locators, routeId: access.routeId })).digest("hex").slice(0, 24)}`,
      evidenceKind: typeof set.evidenceKind === "string" && set.evidenceKind
        ? set.evidenceKind
        : (access.purpose === "admin_audit" ? "manual" : "user_statement"),
      audience: setAudience,
      locators,
      parents: Array.isArray(set.parents) ? set.parents : [],
    };
  });
}

function normalizeSourceSnapshot(snapshot) {
  if (snapshot === undefined || snapshot === null) return null;
  if (!isRecord(snapshot) || !Array.isArray(snapshot.sources)) {
    throw new MemoryServiceError("INVALID_REQUEST", "sourceSnapshot 必须是 {sources:[{key,version}]}");
  }
  const map = new Map();
  for (const entry of snapshot.sources) {
    if (!isRecord(entry)) throw new MemoryServiceError("INVALID_REQUEST", "sourceSnapshot.sources 项无效");
    const key = entry.key ?? entry.sourceKey;
    const version = entry.version ?? entry.sourceVersion;
    if (typeof key !== "string" || !key || !Number.isSafeInteger(version) || version < 0) {
      throw new MemoryServiceError("INVALID_REQUEST", "sourceSnapshot.sources 项需要 key/version");
    }
    map.set(key, version);
  }
  return {
    sources: [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, version]) => ({ key, version })),
  };
}

function aggregateSnapshot(items, access) {
  const versions = {};
  for (const item of items) {
    for (const [key, version] of Object.entries(item.sourceVersions ?? {})) {
      versions[key] = Math.max(versions[key] ?? 0, Number(version) || 0);
    }
  }
  const sources = Object.entries(versions)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, version]) => ({ key, version }));
  return Object.freeze({
    sources,
    keys: sources.map((entry) => entry.key),
    routeId: access?.routeId ?? null,
    purpose: access?.purpose ?? null,
    identityVersion: access?.identityVersion ?? null,
    permissionVersion: access?.permissionVersion ?? null,
  });
}

export class MemoryService {
  constructor({ storage, store = null, sources = null, readGate = null, audit = null, logger = null, now = Date.now } = {}) {
    const actualStorage = storage ?? store?.storage ?? null;
    if (!actualStorage || typeof actualStorage.withWriteBarrier !== "function") {
      throw new TypeError("MemoryService 需要 SqliteStorage");
    }
    this.storage = actualStorage;
    this.store = createMemoryStore(actualStorage, { now });
    this.sources = sources ?? null;
    this.readGate = readGate ?? null;
    this.audit = audit ?? null;
    this.logger = logger ?? null;
    this.now = typeof now === "function" ? now : () => Date.now();
  }

  _audit(access, action, memoryId, detail = null) {
    const record = {
      action: `memory.${action}`,
      routeId: access?.routeId ?? "legacy:global",
      purpose: access?.purpose ?? "memory",
      identityVersion: access?.identityVersion ?? null,
      permissionVersion: access?.permissionVersion ?? null,
      memoryId: memoryId ?? null,
      detail,
      at: this.now(),
    };
    try {
      if (typeof this.audit?.recordMemory === "function") this.audit.recordMemory(record);
      else if (typeof this.audit?.record === "function") this.audit.record(record);
    } catch (error) {
      this.logger?.warn?.("memory audit failed", { message: error.message });
    }
  }

  _degraded(reason, error = null) {
    const item = { source: "memory", reason, partial: true };
    if (error?.message) item.detail = String(error.message).slice(0, 200);
    return item;
  }

  _objectRow(id) {
    return this.storage.main.prepare("SELECT created_at, updated_at, audience_json, owner_key, scope_key FROM mem_objects WHERE id = ?").get(id) ?? null;
  }

  _itemFrom(meta, readResult) {
    const row = this._objectRow(meta.id);
    const value = readResult?.value;
    const typed = isRecord(value) && Object.hasOwn(value, "typedValue") ? value.typedValue : value;
    const key = keyFromPredicate(isRecord(value) ? value.predicate : null, value)
      ?? (row ? `${row.owner_key}|${row.scope_key}` : meta.id);
    let audience = null;
    if (row?.audience_json) {
      try { audience = normalizeAudience(JSON.parse(row.audience_json)); } catch { audience = null; }
    }
    if (!audience) audience = meta.supportSet?.audience ?? null;
    const sourceVersions = {};
    for (const entry of meta.sourceSnapshot?.sources ?? []) sourceVersions[entry.key] = entry.version;
    const content = decodeContent(typed);
    const memoryType = isRecord(typed) && typeof typed.type === "string" && typed.type
      ? typed.type
      : (isRecord(value) && typeof value.type === "string" && value.type ? value.type : meta.kind);
    return {
      memoryId: meta.id,
      id: meta.id,
      key,
      kind: meta.kind,
      type: memoryType,
      content,
      text: content,
      status: meta.status,
      version: meta.rev,
      revision: meta.rev,
      ownerKey: meta.ownerKey ?? row?.owner_key ?? null,
      scopeKey: meta.scopeKey ?? row?.scope_key ?? null,
      sourceKeys: Object.keys(sourceVersions),
      sourceVersions,
      sourceSnapshot: meta.sourceSnapshot ?? null,
      audience: audience ?? { kind: "none" },
      createdAt: row?.created_at ?? null,
      updatedAt: row?.updated_at ?? null,
      importance: meta.importance ?? null,
      factState: meta.factState ?? null,
    };
  }

  async _collect(access, { kind = null, asOf = null, ownerKeys = null } = {}) {
    const readAccess = resolveServiceAccess(access, { write: false });
    const storeAccess = ownerKeys !== null
      ? { ...access, allowedOwnerKeys: ownerKeys }
      : access;
    const ctx = resolveServiceAccess(storeAccess, { write: false });
    // allowedOwnerKeys 必须显式通过 resolveAccess 传入；重新构造只增加受限过滤，不扩权。
    const candidateAccess = ownerKeys !== null
      ? resolveAccess({ ...ctx.source, allowedOwnerKeys: ownerKeys, writeAllowed: false, readOnly: true })
      : ctx;
    const items = [];
    let partial = false;
    const degradation = [];
    const adminUnrestricted = (readAccess.source.purpose ?? "memory") === "admin_audit"
      && !Array.isArray(readAccess.source.allowedOwnerKeys);
    if (adminUnrestricted) {
      // 控制台管理访问需要覆盖所有旧记忆范围；仍逐行按该行受众推导可读路由后，
      // 由 MemoryStore 重新执行来源/撤回/受众/所有者门，不放宽非管理访问的规则。
      const rows = this.storage.main
        .prepare("SELECT id, owner_key, audience_json FROM mem_objects WHERE persona_id = ? ORDER BY id ASC")
        .all(readAccess.personaId);
      for (const row of rows) {
        if (ownerKeys !== null && !ownerKeys.includes(row.owner_key)) continue;
        let audience;
        try {
          audience = normalizeAudience(JSON.parse(row.audience_json));
        } catch {
          partial = true;
          degradation.push(this._degraded("partial_read"));
          continue;
        }
        let routeId = readAccess.routeId;
        let postKey = readAccess.source.postKey ?? null;
        if (audience.kind === "group") routeId = audience.routeId;
        else if (audience.kind === "private") routeId = audience.routeIds[0] ?? routeId;
        else if (audience.kind === "source_post") postKey = audience.postKey;
        else if (audience.kind === "none") continue;
        let rowAccess;
        try {
          rowAccess = resolveAccess({
            ...readAccess.source,
            routeId,
            postKey,
            sharedRouteIds: [],
            allowedOwnerKeys: undefined,
            allowedScopeKeys: undefined,
            purpose: "admin_audit",
            writeAllowed: false,
            readOnly: true,
          });
        } catch (error) {
          partial = true;
          degradation.push(this._degraded("partial_read", error));
          continue;
        }
        try {
          const rowMetas = await this.store.eligible(rowAccess, {
            kind,
            asOf: asOf ?? null,
            ownerKeys: [row.owner_key],
          });
          const meta = rowMetas.find((entry) => entry.id === row.id);
          if (!meta) continue;
          const read = await this.store.read(rowAccess, { id: meta.id, asOf: asOf ?? null });
          if (!read) { partial = true; continue; }
          if (meta.status !== "confirmed" && meta.status !== "candidate") continue;
          items.push(this._itemFrom(meta, read));
        } catch (error) {
          partial = true;
          degradation.push(this._degraded("partial_read", error));
        }
      }
      return { access: readAccess, items, partial, degradation };
    }
    const metas = await this.store.eligible(candidateAccess, { kind, asOf: asOf ?? null, ownerKeys });
    for (const meta of metas) {
      try {
        const read = await this.store.read(candidateAccess, { id: meta.id, asOf: asOf ?? null });
        if (!read) { partial = true; continue; }
        if (meta.status !== "confirmed" && meta.status !== "candidate") continue;
        items.push(this._itemFrom(meta, read));
      } catch (error) {
        partial = true;
        degradation.push(this._degraded("partial_read", error));
      }
    }
    return { access: readAccess, items, partial, degradation };
  }

  async read(access, { keys = null, kinds = null, limit = null, asOf = null, includeCandidate = false } = {}) {
    let resolved;
    try {
      resolved = resolveServiceAccess(access, { write: false });
    } catch (error) {
      return {
        items: [],
        snapshot: aggregateSnapshot([], access),
        partial: true,
        degradation: [this._degraded("read_denied", error)],
      };
    }
    try {
      const requested = keys === null || keys === undefined
        ? null
        : (Array.isArray(keys) ? keys : [keys]).map((key) => normalizeMemoryKey(key));
      const allowedOwners = ownerScopeForAccess(resolved.source, requested);
      const kindSet = kinds ? new Set(Array.isArray(kinds) ? kinds : [kinds]) : null;
      const collected = await this._collect(resolved.source, {
        asOf,
        ownerKeys: allowedOwners === null ? null : allowedOwners,
      });
      let items = collected.items.filter((item) => {
        if (requested && !requested.includes(item.key)) return false;
        if (kindSet && !kindSet.has(item.kind)) return false;
        if (!includeCandidate && item.status !== "confirmed") return false;
        return true;
      });
      if (requested) {
        const order = new Map(requested.map((key, index) => [key, index]));
        items.sort((a, b) => (order.get(a.key) ?? 9999) - (order.get(b.key) ?? 9999) || b.revision - a.revision);
      } else {
        items.sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0) || b.revision - a.revision || String(a.memoryId).localeCompare(String(b.memoryId)));
      }
      const capped = limit !== null && limit !== undefined
        ? items.slice(0, Math.max(0, Number(limit) || 0))
        : items;
      return {
        items: capped,
        snapshot: aggregateSnapshot(capped, resolved.source),
        partial: collected.partial,
        ...(collected.degradation.length ? { degradation: collected.degradation } : {}),
      };
    } catch (error) {
      return {
        items: [],
        snapshot: aggregateSnapshot([], resolved.source),
        partial: true,
        degradation: [this._degraded(error?.code === "read_denied" ? "read_denied" : "partial_read", error)],
      };
    }
  }

  async search(access, { keys = null, query = "", limit = 10, kinds = null, asOf = null } = {}) {
    let resolved;
    try {
      resolved = resolveServiceAccess(access, { write: false });
    } catch (error) {
      return {
        results: [],
        snapshot: aggregateSnapshot([], access),
        partial: true,
        degradation: [this._degraded("read_denied", error)],
      };
    }
    try {
      const requested = keys === null || keys === undefined
        ? null
        : (Array.isArray(keys) ? keys : [keys]).map((key) => normalizeMemoryKey(key));
      const kindSet = kinds ? new Set(Array.isArray(kinds) ? kinds : [kinds]) : null;
      const owners = ownerScopeForAccess(resolved.source, requested);
      const collected = await this._collect(resolved.source, { asOf, ownerKeys: owners });
      const terms = String(query ?? "").toLowerCase().split(/\s+/u).filter(Boolean);
      const candidates = collected.items.filter((item) => {
        if (requested && !requested.includes(item.key)) return false;
        if (kindSet && !kindSet.has(item.kind)) return false;
        if (item.status !== "confirmed") return false;
        return true;
      });
      const ranked = candidates.map((item) => {
        const text = `${item.key}\n${item.content}`.toLowerCase();
        const hits = terms.filter((term) => text.includes(term)).length;
        const score = terms.length === 0 ? 1 : hits / terms.length;
        return { ...item, score };
      }).filter((item) => terms.length === 0 || item.score > 0)
        .sort((a, b) => b.score - a.score || b.revision - a.revision || a.memoryId.localeCompare(b.memoryId))
        .slice(0, Math.max(0, Number(limit) || 0));
      return {
        results: ranked,
        snapshot: aggregateSnapshot(ranked, resolved.source),
        partial: collected.partial,
        ...(collected.degradation.length ? { degradation: collected.degradation } : {}),
      };
    } catch (error) {
      return {
        results: [],
        snapshot: aggregateSnapshot([], resolved.source),
        partial: true,
        degradation: [this._degraded(error?.code === "read_denied" ? "read_denied" : "partial_read", error)],
      };
    }
  }

  _normalizeHighLevel(input, access, existing, { retry = null } = {}) {
    if (isRecord(input?.proposal) || typeof input?.action === "string") {
      return { rawStoreRequest: input };
    }
    if (!isRecord(input)) throw new MemoryServiceError("INVALID_REQUEST", "apply 输入必须是对象");
    const opId = typeof input.opId === "string" && input.opId ? input.opId : null;
    if (!opId) throw new MemoryServiceError("INVALID_REQUEST", "apply 需要 opId");
    const memory = typeof input.memory === "string" ? { content: input.memory } : (isRecord(input.memory) ? input.memory : {});
    const key = normalizeMemoryKey(input.key ?? memory.key ?? (existing ? existing.key : null));
    const content = memory.content ?? memory.text ?? input.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new MemoryServiceError("INVALID_REQUEST", "memory.content 不能为空");
    }
    const actor = [...actorIds(access)][0] ?? null;
    const ownerKey = memory.ownerKey ?? ownerFromKey(key, actor);
    if (!WRITE_PURPOSES.has(access.purpose ?? "memory")) {
      throw new MemoryServiceError("read_denied", "当前 purpose 不允许写入记忆");
    }
    if ((access.purpose ?? "memory") !== "admin_audit") {
      const allowedOwners = allowedOwnersForAccess(access, key);
      if (!allowedOwners.has(ownerKey) && ownerKey !== "self") {
        throw new MemoryServiceError("read_denied", "不能写入其他主体或路由的记忆");
      }
    }
    const audience = normalizeAudience(memory.audience ?? defaultAudience(access, key));
    if ((access.purpose ?? "memory") !== "admin_audit" && !canReadAudience(access, audience)) {
      throw new MemoryServiceError("read_denied", "目标受众超出当前访问上下文");
    }
    const sourceSnapshot = normalizeSourceSnapshot(input.sourceSnapshot ?? memory.sourceSnapshot ?? null);
    const supportSets = buildSupportSets(input.evidence ?? memory.evidence ?? null, audience, sourceSnapshot, access);
    const expectedRev = input.expectedRev ?? memory.expectedRev ?? null;
    const retryAction = retry?.action === "revise" || retry?.action === "create" ? retry.action : null;
    if (retryAction === "revise") {
      if (expectedRev === null) throw new MemoryServiceError("INVALID_REQUEST", "幂等重试 revise 需要原始 expectedRev");
    } else if (retryAction !== "create") {
      if (expectedRev !== null) {
        if (!existing) throw new MemoryServiceError("revision_mismatch", "目标记忆不存在");
        if (Number(expectedRev) !== existing.revision) {
          throw new MemoryServiceError("revision_mismatch", "expectedRev 与当前修订不一致");
        }
      }
    }
    if (supportSets.length > 0 && sourceSnapshot === null) {
      throw new MemoryServiceError("source_invalid", "confirmed 写入需要 sourceSnapshot");
    }
    const speakerRef = memory.speakerRef ?? null;
    const subjectRef = memory.subjectRef ?? ownerKey;
    const value = {
      subjectRef,
      predicate: keyTag(key),
      typedValue: {
        text: content,
        memoryKey: key,
        ...(typeof memory.type === "string" && memory.type ? { type: memory.type } : {}),
      },
      speakerRef,
    };
    const proposal = {
      kind: "claim",
      ownerKey,
      audience,
      value,
      factState: memory.factState ?? "reported",
      basisKind: memory.basisKind ?? (access.purpose === "admin_audit" ? "manual" : "self_statement"),
      importance: memory.importance ?? 5,
      supportSets,
      dispositionOfOld: memory.dispositionOfOld ?? "changed",
    };
    if (memory.validFrom !== undefined) proposal.validFrom = memory.validFrom;
    if (memory.validTo !== undefined) proposal.validTo = memory.validTo;
    const action = retryAction === "create"
      ? "create"
      : (retryAction === "revise" || expectedRev !== null ? "revise" : "create");
    const request = {
      opId,
      action,
      ...(action === "revise"
        ? {
          targetId: retryAction === "revise" ? retry.objectId : existing.memoryId,
          expectedRev: retryAction === "revise" ? Number(expectedRev) : existing.revision,
        }
        : {}),
      sourceSnapshot: supportSets.length > 0 ? sourceSnapshot : null,
      proposal,
    };
    const maxPerScope =
      input.maxPerScope ?? memory.maxPerScope ?? input.maxMemories ?? memory.maxMemories ?? null;
    if (maxPerScope !== null) {
      if (!Number.isSafeInteger(maxPerScope) || maxPerScope < 1) {
        throw new MemoryServiceError("INVALID_REQUEST", "maxPerScope 必须是正整数");
      }
      request.maxPerScope = maxPerScope;
    }
    if (input.expectedEpochs !== undefined) request.expectedEpochs = input.expectedEpochs;
    if (memory.expectedEpochs !== undefined) request.expectedEpochs = memory.expectedEpochs;
    return { rawStoreRequest: request, key, highLevel: true };
  }

  _mapOutcome(outcome) {
    if (!outcome) return { status: "rejected", memoryId: null, revision: null, version: null, reason: "write_unavailable" };
    if (outcome.outcome === "applied" || outcome.outcome === "duplicate") {
      return {
        status: "applied",
        memoryId: outcome.id ?? outcome.original?.id ?? null,
        revision: outcome.rev ?? outcome.original?.rev ?? null,
        version: outcome.rev ?? outcome.original?.rev ?? null,
        ...(outcome.outcome === "duplicate" ? { duplicate: true } : {}),
      };
    }
    if (outcome.outcome === "stale") {
      const reason = outcome.reason === "VERSION_CONFLICT" ? "revision_mismatch"
        : (String(outcome.reason ?? "").startsWith("SOURCE") ? "source_invalid" : "rejected");
      return {
        status: reason === "revision_mismatch" ? "conflict" : "rejected",
        memoryId: outcome.id ?? null,
        revision: outcome.rev ?? null,
        version: outcome.rev ?? null,
        reason,
      };
    }
    if (outcome.outcome === "held") {
      return {
        status: "rejected",
        memoryId: outcome.id ?? null,
        revision: outcome.rev ?? null,
        version: outcome.rev ?? null,
        reason: outcome.reason ?? "held",
      };
    }
    return { status: "rejected", memoryId: outcome.id ?? null, revision: outcome.rev ?? null, version: outcome.rev ?? null, reason: outcome.reason ?? "rejected" };
  }

  async apply(access, input) {
    let resolved;
    let prepared;
    let existing = null;
    let retry = null;
    try {
      resolved = resolveServiceAccess(access, { write: true });
      // 原始 MemoryStore 请求（含 proposal/action）不得被当作高层输入；
      // revise 请求必然带 expectedRev，不能据此误判。
      const highLevel = !(
        isRecord(input?.proposal) || typeof input?.action === "string"
      );
      if (highLevel) {
        const requestedKey = normalizeMemoryKey(input.key ?? input.memory?.key);
        if (typeof input.opId === "string" && input.opId) {
          try {
            const opRow = this.storage.main
              .prepare("SELECT action, object_id, persona_id FROM mem_write_ops WHERE op_id = ?")
              .get(input.opId);
            if (opRow && opRow.persona_id === resolved.source.personaId) {
              retry = { action: opRow.action, objectId: opRow.object_id };
            }
          } catch {
            retry = null;
          }
        }
        const current = await this.read(resolved.source, { keys: [requestedKey], includeCandidate: true, limit: null });
        const wantedId = typeof input.memoryId === "string" && input.memoryId
          ? input.memoryId
          : (typeof input.memory?.memoryId === "string" && input.memory.memoryId ? input.memory.memoryId : null);
        const wantedRev = input.expectedRev ?? input.memory?.expectedRev ?? null;
        existing = wantedId
          ? (current.items.find((item) => item.memoryId === wantedId) ?? null)
          : (wantedRev !== null
            ? (current.items.find((item) => Number(item.revision) === Number(wantedRev)) ?? null)
            : null);
        prepared = this._normalizeHighLevel(input, resolved.source, existing, { retry });
      } else {
        prepared = this._normalizeHighLevel(input, resolved.source, null);
      }
      if (!highLevel) {
        // 原始 MemoryStore 请求仍需经过 MemoryService 的权限/来源门。
        const request = prepared.rawStoreRequest;
        const proposal = request?.proposal;
        if (isRecord(proposal)) {
          const rawKey = keyFromPredicate(proposal?.value?.predicate, proposal?.value);
          if (
            resolved.source.purpose !== "admin_audit"
            && proposal.ownerKey !== undefined
            && proposal.ownerKey !== null
            && proposal.ownerKey !== "self"
          ) {
            const allowed = allowedOwnersForAccess(resolved.source, rawKey);
            if (!allowed.has(proposal.ownerKey)) {
              throw new MemoryServiceError("read_denied", "不能写入其他主体或路由的记忆");
            }
          }
          // 受众上限对管理访问同样成立：控制台也只能操作当前路由可读的受众。
          if (proposal.audience !== undefined && proposal.audience !== null) {
            let audience;
            try {
              audience = normalizeAudience(proposal.audience);
            } catch {
              throw new MemoryServiceError("source_invalid", "记忆受众无效");
            }
            if (!canReadAudience(resolved.source, audience)) {
              throw new MemoryServiceError("read_denied", "目标受众超出当前访问上下文");
            }
          }
        }
      }
    } catch (error) {
      const reason = error?.code === "revision_mismatch" ? "revision_mismatch"
        : (error?.code === "read_denied" ? "read_denied" : (error?.code === "source_invalid" ? "source_invalid" : "invalid_request"));
      return { status: reason === "revision_mismatch" ? "conflict" : "rejected", memoryId: existing?.memoryId ?? null, revision: existing?.revision ?? null, version: existing?.revision ?? null, reason };
    }

    const request = prepared.rawStoreRequest;
    try {
      let target = null;
      if (request.action === "revise") {
        const listed = await this.read(resolved.source, {
          keys: null,
          includeCandidate: true,
          limit: null,
        });
        const found = listed.items.find((item) => item.memoryId === request.targetId);
        target = found
          ? { memoryId: found.memoryId, revision: found.revision, ownerKey: found.ownerKey }
          : null;
      }
      if (request.action === "revise" && !target) {
        return { status: "rejected", memoryId: request.targetId ?? null, revision: null, version: null, reason: "not_found" };
      }
      if (request.action === "revise" && !canManageOwner(resolved.source, target?.ownerKey)) {
        return { status: "rejected", memoryId: request.targetId ?? null, revision: null, version: null, reason: "read_denied" };
      }
      if (request.sourceSnapshot && this.readGate?.snapshotIsCurrent) {
        const current = await this.readGate.snapshotIsCurrent(request.sourceSnapshot);
        if (!current) {
          return { status: "rejected", memoryId: target?.memoryId ?? null, revision: target?.revision ?? null, version: target?.revision ?? null, reason: "source_invalid" };
        }
      }
      const outcome = await this.store.apply(resolved.source, request);
      const mapped = this._mapOutcome(outcome);
      const hasEvidence = (request.proposal?.supportSets?.length ?? 0) > 0;
      if (mapped.status === "applied" && !hasEvidence) mapped.status = "candidate";
      this._audit(resolved.source, request.action === "revise" ? "correct" : "apply", mapped.memoryId, { status: mapped.status, reason: mapped.reason ?? null });
      return mapped;
    } catch (error) {
      if (error instanceof MemoryStoreError || error?.name === "MemoryStoreError") {
        if (error.code === "OP_CONFLICT") {
          return { status: "conflict", memoryId: null, revision: null, version: null, reason: "idempotency_conflict" };
        }
        if (error.code === "ACCESS_DENIED" || error.code === "ACCESS_INVALID") {
          return { status: "rejected", memoryId: null, revision: null, version: null, reason: "read_denied" };
        }
        if (error.code === "OBJECT_NOT_FOUND") {
          return { status: "rejected", memoryId: null, revision: null, version: null, reason: "not_found" };
        }
        return { status: "rejected", memoryId: null, revision: null, version: null, reason: error.code ?? "rejected" };
      }
      this.logger?.warn?.("memory apply failed", { message: error?.message });
      return { status: "rejected", memoryId: null, revision: null, version: null, reason: "write_unavailable" };
    }
  }

  async correct(access, { opId, memoryId, patch = {}, evidence = null, sourceSnapshot = null, expectedRev } = {}) {
    let resolved;
    try {
      resolved = resolveServiceAccess(access, { write: true });
      if (!opId || !memoryId) throw new MemoryServiceError("INVALID_REQUEST", "correct 需要 opId 和 memoryId");
      const current = await this.read(resolved.source, { keys: undefined, includeCandidate: true, limit: null });
      const target = current.items.find((item) => item.memoryId === memoryId);
      if (!target) return { status: "rejected", memoryId, revision: null, version: null, reason: "not_found" };
      if (!canManageOwner(resolved.source, target.ownerKey)) {
        return { status: "rejected", memoryId, revision: target.revision ?? null, version: target.revision ?? null, reason: "read_denied" };
      }
      const expected = expectedRev ?? target.revision;
      const content = typeof patch === "string" ? patch : (patch.content ?? patch.text);
      if (typeof content !== "string" || !content.trim()) throw new MemoryServiceError("INVALID_REQUEST", "correct 需要 patch.content");
      const input = {
        opId,
        memoryId: target.memoryId,
        expectedRev: expected,
        key: target.key,
        memory: {
          ...patch,
          content,
          type: patch?.type ?? target.type,
          ownerKey: target.ownerKey ?? undefined,
          audience: target.audience,
        },
        evidence,
        sourceSnapshot,
      };
      // 使用已有 MemoryService.apply 统一 CAS/证据/幂等语义。
      const mapped = await this.apply(resolved.source, input);
      return { status: mapped.status, memoryId: mapped.memoryId ?? memoryId, revision: mapped.revision ?? target.revision, version: mapped.version ?? target.revision, ...(mapped.reason ? { reason: mapped.reason } : {}), ...(mapped.duplicate ? { duplicate: true } : {}) };
    } catch (error) {
      const reason = error?.code === "revision_mismatch" ? "revision_mismatch"
        : error?.code === "read_denied" ? "read_denied" : "invalid_request";
      return { status: reason === "revision_mismatch" ? "conflict" : "rejected", memoryId: memoryId ?? null, revision: null, version: null, reason };
    }
  }

  async forget(access, { opId, memoryId, reason = "forget", expectedRev } = {}) {
    let resolved;
    try {
      resolved = resolveServiceAccess(access, { write: true });
      if (!opId || !memoryId) throw new MemoryServiceError("INVALID_REQUEST", "forget 需要 opId 和 memoryId");
      const listed = await this.read(resolved.source, { keys: null, includeCandidate: true, limit: null });
      const current = listed.items.find((item) => item.memoryId === memoryId);
      if (!current) return { status: "rejected", removed: false, revision: null, reason: "not_found" };
      if (!canManageOwner(resolved.source, current.ownerKey)) {
        return { status: "rejected", removed: false, revision: current.revision ?? null, reason: "read_denied" };
      }
      if (expectedRev !== undefined && expectedRev !== null && Number(expectedRev) !== current.revision) {
        return { status: "conflict", removed: false, revision: current.revision, reason: "revision_mismatch" };
      }
      const mode = reason === "withdrawn" ? "withdrawn" : "forget";
      const outcome = await this.store.markInvalidation(resolved.source, {
        operationId: opId,
        objectId: memoryId,
        throughRev: current.revision,
        mode,
        reason: String(reason ?? "forget").slice(0, 512),
      });
      this._audit(resolved.source, "forget", memoryId, { mode });
      const applied = outcome.outcome === "applied" || outcome.outcome === "duplicate";
      return {
        status: applied ? "applied" : "rejected",
        removed: applied,
        revision: current.revision,
        ...(outcome.outcome === "duplicate" ? { duplicate: true } : {}),
        ...(!applied ? { reason: "rejected" } : {}),
      };
    } catch (error) {
      if (error?.code === "OBJECT_NOT_FOUND") return { status: "rejected", removed: false, revision: null, reason: "not_found" };
      if (error?.code === "OP_CONFLICT") return { status: "conflict", removed: false, revision: null, reason: "idempotency_conflict" };
      const reasonCode = error?.code === "read_denied" ? "read_denied" : "write_unavailable";
      return { status: "rejected", removed: false, revision: null, reason: reasonCode };
    }
  }

  async clear(access, { opId, key, reason = "clear", expectedRev = null } = {}) {
    let resolved;
    try {
      resolved = resolveServiceAccess(access, { write: true });
      if (!opId || !key) throw new MemoryServiceError("INVALID_REQUEST", "clear 需要 opId 和 key");
      const normalizedKey = normalizeMemoryKey(key);
      const found = await this.read(resolved.source, { keys: [normalizedKey], includeCandidate: true, limit: null });
      // CAS 预期在任何失效写入前统一核对，避免删一半才发现冲突。
      if (expectedRev !== null && expectedRev !== undefined) {
        const mismatch = found.items.find((item) => item.revision !== Number(expectedRev));
        if (mismatch) {
          return { status: "conflict", removedCount: 0, revision: mismatch.revision, reason: "revision_mismatch" };
        }
      }
      let removedCount = 0;
      let revision = null;
      let failure = null;
      for (const item of found.items) {
        const result = await this.forget(resolved.source, {
          opId: `${opId}:${item.memoryId}`,
          memoryId: item.memoryId,
          reason,
        });
        if (result.status === "applied") {
          removedCount += 1;
          revision = item.revision;
        } else if (!failure) {
          failure = { reason: result.reason ?? "rejected", revision: item.revision ?? null, status: result.status };
        }
      }
      this._audit(resolved.source, "clear", null, { key: normalizedKey, removedCount, failed: Boolean(failure) });
      if (failure) {
        return {
          status: failure.status === "conflict" ? "conflict" : "rejected",
          removedCount,
          revision: revision ?? failure.revision,
          reason: failure.reason,
        };
      }
      return { status: "applied", removedCount, revision };
    } catch (error) {
      return { status: "rejected", removedCount: 0, revision: null, reason: error?.code === "read_denied" ? "read_denied" : "write_unavailable" };
    }
  }

  async invalidateDerived({ artifactIds = [], sourceKeys = [], routeIds = [], reason = "source_invalidated" } = {}) {
    const artifacts = new Set((Array.isArray(artifactIds) ? artifactIds : []).filter((id) => typeof id === "string" && id));
    const sources = new Set((Array.isArray(sourceKeys) ? sourceKeys : []).filter((key) => typeof key === "string" && key));
    const routes = new Set((Array.isArray(routeIds) ? routeIds : []).filter((id) => typeof id === "string" && id));
    const db = this.storage.main;
    let targets = [];
    try {
      targets = db.prepare("SELECT id, persona_id, head_rev, scope_key FROM mem_objects ORDER BY id ASC").all();
    } catch {
      return { invalidated: 0, version: this.now() };
    }
    let invalidated = 0;
    const operationIds = [];
    for (const object of targets) {
      if (routes.size > 0 && ![...routes].some((routeId) => String(object.scope_key ?? "").includes(routeId))) {
        continue;
      }
      const sets = db.prepare("SELECT artifact_id, locators_json FROM mem_support_sets WHERE id = ? AND rev = ?").all(object.id, object.head_rev);
      let hit = false;
      for (const set of sets) {
        if (artifacts.has(set.artifact_id)) hit = true;
        if (!hit && sources.size > 0) {
          try {
            const locators = JSON.parse(set.locators_json);
            if (Array.isArray(locators) && locators.some((locator) => sources.has(locator?.sourceKey))) hit = true;
          } catch {
            // 损坏的支持集不放大命中。
          }
        }
      }
      if (!hit) continue;
      const systemAccess = resolveAccess({
        personaId: object.persona_id,
        routeId: [...routes][0] ?? "system:invalidate",
        purpose: "admin_audit",
        writeAllowed: true,
      });
      const operationId = `derived:${createHash("sha256").update(JSON.stringify({ artifactIds: [...artifacts].sort(), sourceKeys: [...sources].sort(), routeIds: [...routes].sort(), objectId: object.id, rev: object.head_rev })).digest("hex").slice(0, 32)}`;
      try {
        const outcome = await this.store.markInvalidation(systemAccess, {
          operationId,
          objectId: object.id,
          throughRev: Number(object.head_rev),
          mode: "wrong",
          reason: String(reason).slice(0, 512),
        });
        if (outcome.outcome === "applied") invalidated += 1;
        operationIds.push(operationId);
      } catch (error) {
        this.logger?.warn?.("memory derive invalidation failed", { message: error?.message });
      }
    }
    return { invalidated, version: this.now(), operationIds };
  }
}

export function createMemoryService(options) {
  return new MemoryService(options);
}
