// Clotho 01 MemoryStore 的枚举与常量。所有枚举同时由迁移 017 的 CHECK 约束守护。

export const MEMORY_KINDS = Object.freeze(["claim", "entity", "anchor", "edge", "profile"]);

export const FACT_STATES = Object.freeze(["reported", "planned", "occurred", "cancelled"]);

// basis_kind 记录“这条判断是怎么知道的”，与业务时态 fact_state 分列。
export const BASIS_KINDS = Object.freeze([
  "self_statement",
  "reported_by_other",
  "observation",
  "own_delivered",
  "manual",
  "legacy_unknown",
]);

export const REVISION_DISPOSITIONS = Object.freeze([
  "active",
  "changed",
  "wrong",
  "withdrawn",
  "capacity_evicted",
  "forgotten",
]);

// 修订被新版本取代时允许标记的旧版本处置。
export const SUPERSEDE_DISPOSITIONS = Object.freeze(["changed", "wrong", "withdrawn"]);

export const REVISION_STATUSES = Object.freeze([
  "candidate",
  "confirmed",
  "retracted_pending",
  "blocked",
]);

export const PROFILE_KINDS = Object.freeze(["personal", "member", "group", "impression"]);

export const PROFILE_FIELD_CATEGORIES = Object.freeze([
  "self_report",
  "observation",
  "impression",
]);

export const INVALIDATION_MODES = Object.freeze([
  "invalidate_current",
  "wrong",
  "withdrawn",
  "forget",
]);

export const MEMORY_ACTIONS = Object.freeze(["create", "revise"]);

export const WRITE_OUTCOMES = Object.freeze(["applied", "stale", "held"]);

export const DERIVED_KIND = "memory_revision_set";

export const LEGACY_SOURCE = "store_memories";

// 画像/分组上下文的显式公共值，不使用 NULL 表达“通用”。
export const COMMON_CONTEXT = "common";

export const MEMORY_LIMITS = Object.freeze({
  maxTextChars: 32000,
  maxLocatorsPerSet: 64,
  maxSupportSets: 32,
  maxParentsPerSet: 64,
  defaultImportance: 5,
});
