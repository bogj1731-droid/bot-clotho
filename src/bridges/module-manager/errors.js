import { redactSecrets } from "../../adapters/shared.js";

/**
 * Bridge module manager error with an HTTP status suitable for the admin router.
 * Messages are always safe to display: callers must not include credentials.
 */
export class BridgeModuleError extends Error {
  constructor(code, message, { status = 400, details = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "BridgeModuleError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export function errorInfo(error, fallbackCode = "BRIDGE_ERROR") {
  if (!error) return null;
  if (error instanceof BridgeModuleError) {
    return {
      code: error.code,
      message: redactSecrets(String(error.message)),
      status: error.status,
      category: error.category ?? null,
      retryable: typeof error.retryable === "boolean" ? error.retryable : undefined,
    };
  }
  const raw = typeof error === "string" ? { message: error } : error;
  const code = typeof raw?.code === "string" && raw.code ? raw.code : fallbackCode;
  const message = raw?.message ? String(raw.message) : String(raw ?? fallbackCode);
  return {
    code,
    message: redactSecrets(message),
    status: Number.isInteger(raw?.status) ? raw.status : undefined,
    category: raw?.category ?? null,
    retryable: typeof raw?.retryable === "boolean" ? raw.retryable : undefined,
  };
}

export function isAuthFailure(info) {
  if (!info) return false;
  if (info.retryable === false && /\b(AUTH|CREDENTIAL|LOGIN|TOKEN|UNAUTHORIZED|FORBIDDEN)\b/i.test(String(info.code ?? ""))) {
    return true;
  }
  if (String(info.category ?? "").toLowerCase() === "auth") return true;
  return /(AUTH|CREDENTIAL|LOGIN_FAILED|TOKEN_INVALID|UNAUTHORIZED|FORBIDDEN|INVALID_TOKEN|BAD_TOKEN)/i.test(
    String(info.code ?? ""),
  );
}

export function isRetryableFailure(info) {
  if (!info) return false;
  if (isAuthFailure(info)) return false;
  if (info.retryable === false) return false;
  if (info.retryable === true) return true;
  if (info.category === "config" || info.category === "permission" || info.category === "validation") return false;
  return true;
}
