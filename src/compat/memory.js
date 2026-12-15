// Clotho 03 旧记忆 API 兼容门面：只做参数形状转换并转发 MemoryService，不持第二套逻辑或写源。
import { randomUUID } from "node:crypto";
import { normalizeMemoryKey } from "../memory/service.js";

function keyText(key) {
  return Array.isArray(key) ? JSON.stringify(key) : String(key);
}

function legacyParts(key) {
  const text = keyText(key);
  if (!text.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 兼容旧 store.remember/memories 的 legacy key：构造保守的 legacy-global 访问上下文。
 * 仅在旧调用方没有 AccessContext 时由兼容层使用；不绑定真实身份或权限，不用于新入口。
 */
export function legacyAccessForKey(key, { purpose = "memory", write = false } = {}) {
  const parts = legacyParts(key) ?? [];
  const kind = parts[0];
  const channel = typeof parts[1] === "string" && parts[1] ? parts[1] : "legacy";
  const subject = typeof parts[2] === "string" && parts[2] ? parts[2] : (kind === "identity-memory" ? parts[1] : "local-owner");
  const isGroup = kind === "group-memory";
  const userId = isGroup ? "legacy-actor" : (subject || "local-owner");
  const route = {
    platform: "local",
    namespace: "legacy",
    botAccountId: String(channel || "legacy"),
    conversationType: isGroup ? "group" : "private",
    conversationId: String(isGroup ? (subject || "legacy-group") : (userId || "local-owner")),
  };
  return Object.freeze({
    actor: Object.freeze({ identityId: userId, linkId: null, refs: [] }),
    route: Object.freeze(route),
    routeId: `legacy:${kind}:${channel}:${subject}`,
    purpose,
    identityVersion: 1,
    permissionVersion: 1,
    sharedRouteIds: Object.freeze([]),
    postKey: null,
    writeAllowed: write,
    readOnly: !write,
    legacyUnbound: true,
  });
}

/**
 * 仅为旧测试/没有 SqliteStorage 的注入式 store 提供最小兼容适配。
 * 生产装配必须注入 MemoryService；该适配不作为新服务失败时的回退。
 */
export function createLegacyStoreMemoryService(store) {
  if (!store) throw new TypeError("旧 store 记忆兼容适配需要 store");
  return {
    legacyEvidenceBinding: true,
    async read(access, { keys = null, limit = null, includeCandidate = false } = {}) {
      const key = Array.isArray(keys) && keys.length ? keys[0] : (keys ?? null);
      const items = key === null
        ? []
        : await store.memories(key, {
            ...(Number.isInteger(limit) ? { limit } : {}),
            ...(Array.isArray(access?.legacyMemoryKeys) && access.legacyMemoryKeys.length
              ? { extraKeys: access.legacyMemoryKeys }
              : {}),
          });
      const mapped = (Array.isArray(items) ? items : [])
        .filter((item) => includeCandidate || item?.status !== "candidate")
        .map((item) => ({
          ...item,
          memoryId: item.id,
          text: item.text ?? item.content ?? "",
          revision: item.version ?? item.revision ?? null,
        }));
      return { items: mapped, partial: false, degradation: [] };
    },
    async apply(_access, input = {}) {
      const content = input?.memory?.content ?? input?.memory ?? "";
      const saved = await store.remember(input.key, String(content), {
        type: input?.memory?.type,
        importance: input?.memory?.importance,
        source: input?.memory?.source ?? "auto",
        ...(input?.memory?.audience ? { audience: input.memory.audience } : {}),
        ...(input?.memory?.factState ? { status: input.memory.factState } : {}),
        ...(Number.isInteger(input?.maxPerScope ?? input?.maxMemories)
          ? { maxMemories: input.maxPerScope ?? input.maxMemories }
          : {}),
      });
      if (!saved?.id) return { status: "rejected", reason: "rejected", memoryId: null };
      return {
        status: saved.status === "candidate" ? "candidate" : "applied",
        memoryId: saved.id,
        revision: saved.version ?? saved.revision ?? null,
      };
    },
    async search(_access, { keys = null, query = "", limit = 10 } = {}) {
      const key = Array.isArray(keys) && keys.length ? keys[0] : (keys ?? null);
      const results = key === null ? [] : await store.searchMemories(key, query, { limit });
      return { results: Array.isArray(results) ? results : [], partial: false };
    },
    async forget(_access, { memoryId, key = null } = {}) {
      const removed = await store.forget(key ?? "", memoryId);
      return { status: removed ? "applied" : "rejected", removed: Boolean(removed), reason: removed ? undefined : "not_found" };
    },
    async clear(_access, { key } = {}) {
      const removedCount = await store.clearMemories(key);
      return { status: "applied", removedCount: Number(removedCount) || 0 };
    },
  };
}

export function createMemoryCompat({ memoryService, profileService = null } = {}) {
  if (!memoryService) throw new TypeError("MemoryCompat 需要 MemoryService");

  async function read(access, key, options = {}) {
    const normalized = key === null || key === undefined ? null : normalizeMemoryKey(key);
    const result = await memoryService.read(access, {
      keys: normalized === null ? null : [normalized],
      limit: options.limit ?? null,
      asOf: options.asOf ?? null,
      includeCandidate: options.includeCandidate === true,
    });
    return result.items;
  }

  async function remember(access, key, text, options = {}) {
    const normalized = normalizeMemoryKey(key);
    const result = await memoryService.apply(access, {
      opId: options.opId ?? `legacy-remember-${randomUUID()}`,
      key: normalized,
      memory: {
        content: String(text ?? ""),
        kind: options.kind,
        type: options.type,
        importance: options.importance,
        ownerKey: options.ownerKey,
        audience: options.audience,
        factState: options.factState,
        basisKind: options.basisKind,
        source: options.source,
      },
      evidence: options.evidence ?? null,
      sourceSnapshot: options.sourceSnapshot ?? null,
      expectedRev: options.expectedRev,
      ...(Number.isInteger(options.maxMemories)
        ? { maxPerScope: options.maxMemories }
        : {}),
    });
    if (result.status !== "applied" && result.status !== "candidate") return null;
    return {
      id: result.memoryId,
      key: normalized,
      text: String(text ?? ""),
      type: options.type ?? "fact",
      importance: options.importance ?? 5,
      source: options.source ?? "manual",
      status: result.status === "applied" ? "confirmed" : "candidate",
      revision: result.revision,
    };
  }

  async function search(access, key, query, options = {}) {
    const normalized = normalizeMemoryKey(key);
    const result = await memoryService.search(access, {
      keys: [normalized],
      query,
      limit: options.limit ?? 10,
    });
    return result.results;
  }

  async function forget(access, key, memoryId, options = {}) {
    return memoryService.forget(access, {
      opId: options.opId ?? `legacy-forget-${randomUUID()}`,
      memoryId,
      reason: options.reason ?? "forget",
      expectedRev: options.expectedRev,
    });
  }

  async function clear(access, key, options = {}) {
    return memoryService.clear(access, {
      opId: options.opId ?? `legacy-clear-${randomUUID()}`,
      key,
      reason: options.reason ?? "clear",
      expectedRev: options.expectedRev,
    });
  }

  async function correct(access, memoryId, patch, options = {}) {
    return memoryService.correct(access, {
      opId: options.opId ?? `legacy-correct-${randomUUID()}`,
      memoryId,
      patch,
      evidence: options.evidence ?? null,
      sourceSnapshot: options.sourceSnapshot ?? null,
      expectedRev: options.expectedRev,
    });
  }

  return {
    read,
    remember,
    search,
    forget,
    clear,
    correct,
    invalidateDerived: (input) => memoryService.invalidateDerived(input),
    get service() { return memoryService; },
    get profileService() { return profileService; },
  };
}
