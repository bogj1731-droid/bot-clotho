// 向量数值校验与存储编解码。派生库只保存 Float32 BLOB，不保存任何来源正文。

export const VECTOR_ERROR_CODE = "INVALID_VECTOR";

export class VectorValueError extends Error {
  constructor(message) {
    super(message);
    this.name = "VectorValueError";
    this.code = VECTOR_ERROR_CODE;
  }
}

function looksLikeVector(value) {
  return Array.isArray(value) || ArrayBuffer.isView(value);
}

function toNumberList(value) {
  if (!looksLikeVector(value)) {
    throw new VectorValueError("向量必须是数字数组或 TypedArray");
  }
  const list = Array.from(value);
  if (!list.length) throw new VectorValueError("向量不能为空");
  for (const item of list) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      throw new VectorValueError("向量数值必须全部是有限数字");
    }
  }
  return list;
}

/**
 * L2 归一化。零范数或非有限结果整条拒绝，调用方不得发布该批次。
 */
export function l2Normalize(value) {
  const list = toNumberList(value);
  let sum = 0;
  for (const item of list) sum += item * item;
  if (!Number.isFinite(sum) || sum <= 0) {
    throw new VectorValueError("向量范数为零或溢出，不能归一化");
  }
  const norm = Math.sqrt(sum);
  const normalized = list.map((item) => item / norm);
  if (normalized.some((item) => !Number.isFinite(item))) {
    throw new VectorValueError("归一化后出现非有限数值");
  }
  return normalized;
}

export function encodeVectorBlob(value) {
  const list = toNumberList(value);
  const bytes = new Uint8Array(list.length * 4);
  const view = new DataView(bytes.buffer);
  for (let index = 0; index < list.length; index += 1) {
    view.setFloat32(index * 4, list[index], true);
  }
  return bytes;
}

export function decodeVectorBlob(blob) {
  if (!(blob instanceof Uint8Array)) {
    throw new VectorValueError("存储向量必须是 Uint8Array/Buffer BLOB");
  }
  if (blob.byteLength === 0 || blob.byteLength % 4 !== 0) {
    throw new VectorValueError("存储向量 BLOB 长度不合法");
  }
  const view = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const result = new Array(blob.byteLength / 4);
  for (let index = 0; index < result.length; index += 1) {
    const number = view.getFloat32(index * 4, true);
    if (!Number.isFinite(number)) {
      throw new VectorValueError("存储向量包含非有限数值");
    }
    result[index] = number;
  }
  return result;
}

/**
 * 余弦距离（1 - cos）。仅给测试/本地校验使用；线上距离由 SQLite 扩展计算。
 */
export function cosineDistance(a, b) {
  const left = toNumberList(a);
  const right = toNumberList(b);
  if (left.length !== right.length) {
    throw new VectorValueError("余弦距离的两个向量维度不一致");
  }
  let dot = 0;
  let normLeft = 0;
  let normRight = 0;
  for (let index = 0; index < left.length; index += 1) {
    dot += left[index] * right[index];
    normLeft += left[index] * left[index];
    normRight += right[index] * right[index];
  }
  const denominator = Math.sqrt(normLeft) * Math.sqrt(normRight);
  if (!(denominator > 0) || !Number.isFinite(denominator)) {
    throw new VectorValueError("余弦距离遇到零向量或溢出");
  }
  return 1 - dot / denominator;
}
