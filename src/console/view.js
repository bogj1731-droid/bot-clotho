import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { redactSecrets } from "../adapters/shared.js";
import { identityKey } from "../core/keys.js";
import { loadPersonaSnapshot } from "../persona/loader.js";

/**
 * 控制台视图专用错误：带 HTTP 语义，server.js 只在 /api/console 与
 * /api/ledger* 边界把它转换成 {error,code}。
 */
export class ConsoleViewError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = "ConsoleViewError";
    this.status = status;
    this.code = code;
  }
}

const SECTION_LIMIT = 50;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * 调用真实服务并只提取 ok(value)。缺服务、抛错、ok:false 都视为不可用，
 * 由调用方显式标注 capabilities，而不是伪造成功数据。
 */
async function settle(fn) {
  if (typeof fn !== "function") return null;
  try {
    const result = await fn();
    if (result && typeof result === "object" && result.ok === false) return null;
    if (result && typeof result === "object" && result.ok === true) {
      return result.value ?? null;
    }
    return result ?? null;
  } catch {
    return null;
  }
}

function unavailable(reason) {
  return { available: false, items: [], detail: null, reason };
}

function optionalString(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !value.trim()) {
    throw new ConsoleViewError(400, "INVALID_QUERY", `${field} 必须是非空字符串`);
  }
  return value.trim();
}

function parseLimit(value) {
  if (value === undefined || value === null || value === "") return DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    throw new ConsoleViewError(400, "INVALID_QUERY", `limit 必须是 1..${MAX_LIMIT} 的整数`);
  }
  return limit;
}

function parseTimestamp(value, field) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) {
    const number = Number(text);
    if (Number.isSafeInteger(number)) return number;
  }
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new ConsoleViewError(400, "INVALID_QUERY", `${field} 必须是毫秒时间戳或可解析时间`);
  }
  return parsed;
}

function parseRouteKey(routeId) {
  try {
    const tuple = JSON.parse(routeId);
    if (
      Array.isArray(tuple) &&
      tuple.length === 5 &&
      tuple.every((item) => typeof item === "string" && item)
    ) {
      return tuple;
    }
  } catch {
    // 非法路由键按未登记处理。
  }
  return null;
}

const PAGE_DEFAULT_LIMIT = 20;
const PAGE_MAX_LIMIT = 50;
const PAGE_QUERY_MAX_CHARS = 200;
const CURSOR_SECRET = randomBytes(32);

function parsePageLimit(value) {
  if (value === undefined || value === null || value === "") return PAGE_DEFAULT_LIMIT;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX_LIMIT) {
    throw new ConsoleViewError(
      400,
      "INVALID_QUERY",
      `limit 必须是 1..${PAGE_MAX_LIMIT} 的整数`,
    );
  }
  return limit;
}

function parsePageKind(value) {
  if (value === undefined || value === null || value === "") return "person";
  const kind = String(value).trim();
  if (kind === "person" || kind === "group") return kind;
  throw new ConsoleViewError(400, "INVALID_QUERY", "kind 只能是 person 或 group");
}

function parseSearchQuery(value) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new ConsoleViewError(400, "INVALID_QUERY", "q 必须是字符串");
  }
  const normalized = value.trim();
  if (normalized.length > PAGE_QUERY_MAX_CHARS) {
    throw new ConsoleViewError(
      400,
      "INVALID_QUERY",
      `q 不能超过 ${PAGE_QUERY_MAX_CHARS} 个字符`,
    );
  }
  return normalized;
}

function encodeCursor(payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", CURSOR_SECRET).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function decodeCursor(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ConsoleViewError(400, "INVALID_CURSOR", "游标无效或已过期，请重新查询");
  }
  const parts = value.trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ConsoleViewError(400, "INVALID_CURSOR", "游标无效或已过期，请重新查询");
  }
  const [body, signature] = parts;
  const expected = createHmac("sha256", CURSOR_SECRET).update(body).digest();
  let actual;
  try {
    actual = Buffer.from(signature, "base64url");
  } catch {
    throw new ConsoleViewError(400, "INVALID_CURSOR", "游标无效或已过期，请重新查询");
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new ConsoleViewError(400, "INVALID_CURSOR", "游标无效或已过期，请重新查询");
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new ConsoleViewError(400, "INVALID_CURSOR", "游标无效或已过期，请重新查询");
  }
  if (
    !payload ||
    payload.v !== 1 ||
    !Number.isInteger(payload.offset) ||
    payload.offset < 0
  ) {
    throw new ConsoleViewError(400, "INVALID_CURSOR", "游标无效或已过期，请重新查询");
  }
  return payload;
}

function scopeFingerprint(routeIds) {
  return createHash("sha256")
    .update([...routeIds].sort().join("\n"))
    .digest("base64url")
    .slice(0, 16);
}

