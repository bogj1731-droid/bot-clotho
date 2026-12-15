/**
 * 04-Conversation · GenerationOutcome
 *
 * Engine.generate 的唯一输出形状。它是“生成事实”，不是投递命令：
 * - reply：有可投递内容（draftText 非空，units 由 Planner 再构建 ExpressionPlan）；
 * - silent：模型/审校明确选择不回复（与空文本区分，必须有原因）；
 * - failed：生成失败，绝不携带可发送单元，不向 transport 暴露半成品。
 *
 * 本模块不读取配置、不访问存储、不发送、不提交历史。
 */

export const GENERATION_OUTCOME_KINDS = Object.freeze(["reply", "silent", "failed"]);

export const GENERATION_FAILURE_CODES = Object.freeze([
  "read_denied",
  "context_invalid",
  "context_too_long",
  "context_expired",
  "stale_access",
  "stale_sources",
  "generation_timeout",
  "cancelled",
  "empty_reply",
  "tool_budget_exceeded",
  "model_error",
  "policy_blocked",
  "busy",
  "expression_plan_invalid",
  "delivery_rejected",
  "unknown",
]);

const FAILURE_CODE_SET = new Set(GENERATION_FAILURE_CODES);
const UNIT_KINDS = new Set(["text", "face", "image", "audio"]);

export class GenerationOutcomeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "GenerationOutcomeError";
    this.code = code;
  }
}

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function freezeDeep(value) {
  if (Array.isArray(value)) return Object.freeze(value.map((item) => freezeDeep(item)));
  if (isRecord(value)) {
    const result = {};
    for (const [key, entry] of Object.entries(value)) result[key] = freezeDeep(entry);
    return Object.freeze(result);
  }
  return value;
}

function textOf(value) {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeUnit(unit, ordinal) {
  if (!isRecord(unit) || !UNIT_KINDS.has(unit.kind)) {
    throw new GenerationOutcomeError("INVALID_UNIT", `生成结果第 ${ordinal + 1} 个单元类型无效`);
  }
  const payload = isRecord(unit.payload) ? unit.payload : {};
  if (unit.kind === "text") {
    const text = textOf(payload.text);
    if (!text) {
      throw new GenerationOutcomeError("INVALID_UNIT", "文本单元不能为空");
    }
    return { kind: "text", payload: { text }, provenance: unit.provenance ?? "model" };
  }
  if (unit.kind === "face") {
    const faceId = textOf(payload.faceId ?? payload.id);
    if (!faceId) throw new GenerationOutcomeError("INVALID_UNIT", "表情单元缺少 faceId");
    return { kind: "face", payload: { faceId }, provenance: unit.provenance ?? "model" };
  }
  if (unit.kind === "image") {
    if (!textOf(payload.url) && !textOf(payload.path) && !textOf(payload.dataUrl)) {
      throw new GenerationOutcomeError("INVALID_UNIT", "图片单元缺少可验证来源");
    }
    return { kind: "image", payload: { ...payload }, provenance: unit.provenance ?? "tool" };
  }
  return { kind: "audio", payload: { ...payload }, provenance: unit.provenance ?? "tool" };
}

function unitsFromReply(reply) {
  const units = [];
  if (reply.text) units.push({ kind: "text", payload: { text: reply.text }, provenance: "model" });
  for (const faceId of reply.faces) {
    units.push({ kind: "face", payload: { faceId }, provenance: "model" });
  }
  for (const image of reply.images) {
    units.push({
      kind: "image",
      payload: isRecord(image) ? { ...image } : { url: String(image) },
      provenance: "input",
    });
  }
  for (const item of reply.media) {
    if (!isRecord(item)) continue;
    const kind = item.kind === "audio" ? "audio" : "image";
    units.push({ kind, payload: { ...item }, provenance: "tool" });
  }
  return units;
}

function normalizeReview(raw) {
  if (!isRecord(raw)) return { mode: "cost", applied: false, silent: false };
  return {
    mode: typeof raw.mode === "string" && raw.mode ? raw.mode : "cost",
    applied: raw.applied === true,
    silent: raw.silent === true,
    ...(typeof raw.reason === "string" && raw.reason ? { reason: raw.reason } : {}),
  };
}

function normalizeCandidates(raw) {
  const memory = Array.isArray(raw?.memory)
    ? raw.memory.filter((item) => isRecord(item)).map((item) => ({ ...item }))
    : [];
  const profile = Array.isArray(raw?.profile)
    ? raw.profile.filter((item) => isRecord(item)).map((item) => ({ ...item }))
    : [];
  return { memory, profile };
}

function normalizeToolTrace(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => isRecord(item))
    .map((item) => ({
      tool: textOf(item.tool) || "unknown",
      ok: item.ok !== false,
      ...(typeof item.summary === "string" && item.summary ? { summary: item.summary } : {}),
      ...(typeof item.code === "string" && item.code ? { code: item.code } : {}),
    }));
}

/**
 * 规范化并校验任意来源的 GenerationOutcome。
 * 空 reply 视为写作者错误（fail closed），不得变成静默或可发送空消息。
 */
