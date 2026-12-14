/**
 * Bridge API v1 内部工具：纯函数、零 I/O。
 */

export class BridgeContractError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BridgeContractError";
    this.code = code;
  }
}

export function isPlainObject(value) {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function requirePlainObject(value, path) {
  if (!isPlainObject(value)) {
    throw new TypeError(`${path} 必须是普通对象`);
  }
  return value;
}

export function assertNonEmptyString(value, path) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${path} 必须是非空字符串`);
  }
  return value;
}

export function optionalNonEmptyString(value, path) {
  if (value === undefined || value === null) return null;
  return assertNonEmptyString(value, path);
}

export function assertNonNegativeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${path} 必须是非负安全整数`);
  }
  return value;
}

export function optionalNonNegativeInteger(value, path) {
  if (value === undefined || value === null) return null;
  return assertNonNegativeInteger(value, path);
}

export function assertString(value, path) {
  if (typeof value !== "string") {
    throw new TypeError(`${path} 必须是字符串`);
  }
  return value;
}

export function freezeDeep(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    for (const item of value) freezeDeep(item);
  } else {
    for (const key of Object.keys(value)) freezeDeep(value[key]);
  }
  return Object.freeze(value);
}

export function assertOpaqueReference(value, path) {
  assertNonEmptyString(value, path);
  if (
    value.length > 256 ||
    !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(value) ||
    value.includes("://") ||
    /^data:/i.test(value)
  ) {
    throw new TypeError(
      `${path} 必须是受限的不透明引用（不得是 URL、data: 或平台原始负载）`,
    );
  }
  return value;
}

export function optionalOpaqueReference(value, path) {
  if (value === undefined || value === null) return null;
  return assertOpaqueReference(value, path);
}

/** 仅保留安全文件名，拒绝路径、URL、查询串和控制字符。 */
export function normalizeSafeFileName(value, path) {
  if (value === undefined || value === null) return null;
  assertString(value, path);
  const text = value.trim();
  if (text === "") return null;
  if (
    text.length > 120 ||
    /[\u0000-\u001f\u007f]/.test(text) ||
    text.includes("/") ||
    text.includes("\\") ||
    text.includes("?") ||
    text.includes("#") ||
    text.startsWith("//") ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(text)
  ) {
    throw new TypeError(`${path} 必须是普通文件名，不得含路径、URL 或查询串`);
  }
  return text;
}

export function normalizeMimeType(value, path) {
  if (value === undefined || value === null) return null;
  const text = assertNonEmptyString(value, path).trim();
  if (
    text.length > 100 ||
    !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/.test(text)
  ) {
    throw new TypeError(`${path} 必须是合法 MIME 类型`);
  }
  return text;
}

export function optionalLimit(value, path, min, max) {
  if (value === undefined || value === null) return null;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`${path} 必须是 ${min}..${max} 的整数`);
  }
  return value;
}

const FORBIDDEN_ACTUAL_KEY =
  /^(?:raw|rawPayload|rawEvent|rawReference|packet|payload|body|headers?|cookies?|token|access_token|secret|password|authorization|flag|post_type|message_sent_type)$/i;

/**
 * 回执 actual 只允许受限 JSON：不允许函数/循环引用/平台原始包/凭据键。
 * 返回深拷贝并冻结的新值。
 */
export function normalizeActualValue(value, path = "actual", depth = 0) {
  if (value === null) return null;
  if (typeof value === "string") {
    if (value.length > 1024) {
      throw new TypeError(`${path} 字符串超过 1024 字符`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(`${path} 数值必须有限`);
    }
    return value;
  }
  if (typeof value === "boolean") return value;
  if (depth >= 4) {
    throw new TypeError(`${path} 嵌套超过上限`);
  }
  if (Array.isArray(value)) {
    if (value.length > 50) {
      throw new TypeError(`${path} 数组超过 50 项`);
    }
    return Object.freeze(
      value.map((item, index) =>
        normalizeActualValue(item, `${path}[${index}]`, depth + 1),
      ),
    );
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (keys.length > 50) {
      throw new TypeError(`${path} 字段超过 50 个`);
    }
    const result = {};
    for (const key of keys) {
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
        throw new TypeError(`${path} 含非法字段名`);
      }
      if (FORBIDDEN_ACTUAL_KEY.test(key)) {
        throw new TypeError(
          `${path}.${key} 不得携带平台原始负载、令牌或审批标记`,
        );
      }
      result[key] = normalizeActualValue(value[key], `${path}.${key}`, depth + 1);
    }
    return Object.freeze(result);
  }
  throw new TypeError(`${path} 必须是可序列化的 JSON 值`);
}
