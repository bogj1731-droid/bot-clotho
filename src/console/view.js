import { redactSecrets } from "../adapters/shared.js";
import { identityKey } from "../core/keys.js";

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
  };
}
