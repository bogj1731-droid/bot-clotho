export const DEFAULT_CONTEXT_MAX_CHARS = 32000;
export const MIN_CONTEXT_MAX_CHARS = 8000;
export const MAX_CONTEXT_MAX_CHARS = 128000;

export const DYNAMIC_TRUNCATED_SUFFIX = "\n…[动态上下文已截断]";
export const TOOL_TRUNCATED_SUFFIX = "\n…[工具结果已截断]";

// 可选材料（动态上下文/历史）各占剩余预算的一半，先保住本轮问题与系统约束。
const OPTIONAL_SHARE = 0.5;

export function contextMaxChars(config) {
  const value = config?.ai?.contextMaxChars;
  return Number.isInteger(value) && value >= MIN_CONTEXT_MAX_CHARS && value <= MAX_CONTEXT_MAX_CHARS
    ? value
    : DEFAULT_CONTEXT_MAX_CHARS;
}

// 统一计数规则：模型实际收到的 messages 与工具定义按同一 JSON 序列化长度计算字符数。
export function chatRequestChars(messages, tools = []) {
  return JSON.stringify({ messages: messages ?? [], tools: tools ?? [] }).length;
}

function truncateText(text, limit, suffix) {
  if (text.length <= limit) return { text, truncated: false };
  const room = Math.max(0, limit - suffix.length);
  let head = text.slice(0, room);
  const newline = head.lastIndexOf("\n");
  if (newline > room * OPTIONAL_SHARE) head = head.slice(0, newline);
  return { text: `${head}${suffix}`, truncated: true };
}

function toMessage(row) {
  if (!row || (row.role !== "user" && row.role !== "assistant")) return null;
  return { role: row.role, content: typeof row.content === "string" ? row.content : String(row.content ?? "") };
}

export function buildContext({
  systemPrompt = "",
  understanding = "",
  dynamicContext = "",
  history = [],
  historyLimit = 30,
  userText = "",
  timeText = "",
  tools = [],
  maxChars = DEFAULT_CONTEXT_MAX_CHARS,
}) {
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_CONTEXT_MAX_CHARS;
  const systemMessage = { role: "system", content: String(systemPrompt ?? "") };
  const userRequired = `【用户消息】\n${userText || "（无文字）"}\n\n【当前时间】\n${timeText || ""}`;
  const userCore = { role: "user", content: userRequired };

  const understandingText = typeof understanding === "string" ? understanding.trim() : "";
  let understandingMessage = null;
  if (understandingText) {
    const candidate = { role: "system", content: understandingText };
    if (chatRequestChars([systemMessage, candidate, userCore], tools) <= limit) understandingMessage = candidate;
  }

  const baseMessages = understandingMessage
    ? [systemMessage, understandingMessage, userCore]
    : [systemMessage, userCore];
  const baseChars = chatRequestChars(baseMessages, tools);
  if (baseChars > limit) {
    return {
      tooLong: true,
      messages: baseMessages,
      historySpan: { start: understandingMessage ? 2 : 1, end: understandingMessage ? 2 : 1 },
      historyRows: [],
      stats: {
        maxChars: limit,
        requestChars: baseChars,
        historyLimit,
        historyCount: 0,
        droppedHistory: 0,
        dynamicChars: 0,
        dynamicTruncated: false,
        understandingIncluded: Boolean(understandingMessage),
        tooLong: true,
      },
    };
  }

  const optionalBudget = Math.max(0, Math.floor((limit - baseChars) * OPTIONAL_SHARE));
  const dynamic = typeof dynamicContext === "string" ? dynamicContext : "";
  let dynamicText = "";
  let dynamicTruncated = false;
  if (dynamic) {
    if (dynamic.length <= optionalBudget) {
      dynamicText = dynamic;
    } else if (optionalBudget > DYNAMIC_TRUNCATED_SUFFIX.length) {
      const cut = truncateText(dynamic, optionalBudget, DYNAMIC_TRUNCATED_SUFFIX);
      dynamicText = cut.text;
      dynamicTruncated = true;
    }
  }

  const userTextWithContext = dynamicText ? `${dynamicText}\n\n${userRequired}` : userRequired;
  const userMessage = { role: "user", content: userTextWithContext };
  const headMessages = understandingMessage ? [systemMessage, understandingMessage] : [systemMessage];
  const candidates = Array.isArray(history) ? history : [];
  const limited = historyLimit === 0 ? candidates : candidates.slice(-Math.max(0, historyLimit));
  const keptMessages = [];
  const keptRows = [];
  for (let index = limited.length - 1; index >= 0; index -= 1) {
    const row = limited[index];
    const message = toMessage(row);
    if (!message) continue;
    const trial = [...headMessages, message, ...keptMessages, userMessage];
    if (chatRequestChars(trial, tools) > limit) break;
    keptMessages.unshift(message);
    keptRows.unshift(row);
  }

  const messages = [...headMessages, ...keptMessages, userMessage];
  const requestChars = chatRequestChars(messages, tools);
  const historyStart = headMessages.length;
  return {
    tooLong: false,
    messages,
    historySpan: { start: historyStart, end: historyStart + keptMessages.length },
    historyRows: keptRows,
    stats: {
      maxChars: limit,
      requestChars,
      historyLimit,
      historyCount: keptMessages.length,
      droppedHistory: limited.length - keptMessages.length,
      dynamicChars: dynamicText.length,
      dynamicTruncated,
      understandingIncluded: Boolean(understandingMessage),
      tooLong: false,
    },
  };
}

// 工具回合只压缩可选历史与工具结果正文，保持 assistant tool_calls 与 tool 结果配对。
export function fitChatMessages({ messages, tools = [], maxChars, historySpan }) {
  const list = Array.isArray(messages) ? messages : [];
  const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : DEFAULT_CONTEXT_MAX_CHARS;
  const start = Number.isInteger(historySpan?.start) ? historySpan.start : 0;
  const end = Number.isInteger(historySpan?.end) ? historySpan.end : start;
  const span = { start, end };
  let size = chatRequestChars(list, tools);
  let dropped = 0;
  let truncated = 0;
  if (size <= limit) return { ok: true, messages: list, historySpan: span, size, dropped, truncated };

  while (size > limit && span.end > span.start && span.start >= 0 && span.start < list.length) {
    list.splice(span.start, 1);
    span.end -= 1;
    dropped += 1;
    size = chatRequestChars(list, tools);
  }

  while (size > limit) {
    let index = -1;
    let longest = 0;
    for (let cursor = 0; cursor < list.length; cursor += 1) {
      const item = list[cursor];
      if (item?.role !== "tool" || typeof item.content !== "string") continue;
      if (item.content.length <= TOOL_TRUNCATED_SUFFIX.length + 64) continue;
      if (item.content.length > longest) {
        index = cursor;
        longest = item.content.length;
      }
    }
    if (index < 0) break;
    const content = list[index].content;
    const over = size - limit;
    const keep = Math.max(64, content.length - over - TOOL_TRUNCATED_SUFFIX.length - 32);
    if (keep >= content.length) break;
    list[index] = { ...list[index], content: `${content.slice(0, keep)}${TOOL_TRUNCATED_SUFFIX}` };
    const next = chatRequestChars(list, tools);
    truncated += 1;
    if (next >= size) break;
    size = next;
  }

  return { ok: size <= limit, messages: list, historySpan: span, size, dropped, truncated };
}
