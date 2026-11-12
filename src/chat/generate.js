// 有界生成环：只负责“请求—工具调用—回灌—再请求”的结构与字符上限。
// 除了 AI 请求本身与调用方注入的工具执行器，不产生任何历史写入、
// 关系分变化或平台副作用；最终文本由调用方按原契约评审与提交。

import { fitChatMessages } from "./context.js";
import { cancelledError, isCancelled, isWebTool } from "./tools.js";

const WEB_FAILURE_HINT =
  "联网没有完成。请直接告诉用户没查到，不要播报技术错误或搜索过程。";

export function createGenerationSession({ messages, historySpan, requestChars = 0 }) {
  if (!Array.isArray(messages)) throw new TypeError("messages 必须是数组");
  const span =
    historySpan &&
    Number.isInteger(historySpan.start) &&
    Number.isInteger(historySpan.end)
      ? { start: historySpan.start, end: historySpan.end }
      : { start: 0, end: 0 };
  return {
    messages,
    historySpan: span,
    requestChars: Number.isInteger(requestChars) ? requestChars : 0,
    rounds: 0,
  };
}

export async function generateReply({
  chat,
  chatOptions = {},
  imageUrls = [],
  session,
  tools = [],
  maxChars,
  maxToolCalls = 6,
  runtime = null,
  logWarning = null,
  signal = null,
}) {
  if (typeof chat !== "function") throw new TypeError("generateReply 需要 chat 函数");
  if (!session || !Array.isArray(session.messages)) {
    throw new TypeError("generateReply 需要 createGenerationSession 创建的会话");
  }
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new TypeError("generateReply 需要有限的正字符上限");
  }
  if (!Number.isInteger(maxToolCalls) || maxToolCalls < 0) {
    throw new TypeError("generateReply 需要非负的工具调用上限");
  }
  if (runtime && typeof runtime.run !== "function") {
    throw new TypeError("runtime 必须提供 run 方法");
  }

  for (let round = 0; round < maxToolCalls + 1; round += 1) {
    if (signal?.aborted) throw cancelledError();
    const fitted = fitChatMessages({
      messages: session.messages,
      tools,
      maxChars,
      historySpan: session.historySpan,
    });
    if (!fitted.ok) {
      // 与拆分前一致：超限时保留上一次成功请求的字数，不刷新 requestChars。
      return {
        status: "context_too_long",
        size: fitted.size,
        requestChars: session.requestChars,
        rounds: session.rounds,
      };
    }
    session.messages = fitted.messages;
    session.historySpan = fitted.historySpan;
    session.requestChars = fitted.size;
    session.rounds = round;

    const reply = await chat({
      ...chatOptions,
      messages: session.messages,
      imageUrls: round === 0 ? imageUrls : [],
      tools,
      signal,
    });
    if (signal?.aborted) throw cancelledError();
    session.messages.push(reply.rawMessage);

    const toolCalls = Array.isArray(reply.toolCalls) ? reply.toolCalls : [];
    if (!toolCalls.length) {
      return {
        status: "final",
        modelText: reply.content.trim(),
        requestChars: session.requestChars,
        rounds: round,
      };
    }

    for (const call of toolCalls) {
      if (signal?.aborted) throw cancelledError();
      let content;
      try {
        if (!runtime) throw new Error("当前回合不可执行工具");
        content = await runtime.run(call);
      } catch (error) {
        if (isCancelled(error, signal)) throw error;
        const webError = isWebTool(call?.name);
        if (webError && typeof logWarning === "function") {
          logWarning("联网搜索失败，按未找到处理", error);
        }
        content = {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(webError ? { hint: WEB_FAILURE_HINT } : {}),
        };
      }
      session.messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(content),
      });
    }
  }

  return {
    status: "exhausted",
    requestChars: session.requestChars,
    rounds: session.rounds,
  };
}
