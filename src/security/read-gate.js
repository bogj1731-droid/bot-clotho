// 阶段 2 读链闸门：把可信 AccessContext 接到真实历史/记忆/上下文读取边界。
//
// 顺序固定：先解析来源状态与受众（只查元数据，不读正文），再判断用途/route/版本，
// 通过后才允许 StoreRepository 解析正文或参与排序/限额。本模块不构造宽松 access，
// 也不从模型输入读取 actor/purpose；local 聊天是唯一由代码构造的受限本地 access。
import { canRead, intersectAudiences, makeAccessContext } from "./access.js";
import { parseAudienceJson, sourceKey } from "../sources/keys.js";
import { routeKey } from "../core/keys.js";

const CHUNK = 200;
const LOCAL_ROUTE = Object.freeze({
  platform: "local",
  namespace: "local",
  botAccountId: "local",
  conversationType: "private",
  conversationId: "local-owner",
});
const LOCAL_PURPOSES = new Set(["chat", "recall", "memory", "media_prompt"]);
const HIDDEN_TOMBSTONE_STATUSES = new Set(["deleted", "revoked"]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function chunks(items) {
  const result = [];
  for (let index = 0; index < items.length; index += CHUNK) {
    result.push(items.slice(index, index + CHUNK));
  }
  return result;
}

function uniqueStrings(values) {
  return [...new Set(values.filter((value) => typeof value === "string" && value))];
}

/**
 * 读链闸门。仅消费 Hub 构造的 access 与 SQLite 元数据，不接触模型。
 */
export class ReadGate {
  #hub;
  #storage;
  #logger;

  constructor({ hub, storage, logger = null } = {}) {
    if (!hub || typeof hub.trustedAccess !== "function") {
      throw new TypeError("ReadGate 需要 GovernanceHub");
    }
    if (!storage || typeof storage.withWriteBarrier !== "function") {
      throw new TypeError("ReadGate 需要 SqliteStorage");
    }
    this.#hub = hub;
    this.#storage = storage;
    this.#logger = logger;
  }

  get hub() {
    return this.#hub;
  }

  /**
   * 从事件事实构造可信 access；失败/route 阻断返回 null（读链关闭）。
   * @param {{event: object, fact?: object|null, purpose?: string, postKey?: string|null, persona?: object|null}} input
   */
  async access({ event, fact = null, purpose = "chat", postKey = null, persona = null } = {}) {
    if (!event || typeof event !== "object") return null;
    if (event.channel === "local" || event.fact?.route?.platform === "local") {
      if (!LOCAL_PURPOSES.has(purpose)) return null;
      return this.#localAccess(purpose, postKey, persona);
    }
    const result = await this.#hub.trustedAccess({
      event,
      fact,
      purpose,
      postKey,
      persona,
    });
    if (!result?.ok || !result.value?.access) return null;
    const access = result.value.access;
    if (this.#hub.isRouteBlocked?.(access.routeId)) return null;
    return Object.freeze({
      ...access,
      legacyMemoryKeys: this.#legacyMemoryKeys(access),
    });
  }

  #localAccess(purpose, postKey, persona = null) {
    return Object.freeze({
      ...makeAccessContext({
        actor: { identityId: "local-owner", linkId: null, refs: [] },
        route: LOCAL_ROUTE,
        purpose,
        identityVersion: 1,
        permissionVersion: 1,
        sharedRouteIds: [],
        postKey,
        persona,
      }),
      legacyMemoryKeys: [],
    });
  }

  #legacyMemoryKeys(access) {
    const keys = [];
    for (const ref of access.actor?.refs ?? []) {
      try {
        const key = this.#hub.legacyMemoryKey?.({
          channel: ref.platform,
          userId: ref.externalId,
        });
        if (typeof key === "string" && key) keys.push(key);
      } catch {
        // 旧键只是兼容补充；解析失败不影响当前身份读取。
      }
    }
    return Object.freeze(uniqueStrings(keys));
  }

  canRead(access, record) {
    try {
      return canRead(access, record);
    } catch (error) {
      this.#logger?.warn?.("读链授权判断失败", { message: error.message });
      return false;
    }
  }

  /** 新写入数据使用的受众：只含当前 route，不自动扩大共享范围。 */
  audienceFor(access) {
    if (access.route.conversationType === "group") {
      return Object.freeze({ kind: "group", routeId: access.routeId });
    }
    if (access.postKey) {
      return Object.freeze({ kind: "source_post", postKey: access.postKey });
    }
    return Object.freeze({ kind: "private", routeIds: [access.routeId] });
  }

  /**
   * 管理面显式审计 access：只允许已通过 Bearer 认证的服务端管理入口构造，
   * 不接受浏览器或模型传入的 actor/purpose。固定 admin_audit 用途，但仍按
   * 真实 route、受众与版本逐事件判定；不伪造 public 受众。撤回事件只返回
   * 占位（正文不读），删除/撤权事件不会出现，避免正文或存在性从审计复活。
   */
  adminAuditAccess({ route } = {}) {
    let access;
    try {
      access = makeAccessContext({
        actor: { identityId: "management-audit", linkId: null, refs: [] },
        route,
        purpose: "admin_audit",
        identityVersion: 0,
        permissionVersion: 0,
        sharedRouteIds: [],
        postKey: null,
      });
    } catch {
      return null;
    }
    if (this.#hub.isRouteBlocked?.(access.routeId)) return null;
    return Object.freeze(access);
  }

  /**
   * 管理审计的逐事件可见性（同步，只读 source_status 元数据，不读正文）。
   * 返回 "body"（可读正文）/"tombstone"（仅占位，正文已删除或撤回）/null（不可见）。
   */
  adminAuditEventVisibility(access, eventId) {
    if (!access || access.purpose !== "admin_audit") return null;
    if (typeof eventId !== "string" || eventId === "") return null;
    const source = this.#eventSource(eventId);
    // 无来源登记的阶段1旧事件：与 filterHistoryRows 一致，仅同 route 兼容。
    if (!source) return "body";
    if (source.route_id !== access.routeId) return null;
    // 删除/撤权是终态墓碑：不返回正文，也不暴露占位与存在性。
    if (HIDDEN_TOMBSTONE_STATUSES.has(source.status)) return null;
    const record = this.#activeRecord(source);
    if (source.status === "recalled") {
      // 撤回只保留占位：正文不读，但受众/来源仍须命中当前 route。
      const probe = {
        audience: record.audience,
        source: {
          status: "active",
          version: record.source.version,
          kind: "platform",
        },
      };
      return this.canRead(access, probe) ? "tombstone" : null;
    }
    if (source.status === "candidate" || source.status === "retracted_pending") {
      // 未确认/待撤回内容对管理面仅占位，不加载正文。
      return this.canRead(access, record) ? "tombstone" : null;
    }
    return this.canRead(access, record) ? "body" : null;
  }

  async #eventSources(eventIds) {
    const ids = uniqueStrings(eventIds);
    const map = new Map();
    if (!ids.length) return map;
    for (const part of chunks(ids)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT event_id, source_key, status, version, audience_json
             FROM source_status
            WHERE event_id IN (${placeholders})
            ORDER BY version DESC, updated_at DESC`,
        )
        .all(...part);
      for (const row of rows) {
        if (!map.has(row.event_id)) map.set(row.event_id, row);
      }
    }
    return map;
  }

  #eventSource(eventId) {
    const row = this.#storage.main
      .prepare(
        `SELECT event_id, source_key, route_id, status, version, audience_json
           FROM source_status
          WHERE event_id = ?
          ORDER BY version DESC, updated_at DESC
          LIMIT 1`,
      )
      .get(eventId);
    return row ?? null;
  }

  async #unitSources(unitIds) {
    const ids = uniqueStrings(unitIds);
    const map = new Map();
    if (!ids.length) return map;
    for (const part of chunks(ids)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT du.id AS unit_id, du.platform_message_id,
                  dp.id AS plan_id, dp.route_id AS plan_route_id, t.source_ids_json
             FROM delivery_units du
             JOIN delivery_plans dp ON dp.id = du.plan_id
             LEFT JOIN turns t ON t.id = dp.turn_id
            WHERE du.id IN (${placeholders})`,
        )
        .all(...part);
      for (const row of rows) map.set(row.unit_id, row);
    }
    return map;
  }

  /**
   * 已撤回的自身投递单元：只按 routeId + 平台消息 ID 的独立来源墓碑判断，
   * 不读正文，也不把“本地没有原文”当成可见。
   */
  async #recalledUnitIds(rows, unitSources) {
    const byKey = new Map();
    for (const row of rows) {
      if (row.kind !== "delivery") continue;
      const info = unitSources.get(row.unit_id);
      if (!info?.plan_route_id || !info?.platform_message_id) continue;
      let key = null;
      try {
        key = sourceKey({
          routeId: info.plan_route_id,
          platformMessageId: info.platform_message_id,
        });
      } catch {
        key = null;
      }
      if (key) byKey.set(key, row.unit_id);
    }
    const recalled = new Set();
    const keys = [...byKey.keys()];
    if (keys.length === 0) return recalled;
    for (const part of chunks(keys)) {
      const placeholders = part.map(() => "?").join(",");
      const records = this.#storage.main
        .prepare(
          `SELECT source_key, status FROM source_status
            WHERE source_key IN (${placeholders})`,
        )
        .all(...part);
      for (const record of records) {
        if (record.status !== "active") recalled.add(byKey.get(record.source_key));
      }
    }
    return recalled;
  }

  /** 事件 ID → 来源键，供记忆证据/交付快照使用。 */
  async sourceKeysForEventIds(eventIds) {
    const sources = await this.#eventSources(eventIds);
    const keys = [];
    for (const row of sources.values()) keys.push(row.source_key);
    return uniqueStrings(keys);
  }

  /**
   * 事件来源是否仍全部有效且版本一致。没有来源键的本地聊天视为当前。
   * 兼容旧调用：每次重新取基准；真实生成/交付必须使用 captureSnapshot +
   * snapshotIsCurrent，避免把检查时的新版本伪装成原始输入版本。
   * @param {string[]} eventIds
   */
  async isCurrentForEventIds(eventIds) {
    const keys = await this.sourceKeysForEventIds(eventIds);
    if (keys.length === 0) return true;
    const snapshot = await this.#hub.sourceSnapshot(keys);
    if (!snapshot?.ok) return false;
    const current = await this.#hub.sourceIsCurrent(snapshot.value);
    return Boolean(current?.ok && current.value?.current === true);
  }

  /** 记忆证据行：按 memory_id 取绑定时的来源版本。 */
  async #memoryEvidence(memoryIds) {
    const ids = uniqueStrings(memoryIds);
    const map = new Map();
    if (!ids.length) return map;
    for (const part of chunks(ids)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT memory_id, source_key, source_version
             FROM memory_evidence
            WHERE memory_id IN (${placeholders})`,
        )
        .all(...part);
      for (const row of rows) {
        if (!map.has(row.memory_id)) map.set(row.memory_id, []);
        map.get(row.memory_id).push({
          key: row.source_key,
          version: row.source_version,
        });
      }
    }
    return map;
  }

  /**
   * 在读取/生成前捕获依赖来源的原始版本。之后只做比较，不在提交/发送时重取
   * 基准。历史行携带非枚举 __sourceEventIds/__unitId，记忆行用 id 查证据。
   * 返回 {sources:[{key,version}], keys:[...]}；空依赖表示无外部来源（本地）。
   */
  async captureSnapshot({
    eventIds = [],
    historyRows = [],
    memoryRows = [],
    remoteMessages = [],
    artifactIds = [],
  } = {}) {
    const used = new Map();
    const add = (key, version) => {
      if (typeof key !== "string" || !key) return;
      const value = Number.isSafeInteger(version) && version > 0 ? version : 0;
      if (!used.has(key)) used.set(key, value);
      else used.set(key, Math.min(used.get(key), value));
    };
    const addEventSources = async (ids) => {
      const sources = await this.#eventSources(ids);
      for (const row of sources.values()) add(row.source_key, row.version);
    };

    await addEventSources(eventIds);
    const artifacts = uniqueStrings(
      (Array.isArray(artifactIds) ? artifactIds : []).filter(
        (id) => typeof id === "string" && id,
      ),
    );
    for (const part of chunks(artifacts)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT source_key, source_version FROM derived_sources
            WHERE artifact_id IN (${placeholders})`,
        )
        .all(...part);
      for (const row of rows) add(row.source_key, row.source_version);
    }
    const historyEventIds = [];
    const historyUnitIds = [];
    for (const row of Array.isArray(historyRows) ? historyRows : []) {
      const annotated = row.__sourceVersions;
      if (annotated && typeof annotated === "object") {
        for (const [key, version] of Object.entries(annotated)) add(key, version);
      }
      if (Array.isArray(row.__sourceEventIds)) historyEventIds.push(...row.__sourceEventIds);
      else if (row.source_event_id) historyEventIds.push(row.source_event_id);
      if (row.__unitId) historyUnitIds.push(row.__unitId);
    }
    await addEventSources(historyEventIds);
    const unitSources = await this.#unitSources(historyUnitIds);
    const nestedEventIds = [];
    for (const info of unitSources.values()) {
      try {
        const parsed = JSON.parse(info.source_ids_json ?? "[]");
        if (Array.isArray(parsed)) nestedEventIds.push(...parsed);
      } catch {
        // 无法解析的旧 turn 不制造来源；依赖缺失由调用方保守处理。
      }
    }
    await addEventSources(nestedEventIds);

    const memoryEvidence = await this.#memoryEvidence(
      (Array.isArray(memoryRows) ? memoryRows : []).map((row) => row.id),
    );
    for (const entries of memoryEvidence.values()) {
      for (const entry of entries) {
        const row = this.#storage.main
          .prepare("SELECT status, version FROM source_status WHERE source_key = ?")
          .get(entry.key);
        if (!row || row.status !== "active") add(entry.key, 0);
        else add(entry.key, entry.version);
      }
    }

    const remoteIds = [];
    for (const message of Array.isArray(remoteMessages) ? remoteMessages : []) {
      if (message?.messageId) remoteIds.push(String(message.messageId));
    }
    for (const part of chunks(uniqueStrings(remoteIds))) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT source_key, version, status
             FROM source_status
            WHERE platform_message_id IN (${placeholders})`,
        )
        .all(...part);
      for (const row of rows) add(row.source_key, row.status === "active" ? row.version : 0);
    }

    const sources = [...used.entries()]
      .map(([key, version]) => ({ key, version }))
      .sort((left, right) => left.key.localeCompare(right.key));
    return Object.freeze({
      sources,
      keys: sources.map((entry) => entry.key),
    });
  }

  /** 合并多个快照；同一来源取最小已用版本，任一旧版本都会使合并快照 stale。 */
  mergeSnapshots(...snapshots) {
    const used = new Map();
    for (const snapshot of snapshots) {
      for (const entry of snapshot?.sources ?? []) {
        if (!entry || typeof entry.key !== "string") continue;
        const version =
          Number.isSafeInteger(entry.version) && entry.version > 0 ? entry.version : 0;
        if (!used.has(entry.key)) used.set(entry.key, version);
        else used.set(entry.key, Math.min(used.get(entry.key), version));
      }
    }
    const sources = [...used.entries()]
      .map(([key, version]) => ({ key, version }))
      .sort((left, right) => left.key.localeCompare(right.key));
    return Object.freeze({ sources, keys: sources.map((entry) => entry.key) });
  }

  /** 只比较读取前快照，绝不重新取基准。 */
  async snapshotIsCurrent(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.sources)) return false;
    if (snapshot.sources.length === 0) return true;
    try {
      const current = await this.#hub.sourceIsCurrent(snapshot);
      return Boolean(current?.ok && current.value?.current === true);
    } catch (error) {
      this.#logger?.warn?.("来源快照复查失败", { message: error.message });
      return false;
    }
  }

  /** 输入代次：读取前快照里的最大有效版本；无来源为 0。 */
  inputVersionForSnapshot(snapshot) {
    let version = 0;
    for (const entry of snapshot?.sources ?? []) {
      if (Number.isSafeInteger(entry.version) && entry.version > version) {
        version = entry.version;
      }
    }
    return version;
  }

  /** 平台消息 ID → 年库事件 ID（感知/回忆使用同一 ID 域）。 */
  async resolveEventIdsForPlatformMessageIds(platformIds) {
    const ids = uniqueStrings((platformIds ?? []).map((value) => String(value)));
    const resolved = [];
    if (!ids.length) return resolved;
    for (const part of chunks(ids)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT platform_message_id, event_id, version
             FROM source_status
            WHERE platform_message_id IN (${placeholders})
            ORDER BY version DESC, updated_at DESC`,
        )
        .all(...part);
      for (const row of rows) {
        if (row.event_id) resolved.push(row.event_id);
      }
    }
    return uniqueStrings(resolved);
  }

  /**
   * 远端 OneBot 历史也必须过 route/来源门。无平台消息 ID、无 active 来源登记
   * 或受众不可读的记录一律丢弃（旧来源不明数据保守不注入）。
   */
  async filterRemoteHistory(access, messages) {
    if (!Array.isArray(messages) || messages.length === 0) return [];
    const ids = uniqueStrings(messages.map((message) => String(message?.messageId ?? "")));
    const rowsById = new Map();
    for (const part of chunks(ids)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = this.#storage.main
        .prepare(
          `SELECT platform_message_id, route_id, source_key, status, version, audience_json
             FROM source_status
            WHERE platform_message_id IN (${placeholders})
            ORDER BY version DESC, updated_at DESC`,
        )
        .all(...part);
      for (const row of rows) {
        if (!rowsById.has(row.platform_message_id)) {
          rowsById.set(row.platform_message_id, row);
        }
      }
    }
    const allowed = [];
    for (const message of messages) {
      const row = rowsById.get(String(message?.messageId ?? ""));
      if (!row || row.status !== "active" || row.route_id !== access.routeId) continue;
      if (!this.canRead(access, this.#activeRecord(row))) continue;
      allowed.push(message);
    }
    return allowed;
  }

  /**
   * 交付计划的 input_version：输入来源的最大代次；无来源为 0。
   * @param {string[]} eventIds
   */
  async inputVersionForEventIds(eventIds) {
    const sources = await this.#eventSources(eventIds);
    let version = 0;
    for (const row of sources.values()) {
      if (row.status === "active" && Number.isSafeInteger(row.version)) {
        version = Math.max(version, row.version);
      }
    }
    return version;
  }

  #legacyRecord(routeId) {
    const allowed = [routeId];
    return {
      audience: { kind: "private", routeIds: allowed },
      source: { status: "active", kind: "legacy_unknown" },
      legacyAllowedRouteIds: allowed,
    };
  }

  #activeRecord(row) {
    return {
      audience: parseAudienceJson(row.audience_json),
      source: { status: row.status, version: row.version, kind: "platform" },
    };
  }

  #attachSourceVersions(row, entries) {
    const versions = {};
    for (const entry of entries) {
      if (!entry || typeof entry.source_key !== "string") continue;
      if (!(entry.source_key in versions)) versions[entry.source_key] = entry.version;
      else versions[entry.source_key] = Math.min(versions[entry.source_key], entry.version);
    }
    Object.defineProperty(row, "__sourceVersions", {
      value: Object.freeze(versions),
      enumerable: false,
      configurable: true,
      writable: false,
    });
    return row;
  }

  #localOrLegacyRow(access, row) {
    if (access.route.platform === "local") {
      return row.route_id === access.routeId;
    }
    if (access.purpose === "admin_audit") return true;
    return false;
  }

  /**
   * 过滤 store_history 元数据行（不含正文）。返回原顺序的可读行。
   * 助手行继承所属 turn 的输入来源受众；任一来源失效/被撤即整行不可读。
   */
  async filterHistoryRows(access, rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const eventIds = rows
      .filter((row) => row.kind === "event")
      .map((row) => row.source_event_id);
    const unitIds = rows
      .filter((row) => row.kind === "delivery")
      .map((row) => row.unit_id);
    const eventSources = await this.#eventSources(eventIds);
    const unitSources = await this.#unitSources(unitIds);
    const recalledUnitIds = await this.#recalledUnitIds(rows, unitSources);
    const allowed = [];
    for (const row of rows) {
      if (row.kind === "legacy_history") {
        if (access.route.platform === "local" || access.purpose === "admin_audit") {
          if (row.route_id === null || row.route_id === access.routeId) {
            allowed.push(row);
          }
          continue;
        }
        if (row.route_id === access.routeId) {
          const record = this.#legacyRecord(row.route_id);
          if (this.canRead(access, record)) allowed.push(row);
        }
        continue;
      }
      if (row.kind === "event") {
        const source = eventSources.get(row.source_event_id);
        if (!source) {
          // 阶段1 留下的历史没有来源登记：只在原 route 内按已知范围兼容，
          // 不跨 route、不扩大共享；一旦登记来源就按来源状态判定。
          if (row.route_id && row.route_id === access.routeId) {
            allowed.push(row);
          } else if (this.#localOrLegacyRow(access, row)) {
            allowed.push(row);
          }
          continue;
        }
        if (this.canRead(access, this.#activeRecord(source))) {
          allowed.push(this.#attachSourceVersions(row, [source]));
        }
        continue;
      }
      if (row.kind === "delivery") {
        if (recalledUnitIds.has(row.unit_id)) continue;
        const sourceInfo = unitSources.get(row.unit_id);
        let sourceIds = [];
        try {
          sourceIds = JSON.parse(sourceInfo?.source_ids_json ?? "[]");
        } catch {
          sourceIds = [];
        }
        if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
          if (this.#localOrLegacyRow(access, row)) {
            allowed.push(row);
          } else {
            const record = this.#legacyRecord(row.route_id);
            if (row.route_id === access.routeId && this.canRead(access, record)) {
              allowed.push(row);
            }
          }
          continue;
        }
        const nested = await this.#eventSources(sourceIds);
        const records = [];
        let readable = sourceIds.length > 0;
        for (const eventId of sourceIds) {
          const source = nested.get(eventId);
          if (!source) {
            readable = false;
            break;
          }
          const record = this.#activeRecord(source);
          if (!this.canRead(access, record)) {
            readable = false;
            break;
          }
          records.push({ ...record, key: source.source_key });
        }
        if (!readable || records.length === 0) continue;
        const audience = intersectAudiences(records.map((record) => record.audience));
        if (audience.kind === "none") continue;
        const version = Math.max(...records.map((record) => record.source.version));
        if (
          this.canRead(access, {
            audience,
            source: { status: "active", version, kind: "platform" },
          })
        ) {
          allowed.push(
            this.#attachSourceVersions(
              row,
              records.map((record) => ({
                source_key: record.key,
                version: record.source.version,
              })),
            ),
          );
        }
      }
    }
    return allowed;
  }

  /**
   * 过滤记忆元数据行（不解析正文）。候选/待确认仅限管理员审计；
   * 无来源的旧记忆只在原 memory key 范围内保守保留。
   */
  async filterMemoryRows(access, rows, { scopeKeys = [] } = {}) {
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const scopes = new Set(uniqueStrings(scopeKeys));
    const allowed = [];
    for (const row of rows) {
      const status = row.status ?? "confirmed";
      if (status === "deleted") continue;
      if (status === "confirmed") {
        const record = {
          audience: parseAudienceJson(row.audience_json),
          source: { status: "confirmed", version: row.version },
        };
        if (this.canRead(access, record)) allowed.push(row);
        continue;
      }
      if (access.purpose === "admin_audit") {
        allowed.push(row);
        continue;
      }
      if (status === "candidate") {
        const audience = parseAudienceJson(row.audience_json);
        if (audience.kind === "none" && scopes.has(row.key)) allowed.push(row);
      }
      // retracted_pending 只在管理员审计或明确的新证据恢复后（status 变 confirmed）出现。
    }
    return allowed;
  }
}
