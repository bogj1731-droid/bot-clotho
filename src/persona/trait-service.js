/**
 * 05/控制台读取人格参数的稳定门面。
 *
 * 06-Evolution 的实现位于 src/evolution/：数值维度（EvolutionService）与
 * 自我记忆（SelfMemoryService）共享同一 SQLite 主库。这里只做导出转发，
 * 不改变 05 已发布的包/版本语义；读取请使用 `current(personaId, packageRev)`
 * 返回的深冻结快照，变更只在新轮次生效。
 */
export {
  EvolutionService,
  EvolutionService as TraitService,
  createEvolutionService,
  createTraitService,
} from "../evolution/evolution-service.js";
export { SelfMemoryService } from "../evolution/self-memory.js";
export {
  POLICY_DEFAULTS,
  TRAIT_TYPES,
  isUnitValue,
  parseTraitKey,
  round6,
  stepForSpeed,
} from "../evolution/policy.js";
export {
  areConsecutiveWindows,
  localDateAt,
  weekWindowAt,
} from "../evolution/week.js";
