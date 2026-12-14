export const BRIDGE_FIELD_TYPES = Object.freeze([
  "string",
  "secret",
  "boolean",
  "number",
  "integer",
  "enum",
  "string[]",
]);

const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

export function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isMaskedSecretValue(value) {
  const text = value.trim();
  if (!text) return true;
  if (text === "[redacted]") return true;
  return /^[*•·]+$/.test(text);
}

function pushValueErrors(errors, descriptor, value, path) {
  if (descriptor.type === "string") {
    if (typeof value !== "string") {
      errors.push({ code: "invalid_type", path, message: "必须是字符串" });
      return;
    }
    if (descriptor.minLength !== undefined && value.length < descriptor.minLength) {
      errors.push({ code: "too_short", path, message: `长度不能小于 ${descriptor.minLength}` });
    }
    if (descriptor.maxLength !== undefined && value.length > descriptor.maxLength) {
      errors.push({ code: "too_long", path, message: `长度不能大于 ${descriptor.maxLength}` });
    }
    return;
  }
  if (descriptor.type === "secret") {
    if (typeof value !== "string" || value.length === 0 || value.length > 8192) {
      errors.push({ code: "invalid_secret", path, message: "密钥必须是非空字符串" });
      return;
    }
    if (isMaskedSecretValue(value)) {
      errors.push({ code: "masked_secret_value", path, message: "不能提交遮敏后的占位文本作为密钥" });
    }
    return;
  }
  if (descriptor.type === "boolean") {
    if (typeof value !== "boolean") errors.push({ code: "invalid_type", path, message: "必须是布尔值" });
    return;
  }
  if (descriptor.type === "number" || descriptor.type === "integer") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push({ code: "invalid_type", path, message: "必须是有限数字" });
      return;
    }
    if (descriptor.type === "integer" && !Number.isInteger(value)) {
      errors.push({ code: "invalid_type", path, message: "必须是整数" });
      return;
    }
    if (descriptor.min !== undefined && value < descriptor.min) {
      errors.push({ code: "below_minimum", path, message: `不能小于 ${descriptor.min}` });
    }
    if (descriptor.max !== undefined && value > descriptor.max) {
      errors.push({ code: "above_maximum", path, message: `不能大于 ${descriptor.max}` });
    }
    return;
  }
  if (descriptor.type === "enum") {
    if (!descriptor.options.includes(value)) {
      errors.push({ code: "invalid_option", path, message: "不在允许的选项中" });
    }
    return;
  }
  if (descriptor.type === "string[]") {
    if (!Array.isArray(value)) {
      errors.push({ code: "invalid_type", path, message: "必须是字符串数组" });
      return;
    }
    if (value.length > 256) {
      errors.push({ code: "too_long", path, message: "条目数量不能超过 256" });
      return;
    }
    for (let index = 0; index < value.length; index += 1) {
      if (typeof value[index] !== "string") {
        errors.push({ code: "invalid_type", path: `${path}[${index}]`, message: "必须是字符串" });
      }
    }
  }
}

