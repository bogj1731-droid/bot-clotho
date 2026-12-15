/**
 * 09-Autonomy 统一候选层公开入口。
 */
export {
  CANDIDATE_CAPABILITIES,
  CANDIDATE_ENVELOPE_VERSION,
  CANDIDATE_GATE_STAGES,
  CANDIDATE_STATUSES,
  CandidateError,
  buildCandidate,
  candidateIdFor,
  candidateView,
  personaDescriptor,
  routeIdFor,
  validateCandidate,
} from "./catalog.js";
export { CandidateGate, createCandidateGate } from "./gate.js";
export { CandidateExecutor, createCandidateExecutor } from "./executor.js";
export { CandidateService, createCandidateService } from "./service.js";
