/**
 * 阶段 11-Media 入口：媒体产物、派生记录、投递回执与能力注册表。
 *
 * 生成任务的异步生命周期（视频默认关闭）位于 src/media-generation/jobs.js；
 * 输入解析的现有实现（src/input-media/）不被替换，仅通过能力注册表暴露其
 * 是否可用与默认关闭的语义。
 */

export {
  MediaArtifactStore,
  createMediaArtifactStore,
  MEDIA_ARTIFACT_KINDS,
  DEFAULT_ARTIFACT_TTL_MS,
  sanitizeOrigin,
  sniffVideoMime,
} from "./artifacts.js";
export {
  MediaDerivationLedger,
  createMediaDerivationLedger,
} from "./derivations.js";
export {
  MediaDeliveryService,
  createMediaDeliveryService,
} from "./delivery.js";
export {
  createMediaCapabilityRegistry,
  MediaCapabilityRegistry,
  MEDIA_REASON_MESSAGES,
} from "../extensions/media-capabilities.js";
export {
  MediaJobStore,
  createMediaJobStore,
} from "../media-generation/job-store.js";
export {
  MediaJobService,
  createMediaJobService,
} from "../media-generation/jobs.js";