export function validateConfigSchema(rawSchema) {
  const errors = [];
  const value = { module: {}, instance: {} };
  if (rawSchema === undefined || rawSchema === null) return { ok: true, errors, value };
  if (!isPlainObject(rawSchema)) {
    return {
      ok: false,
      errors: [{ code: "schema_invalid", path: "", message: "configSchema 必须是对象" }],
      value,
    };
  }
  for (const key of Object.keys(rawSchema)) {
    if (key !== "module" && key !== "instance") {
      errors.push({ code: "schema_invalid", path: key, message: "configSchema 仅支持 module 与 instance" });
    }
  }
  for (const section of ["module", "instance"]) {
    const rawSection = rawSchema[section] ?? {};
    if (!isPlainObject(rawSection)) {
      errors.push({ code: "schema_invalid", path: section, message: `${section} 必须是对象` });
      continue;
    }
    for (const [field, descriptor] of Object.entries(rawSection)) {
      const path = `${section}.${field}`;
      if (!FIELD_NAME.test(field)) {
        errors.push({ code: "schema_invalid", path, message: "字段名不合法" });
        continue;
      }
      if (!isPlainObject(descriptor)) {
        errors.push({ code: "schema_invalid", path, message: "字段描述必须是对象" });
        continue;
      }
      let fieldOk = true;
      if (!BRIDGE_FIELD_TYPES.includes(descriptor.type)) {
        errors.push({ code: "schema_invalid", path, message: `不支持的字段类型 ${String(descriptor.type)}` });
        fieldOk = false;
      }
      if (descriptor.required !== undefined && typeof descriptor.required !== "boolean") {
        errors.push({ code: "schema_invalid", path, message: "required 必须是布尔值" });
        fieldOk = false;
      }
      if (descriptor.restart !== undefined && typeof descriptor.restart !== "boolean") {
        errors.push({ code: "schema_invalid", path, message: "restart 必须是布尔值" });
        fieldOk = false;
      }
      if (descriptor.type === "secret" && descriptor.default !== undefined) {
        errors.push({ code: "schema_invalid", path, message: "secret 字段不能声明默认值" });
        fieldOk = false;
      }
      if (descriptor.type === "enum") {
        if (!Array.isArray(descriptor.options) || descriptor.options.length === 0) {
          errors.push({ code: "schema_invalid", path, message: "enum 字段需要非空 options" });
          fieldOk = false;
        }
      }
      for (const bound of ["min", "max", "minLength", "maxLength"]) {
        if (descriptor[bound] !== undefined && (typeof descriptor[bound] !== "number" || !Number.isFinite(descriptor[bound]))) {
          errors.push({ code: "schema_invalid", path, message: `${bound} 必须是数字` });
          fieldOk = false;
        }
      }
      if (descriptor.default !== undefined) {
        const defaultErrors = [];
        pushValueErrors(defaultErrors, descriptor, descriptor.default, `${path}.default`);
        for (const error of defaultErrors) {
          errors.push({ code: "schema_invalid", path: error.path, message: `默认值不合法: ${error.message}` });
          fieldOk = false;
        }
      }
      if (!fieldOk) continue;
      const normalized = { type: descriptor.type };
      for (const key of ["required", "restart", "options", "min", "max", "minLength", "maxLength"]) {
        if (descriptor[key] !== undefined) {
          normalized[key] = key === "options" ? [...descriptor.options] : descriptor[key];
        }
      }
      if (descriptor.default !== undefined) normalized.default = structuredClone(descriptor.default);
      value[section][field] = normalized;
    }
  }
  return { ok: errors.length === 0, errors, value };
}

/**
 * Validates non-secret settings. Secret fields must be changed via normalizeSecretOps.
 */
export function normalizeSettings(schema, input, { partial = false, current = {} } = {}) {
  const errors = [];
  const source = input === undefined || input === null ? {} : input;
  if (!isPlainObject(source)) {
    return { ok: false, errors: [{ code: "invalid_settings", path: "", message: "设置必须是对象" }], value: {} };
  }
  const value = partial ? structuredClone(current ?? {}) : {};
  for (const [field, item] of Object.entries(source)) {
    if (field === "personaId") {
      errors.push({ code: "persona_field_not_accepted", path: field, message: "不接受 personaId；账号人格绑定由身份模块管理" });
      continue;
    }
    const descriptor = schema[field];
    if (!descriptor) {
      errors.push({ code: "unknown_field", path: field, message: `未知设置字段 ${field}` });
      continue;
    }
    if (descriptor.type === "secret") {
      errors.push({ code: "secret_requires_secret_ops", path: field, message: "密钥字段必须通过 replace/clear 操作修改" });
      continue;
    }
    const fieldErrors = [];
    pushValueErrors(fieldErrors, descriptor, item, field);
    if (fieldErrors.length) {
      errors.push(...fieldErrors);
      continue;
    }
    value[field] = structuredClone(item);
  }
  if (!partial) {
    for (const [field, descriptor] of Object.entries(schema)) {
      if (descriptor.type === "secret") continue;
      if (Object.prototype.hasOwnProperty.call(source, field)) continue;
      if (descriptor.default !== undefined) {
        value[field] = structuredClone(descriptor.default);
      } else if (descriptor.required === true) {
        errors.push({ code: "required_field_missing", path: field, message: `缺少必填字段 ${field}` });
      }
    }
  }
  for (const field of Object.keys(value)) {
    const descriptor = schema[field];
    if (!descriptor || descriptor.type === "secret") delete value[field];
  }
  return { ok: errors.length === 0, errors, value };
}

/**
 * Secret operations are write-only: {field: {op:"set"|"replace"|"clear", value?}}.
 * Shorthand string values are accepted as set (when unconfigured) or replace.
 */
