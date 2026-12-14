// Clotho 01 统一读写门面：所有普通记忆读取、写入、失效投影与旧 ID 回查从这里进入。
// access 每次重新解析并下传；仓库/迁移器不缓存授权。
import { MemoryStoreRepository } from "../storage/memory-store-repository.js";
import { resolveAccess } from "./access.js";
import { LEGACY_SOURCE } from "./constants.js";
import { MemoryStoreError } from "./errors.js";
import { LegacyMemoryMigrator } from "./legacy.js";
import {
  normalizeEligibleOptions,
  normalizeInvalidationRequest,
  normalizeLegacyLookup,
  normalizeMemoryRequest,
  normalizeReadOptions,
} from "./validation.js";

export class MemoryStore {
  constructor(storage, options = {}) {
    if (!storage || typeof storage.withWriteBarrier !== "function") {
      throw new TypeError("MemoryStore 需要 SqliteStorage（含 withWriteBarrier/transaction）");
    }
    this.storage = storage;
    this.repository = new MemoryStoreRepository(storage, options);
    this.legacy = new LegacyMemoryMigrator(storage, options);
  }

  // 写入入口：opId 幂等、expectedRev CAS、充分证据组与学习 epoch 在写屏障内校验。
  async apply(access, request) {
    const ctx = resolveAccess(access);
    const normalized = normalizeMemoryRequest(request);
    return this.repository.apply(ctx, normalized);
  }

  // 读取资格列表：只返回当前（或 asOf 时点）证据充分、受众可读的元数据，不返回正文。
  async eligible(access, options = {}) {
    const ctx = resolveAccess(access);
    return this.repository.eligible(ctx, normalizeEligibleOptions(options));
  }

  // 单条读取：资格判断通过后才解析正文；不合格返回 null。
  async read(access, options = {}) {
    const ctx = resolveAccess(access);
    const normalized = normalizeReadOptions(options);
    return this.repository.read(ctx, normalized);
  }

  // 项级失效主库投影：独立治理日志由治理流程先行写入，同一 operationId 重放安全。
  async markInvalidation(access, request) {
    const ctx = resolveAccess(access);
    return this.repository.markInvalidation(ctx, normalizeInvalidationRequest(request));
  }

  // 旧 ID 回查：返回唯一处置与全部新对象 ID；不属于当前人格时返回 null。
  async resolveLegacyId(access, lookup) {
    const ctx = resolveAccess(access);
    return this.repository.resolveLegacyId(ctx, normalizeLegacyLookup(lookup, LEGACY_SOURCE));
  }

  // 旧 store_memories 迁移（只读旧表，不写年库）。preview 不落库；apply 每批事务提交。
  async previewLegacyMigration(options = {}) {
    return this.legacy.preview(options);
  }

  async applyLegacyMigration(options = {}) {
    return this.legacy.apply(options);
  }
}

export function createMemoryStore(storage, options = {}) {
  return new MemoryStore(storage, options);
}

export { MemoryStoreError };
