// 03 回忆服务模块入口。仅导出只读服务与其纯函数；不包含任何发送、
// 修改关系、授予权限或写记忆的接口。
export {
  DEFAULT_ASSOCIATION,
  resolveRecallConfig,
} from "./config.js";
export { parseRecallIntent } from "./match.js";
export {
  DAY_MS,
  computeDecay,
  importanceTerm,
  classifyHalfLife,
  toTimestampMs,
  decorateCandidateScore,
  compareRecallCandidates,
  rankRecallCandidates,
} from "./ranking.js";
export {
  RECALL_PREDICATES,
  DEFAULT_EDGE_WEIGHTS,
  normalizeSupportSet,
  expandAssociations,
} from "./graph.js";
export {
  extractSnapshotSources,
  mergeSourceVersions,
  buildRecallSnapshot,
  toModelRecallView,
  withModelRecallView,
} from "./handoff.js";
export { RecallService, createRecallService } from "./service.js";