export function normalizeSecretOps(schema, input, { configured = {} } = {}) {
  const errors = [];
  const ops = [];
  if (input === undefined || input === null) return { ok: true, errors, ops };
  if (!isPlainObject(input)) {
    return { ok: false, errors: [{ code: "invalid_secret_ops", path: "", message: "密钥操作必须是对象" }], ops };
  }
  const state = {};
  for (const [field, descriptor] of Object.entries(schema)) {
    if (descriptor.type === "secret") state[field] = configured[field] === true;
  }
  for (const [field, raw] of Object.entries(input)) {
    if (field === "personaId") {
      errors.push({ code: "persona_field_not_accepted", path: field, message: "不接受 personaId；账号人格绑定由身份模块管理" });
      continue;
    }
    const descriptor = schema[field];
    if (!descriptor || descriptor.type !== "secret") {
      errors.push({ code: "not_secret_field", path: field, message: `${field} 不是密钥字段` });
      continue;
    }
    let op = null;
    let value;
    if (typeof raw === "string") {
      op = state[field] ? "replace" : "set";
      value = raw;
    } else if (isPlainObject(raw)) {
      if (typeof raw.op === "string") op = raw.op;
      else if ("set" in raw) op = "set";
      else if ("replace" in raw) op = "replace";
      else if ("clear" in raw && raw.clear !== false) op = "clear";
      if (value === undefined) {
        if ("value" in raw) value = raw.value;
        else if ("set" in raw) value = raw.set;
        else if ("replace" in raw) value = raw.replace;
      }
    }
    if (!["set", "replace", "clear"].includes(op)) {
      errors.push({ code: "invalid_secret_operation", path: field, message: "密钥操作必须是 set、replace 或 clear" });
      continue;
    }
    if (op === "set" || op === "replace") {
      if (typeof value !== "string" || value.length === 0 || value.length > 8192) {
        errors.push({ code: "invalid_secret_value", path: field, message: "密钥值必须是非空字符串" });
        continue;
      }
      if (isMaskedSecretValue(value)) {
        errors.push({ code: "masked_secret_value", path: field, message: "不能提交遮敏后的占位文本作为密钥" });
        continue;
      }
    }
    if (op === "set") {
      if (state[field]) {
        errors.push({ code: "secret_already_configured_use_replace", path: field, message: "密钥已配置，请使用 replace 替换" });
        continue;
      }
      state[field] = true;
      ops.push({ field, op, value });
    } else if (op === "replace") {
      if (!state[field]) {
        errors.push({ code: "secret_not_configured", path: field, message: "密钥尚未配置，不能用 replace" });
        continue;
      }
      ops.push({ field, op, value });
    } else {
      if (!state[field]) {
        errors.push({ code: "secret_not_configured", path: field, message: "密钥尚未配置，不能 clear" });
        continue;
      }
      state[field] = false;
      ops.push({ field, op: "clear" });
    }
  }
  return { ok: errors.length === 0, errors, ops };
}

export function configuredSecrets(schema, secretRefs = {}) {
  const result = {};
  for (const [field, descriptor] of Object.entries(schema)) {
    if (descriptor.type === "secret") result[field] = Boolean(secretRefs?.[field]);
  }
  return result;
}

export function validateRequiredSecrets(schema, secretRefs = {}) {
  const errors = [];
  for (const [field, descriptor] of Object.entries(schema)) {
    if (descriptor.type !== "secret" || descriptor.required !== true) continue;
    if (!secretRefs?.[field]) {
      errors.push({ code: "required_secret_missing", path: field, message: `缺少必填密钥 ${field}` });
    }
  }
  return errors;
}

export function fieldRequiresRestart(descriptor, { secretChanged = false } = {}) {
  if (typeof descriptor?.restart === "boolean") return descriptor.restart;
  return secretChanged;
}

export function changedSettingKeys(oldSettings = {}, newSettings = {}) {
  const keys = new Set([...Object.keys(oldSettings ?? {}), ...Object.keys(newSettings ?? {})]);
  const changed = [];
  for (const key of keys) {
    if (JSON.stringify(oldSettings?.[key]) !== JSON.stringify(newSettings?.[key])) changed.push(key);
  }
  return changed;
}

export function changedSecretKeys(oldRefs = {}, newRefs = {}) {
  const keys = new Set([...Object.keys(oldRefs ?? {}), ...Object.keys(newRefs ?? {})]);
  const changed = [];
  for (const key of keys) {
    if (oldRefs?.[key] !== newRefs?.[key]) changed.push(key);
  }
  return changed;
}

export function restartAnalysis(schema, oldSettings, newSettings, oldRefs, newRefs) {
  const settingKeys = changedSettingKeys(oldSettings, newSettings);
  const secretKeys = changedSecretKeys(oldRefs, newRefs);
  const restartFields = [];
  for (const field of settingKeys) {
    const descriptor = schema[field];
    if (descriptor && fieldRequiresRestart(descriptor)) restartFields.push(field);
  }
  for (const field of secretKeys) {
    const descriptor = schema[field];
    if (!descriptor || fieldRequiresRestart(descriptor, { secretChanged: true })) restartFields.push(field);
  }
  return {
    settingKeys,
    secretKeys,
    restartFields: [...new Set(restartFields)],
    requiresRestart: restartFields.length > 0,
  };
}
