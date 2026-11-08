/**
 * OneBot 好友申请的最小事实与幂等执行器。
 *
 * 边界：
 * - 只保存最小事实（bot/namespace/申请人/请求 id/类型），绝不保存 OneBot flag；
 *   flag 只存在于 OneBotAdapter 内存中，重启后丢失，对应申请不会被自动重试。
 * - 白名单命中且启动门允许时自动同意；黑名单命中按 friendRequests.denyAction
 *   显式拒绝或忽略；其余保持 pending 交管理员人工处理，绝不自动放行。
 * - 请求先行（state=sending）再调用 API；结果明确才写 approved/rejected，
 *   无法确认（超时/普通 Error）写 unknown 且绝不自动重试。
 * - 群邀请与官方 QQ 好友申请没有自动能力，服务只接收已规范化的 friend 事实。
 */
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";

const NOT_EXECUTED_CATEGORIES = new Set([
  "validation",
  "policy",
  "unsupported",
  "auth",
  "permission",
  "rate-limit",
  "state",
  "control",
]);

const TERMINAL_STATES = new Set([
  "approved",
  "rejected",
  "ignored",
  "unknown",
  "failed",
]);

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function classify(error) {
  if (error?.confirmedNotExecuted === true) return "failed";
  const category = String(error?.category ?? "");
  if (!category) return "unknown";
  if (NOT_EXECUTED_CATEGORIES.has(category)) return "failed";
  if (category === "api") {
    const status = Number(error?.status);
    if (Number.isFinite(status) && status >= 400 && status < 500) return "failed";
  }
  return "unknown";
}

function safePayload(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    state: row.state,
    attempts: Number(row.attempts),
    updatedAt: row.next_at,
    platform: payload.platform ?? "onebot",
    namespace: payload.namespace ?? "default",
    botAccountId: payload.botAccountId ?? null,
    applicantId: payload.applicantId ?? null,
    requestId: payload.requestId ?? null,
    requestType: payload.requestType ?? "friend",
  };
}

