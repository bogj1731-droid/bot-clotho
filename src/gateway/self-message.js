/**
 * 自身消息（message_sent）安全分类。
 *
 * 这是 NapCat 的 message_sent 扩展，不是用户输入。分类只依赖可核验的
 * 事实：完整 route + 当前 bot 账号 + 真实平台消息 ID，以及本程序持久
 * 投递单元/真实在途状态。禁止用正文相似度、缺失记录或等待超时推断
 * “人类发送”。
 *
 * 结论只有三种：
 * - program_confirmed：平台消息 ID 命中本程序已 sent 的聊天单元，或命中
 *   本进程记录的无账本发送回执（G1 绑定控制面发送）；
 * - uncertain：route 未登记、账号不匹配、缺平台 ID、仍有 sending/unknown
 *   单元、存在未落账的进行中发送，或 echo 早于该 route 第一条消息计划；
 * - external_self：route 已有消息发送账本覆盖、账号一致、无任何未决单元，
 *   且平台 ID 不属于本程序。它只能证明“不是本程序发送”，不证明自然人。
 *
 * 重启/超时不会把 unknown 洗成 external；无法核验时保持 uncertain。
 */

import { routeKey } from "../core/keys.js";

export const MESSAGE_SENT_KIND = "message_sent";
export const SELF_MESSAGE_STATUSES = Object.freeze([
  "program_confirmed",
  "uncertain",
  "external_self",
]);

function uncertain(reason, extra = {}) {
  return { status: "uncertain", reason, ...extra };
}

/**
 * 供“没有持久 attempt”的控制面发送使用的内存回执登记。它不是账本修复，
 * 只保证同一进程内绑定命令的 echo 不会被误判成外部客户端。
 *
 * @param {{capacity?: number, ttlMs?: number, now?: () => number}} [options]
 */
export function createSentMessageRegistry({
  capacity = 256,
  ttlMs = 60 * 60 * 1_000,
  now = Date.now,
} = {}) {
  const bound = new Map();
  const inFlight = new Map();

  function prune(routeId, current) {
    const entries = bound.get(routeId);
    if (!entries) return;
    for (const [messageId, expiresAt] of entries) {
      if (!(expiresAt > current)) entries.delete(messageId);
    }
    if (!entries.size) bound.delete(routeId);
    if (entries.size > capacity) {
      for (const key of entries.keys()) {
        if (entries.size <= capacity) break;
        entries.delete(key);
      }
    }
  }

  function remember(routeId, platformMessageId) {
    if (typeof routeId !== "string" || !routeId) return;
    if (typeof platformMessageId !== "string" || !platformMessageId) return;
    const current = now();
    prune(routeId, current);
    if (!bound.has(routeId)) bound.set(routeId, new Map());
    bound.get(routeId).set(platformMessageId, current + ttlMs);
  }

  return {
    begin(routeId) {
      if (typeof routeId !== "string" || !routeId) {
        throw new TypeError("sent registry needs a route id");
      }
      const token = {};
      if (!inFlight.has(routeId)) inFlight.set(routeId, new Set());
      inFlight.get(routeId).add(token);
      return token;
    },
    end(routeId, token, platformMessageIds = []) {
      if (typeof routeId === "string" && routeId) {
        const tokens = inFlight.get(routeId);
        if (tokens) {
          tokens.delete(token);
          if (!tokens.size) inFlight.delete(routeId);
        }
      }
      for (const messageId of platformMessageIds) {
        remember(routeId, messageId);
      }
    },
    remember,
    has(routeId, platformMessageId) {
      if (typeof routeId !== "string" || !routeId) return false;
      if (typeof platformMessageId !== "string" || !platformMessageId) return false;
      const current = now();
      prune(routeId, current);
      const entry = bound.get(routeId)?.get(platformMessageId);
      return typeof entry === "number" && entry > current;
    },
    hasInFlight(routeId) {
      if (typeof routeId !== "string" || !routeId) return false;
      return (inFlight.get(routeId)?.size ?? 0) > 0;
    },
  };
}

/**
 * @param {object} input
 * @param {object|null} input.journal DeliveryRepository
 * @param {object|null} input.fact 归一化事实
 * @param {object|null} [input.adapter] 需要读取 getter selfId
 * @param {object|null} [input.registry] createSentMessageRegistry()
 * @returns {Promise<object>}
 */
