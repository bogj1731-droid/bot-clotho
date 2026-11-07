/**
 * 双端私聊绑定：A 发起、B 认领、双方各确认同一请求后才合并。
 *
 * - 只允许各自私聊路由参与；群里不发码、不展示绑定列表。
 * - 一次性令牌只在本方法返回值中出现一次，数据库仅保存 SHA-256 摘要。
 * - 默认 10 分钟有效、一次完成、基本尝试限制；过期/同端/重复认领拒绝。
 * - 合并只是归属变化，不自动增加私聊共享，也不改写原事件。
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";

const CONVERSATION_TYPES = new Set(["private", "group", "qzone_thread"]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isPositiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validateRef(ref) {
  if (!isRecord(ref)) return fail("INVALID_REF", "identity ref 必须是普通对象");
  for (const field of ["platform", "namespace", "externalId"]) {
    const value = ref[field];
    if (typeof value === "number" || typeof value === "bigint") {
      return fail(
        "INVALID_REF",
        `identity.${field} 必须是字符串 ID；数值 ID 不做隐式转换`,
      );
    }
    if (!isNonEmptyString(value)) {
      return fail("INVALID_REF", `identity.${field} 必须是非空字符串`);
    }
  }
  return null;
}

function validateRoute(route) {
  if (!isRecord(route)) return fail("INVALID_ROUTE", "route 必须是普通对象");
  for (const field of [
    "platform",
    "namespace",
    "botAccountId",
    "conversationId",
  ]) {
    const value = route[field];
    if (typeof value === "number" || typeof value === "bigint") {
      return fail(
        "INVALID_ROUTE",
        `route.${field} 必须是字符串 ID；数值 ID 不做隐式转换`,
      );
    }
    if (!isNonEmptyString(value)) {
      return fail("INVALID_ROUTE", `route.${field} 必须是非空字符串`);
    }
  }
  if (!CONVERSATION_TYPES.has(route.conversationType)) {
    return fail("INVALID_ROUTE", "route.conversationType 不合法");
  }
  return null;
}

/**
 * 绑定服务。
 */
export class BindingService {
  #identityService;
  #storage;
  #now;
  #ttlMs;
  #maxAttempts;

  /**
   * @param {import("./service.js").IdentityService} identityService
   * @param {{now?: () => number, ttlMs?: number, maxAttempts?: number}} [options]
   */
  constructor(
    identityService,
    { now = Date.now, ttlMs = 600000, maxAttempts = 5 } = {},
  ) {
    if (
      !identityService ||
      typeof identityService.resolve !== "function" ||
      typeof identityService.merge !== "function"
    ) {
      throw new TypeError("identityService 必须提供 resolve/merge");
    }
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    if (!isPositiveInteger(ttlMs)) {
      throw new TypeError("ttlMs 必须是正安全整数");
    }
    if (!isPositiveInteger(maxAttempts)) {
      throw new TypeError("maxAttempts 必须是正安全整数");
    }
    this.#identityService = identityService;
    this.#storage = identityService.storage;
    this.#now = now;
    this.#ttlMs = ttlMs;
    this.#maxAttempts = maxAttempts;
  }

