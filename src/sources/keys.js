/**
 * 来源治理的稳定键与受众规范化。
 *
 * 来源键只包含显式 routeId 与平台消息 ID（强来源）或真实 eventId（弱来源），
 * 不使用 occurredAt、正文或昵称。routeId 必须是 core/keys.routeKey 的结果，
 * 已经包含 platform/namespace/botAccountId/conversationType/conversationId，
 * 因此不同 bot、不同 namespace、不同会话不会互相碰撞。
 */

const SOURCE_KEY_TAG = "source";
const AUDIENCE_KINDS = new Set([
  "private",
  "group",
  "source_post",
  "public",
  "none",
]);

function isPlainRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value, path) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${path} 必须是非空字符串`);
  }
  return value;
}

/**
 * 构造来源键纯函数。
 *
 * 有平台消息 ID 时使用强来源（route + platformMessageId）；否则必须提供真实
 * eventId 作为弱来源。两者都没有时拒绝构造，绝不退化为按时间或正文猜测。
 *
 * @param {{routeId: string, platformMessageId?: string | null, eventId?: string | null}} input
 * @returns {string}
 */
export function sourceKey({ routeId, platformMessageId = null, eventId = null } = {}) {
  requireNonEmptyString(routeId, "routeId");
  if (platformMessageId !== null && platformMessageId !== undefined) {
    requireNonEmptyString(platformMessageId, "platformMessageId");
    return JSON.stringify([SOURCE_KEY_TAG, routeId, "platform", platformMessageId]);
  }
  if (eventId !== null && eventId !== undefined) {
    requireNonEmptyString(eventId, "eventId");
    return JSON.stringify([SOURCE_KEY_TAG, routeId, "event", eventId]);
  }
  throw new TypeError("sourceKey 需要 platformMessageId 或 eventId 才能定位来源");
}

/**
 * 解析并校验来源键结构；只接受 sourceKey() 生成的 JSON 数组。
 * 返回的 routeId 用于与调用方显式 route 对账。
 *
 * @param {string} value
 * @returns {{routeId: string, platformMessageId: string | null, eventId: string | null}}
 */
export function parseSourceKey(value) {
  requireNonEmptyString(value, "key");
  let tuple;
  try {
    tuple = JSON.parse(value);
  } catch {
    throw new TypeError("来源键必须是 sourceKey 生成的 JSON 数组");
  }
  if (!Array.isArray(tuple) || tuple.length !== 4 || tuple[0] !== SOURCE_KEY_TAG) {
    throw new TypeError("来源键结构不受支持");
  }
  const [, routeId, kind, target] = tuple;
  if (
    typeof routeId !== "string" ||
    routeId.trim() === "" ||
    typeof target !== "string" ||
    target.trim() === ""
  ) {
    throw new TypeError("来源键缺少 routeId 或目标 ID");
  }
  if (kind === "platform") {
    return { routeId, platformMessageId: target, eventId: null };
  }
  if (kind === "event") {
    return { routeId, platformMessageId: null, eventId: target };
  }
  throw new TypeError("来源键目标类型必须是 platform 或 event");
}

/**
 * 去重并校验字符串列表；默认允许空数组。
 *
 * @param {unknown} value
 * @param {string} path
 * @param {{allowEmpty?: boolean}} [options]
 * @returns {string[]}
 */
export function normalizeStringList(value, path, { allowEmpty = true } = {}) {
  if (!Array.isArray(value)) throw new TypeError(`${path} 必须是数组`);
  const result = [];
  for (const item of value) {
    requireNonEmptyString(item, `${path}[]`);
    if (!result.includes(item)) result.push(item);
  }
  if (!allowEmpty && result.length === 0) {
    throw new TypeError(`${path} 不能为空`);
  }
  return result;
}

/**
 * 去重并逐个校验来源键。
 *
 * @param {unknown} value
 * @param {string} path
 * @param {{allowEmpty?: boolean}} [options]
 * @returns {string[]}
 */
export function normalizeSourceKeys(value, path, { allowEmpty = true } = {}) {
  const keys = normalizeStringList(value, path, { allowEmpty });
  for (const key of keys) parseSourceKey(key);
  return keys;
}

/**
 * 规范化受众结构；不提供默认 public 分支，缺失或非法直接拒绝。
 *
 * @param {unknown} value
 * @returns {{kind: string, routeIds?: string[], routeId?: string, postKey?: string}}
 */
export function normalizeAudience(value) {
  if (!isPlainRecord(value)) throw new TypeError("audience 必须是普通对象");
  const kind = value.kind;
  if (!AUDIENCE_KINDS.has(kind)) {
    throw new TypeError(
      "audience.kind 必须是 private、group、source_post、public 或 none",
    );
  }
  if (kind === "private") {
    return {
      kind,
      routeIds: normalizeStringList(value.routeIds, "audience.routeIds", {
        allowEmpty: false,
      }),
    };
  }
  if (kind === "group") {
    return { kind, routeId: requireNonEmptyString(value.routeId, "audience.routeId") };
  }
  if (kind === "source_post") {
    return {
      kind,
      postKey: requireNonEmptyString(value.postKey, "audience.postKey"),
    };
  }
  return { kind };
}

/**
 * 读取持久化受众；损坏或未知时回退到 none（受限），绝不回退到 public。
 *
 * @param {unknown} text
 * @returns {{kind: string, routeIds?: string[], routeId?: string, postKey?: string}}
 */
export function parseAudienceJson(text) {
  try {
    return normalizeAudience(JSON.parse(String(text)));
  } catch {
    return { kind: "none" };
  }
}
