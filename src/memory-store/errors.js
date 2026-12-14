// 统一错误类型：code 供调用方与测试精确判断，details 只放结构化摘要，不放原文正文。
export class MemoryStoreError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = "MemoryStoreError";
    this.code = code;
    this.details = details;
  }
}

export default MemoryStoreError;