export function normalizeGenerationOutcome(raw) {
  if (!isRecord(raw)) {
    throw new GenerationOutcomeError("INVALID_OUTCOME", "GenerationOutcome 必须是对象");
  }
  const kind = raw.kind;
  if (!GENERATION_OUTCOME_KINDS.includes(kind)) {
    throw new GenerationOutcomeError("INVALID_OUTCOME", `未知的 GenerationOutcome 类型：${String(kind)}`);
  }
  const actions = Array.isArray(raw.actions)
    ? raw.actions.filter((item) => isRecord(item)).map((item) => ({ ...item }))
    : [];
  const candidates = normalizeCandidates(raw.candidates);
  const toolTrace = normalizeToolTrace(raw.toolTrace);
  const review = normalizeReview(raw.review);
  const diagnostics = isRecord(raw.diagnostics) ? { ...raw.diagnostics } : {};

  if (kind === "silent") {
    const silenceReason = textOf(raw.silenceReason);
    if (!silenceReason) {
      throw new GenerationOutcomeError(
        "SILENT_WITHOUT_REASON",
        "silent 结果必须带 silenceReason；空文本不是静默",
      );
    }
    if (Array.isArray(raw.units) && raw.units.length > 0) {
      throw new GenerationOutcomeError("SILENT_WITH_UNITS", "silent 结果不得携带可发送单元");
    }
    return freezeDeep({
      kind,
      draftText: "",
      units: [],
      silenceReason,
      actions: [],
      candidates,
      toolTrace,
      review,
      diagnostics,
    });
  }

  if (kind === "failed") {
    const code = textOf(raw.code ?? raw.failure?.code);
    if (!FAILURE_CODE_SET.has(code)) {
      throw new GenerationOutcomeError("INVALID_FAILURE", `失败结果缺少合法错误码：${String(code)}`);
    }
    const message = textOf(raw.message ?? raw.failure?.message) || code;
    if (Array.isArray(raw.units) && raw.units.length > 0) {
      throw new GenerationOutcomeError("FAILED_WITH_UNITS", "failed 结果不得携带可发送单元");
    }
    return freezeDeep({
      kind,
      draftText: "",
      units: [],
      failure: { code, message },
      actions: [],
      candidates,
      toolTrace,
      review,
      diagnostics,
    });
  }

  // reply
  const reply = isRecord(raw.reply) ? raw.reply : {};
  const text = textOf(reply.text ?? raw.draftText);
  const faces = Array.isArray(reply.faces)
    ? reply.faces.filter((item) => typeof item === "string" && item.trim())
    : [];
  const images = Array.isArray(reply.images) ? reply.images.filter(Boolean) : [];
  const media = Array.isArray(reply.media)
    ? reply.media.filter((item) => isRecord(item)).map((item) => ({ ...item }))
    : [];
  const stickerOnly = reply.stickerOnly === true;
  if (!text && faces.length === 0 && images.length === 0 && media.length === 0) {
    throw new GenerationOutcomeError(
      "EMPTY_REPLY",
      "reply 结果没有文本/表情/图片/媒体；空文本必须显式转为 silent 或 failed",
    );
  }
  const normalizedReply = { text, faces, images, media, stickerOnly };
  const units = Array.isArray(raw.units) && raw.units.length > 0
    ? raw.units.map((unit, index) => normalizeUnit(unit, index))
    : unitsFromReply(normalizedReply);
  if (units.length === 0) {
    throw new GenerationOutcomeError("EMPTY_REPLY", "reply 结果缺可规划单元");
  }
  return freezeDeep({
    kind,
    draftText: text,
    units,
    reply: normalizedReply,
    actions,
    candidates,
    toolTrace,
    review,
    diagnostics,
  });
}

export function createReplyOutcome({ text = "", faces = [], images = [], media = [], ...rest } = {}) {
  return normalizeGenerationOutcome({
    ...rest,
    kind: "reply",
    reply: { text, faces, images, media, stickerOnly: rest.stickerOnly === true },
  });
}

export function createSilentOutcome({ silenceReason, ...rest } = {}) {
  return normalizeGenerationOutcome({ ...rest, kind: "silent", silenceReason });
}

export function createFailedOutcome({ code, message, ...rest } = {}) {
  return normalizeGenerationOutcome({ ...rest, kind: "failed", failure: { code, message } });
}

export function assertGenerationOutcome(outcome) {
  if (!isRecord(outcome) || !GENERATION_OUTCOME_KINDS.includes(outcome.kind)) {
    throw new GenerationOutcomeError("INVALID_OUTCOME", "不是已规范化的 GenerationOutcome");
  }
  if (outcome.kind === "failed" && outcome.units.length > 0) {
    throw new GenerationOutcomeError("FAILED_WITH_UNITS", "failed 结果不得携带可发送单元");
  }
  return outcome;
}

export function isSendableOutcome(outcome) {
  return Boolean(outcome) && outcome.kind === "reply" && outcome.units.length > 0;
}

export function summarizeOutcome(outcome) {
  if (!outcome) return null;
  if (outcome.kind === "reply") {
    return { kind: "reply", textChars: outcome.draftText.length, units: outcome.units.length };
  }
  if (outcome.kind === "silent") {
    return { kind: "silent", silenceReason: outcome.silenceReason };
  }
  return { kind: "failed", code: outcome.failure?.code ?? "unknown" };
}
