/**
 * Gateway DeliveryResult v1 构造与聚合。
 *
 * 只描述计划/单元结果，不持有数据库连接，也不允许携带原始平台载荷。
 * 历史提交只允许 sent 单元；消息类 sent 必须带平台消息 ID，互动/typing/recall
 * 类 sent 允许 platformMessageId 为 null，但绝不进入助手历史。
 */
export const DELIVERY_RESULT_VERSION = "delivery-result-v1";

const UNIT_STATUSES = new Set([
  "pending",
  "sending",
  "sent",
  "failed",
  "unknown",
  "cancelled",
]);
const INTERACTION_KINDS = new Set(["poke", "reaction", "typing", "recall"]);

const NOT_EXECUTED_CATEGORIES = new Set([
  "validation",
  "policy",
  "unsupported",
  "auth",
  "permission",
  "rate-limit",
  "state",
  "control",
]);

/**
 * 发送失败是否已确认未执行。
 * 网络/协议/超时等无法确认的结果一律按 unknown 处理，绝不自动补发。
 */
export function classifySendFailure(error) {
  if (error?.confirmedNotExecuted === true) return true;
  if (error?.dispatched === true) return false;
  const category = String(error?.category ?? "");
  // 调用 send 后抛出的普通错误无法证明请求未执行，必须按 unknown 处理。
  if (!category) return false;
  if (NOT_EXECUTED_CATEGORIES.has(category)) return true;
  if (category === "api") {
    const status = Number(error?.status);
    return Number.isFinite(status) && status >= 400 && status < 500;
  }
  return false;
}

export function receiptMessageId(receipt) {
  if (receipt === null || receipt === undefined) return null;
  if (typeof receipt === "string") return receipt || null;
  if (typeof receipt === "number" && Number.isFinite(receipt)) return String(receipt);
  if (typeof receipt !== "object") return null;
  for (const key of ["message_id", "msg_id", "id"]) {
    const value = receipt[key];
    if (typeof value === "string" && value) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  if (receipt.data !== undefined) return receiptMessageId(receipt.data);
  return null;
}

export function deliveryResultError(error, fallbackCode = null) {
  if (error === null || error === undefined) return null;
  const source = typeof error === "object" ? error : { message: String(error) };
  const code =
    typeof source.code === "string" && source.code
      ? source.code
      : fallbackCode;
  const category =
    typeof source.category === "string" && source.category ? source.category : null;
  const message =
    typeof source.message === "string" && source.message
      ? source.message.slice(0, 300)
      : null;
  if (!code && !category && !message) return null;
  return {
    code,
    category,
    confirmedNotExecuted: source.confirmedNotExecuted === true,
    message,
  };
}

function normalizeUnit(unit, index) {
  const kind = typeof unit?.kind === "string" && unit.kind ? unit.kind : "text";
  let status = UNIT_STATUSES.has(unit?.status) ? unit.status : "failed";
  const platformMessageId =
    typeof unit?.platformMessageId === "string" && unit.platformMessageId
      ? unit.platformMessageId
      : null;
  let error = deliveryResultError(unit?.error);
  // 消息类 sent 必须有平台消息 ID；缺失时不可提交历史，按契约转 unknown。
  if (status === "sent" && !INTERACTION_KINDS.has(kind) && platformMessageId === null) {
    status = "unknown";
    error = deliveryResultError(
      Object.assign(
        { code: "PLATFORM_MESSAGE_ID_MISSING", confirmedNotExecuted: false },
        error ?? {},
      ),
      "PLATFORM_MESSAGE_ID_MISSING",
    );
  }
  const operation =
    unit?.operation && typeof unit.operation === "object"
      ? {
          requestId:
            typeof unit.operation.requestId === "string" ? unit.operation.requestId : null,
          attemptId:
            typeof unit.operation.attemptId === "string" ? unit.operation.attemptId : null,
        }
      : null;
  return {
    unitId: typeof unit?.unitId === "string" && unit.unitId ? unit.unitId : null,
    ordinal: Number.isInteger(unit?.ordinal)
      ? unit.ordinal
      : Number.isInteger(unit?.index)
        ? unit.index
        : index,
    kind,
    status,
    platformMessageId,
    text:
      status === "sent" && kind === "text" && typeof unit?.text === "string"
        ? unit.text
        : null,
    error,
    operation,
  };
}

export function buildDeliveryResult({
  planId = null,
  routeId = null,
  units = [],
  error = null,
  retryPolicy = null,
} = {}) {
  if (!Array.isArray(units)) throw new TypeError("DeliveryResult units 必须是数组");
  const normalizedUnits = units.map((unit, index) => normalizeUnit(unit, index));
  const sentUnitIds = [];
  const failedUnitIds = [];
  const unknownUnitIds = [];
  for (const unit of normalizedUnits) {
    if (!unit.unitId) continue;
    if (unit.status === "sent") sentUnitIds.push(unit.unitId);
    else if (unit.status === "failed") failedUnitIds.push(unit.unitId);
    else if (unit.status === "unknown") unknownUnitIds.push(unit.unitId);
  }
  let status = "suppressed";
  if (normalizedUnits.some((unit) => unit.status === "unknown")) {
    status = "unknown";
  } else if (
    normalizedUnits.length > 0 &&
    normalizedUnits.every((unit) => unit.status === "sent")
  ) {
    status = "sent";
  } else if (normalizedUnits.some((unit) => unit.status === "sent")) {
    status = "partial";
  } else if (normalizedUnits.some((unit) => unit.status === "failed")) {
    status = "failed";
  }
  return {
    version: DELIVERY_RESULT_VERSION,
    planId: typeof planId === "string" && planId ? planId : null,
    routeId:
      typeof routeId === "string" && routeId
        ? routeId
        : routeId === null || routeId === undefined
          ? null
          : String(routeId),
    status,
    units: normalizedUnits,
    sentUnitIds,
    failedUnitIds,
    unknownUnitIds,
    retryPolicy:
      retryPolicy ??
      (unknownUnitIds.length > 0 ? "trusted_receipt_or_query_only" : "none"),
    error: deliveryResultError(error),
  };
}

export function isMessageDeliveryKind(kind) {
  return !INTERACTION_KINDS.has(kind);
}

export { NOT_EXECUTED_CATEGORIES };
