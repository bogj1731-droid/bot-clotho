import { eventSourceIds, routeIdForEvent } from "../core/conversation.js";

const DEFAULT_HISTORY_MESSAGES = 30;

export function historyLimitFor(config) {
  const value = config?.ai?.historyMessages;
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_HISTORY_MESSAGES;
}

export function selectHistoryRows(history, limit) {
  const rows = Array.isArray(history) ? history : [];
  return limit === 0 ? rows : rows.slice(-limit);
}

export function historyMessages(rows) {
  return (Array.isArray(rows) ? rows : []).map(({ role, content }) => ({ role, content }));
}

export async function loadBatchEvents({ store, access, event }) {
  const ids = eventSourceIds(event);
  const ledger = store?.ledger;
  if (!ids.length || !ledger || typeof ledger.get !== "function") return [];
  const routeIds = [
    access?.routeId,
    ...(access?.sharedRouteIds ?? []),
    routeIdForEvent(event),
  ].filter((value, index, list) => typeof value === "string" && value && list.indexOf(value) === index);
  if (!routeIds.length) return [];
  const events = [];
  for (const eventId of ids) {
    try {
      const result = await ledger.get(eventId, { routeIds });
      if (result?.ok && result.value) events.push(result.value);
    } catch {
      // 投影失败时按 event.fact 回退，不猜测缺失的发言者。
    }
  }
  return events;
}

function display(value, fallback) {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function groupLine(event, { merged = false } = {}) {
  const sender = display(event.senderId, "未知发言者");
  const replyTo = display(event.replyToKey, "");
  const eventId = display(event.eventId, "未知");
  const reply = replyTo ? `（回复 ${replyTo}）` : "";
  const label = merged ? `群聊合并消息（${merged} 条，未能逐条投影）` : `群聊消息`;
  const text = typeof event.text === "string" && event.text ? event.text : "（无文字）";
  return merged
    ? `[${label}｜最后发送者 ${sender}${reply}｜来源事件 ${eventId}]\n${text}`
    : `[${label}｜发言人 ${sender}${reply}｜来源事件 ${eventId}]\n${text}`;
}

export function projectBatchText({ event, batchEvents = [], group = false }) {
  const mergedText = typeof event?.text === "string" ? event.text : "";
  if (!group) return mergedText;
  const ids = eventSourceIds(event);
  const fact = event?.fact && typeof event.fact === "object" ? event.fact : {};
  const fallbackEvent = {
    eventId: display(event?.ledgerEventId, "未知"),
    senderId: display(fact.senderId, "未知发言者"),
    replyToKey: display(fact.replyToKey, ""),
    text: mergedText || "（无文字）",
  };
  const events = Array.isArray(batchEvents) ? batchEvents : [];
  if (!ids.length) return mergedText;
  if (events.length !== ids.length) {
    return groupLine(fallbackEvent, { merged: ids.length > 1 ? ids.length : 0 });
  }
  return events.map((item) => groupLine(item)).join("\n\n");
}
