// 可选审校：默认 cost 档不调用任何额外模型；只有显式 review 档才走旧审校链。
import { normalizeConversationReview } from "../conversation-state.js";
import { chatRequestChars, contextMaxChars } from "./context.js";
import { CONVERSATION_REVIEW_CONTRACT } from "../style.js";

export const QUALITY_MODES = Object.freeze(["cost", "review"]);

export function resolveQualityMode(config) {
  return config?.chat?.qualityMode === "review" ? "review" : "cost";
}

function reviewCancelled(error, signal) {
  return Boolean(signal?.aborted) || error?.code === "CANCELLED";
}

/**
 * 审校草稿。返回 null 表示不审校/审校不可用；调用方必须回退原稿。
 * cost 档在读取任何审校状态前直接返回，保证旧 reviewEnabled:true 不会偷偷调用模型。
 */
export async function reviewDraft({
  reviewer = null,
  conversationState = null,
  event,
  config,
  draftText,
  signal = null,
  styleFlags = null,
  scope = null,
  fetchImpl = null,
}) {
  if (resolveQualityMode(config) !== "review") return null;
  const hasReviewer =
    Boolean(reviewer) || Boolean(scope && typeof scope.chat === "function");
  if (
    !hasReviewer ||
    !conversationState ||
    config.conversationState?.enabled === false ||
    config.conversationState?.reviewEnabled === false ||
    !String(draftText ?? "").trim()
  ) {
    return null;
  }
  if (scope?.support?.style?.noReview === true) return null;
  const selected =
    scope && typeof scope.chat === "function" ? scope.chat : reviewer;
  const model =
    typeof config.conversationState?.judgeModel === "string" &&
    config.conversationState.judgeModel.trim()
      ? config.conversationState.judgeModel.trim()
      : config.ai.model;
  const payload = {
    current_user: String(event.text ?? "").slice(0, 2000),
    draft_reply: draftText,
    style_flags: styleFlags,
  };
  const messages = [
    { role: "system", content: CONVERSATION_REVIEW_CONTRACT },
    { role: "user", content: JSON.stringify(payload) },
  ];
  // 审校请求与主请求使用同一字符预算，避免旧审校路径绕过 4A 上限。
  if (chatRequestChars(messages, []) > contextMaxChars(config)) {
    return null;
  }
  try {
    const reviewed = await selected({
      config: { ...config.ai, model },
      messages,
      timeoutMs: config.conversationState.judgeTimeoutMs,
      fetchImpl,
      signal,
      maxTokens: 1000,
      temperature: 0.15,
      thinking: "disabled",
      reasoningEffort: "low",
    });
    if (reviewed.toolCalls?.length || typeof reviewed.content !== "string") {
      return null;
    }
    let content = reviewed.content.trim();
    const fenced = content.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/iu);
    if (fenced) content = fenced[1].trim();
    if (!content) return null;
    return normalizeConversationReview(JSON.parse(content), event.text);
  } catch (error) {
    if (reviewCancelled(error, signal)) throw error;
    return null;
  }
}