  #nowMillis() {
    const value = this.#now();
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError("now() 必须返回 UTC 毫秒的非负安全整数");
    }
    return value;
  }

  #digest(token) {
    return createHash("sha256").update(token).digest("hex");
  }

  #validateParticipant(ref, route) {
    const invalidRef = validateRef(ref);
    if (invalidRef) return invalidRef;
    const invalidRoute = validateRoute(route);
    if (invalidRoute) return invalidRoute;
    if (route.conversationType !== "private") {
      return fail("BINDING_PRIVATE_ONLY", "绑定只允许私聊路由");
    }
    if (
      route.platform !== ref.platform ||
      route.namespace !== ref.namespace ||
      route.conversationId !== ref.externalId
    ) {
      return fail("ROUTE_NOT_OWNED", "路由不属于该参与者");
    }
    return null;
  }

  /**
   * 发起绑定，返回只出现一次的一次性令牌。
   * @param {{initiator: object, route: object}} input
   */
  async start({ initiator, route } = {}) {
    const invalid = this.#validateParticipant(initiator, route);
    if (invalid) return invalid;
    const resolved = await this.#identityService.resolve(initiator);
    if (!resolved.ok) return resolved;

    const now = this.#nowMillis();
    const expiresAt = now + this.#ttlMs;
    if (!Number.isSafeInteger(expiresAt)) {
      return fail("INVALID_BINDING", "绑定过期时间溢出");
    }
    const token = randomBytes(32).toString("base64url");
    const requestId = randomUUID();

    await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        db.prepare(
          `INSERT INTO binding_requests (
             id, from_link_id, from_identity_id, to_link_id, to_identity_id,
             token_digest, expires_at, initiator_confirmed, claimant_confirmed,
             state, attempts, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, NULL, ?, ?, 0, 0, 'pending', 0, ?, ?)`,
        ).run(
          requestId,
          resolved.value.linkId,
          resolved.value.identityId,
          this.#digest(token),
          expiresAt,
          now,
          now,
        );
      }),
    );
    return ok({ requestId, token, expiresAt });
  }

  /**
   * 另一端认领；认领不代表确认，不会合并。
   * @param {{token: string, claimant: object, route: object}} input
   */
  async claim({ token, claimant, route } = {}) {
    if (!isNonEmptyString(token)) {
      return fail("INVALID_TOKEN", "token 必须是非空字符串");
    }
    const invalid = this.#validateParticipant(claimant, route);
    if (invalid) return invalid;
    const tokenDigest = this.#digest(token);

    const pre = this.#storage.main
      .prepare("SELECT * FROM binding_requests WHERE token_digest = ?")
      .get(tokenDigest);
    if (!pre) return fail("TOKEN_INVALID", "绑定令牌无效");
    if (pre.state === "completed") {
      return fail("BINDING_COMPLETED", "绑定已完成，令牌不可重用");
    }
    if (pre.state === "expired") {
      return fail("BINDING_EXPIRED", "绑定已过期");
    }

    const resolved = await this.#identityService.resolve(claimant);
    if (!resolved.ok) return resolved;

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = db
          .prepare("SELECT * FROM binding_requests WHERE token_digest = ?")
          .get(tokenDigest);
        if (!row) return fail("TOKEN_INVALID", "绑定令牌无效");
        const now = this.#nowMillis();
        if (row.state === "completed") {
          return fail("BINDING_COMPLETED", "绑定已完成，令牌不可重用");
        }
        if (row.state === "expired") {
          return fail("BINDING_EXPIRED", "绑定已过期");
        }
        if (now >= row.expires_at) {
          db.prepare(
            `UPDATE binding_requests
                SET state = 'expired', updated_at = ?
              WHERE id = ? AND state = 'pending'`,
          ).run(now, row.id);
          return fail("BINDING_EXPIRED", "绑定已过期");
        }
        if (row.attempts >= this.#maxAttempts) {
          return fail("TOO_MANY_ATTEMPTS", "绑定尝试次数过多");
        }
        if (row.state !== "pending") {
          return fail("BINDING_NOT_PENDING", "绑定请求当前不可认领");
        }
        if (row.to_link_id !== null) {
          db.prepare(
            "UPDATE binding_requests SET attempts = attempts + 1, updated_at = ? WHERE id = ?",
          ).run(now, row.id);
          return fail("ALREADY_CLAIMED", "绑定请求已被认领");
        }
        if (
          resolved.value.linkId === row.from_link_id ||
          resolved.value.identityId === row.from_identity_id
        ) {
          db.prepare(
            "UPDATE binding_requests SET attempts = attempts + 1, updated_at = ? WHERE id = ?",
          ).run(now, row.id);
          return fail("SAME_IDENTITY", "不能与自己绑定");
        }
        db.prepare(
          `UPDATE binding_requests
              SET to_link_id = ?, to_identity_id = ?, attempts = attempts + 1,
                  updated_at = ?
            WHERE id = ?`,
        ).run(
          resolved.value.linkId,
          resolved.value.identityId,
          now,
          row.id,
        );
        return ok({ requestId: row.id, expiresAt: row.expires_at });
      }),
    );
  }

  /**
   * 参与者确认同一请求；双方都确认后才 merge，重试返回同一完成事实。
   * @param {{requestId: string, actor: object}} input
   */
  async confirm({ requestId, actor } = {}) {
    if (!isNonEmptyString(requestId)) {
      return fail("INVALID_REQUEST", "requestId 必须是非空字符串");
    }
    const invalidRef = validateRef(actor);
    if (invalidRef) return invalidRef;

    const pre = this.#storage.main
      .prepare("SELECT * FROM binding_requests WHERE id = ?")
      .get(requestId);
    if (!pre) return fail("REQUEST_NOT_FOUND", "绑定请求不存在");
    const resolved = await this.#identityService.resolve(actor);
    if (!resolved.ok) return resolved;

    const outcome = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = db
          .prepare("SELECT * FROM binding_requests WHERE id = ?")
          .get(requestId);
        if (!row) return fail("REQUEST_NOT_FOUND", "绑定请求不存在");
        const actorLink = resolved.value.linkId;
        const isInitiator = row.from_link_id === actorLink;
        const isClaimant = row.to_link_id === actorLink;
        if (!isInitiator && !isClaimant) {
          return fail("NOT_PARTICIPANT", "只有绑定双方可以确认");
        }
        if (row.state === "completed") {
          return ok({
            status: "completed",
            identityId: row.completed_identity_id,
          });
        }
        const now = this.#nowMillis();
        if (row.state === "expired") {
          return fail("BINDING_EXPIRED", "绑定已过期");
        }
        if (row.state !== "merging" && now >= row.expires_at) {
          db.prepare(
            `UPDATE binding_requests
                SET state = 'expired', updated_at = ?
              WHERE id = ? AND state = 'pending'`,
          ).run(now, row.id);
          return fail("BINDING_EXPIRED", "绑定已过期");
        }
        if (row.to_link_id === null) {
          return fail("BINDING_NOT_CLAIMED", "绑定尚未被认领");
        }
        const initiatorConfirmed = isInitiator
          ? 1
          : row.initiator_confirmed;
        const claimantConfirmed = isClaimant ? 1 : row.claimant_confirmed;
        const both = initiatorConfirmed === 1 && claimantConfirmed === 1;
        const nextState = both ? "merging" : row.state;
        db.prepare(
          `UPDATE binding_requests
              SET initiator_confirmed = ?, claimant_confirmed = ?,
                  state = ?, updated_at = ?
            WHERE id = ?`,
        ).run(
          initiatorConfirmed,
          claimantConfirmed,
          nextState,
          now,
          row.id,
        );
        if (!both) return ok({ status: "pending" });
        return ok({
          mergeNow: true,
          fromLinkId: row.from_link_id,
          toLinkId: row.to_link_id,
        });
      }),
    );
    if (!outcome.ok) return outcome;
    if (!outcome.value.mergeNow) return ok(outcome.value);

    const merged = await this.#identityService.merge(
      [outcome.value.fromLinkId, outcome.value.toLinkId],
      { operationId: `binding:${requestId}`, reason: "binding" },
    );
    if (!merged.ok) {
      await this.#storage.withWriteBarrier(() =>
        this.#storage.transaction((db) => {
          db.prepare(
            `UPDATE binding_requests
                SET state = 'pending', updated_at = ?
              WHERE id = ? AND state = 'merging'
                AND completed_identity_id IS NULL`,
          ).run(this.#nowMillis(), requestId);
        }),
      );
      return fail(
        merged.code === undefined ? "MERGE_FAILED" : merged.code,
        merged.message,
      );
    }

    const completed = await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const now = this.#nowMillis();
        db.prepare(
          `UPDATE binding_requests
              SET state = 'completed', completed_identity_id = ?,
                  completed_at = COALESCE(completed_at, ?), updated_at = ?
            WHERE id = ?`,
        ).run(merged.value.identityId, now, now, requestId);
        const row = db
          .prepare(
            "SELECT completed_identity_id FROM binding_requests WHERE id = ?",
          )
          .get(requestId);
        return ok({
          status: "completed",
          identityId: row.completed_identity_id,
        });
      }),
    );
    return completed;
  }
}