export async function classifyMessageSent({ journal, fact, adapter = null, registry = null } = {}) {
  if (!fact || fact.kind !== MESSAGE_SENT_KIND) {
    return uncertain("not_message_sent");
  }
  // 新后端平台原始 ID 与内部去重域分离：账本/回执按原始协议 ID 关联，
  // route/dedupe 仍使用带实现域的内部 ID；绝不能把编码 ID 发回 OneBot。
  const platformMessageId =
    fact.metadata?.rawPlatformEventId ?? fact.platformEventId;
  if (typeof platformMessageId !== "string" || !platformMessageId) {
    return uncertain("missing_platform_message_id");
  }

  let routeId = null;
  try {
    routeId = routeKey(fact.route);
  } catch {
    return uncertain("invalid_route");
  }

  const selfId = adapter?.selfId ?? null;
  if (selfId === null || selfId === undefined || String(selfId) !== fact.route.botAccountId) {
    return uncertain("bot_account_mismatch", { routeId });
  }

  if (typeof journal?.hasRoute !== "function") {
    return uncertain("delivery_accounting_unavailable", { routeId });
  }
  if (journal.hasRoute(routeId) !== true) {
    // G1：首次绑定 route 的控制面发送没有持久 attempt；未登记 route 上
    // 的自身消息一律保持 uncertain，不能倒推为外部客户端。
    return uncertain("route_not_registered", { routeId });
  }

  if (registry?.has?.(routeId, platformMessageId) === true) {
    return { status: "program_confirmed", routeId, source: "memory_receipt" };
  }

  const matched = journal.findSentMessageUnitByPlatformId?.({
    routeId,
    platformMessageId,
  });
  if (matched) {
    return {
      status: "program_confirmed",
      routeId,
      unitId: matched.unitId,
      planId: matched.planId,
    };
  }

  if (registry?.hasInFlight?.(routeId) === true) {
    return uncertain("unjournaled_send_in_flight", { routeId });
  }

  const unsettled = journal.listUnsettledMessageUnits?.(routeId) ?? [];
  if (unsettled.length) {
    return uncertain("program_settlement_pending", {
      routeId,
      unsettledUnitIds: unsettled.map((unit) => unit.unitId),
    });
  }

  // echo 可能先于 RPC 回执；如果这条自身消息发生在本 route 第一条消息
  // 计划之前，当时的发送没有任何账本覆盖（典型是 G1 绑定回执），保持
  // uncertain。只有 route 已被消息发送账本覆盖之后的自发消息才可判外部。
  const firstPlanAt = journal.earliestMessagePlanCreatedAt?.(routeId) ?? null;
  if (firstPlanAt === null || !Number.isFinite(firstPlanAt)) {
    return uncertain("no_message_delivery_history", { routeId });
  }
  const occurredAt = Number(fact.occurredAt);
  if (!Number.isFinite(occurredAt) || occurredAt < firstPlanAt) {
    return uncertain("predates_delivery_accounting", { routeId });
  }

  return { status: "external_self", routeId };
}

/**
 * 生产入口：在 receive 里处理 message_sent。程序自身 echo 只做分类，不
 * 生成聊天/学习事实；只有可核验的外部客户端发送才触发当前 route 接管。
 *
 * @param {object} deps
 * @param {object|null} deps.journal
 * @param {object|null} [deps.registry]
 * @param {object|null} [deps.ingress]
 * @param {object|null} [deps.takeover]
 * @param {object} [deps.logger]
 * @returns {{handle: (input: {adapter: object, event: object}) => Promise<object>}}
 */
export function createMessageSentHandler({
  journal,
  registry = null,
  ingress = null,
  takeover = null,
  logger = console,
} = {}) {
  return {
    async handle({ adapter, event } = {}) {
      const fact = event?.fact ?? null;
      const classification = await classifyMessageSent({
        journal,
        fact,
        adapter,
        registry,
      });
      if (classification.status !== "external_self") {
        return {
          status: "handled",
          selfMessage: classification.status,
          reason: classification.reason ?? null,
        };
      }

      const engaged = takeover
        ? await takeover.engage(classification.routeId, {
            reason: "external_self",
            operationId: `message_sent:${fact.platformEventId}`,
          })
        : { ok: false, code: "TAKEOVER_UNAVAILABLE" };
      if (!engaged?.ok) {
        logger?.warn?.(
          `message_sent takeover failed: ${engaged?.code ?? "unknown"}`,
        );
      }

      // 外部客户端发送可以按来源治理规则采集；不能通过时保持未采集，
      // 但仍记录本次接管决定。只登记归一化后的安全信封（正文为空）。
      let collected = null;
      if (ingress && fact) {
        try {
          const accepted = await ingress.accept(fact);
          if (accepted?.ok) collected = accepted.value;
          else logger?.warn?.("message_sent source collection rejected", accepted?.code ?? "");
        } catch (error) {
          logger?.warn?.("message_sent source collection failed", error?.code ?? "");
        }
      }

      return {
        status: "handled",
        selfMessage: classification.status,
        takeover: engaged,
        ...(collected ? { ingress: collected } : {}),
      };
    },
  };
}