function genericPersonaWarnings(messages) {
  const warnings = [];
  const seen = new Set();
  for (const message of messages) {
    const text = String(message ?? "");
    if (!text) continue;
    let generic;
    if (text.includes("已回退内置人格")) {
      generic = "人格包不可用，已回退内置人格";
    } else if (text.includes("persona.overrides 不可用")) {
      generic = "人格覆盖不可用，已忽略覆盖";
    } else {
      generic = "人格配置告警";
    }
    if (!seen.has(generic)) {
      seen.add(generic);
      warnings.push(generic);
    }
  }
  return warnings;
}

/**
 * 控制台只读视图。所有数据来自已有权威（配置、SQLite routes/identities/
 * platform_links/source_status、Ledger、ReadGate、恢复治理门），不建新表。
 * 管理时间线使用 ReadGate 的显式 admin_audit access（仅服务端 Bearer 管理
 * 入口可调用），仍按真实 route/受众/版本与撤回墓碑逐事件判定，不伪造
 * public 来源，也不让已删除正文复活。
 */
export function createConsoleView({
  getConfig,
  storage = null,
  ledger = null,
  readGate = null,
  restoreGate = null,
  rhythm = null,
  budget = null,
  actions = null,
  debugSessions = null,
  backupManager = null,
  extensions = {},
  now = Date.now,
} = {}) {
  function readConfig() {
    try {
      return getConfig?.() ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 真实可审计 route → 显式 admin_audit access。读取全 route 列表只是候选，
   * 只有 ReadGate 实际构造出 access 且未被恢复治理阻断的 route 才可用；
   * 阻断/非法 route 直接从准入集合剔除，而不是先查正文再过滤。
   */
  function auditedRoutes() {
    const map = new Map();
    if (!storage?.main || !readGate) return map;
    const rows = storage.main
      .prepare(
        `SELECT id, platform, namespace, bot_account_id, kind, external_id
           FROM routes
          ORDER BY platform, namespace, external_id`,
      )
      .all();
    for (const row of rows) {
      const route = {
        platform: row.platform,
        namespace: row.namespace,
        botAccountId: row.bot_account_id,
        conversationType: row.kind,
        conversationId: row.external_id,
      };
      let access = null;
      try {
        access = readGate.adminAuditAccess?.({ route }) ?? null;
      } catch {
        access = null;
      }
      if (access) map.set(row.id, access);
    }
    return map;
  }

  function retractionMap(eventIds) {
    const map = new Map();
    if (!storage?.main || eventIds.length === 0) return map;
    const placeholders = eventIds.map(() => "?").join(", ");
    const rows = storage.main
      .prepare(
        `SELECT event_id, status FROM source_status
         WHERE event_id IN (${placeholders})
         ORDER BY version DESC, updated_at DESC`,
      )
      .all(...eventIds);
    for (const row of rows) {
      if (!map.has(row.event_id)) map.set(row.event_id, row.status);
    }
    return map;
  }

  function toItem(row, retractions) {
    const status = retractions.get(row.eventId);
    const retracted = Boolean(status && status !== "active" && status !== "confirmed");
    return {
      id: row.eventId,
      routeId: row.routeId,
      userId: row.senderId ?? null,
      occurredAt: row.occurredAt,
      role: row.direction === "out" ? "assistant" : "user",
      source: row.metadata?.source ?? row.route?.platform ?? row.kind ?? null,
      body: retracted ? null : (row.text ?? null),
      retracted,
    };
  }

  async function gatherLedger(query = {}) {
    if (!storage?.main || !ledger || !readGate || !restoreGate) {
      throw new ConsoleViewError(
        503,
        "LEDGER_UNAVAILABLE",
        "管理时间线读取门或账本未装配",
      );
    }
    if (restoreGate.isBusinessReadEnabled?.() !== true) {
      throw new ConsoleViewError(
        503,
        "RECOVERY_GATE_CLOSED",
        "恢复治理尚未完成，管理时间线暂不可读",
      );
    }
    const limit = parseLimit(query.limit);
    const routeId = optionalString(query.routeId, "routeId");
    const cursor = optionalString(query.cursor, "cursor");
    const from = parseTimestamp(query.from, "from");
    const to = parseTimestamp(query.to, "to");
    if (from !== undefined && to !== undefined && from > to) {
      throw new ConsoleViewError(400, "INVALID_QUERY", "from 不能晚于 to");
    }
    const accesses = auditedRoutes();
    // 先校验调用者指定的 routeId，再决定是否有可读路由；拒绝不回退成空页。
    if (routeId && !accesses.has(routeId)) {
      throw new ConsoleViewError(400, "INVALID_QUERY", "routeId 未登记或当前不可读");
    }
    const allowed = [...accesses.keys()];
    if (allowed.length === 0) return { items: [], nextCursor: null };

    let senderLinkId;
    const userId = optionalString(query.userId, "userId");
    if (userId) {
      if (routeId) {
        const tuple = parseRouteKey(routeId);
        if (!tuple) {
          throw new ConsoleViewError(400, "INVALID_QUERY", "routeId 不是稳定路由键");
        }
        senderLinkId = identityKey({
          platform: tuple[0],
          namespace: tuple[1],
          externalId: userId,
        });
      } else {
        const links = storage.main
          .prepare(
            "SELECT id FROM platform_links WHERE external_id = ? AND status = 'active' LIMIT 3",
          )
          .all(userId);
        if (links.length === 0) return { items: [], nextCursor: null };
        if (links.length > 1) {
          throw new ConsoleViewError(
            400,
            "INVALID_QUERY",
            "userId 对应多个身份，请同时提供 routeId",
          );
        }
        senderLinkId = links[0].id;
      }
    }

    const result = await ledger.query(
      { routeIds: allowed },
      {
        routeKey: routeId,
        senderLinkId,
        from,
        to,
        cursor,
        limit,
        // 逐事件在加载正文/分页截断前判定：墓碑只占位，拒绝项不读正文。
        authorize: (meta) => {
          const access = accesses.get(meta.routeId);
          if (!access) return false;
          const visibility = readGate.adminAuditEventVisibility?.(
            access,
            meta.eventId,
          );
          if (visibility === "body") return true;
          if (visibility === "tombstone") return "tombstone";
          return false;
        },
      },
    );
    if (!result?.ok) {
      const code = result?.code ?? "INVALID_QUERY";
      const status = code === "INVALID_CURSOR" || code === "INVALID_QUERY" ? 400 : 503;
      throw new ConsoleViewError(status, code, result?.message ?? "账本查询失败");
    }
    const rows = result.value?.items ?? [];
    const retractions = retractionMap(rows.map((row) => row.eventId));
    return {
      items: rows.map((row) => toItem(row, retractions)),
      nextCursor: result.value?.nextCursor ?? null,
    };
  }

  function requireReadAssembly({ ledgerRequired = false } = {}) {
    if (!storage?.main || !readGate || !restoreGate) {
      throw new ConsoleViewError(
        503,
        "CONSOLE_DATA_UNAVAILABLE",
        "控制台数据服务未装配",
      );
    }
    if (ledgerRequired && !ledger) {
      throw new ConsoleViewError(503, "LEDGER_UNAVAILABLE", "账本未装配");
    }
    if (restoreGate.isBusinessReadEnabled?.() !== true) {
      throw new ConsoleViewError(
        503,
        "RECOVERY_GATE_CLOSED",
        "恢复治理尚未完成，控制台暂不可读",
      );
    }
  }

  function consoleNotFound() {
    return new ConsoleViewError(404, "NOT_FOUND", "记录不存在或当前不可读");
  }

  function routeFromRow(row) {
    return {
      platform: row.platform,
      namespace: row.namespace,
      botAccountId: row.bot_account_id,
      conversationType: row.kind,
      conversationId: row.external_id,
    };
  }

  /**
   * 目录/上下文与活动详情共用的授权 route 集合。Rows 只是候选；没有
   * ReadGate 实际构造出的 admin_audit access 的 route 一律不进入。
   */
  function auditedRouteEntries() {
    if (!storage?.main || !readGate) return [];
    const rows = storage.main
      .prepare(
        `SELECT id, platform, namespace, bot_account_id, kind, external_id, enabled
           FROM routes
          ORDER BY id`,
      )
      .all();
    const entries = [];
    for (const row of rows) {
      const route = routeFromRow(row);
      let access = null;
      try {
        access = readGate.adminAuditAccess?.({ route }) ?? null;
      } catch {
        access = null;
      }
      if (access) entries.push({ row, access, route });
    }
    entries.sort((left, right) => left.row.id.localeCompare(right.row.id));
    return entries;
  }

  function readIdentities(identityId = null) {
    const statement = identityId
      ? storage.main.prepare(
          `SELECT id, status, version FROM identities
            WHERE id = ? AND status <> 'deleted'
            LIMIT 1`,
        )
      : storage.main.prepare(
          `SELECT id, status, version FROM identities
            WHERE status <> 'deleted'
            ORDER BY id`,
        );
    const rows = identityId ? statement.all(identityId) : statement.all();
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      version: row.version,
    }));
  }

  function readActiveLinks(identityId = null) {
    const statement = identityId
      ? storage.main.prepare(
          `SELECT id, identity_id, platform, namespace, external_id
             FROM platform_links
            WHERE identity_id = ? AND status = 'active'
            ORDER BY platform, namespace, external_id, id`,
        )
      : storage.main.prepare(
          `SELECT id, identity_id, platform, namespace, external_id
             FROM platform_links
            WHERE status = 'active'
            ORDER BY identity_id, platform, namespace, external_id, id`,
        );
    const rows = identityId ? statement.all(identityId) : statement.all();
    return rows.map((row) => ({
      id: row.id,
      identityId: row.identity_id,
      platform: row.platform,
      namespace: row.namespace,
      externalId: row.external_id,
    }));
  }

  function linkRouteKey(platform, namespace, externalId) {
    return `${platform}\u0000${namespace}\u0000${externalId}`;
  }

  function privateRoutesByKey(entries) {
    const map = new Map();
    for (const entry of entries) {
      if (entry.row.kind !== "private") continue;
      const key = linkRouteKey(
        entry.row.platform,
        entry.row.namespace,
        entry.row.external_id,
      );
      const list = map.get(key);
      if (list) list.push(entry);
      else map.set(key, [entry]);
    }
    return map;
  }

  /**
   * 人物进入群上下文的证据只来自 event_locator 的真实 sender_link：
   * 同时接受 link.id 与稳定三元组两种历史写法，不推断群成员。
   */
  function evidenceForLinks(links) {
    const evidence = new Map();
    if (!storage?.main || links.length === 0) return evidence;
    const owners = new Map();
    for (const link of links) {
      const keys = [
        link.id,
        identityKey({
          platform: link.platform,
          namespace: link.namespace,
          externalId: link.externalId,
        }),
      ];
      for (const key of keys) {
        if (typeof key !== "string" || !key) continue;
        const list = owners.get(key);
        if (list) list.push(link.id);
        else owners.set(key, [link.id]);
      }
    }
    const keys = [...owners.keys()];
    for (let start = 0; start < keys.length; start += 400) {
      const chunk = keys.slice(start, start + 400);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = storage.main
        .prepare(
          `SELECT DISTINCT route_id, sender_link_id
             FROM event_locator
            WHERE sender_link_id IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) {
        for (const linkId of owners.get(row.sender_link_id) ?? []) {
          let routes = evidence.get(linkId);
          if (!routes) {
            routes = new Set();
            evidence.set(linkId, routes);
          }
          routes.add(row.route_id);
        }
      }
    }
    return evidence;
  }

  function privateScopeKey(row, externalId, config) {
    const linked = config?.identityLinks?.[`${row.platform}:${externalId}`];
    const value = typeof linked === "string" ? linked.trim() : "";
    if (value) return JSON.stringify(["identity-memory", value]);
    return JSON.stringify(["private-memory", row.platform, externalId]);
  }

  function groupScopeKey(row) {
    return JSON.stringify(["group-memory", row.platform, row.external_id]);
  }

  function contextsForIdentity(links, entriesById, privateIndex, evidence, config) {
    const items = new Map();
    for (const link of links) {
      const privateKey = linkRouteKey(link.platform, link.namespace, link.externalId);
      for (const entry of privateIndex.get(privateKey) ?? []) {
        const contextId = JSON.stringify([entry.row.id, link.id]);
        items.set(contextId, {
          contextId,
          kind: "private",
          displayLabel: link.externalId,
          routeId: entry.row.id,
          scopeKey: privateScopeKey(entry.row, link.externalId, config),
          platform: entry.row.platform,
          namespace: entry.row.namespace,
          botAccountId: entry.row.bot_account_id,
          linkId: link.id,
          userId: link.externalId,
        });
      }
      for (const routeId of evidence.get(link.id) ?? []) {
        const entry = entriesById.get(routeId);
        if (!entry) continue;
        if (entry.row.kind !== "group" && entry.row.kind !== "qzone_thread") continue;
        const contextId = JSON.stringify([entry.row.id, link.id]);
        if (items.has(contextId)) continue;
        items.set(contextId, {
          contextId,
          kind: entry.row.kind,
          displayLabel: entry.row.external_id || entry.row.id,
          routeId: entry.row.id,
          scopeKey: entry.row.kind === "group" ? groupScopeKey(entry.row) : null,
          platform: entry.row.platform,
          namespace: entry.row.namespace,
          botAccountId: entry.row.bot_account_id,
          linkId: link.id,
          userId: link.externalId,
        });
      }
    }
    return [...items.values()].sort((left, right) =>
      left.contextId.localeCompare(right.contextId),
    );
  }

  function buildPersonGraph(identityId = null) {
    const identities = readIdentities(identityId);
    const entries = auditedRouteEntries();
    const links = readActiveLinks(identityId);
    const linksByIdentity = new Map();
    for (const link of links) {
      const list = linksByIdentity.get(link.identityId);
      if (list) list.push(link);
      else linksByIdentity.set(link.identityId, [link]);
    }
    const evidence = evidenceForLinks(links);
    const privateIndex = privateRoutesByKey(entries);
    const entriesById = new Map(entries.map((entry) => [entry.row.id, entry]));
    const config = readConfig();
    const contextsByIdentity = new Map();
    for (const identity of identities) {
      contextsByIdentity.set(
        identity.id,
        contextsForIdentity(
          linksByIdentity.get(identity.id) ?? [],
          entriesById,
          privateIndex,
          evidence,
          config,
        ),
      );
    }
    return { identities, linksByIdentity, contextsByIdentity, entries };
  }

  function directoryTextMatches(query, parts) {
    const needle = query.toLowerCase();
    return parts.some(
      (part) => typeof part === "string" && part.toLowerCase().includes(needle),
    );
  }

  function cursorOffset(cursor, expected) {
    if (!cursor) return 0;
    for (const [key, value] of Object.entries(expected)) {
      if ((cursor[key] ?? null) !== (value ?? null)) {
        throw new ConsoleViewError(
          400,
          "INVALID_CURSOR",
          "游标与当前查询或授权不一致，请重新查询",
        );
      }
    }
    return cursor.offset;
  }

  function readRouteRow(routeId) {
    return (
      storage.main
        .prepare(
          `SELECT id, platform, namespace, bot_account_id, kind, external_id, enabled
             FROM routes WHERE id = ?`,
        )
        .get(routeId) ?? null
    );
  }

  function latestSourceStatus(eventId) {
    const row = storage.main
      .prepare(
        `SELECT status FROM source_status
          WHERE event_id = ?
          ORDER BY version DESC, updated_at DESC
          LIMIT 1`,
      )
      .get(eventId);
    return row?.status ?? null;
  }

  function externalIdForLinkValue(linkValue) {
    if (typeof linkValue !== "string" || !linkValue) return null;
    try {
      const tuple = JSON.parse(linkValue);
      if (
        Array.isArray(tuple) &&
        tuple.length === 3 &&
        typeof tuple[2] === "string" &&
        tuple[2]
      ) {
        return tuple[2];
      }
    } catch {
      // 历史 sender_link_id 也可能是 platform_links.id。
    }
    const row = storage.main
      .prepare("SELECT external_id FROM platform_links WHERE id = ? LIMIT 1")
      .get(linkValue);
    return typeof row?.external_id === "string" ? row.external_id : null;
  }

  function tombstoneDirection(locator, eventId) {
    try {
      if (typeof storage?.year !== "function") return null;
      const yearDb = storage.year(locator.year);
      const row = yearDb
        ?.prepare?.("SELECT direction FROM events WHERE id = ?")
        .get(eventId);
      return row?.direction ?? null;
    } catch {
      return null;
    }
  }

  /**
   * 只返回已有合法关联的 delivery 白名单字段。绝不查询 payload_json：
   * 出站正文不因活动详情再次暴露。
   */
  function deliveriesForEvent(eventId, routeId) {
    const escaped = eventId.replace(/[\\%_]/g, (character) => `\\${character}`);
    const rows = storage.main
      .prepare(
        `SELECT du.id AS unit_id, du.kind, du.status, t.source_ids_json
           FROM delivery_units du
           JOIN delivery_plans dp ON dp.id = du.plan_id
           JOIN turns t ON t.id = dp.turn_id
          WHERE dp.route_id = ? AND t.source_ids_json LIKE ? ESCAPE '\\'
          ORDER BY dp.created_at ASC, du.plan_id ASC, du.ordinal ASC`,
      )
      .all(routeId, `%${escaped}%`);
    const units = [];
    for (const row of rows) {
      let sourceIds;
      try {
        sourceIds = JSON.parse(row.source_ids_json ?? "[]");
      } catch {
        continue;
      }
      if (!Array.isArray(sourceIds) || !sourceIds.includes(eventId)) continue;
      const attempts = storage.main
        .prepare(
          `SELECT attempt_no, status, error_code
             FROM delivery_attempts
            WHERE unit_id = ?
            ORDER BY attempt_no`,
        )
        .all(row.unit_id)
        .map((attempt) => ({
          attemptNo: attempt.attempt_no,
          status: attempt.status,
          ...(attempt.error_code ? { errorCode: attempt.error_code } : {}),
        }));
      units.push({
        id: row.unit_id,
        kind: row.kind,
        status: row.status,
        attempts,
      });
    }
    return units;
  }

  return {
    async runtime() {
      const rhythmValue = await settle(() => rhythm?.current?.());
      const budgetValue = await settle(() => budget?.summary?.());
      const actionsValue = await settle(() => actions?.status?.());
      const debugValue = await settle(() => debugSessions?.status?.());
      const backupValue = await settle(() => backupManager?.status?.());
      const storageReady = Boolean(storage?.main);
      return {
        ok: true,
        available: true,
        rhythm: rhythmValue,
        budget: budgetValue,
        actions: actionsValue,
        debug: debugValue,
        backup: backupValue,
        capabilities: {
          rhythm: {
            available: rhythmValue !== null,
            reason: rhythmValue === null ? "rhythm 服务未装配或不可用" : null,
          },
          budget: {
            available: budgetValue !== null,
            reason: budgetValue === null ? "budget 服务未装配或不可用" : null,
          },
          actions: {
            available: actionsValue !== null,
            reason: actionsValue === null ? "actions 服务未装配或不可用" : null,
          },
          debug: {
            available: debugValue !== null,
            reason: debugValue === null ? "debug 服务未装配或不可用" : null,
          },
          backup: {
            available: backupValue !== null,
            reason: backupValue === null ? "备份 manager 未装配或不可用" : null,
          },
          console: {
            available: storageReady,
            reason: storageReady ? null : "SQLite 存储未装配，身份/群视图不可用",
          },
          offsite: {
            available: false,
            reason: "异地外发未配置（阶段8非目标）",
          },
        },
      };
    },

    async sections() {
      let identities;
      let groups;
      if (!storage?.main) {
        identities = unavailable("SQLite 存储未装配");
        groups = unavailable("SQLite 存储未装配");
      } else {
        try {
          const rows = storage.main
            .prepare(
              `SELECT id, status, version FROM identities
               WHERE status <> 'deleted'
               ORDER BY created_at DESC, id ASC LIMIT ?`,
            )
            .all(SECTION_LIMIT);
          const linkStatement = storage.main.prepare(
            `SELECT platform, namespace, external_id FROM platform_links
             WHERE identity_id = ? AND status = 'active'
             ORDER BY platform, namespace, external_id LIMIT 20`,
          );
          identities = {
            available: true,
            items: rows.map((row) => ({
              id: row.id,
              status: row.status,
              version: row.version,
              links: linkStatement.all(row.id).map((link) => ({
                platform: link.platform,
                namespace: link.namespace,
                externalId: link.external_id,
              })),
            })),
            detail: { count: rows.length, limit: SECTION_LIMIT, truncated: rows.length === SECTION_LIMIT },
            reason: null,
          };
        } catch (error) {
          identities = unavailable(`身份读取失败：${error?.message ?? "未知错误"}`);
        }
        try {
          const rows = storage.main
            .prepare(
              `SELECT id, platform, namespace, bot_account_id, external_id, enabled
               FROM routes WHERE kind = 'group'
               ORDER BY platform, namespace, external_id LIMIT ?`,
            )
            .all(SECTION_LIMIT);
          groups = {
            available: true,
            items: rows.map((row) => ({
              routeId: row.id,
              platform: row.platform,
              namespace: row.namespace,
              botAccountId: row.bot_account_id,
              conversationId: row.external_id,
              enabled: row.enabled === 1,
            })),
            detail: { count: rows.length, limit: SECTION_LIMIT, truncated: rows.length === SECTION_LIMIT },
            reason: null,
          };
        } catch (error) {
          groups = unavailable(`群读取失败：${error?.message ?? "未知错误"}`);
        }
      }

      const personaConfig = readConfig()?.persona;
      let persona;
      if (!personaConfig || typeof personaConfig !== "object") {
        persona = unavailable("配置未提供 persona");
      } else {
        const preferences = Array.isArray(personaConfig.preferences)
          ? personaConfig.preferences
          : [];
        const opinions = Array.isArray(personaConfig.opinions)
          ? personaConfig.opinions
          : [];
        persona = {
          available: true,
          items: [
            ...preferences.map((text, index) => ({ id: `preference-${index}`, kind: "preference", text })),
            ...opinions.map((text, index) => ({ id: `opinion-${index}`, kind: "opinion", text })),
          ],
          detail: {
            name: personaConfig.name,
            package: personaConfig.package,
            preferences: preferences.length,
            opinions: opinions.length,
            overrides: Object.keys(personaConfig.overrides ?? {}).length,
          },
          reason: null,
        };
      }

      const candidates =
        extensions && typeof extensions === "object" ? Object.entries(extensions) : [];
      let extensionSection;
      if (candidates.length === 0) {
        extensionSection = unavailable("扩展状态未装配");
      } else {
        const items = [];
        for (const [id, source] of candidates) {
          let available = false;
          let detail = null;
          try {
            if (typeof source === "function") {
              detail = (await source()) ?? null;
              available = true;
            } else if (source && typeof source === "object") {
              available = true;
              if (typeof source.status === "function") {
                detail = (await source.status()) ?? null;
              } else if ("detail" in source) {
                detail = source.detail ?? null;
              }
            }
          } catch (error) {
            available = false;
            detail = { error: error?.message ?? "不可用" };
          }
          items.push({ id, available, detail: redactSecrets(detail) });
        }
        extensionSection = {
          available: true,
          items,
          detail: { count: items.length, capturedAt: now() },
          reason: null,
        };
      }

      return {
        identities,
        groups,
        persona,
        extensions: extensionSection,
      };
    },

    async ledgerPage(query = {}) {
      return gatherLedger(query);
    },

    async ledgerExport(query = {}) {
      return gatherLedger(query);
    },

    async objects(query = {}) {
      requireReadAssembly();
      const kind = parsePageKind(query.kind);
      const q = parseSearchQuery(query.q);
      const limit = parsePageLimit(query.limit);
      const cursor =
        query.cursor === undefined || query.cursor === null
          ? null
          : decodeCursor(query.cursor);

      const entries = auditedRouteEntries();
      const scope = scopeFingerprint(entries.map((entry) => entry.row.id));
      let all;
      if (kind === "person") {
        const graph = buildPersonGraph();
        all = [];
        for (const identity of graph.identities) {
          const links = graph.linksByIdentity.get(identity.id) ?? [];
          const contexts = graph.contextsByIdentity.get(identity.id) ?? [];
          // 没有至少一个当前授权上下文的身份不进入目录，避免用身份总数冒充。
          if (contexts.length === 0) continue;
          if (
            q &&
            !directoryTextMatches(q, [
              identity.id,
              identity.status,
              ...links.flatMap((link) => [
                link.externalId,
                link.platform,
                link.namespace,
              ]),
            ])
          ) {
            continue;
          }
          all.push({
            objectId: identity.id,
            kind: "person",
            displayLabel: identity.id,
            status: identity.status,
          });
        }
      } else {
        all = entries
          .filter((entry) => entry.row.kind === "group")
          .filter(
            (entry) =>
              !q ||
              directoryTextMatches(q, [
                entry.row.id,
                entry.row.external_id,
                entry.row.platform,
                entry.row.namespace,
              ]),
          )
          .map((entry) => ({
            objectId: entry.row.id,
            kind: "group",
            displayLabel: entry.row.external_id || entry.row.id,
            status: entry.row.enabled === 1 ? "enabled" : "disabled",
          }));
      }

      const offset = cursorOffset(cursor, { t: "objects", kind, q, scope });
      if (offset > all.length) {
        throw new ConsoleViewError(400, "INVALID_CURSOR", "游标已失效，请重新查询");
      }
      const items = all.slice(offset, offset + limit);
      const nextCursor =
        offset + limit < all.length
          ? encodeCursor({
              v: 1,
              t: "objects",
              kind,
              q,
              scope,
              offset: offset + limit,
            })
          : null;
      return { items, nextCursor };
    },

    async contexts(objectId, query = {}) {
      requireReadAssembly();
      const id = optionalString(objectId, "objectId");
      const kind = parsePageKind(query.kind);
      const limit = parsePageLimit(query.limit);
      const cursor =
        query.cursor === undefined || query.cursor === null
          ? null
          : decodeCursor(query.cursor);

      let items;
      let entries;
      if (kind === "group") {
        entries = auditedRouteEntries();
        const entry = entries.find(
          (candidate) =>
            candidate.row.id === id && candidate.row.kind === "group",
        );
        if (!entry) throw consoleNotFound();
        items = [
          {
            contextId: entry.row.id,
            kind: "group",
            displayLabel: entry.row.external_id || entry.row.id,
            routeId: entry.row.id,
            scopeKey: groupScopeKey(entry.row),
            platform: entry.row.platform,
            namespace: entry.row.namespace,
            botAccountId: entry.row.bot_account_id,
          },
        ];
      } else {
        const graph = buildPersonGraph(id);
        if (!graph.identities[0]) throw consoleNotFound();
        items = graph.contextsByIdentity.get(id) ?? [];
        if (items.length === 0) throw consoleNotFound();
        entries = graph.entries;
      }

      const scope = scopeFingerprint(entries.map((entry) => entry.row.id));
      const offset = cursorOffset(cursor, { t: "contexts", kind, objectId: id, scope });
      if (offset > items.length) {
        throw new ConsoleViewError(400, "INVALID_CURSOR", "游标已失效，请重新查询");
      }
      const page = items.slice(offset, offset + limit);
      const nextCursor =
        offset + limit < items.length
          ? encodeCursor({
              v: 1,
              t: "contexts",
              kind,
              objectId: id,
              scope,
              offset: offset + limit,
            })
          : null;
      return { items: page, nextCursor };
    },

    async activity(recordId) {
      requireReadAssembly({ ledgerRequired: true });
      const eventId = optionalString(recordId, "recordId");
      const locator = storage.main
        .prepare(
          `SELECT event_id, year, local_seq, route_id, sender_link_id,
                  occurred_at, process_state
             FROM event_locator
            WHERE event_id = ?`,
        )
        .get(eventId);
      if (!locator) throw consoleNotFound();

      const initialRoute = readRouteRow(locator.route_id);
      if (!initialRoute) throw consoleNotFound();
      const initialAccess =
        readGate.adminAuditAccess?.({ route: routeFromRow(initialRoute) }) ??
        null;
      if (!initialAccess) throw consoleNotFound();
      const initialVisibility = readGate.adminAuditEventVisibility?.(
        initialAccess,
        eventId,
      );
      if (initialVisibility !== "body" && initialVisibility !== "tombstone") {
        throw consoleNotFound();
      }

      // 墓碑绝不调用 ledger.get；只有元数据授权为正文才加载正文。
      let row = null;
      if (initialVisibility === "body") {
        const result = await ledger.get(eventId, {
          routeIds: [locator.route_id],
        });
        if (!result?.ok) {
          const code = result?.code ?? "LEDGER_READ_FAILED";
          if (
            code === "ACCESS_DENIED" ||
            code === "INVALID_EVENT_ID" ||
            code === "INVALID_QUERY"
          ) {
            throw consoleNotFound();
          }
          throw new ConsoleViewError(503, code, result?.message ?? "活动读取失败");
        }
        row = result.value ?? null;
        if (!row) throw consoleNotFound();
        if (row.routeId !== locator.route_id) throw consoleNotFound();
      }

      // 返回前按当前恢复门/route/来源状态复查；期间变墓碑则丢弃正文。
      requireReadAssembly({ ledgerRequired: true });
      const currentRoute = readRouteRow(locator.route_id);
      if (!currentRoute) throw consoleNotFound();
      const currentAccess =
        readGate.adminAuditAccess?.({ route: routeFromRow(currentRoute) }) ??
        null;
      if (!currentAccess) throw consoleNotFound();
      const currentVisibility = readGate.adminAuditEventVisibility?.(
        currentAccess,
        eventId,
      );
      if (currentVisibility !== "body" && currentVisibility !== "tombstone") {
        throw consoleNotFound();
      }
      const visible = currentVisibility === "tombstone" ? null : row;
      const sourceStatus = latestSourceStatus(eventId);
      const retracted =
        currentVisibility === "tombstone" ||
        Boolean(
          sourceStatus &&
            sourceStatus !== "active" &&
            sourceStatus !== "confirmed",
        );
      const direction =
        visible?.direction ??
        (retracted ? tombstoneDirection(locator, eventId) : null);

      return {
        item: {
          id: eventId,
          recordId: eventId,
          routeId: locator.route_id,
          userId:
            visible?.senderId ??
            externalIdForLinkValue(locator.sender_link_id) ??
            null,
          occurredAt: visible?.occurredAt ?? locator.occurred_at ?? null,
          role:
            direction === "out"
              ? "assistant"
              : direction === "in"
                ? "user"
                : null,
          source:
            visible?.metadata?.source ??
            visible?.route?.platform ??
            initialRoute.platform ??
            null,
          body: retracted ? null : (visible?.text ?? null),
          retracted,
          sourceStatus,
          deliveries: deliveriesForEvent(eventId, locator.route_id),
        },
      };
    },

    async effectivePersona() {
      if (typeof getConfig !== "function") {
        throw new ConsoleViewError(503, "CONFIG_UNAVAILABLE", "配置读取未装配");
      }
      let config;
      try {
        config = getConfig();
      } catch {
        throw new ConsoleViewError(503, "CONFIG_UNAVAILABLE", "配置读取不可用");
      }
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        throw new ConsoleViewError(503, "CONFIG_UNAVAILABLE", "配置读取不可用");
      }

      const warnings = [];
      let snapshot;
      try {
        snapshot = await loadPersonaSnapshot({
          config,
          warn: (message) => {
            if (message) warnings.push(String(message));
          },
        });
      } catch {
        throw new ConsoleViewError(503, "PERSONA_UNAVAILABLE", "有效人格投影不可用");
      }
      if (!snapshot || typeof snapshot !== "object") {
        throw new ConsoleViewError(503, "PERSONA_UNAVAILABLE", "有效人格投影不可用");
      }

      const rawPackage =
        typeof snapshot.packagePath === "string"
          ? snapshot.packagePath.trim()
          : "";
      const safePackage =
        rawPackage &&
        !rawPackage.startsWith("/") &&
        !/^[A-Za-z]:[\\/]/.test(rawPackage)
          ? rawPackage
          : null;
      const prompt = redactSecrets(
        typeof snapshot.systemPrompt === "string" ? snapshot.systemPrompt : "",
      );
      const result = {
        ok: true,
        available: true,
        name: typeof snapshot.name === "string" ? snapshot.name : "",
        source:
          typeof snapshot.source === "string" ? snapshot.source : "builtin",
        package: safePackage,
        packageLoaded:
          snapshot.source === "package" && snapshot.fallback !== true,
        warnings: genericPersonaWarnings([
          ...warnings,
          ...(typeof snapshot.warning === "string" ? [snapshot.warning] : []),
        ]),
        promptSummary: String(typeof prompt === "string" ? prompt : "").slice(
          0,
          200,
        ),
      };
      if (Number.isInteger(config.version)) result.configVersion = config.version;
      return result;
    },
  };
}
