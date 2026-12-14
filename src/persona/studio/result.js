/**
 * studio 内部结果工具：版本冲突统一带 status=409，便于后续 HTTP 层映射。
 */
import { fail } from "../../core/contracts.js";

export function conflict(code, message) {
  return { ...fail(code, message), status: 409 };
}

export function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}
