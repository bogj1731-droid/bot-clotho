// 09-Vector 公共出口：配置、模型空间、向量数学、派生库、来源适配与检索服务。
// 该能力默认关闭；上层仅在显式配置且需要时接线，不自动启动索引/重建任务。

export {
  VECTOR_BACKENDS,
  VECTOR_PURPOSES,
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  MAX_TIMEOUT_MS,
  DEFAULT_VECTOR_LIMITS,
  normalizeVectorConfig,
  isVectorPurposeAllowed,
} from "./config.js";
export {
  MAX_DIMENSION,
  buildModelKey,
  parseModelKey,
} from "./model-key.js";
export {
  VectorValueError,
  l2Normalize,
  encodeVectorBlob,
  decodeVectorBlob,
  cosineDistance,
} from "./vectors.js";
export {
  VECTOR_STORE_SCHEMA_VERSION,
  defaultSqliteVecLoader,
  VectorStore,
} from "./store.js";
export {
  defaultIndexableText,
  createMemoryVectorSource,
} from "./memory-source.js";
export {
  VectorService,
  createVectorService,
} from "./service.js";