export class FriendRequestService {
  /**
   * @param {object} options
   * @param {object} options.storage SqliteStorage
   * @param {object} options.identity IdentityService
   * @param {object} options.lists ListService
   * @param {Function} options.getConfig 返回启动门后的有效配置
   * @param {object} options.gate loadRuntimeGate 返回值
   * @param {object} options.adapter OneBotAdapter
   * @param {object} [options.logger]
   * @param {Function} [options.now]
   */
  constructor({ storage, identity, lists, getConfig, gate, adapter, logger = console, now = Date.now }) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("FriendRequestService 需要 SqliteStorage");
    }
    if (!identity || typeof identity.resolve !== "function") {
      throw new TypeError("FriendRequestService 需要 IdentityService");
    }
    if (!lists || typeof lists.evaluate !== "function") {
      throw new TypeError("FriendRequestService 需要 ListService");
    }
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (!gate || typeof gate.isOutboundEnabled !== "function") {
      throw new TypeError("FriendRequestService 需要启动门");
    }
    if (!adapter || typeof adapter.decideFriendRequest !== "function") {
      throw new TypeError("FriendRequestService 需要 OneBotAdapter");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.storage = storage;
    this.identity = identity;
    this.lists = lists;
    this.getConfig = getConfig;
    this.gate = gate;
    this.adapter = adapter;
    this.logger = logger;
    this.now = now;
  }

  /** 启动恢复：sending 一律 unknown；绝不自动重放。 */
  async init() {
    const unknown = await this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        const result = db
          .prepare(
            `UPDATE outbox_jobs
                SET state = 'unknown', next_at = ?
              WHERE kind = 'friend_request' AND state = 'sending'`,
          )
          .run(this.now());
        return Number(result.changes);
      }),
    );
    return ok({ recoveredUnknown: unknown });
  }

  /**
   * 接收最小好友申请事实。重复 requestId 不重复执行；未知状态不会被自动重试。
   */
  async ingest(fact) {
    if (
      !fact ||
      fact.platform !== "onebot" ||
      fact.requestType !== "friend" ||
      !isNonEmptyString(fact.namespace) ||
      !isNonEmptyString(fact.botAccountId) ||
      !isNonEmptyString(fact.applicantId) ||
      !isNonEmptyString(fact.requestId)
    ) {
      return fail("INVALID_FRIEND_REQUEST", "好友申请事实不完整");
    }
    const sourceKey = `friend_request:${fact.botAccountId}:${fact.requestId}`;
    const payload = {
      platform: "onebot",
      namespace: fact.namespace,
      botAccountId: fact.botAccountId,
      applicantId: fact.applicantId,
      requestId: fact.requestId,
      requestType: "friend",
      subType: fact.subType ?? null,
    };
    const row = await this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        db.prepare(
          `INSERT INTO outbox_jobs (id, kind, source_key, payload_json, state, attempts, next_at)
           VALUES (?, 'friend_request', ?, ?, 'pending', 0, ?)
           ON CONFLICT (kind, source_key) DO NOTHING`,
        ).run(randomUUID(), sourceKey, JSON.stringify(payload), this.now());
        return db
          .prepare(
            "SELECT * FROM outbox_jobs WHERE kind = 'friend_request' AND source_key = ?",
          )
          .get(sourceKey);
      }),
    );
    if (!row) return fail("FRIEND_REQUEST_PERSIST_FAILED", "好友申请事实写入失败");
    if (TERMINAL_STATES.has(row.state)) {
      return ok({ status: row.state, id: row.id, duplicate: true });
    }
    if (row.state === "sending") {
      return ok({ status: "sending", id: row.id, duplicate: true });
    }
    return this.#evaluate(row);
  }

  async #evaluate(row) {
    const config = this.getConfig();
    if (
      config?.policy?.paused === true ||
      !this.gate.isOutboundEnabled(config) ||
      !this.gate.isBusinessReadEnabled()
    ) {
      return ok({ status: "pending", id: row.id, reason: "gate" });
    }
    let payload;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      return fail("FRIEND_REQUEST_PAYLOAD_INVALID", "好友申请事实损坏");
    }
    const ref = {
      platform: "onebot",
      namespace: payload.namespace,
      externalId: payload.applicantId,
    };
    const resolved = await this.identity.resolve(ref);
    if (!resolved.ok) return resolved;
    const evaluation = await this.lists.evaluate({
      identityId: resolved.value.identityId,
      ref,
    });
    if (!evaluation.ok) return evaluation;

    if (evaluation.value.matchedDenyIds.length > 0) {
      const denyAction = config?.friendRequests?.denyAction === "reject" ? "reject" : "ignore";
      if (denyAction === "ignore") {
        await this.#record(row.id, "ignored");
        return ok({ status: "ignored", id: row.id, reason: "denylist_match" });
      }
      if (
        config?.policy?.paused === true ||
        !this.gate.isOutboundEnabled(config) ||
        !this.gate.isBusinessReadEnabled()
      ) {
        return ok({ status: "pending", id: row.id, reason: "gate" });
      }
      return this.#execute(row, false);
    }

    if (!evaluation.value.allowed) {
      // 白名单未命中或名单未启用：留给管理员人工处理，不自动放行/拒绝。
      return ok({ status: "pending", id: row.id, reason: evaluation.value.reason });
    }
    if (evaluation.value.matchedAllowIds.length === 0) {
      // 名单全关时“允许”只是普通策略放行，不等于白名单命中，不自动加好友。
      return ok({ status: "pending", id: row.id, reason: "manual" });
    }

    if (
      config?.policy?.paused === true ||
      !this.gate.isOutboundEnabled(config) ||
      !this.gate.isBusinessReadEnabled()
    ) {
      return ok({ status: "pending", id: row.id, reason: "gate" });
    }
    return this.#execute(row, true);
  }

  /**
   * 人工决定。只允许 pending；unknown 绝不被隐式重试。
   */
  async decide({ id, approve } = {}) {
    if (!isNonEmptyString(id) || typeof approve !== "boolean") {
      return fail("INVALID_DECISION", "需要 id 与 boolean approve");
    }
    const row = this.storage.main
      .prepare("SELECT * FROM outbox_jobs WHERE id = ? AND kind = 'friend_request'")
      .get(id);
    if (!row) return fail("FRIEND_REQUEST_NOT_FOUND", "好友申请不存在");
    if (row.state !== "pending") {
      return fail("FRIEND_REQUEST_NOT_PENDING", "好友申请不在待处理状态");
    }
    const config = this.getConfig();
    if (
      config?.policy?.paused === true ||
      !this.gate.isOutboundEnabled(config) ||
      !this.gate.isBusinessReadEnabled()
    ) {
      return fail("POLICY_PAUSED", "当前暂停或恢复门未完成，不能处理好友申请");
    }
    return this.#execute(row, approve);
  }

  async #execute(row, approve) {
    const claimed = await this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        const result = db
          .prepare(
            `UPDATE outbox_jobs
                SET state = 'sending', attempts = attempts + 1, next_at = ?
              WHERE id = ? AND state = 'pending'`,
          )
          .run(this.now(), row.id);
        return Number(result.changes) === 1;
      }),
    );
    if (!claimed) {
      const current = this.storage.main
        .prepare("SELECT state FROM outbox_jobs WHERE id = ?")
        .get(row.id);
      return ok({ status: current?.state ?? "unknown", id: row.id });
    }
    let payload;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      await this.#record(row.id, "failed");
      return fail("FRIEND_REQUEST_PAYLOAD_INVALID", "好友申请事实损坏");
    }
    try {
      await this.adapter.decideFriendRequest({
        requestId: payload.requestId,
        approve,
      });
      const state = approve ? "approved" : "rejected";
      await this.#record(row.id, state);
      return ok({ status: state, id: row.id });
    } catch (error) {
      const state = classify(error);
      await this.#record(row.id, state);
      try {
        this.logger?.warn?.(
          `friend request ${state}: ${String(error?.code ?? "UNKNOWN").slice(0, 64)}`,
        );
      } catch {
        // 日志失败不影响事务状态。
      }
      return fail(
        error?.code ?? "FRIEND_REQUEST_UNKNOWN",
        state === "failed"
          ? "好友申请处理失败（已确认未执行）"
          : "好友申请处理结果未知，不自动重试",
        { retryable: false },
      );
    }
  }

  async #record(id, state) {
    await this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        db.prepare(
          "UPDATE outbox_jobs SET state = ?, next_at = ? WHERE id = ?",
        ).run(state, this.now(), id);
      }),
    );
  }

  list({ state = null, limit = 100 } = {}) {
    const bounded = Math.max(1, Math.min(500, Number.isInteger(limit) ? limit : 100));
    const rows = state
      ? this.storage.main
          .prepare(
            `SELECT * FROM outbox_jobs
              WHERE kind = 'friend_request' AND state = ?
              ORDER BY next_at ASC, id ASC LIMIT ?`,
          )
          .all(state, bounded)
      : this.storage.main
          .prepare(
            `SELECT * FROM outbox_jobs
              WHERE kind = 'friend_request'
              ORDER BY next_at DESC, id ASC LIMIT ?`,
          )
          .all(bounded);
    return ok({ requests: rows.map(safePayload) });
  }

  get(id) {
    if (!isNonEmptyString(id)) return fail("INVALID_ID", "需要 id");
    const row = this.storage.main
      .prepare("SELECT * FROM outbox_jobs WHERE id = ? AND kind = 'friend_request'")
      .get(id);
    return row ? ok(safePayload(row)) : fail("FRIEND_REQUEST_NOT_FOUND", "好友申请不存在");
  }

  /** 供测试/上层构造申请人 route；route id 与联系人身份一致。 */
  static routeFor(fact) {
    return {
      platform: "onebot",
      namespace: fact.namespace,
      botAccountId: fact.botAccountId,
      conversationType: "private",
      conversationId: fact.applicantId,
    };
  }
}

export { classify as classifyFriendRequestError };
