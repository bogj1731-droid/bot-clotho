/**
 * 06-Evolution 模块入口。
 */
export {
  EvolutionService,
  EvolutionService as TraitService,
  createEvolutionService,
  createTraitService,
} from "./evolution-service.js";
export { SelfMemoryService } from "./self-memory.js";
export {
  POLICY_DEFAULTS,
  SPEEDS,
  TRAIT_TYPES,
  clamp01,
  computeWeekDelta,
  computeWindowResult,
  containsUnverifiedRealWorldClaim,
  isUnitValue,
  meanRounded,
  normalizePolicy,
  parseTraitKey,
  round6,
  stepForSpeed,
} from "./policy.js";
export {
  areConsecutiveWindows,
  assertTimeZone,
  localDateAt,
  localParts,
  weekWindowAt,
  weekWindowOfLocalDate,
} from "./week.js";
export { ensureEvolutionSchema, mainSql as EVOLUTION_MAIN_SQL } from "../storage/migrations/018-evolution.js";
