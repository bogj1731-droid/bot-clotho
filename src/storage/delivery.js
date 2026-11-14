/**
 * 出站送达计划、单元与尝试的持久化，以及年库送达审计 outbox。
 *
 * 约定（PRD A4 / tasks.md T02）：
 * - 外发正文只保存在 delivery_units.payload_json；turn 只引用 sourceEventIds，
 *   审计只引用 unitId，不复制正文。
 * - 所有写操作排入 SqliteStorage.withWriteBarrier，并在同步 transaction 内完成；
 *   屏障内不发起任何平台/网络调用。
 * - begin 在调用平台前写 sending + attempt；recordSent/recordFailure 只依据明确
 *   回执推进状态；recover 只把 sending 标为 unknown，绝不触发重发。
 */

import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import { routeFromConversationKey } from "../core/conversation.js";
import { routeKey } from "../core/keys.js";

const AUDIT_JOB_KIND = "delivery_audit";
// 已知聊天消息单元：text/face/image/audio 是阶段5/7表达计划；sticker 是
// 阶段5之前旧表情消费者留下、仍以文本主体记账的聊天发送。poke/reaction 是
// 轻互动，不产生平台聊天消息 ID，因此不能参与自消息回声判定。
const CHAT_MESSAGE_KINDS_SQL = "'text', 'face', 'image', 'audio', 'sticker'";
const AUDIT_STATUSES = new Set(["sent", "failed", "unknown"]);
const AUDIT_KINDS = Object.freeze({
  sent: "delivery_sent",
  failed: "delivery_failed",
  unknown: "delivery_unknown",
});
const DEFAULT_SEND_FAILED = "SEND_FAILED";
const RECALL_STATUSES = new Set([
  "recall_succeeded",
  "recall_failed",
  "recall_unknown",
  "recall_unavailable",
]);

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function matchesScope(routeId, scope) {
  if (scope === null || scope === undefined) return true;
  if (!isRecord(scope)) return false;
  if (scope.type === "global") return true;
  if (scope.type === "route") {
    return Array.isArray(scope.routeIds) && scope.routeIds.includes(routeId);
  }
  if (scope.type === "account") {
    const route = routeFromConversationKey(routeId);
    return (
      route !== null &&
      route.platform === scope.platform &&
      route.namespace === scope.namespace &&
      route.botAccountId === scope.botAccountId
    );
  }
  return false;
}

function newId(prefix) {
  return `${prefix}_${randomUUID()}`;
}

/**
 * 稳定 JSON：对象键递归排序，便于比较重复 planId 的内容是否一致。
 * 仍使用 JSON.stringify 的语义（丢弃 undefined、循环引用抛错）。
 */
function canonicalJson(value) {
  return JSON.stringify(value, (key, item) => {
    if (!isRecord(item)) return item;
    return Object.fromEntries(
      Object.keys(item)
        .sort()
        .map((name) => [name, item[name]]),
    );
  });
}

function utcYearOf(timestamp) {
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new TypeError("审计时间必须是 UTC 毫秒的非负安全整数");
  }
  return new Date(timestamp).getUTCFullYear();
}

function normalizeCreatePlanInput(input) {
  if (!isRecord(input)) {
    return fail("INVALID_PLAN_INPUT", "createPlan 参数必须是普通对象");
  }
  const {
    routeId,
    turnId = null,
    sourceEventIds = [],
    units,
    planId = null,
    inputVersion = 0,
    accessVersion = 0,
  } = input;

  if (!isNonEmptyString(routeId)) {
    return fail("INVALID_ROUTE_ID", "routeId 必须是非空字符串");
  }
  if (turnId !== null && !isNonEmptyString(turnId)) {
    return fail("INVALID_TURN_ID", "turnId 必须是 null 或非空字符串");
  }
  if (
    !Array.isArray(sourceEventIds) ||
    sourceEventIds.some((eventId) => !isNonEmptyString(eventId))
  ) {
    return fail(
      "INVALID_SOURCE_EVENT_IDS",
      "sourceEventIds 必须是非空字符串数组（只保存引用）",
    );
  }
  if (!Array.isArray(units)) {
    return fail("INVALID_UNITS", "units 必须是数组");
  }

  const normalizedUnits = [];
  for (const [ordinal, unit] of units.entries()) {
    if (!isRecord(unit)) {
      return fail("INVALID_UNIT", `units[${ordinal}] 必须是普通对象`);
    }
    if (!isNonEmptyString(unit.kind)) {
      return fail("INVALID_UNIT", `units[${ordinal}].kind 必须是非空字符串`);
    }
    if (!isRecord(unit.payload)) {
      return fail("INVALID_UNIT_PAYLOAD", `units[${ordinal}].payload 必须是普通对象`);
    }
    // payload_json 是外发正文唯一权威。text/face/image 是聊天语义单元；
    // poke/reaction 是受能力门控的平台轻互动，同样必须有真实尝试与回执；
    // 其他 kind 不猜测生产者的意图，直接拒绝。
    if (unit.kind === "text") {
      if (typeof unit.payload.text !== "string") {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload.text 必须是字符串`,
        );
      }
    } else if (unit.kind === "face") {
      if (
        !Number.isInteger(unit.payload.faceId) ||
        unit.payload.faceId < 0
      ) {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload.faceId 必须是非负整数`,
        );
      }
    } else if (unit.kind === "image") {
      const hasInline =
        typeof unit.payload.dataUrl === "string" &&
        unit.payload.dataUrl.startsWith("data:image/");
      const hasResourceRef =
        isNonEmptyString(unit.payload.resourceId) &&
        /^[A-Za-z0-9_-]{1,80}$/u.test(unit.payload.resourceId);
      if (!hasInline && !hasResourceRef) {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload 需要 data:image/ 或可信 resourceId`,
        );
      }
    } else if (unit.kind === "audio") {
      // 语音只持久化可信 resourceId；真实字节发送前才由宿主 hydrate，
      // 计划/账本里不保存 data:audio 正文。生成成功也不等于平台已发送。
      if (
        !isNonEmptyString(unit.payload.resourceId) ||
        !/^[A-Za-z0-9_-]{1,80}$/u.test(unit.payload.resourceId)
      ) {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload 需要可信 resourceId`,
        );
      }
    } else if (unit.kind === "poke") {
      // 本地轻互动也走真实投递单元与平台回执；payload 只保留目标/范围，
      // 不携带任何正文。
      if (
        !isNonEmptyString(unit.payload.targetId) ||
        !["private", "group"].includes(unit.payload.scope)
      ) {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload 需要 targetId 和 private/group scope`,
        );
      }
      if (unit.payload.scope === "group" && !isNonEmptyString(unit.payload.groupId)) {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload 群聊 poke 需要 groupId`,
        );
      }
    } else if (unit.kind === "reaction") {
      // 表情回应只能指向已验证的平台消息 ID 与小范围 emoji ID。
      if (!isNonEmptyString(unit.payload.messageId) || !isNonEmptyString(unit.payload.emojiId)) {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload 需要 messageId 和 emojiId`,
        );
      }
    } else {
      // 旧消费者（如 sticker）仍以文本主体记账；expression plan 只生成
      // text/face/image，因此这里保留历史兼容而不猜测新语义。
      if (typeof unit.payload.text !== "string") {
        return fail(
          "INVALID_UNIT_PAYLOAD",
          `units[${ordinal}].payload.text 必须是字符串`,
        );
      }
    }

    let payloadJson;
    try {
      payloadJson = canonicalJson(unit.payload);
    } catch {
      return fail(
        "INVALID_UNIT_PAYLOAD",
        `units[${ordinal}].payload 必须可序列化为 JSON`,
      );
    }
    if (typeof payloadJson !== "string") {
      return fail("INVALID_UNIT_PAYLOAD", `units[${ordinal}].payload 不可序列化`);
    }

    normalizedUnits.push({ kind: unit.kind, payloadJson });
  }

  if (planId !== null && !isNonEmptyString(planId)) {
    return fail("INVALID_PLAN_ID", "planId 必须是 null 或非空字符串");
  }
  if (!Number.isSafeInteger(inputVersion) || inputVersion < 0) {
    return fail("INVALID_INPUT_VERSION", "inputVersion 必须是非负安全整数");
  }
  if (!Number.isSafeInteger(accessVersion) || accessVersion < 0) {
    return fail("INVALID_ACCESS_VERSION", "accessVersion 必须是非负安全整数");
  }

  return ok({
    routeId,
    turnId,
    sourceEventIds: [...sourceEventIds],
    units: normalizedUnits,
    planId: planId ?? newId("plan"),
    inputVersion,
    accessVersion,
  });
}

function parseAuditJob(job) {
  let payload;
  try {
    payload = JSON.parse(job.payload_json);
  } catch {
    throw new Error(`outbox job ${job.id} 的 payload_json 无法解析`);
  }
  if (!isRecord(payload)) {
    throw new Error(`outbox job ${job.id} 的 payload_json 不是对象`);
  }
  if (!isNonEmptyString(payload.unitId) || !isNonEmptyString(payload.routeId)) {
    throw new Error(`outbox job ${job.id} 缺少 unitId/routeId 引用`);
  }
  if (!AUDIT_STATUSES.has(payload.status)) {
    throw new Error(`outbox job ${job.id} 的审计状态非法`);
  }
  if (
    payload.platformMessageId !== null &&
    payload.platformMessageId !== undefined &&
    !isNonEmptyString(payload.platformMessageId)
  ) {
    throw new Error(`outbox job ${job.id} 的 platformMessageId 非法`);
  }
  if (!Number.isSafeInteger(payload.at) || payload.at < 0) {
    throw new Error(`outbox job ${job.id} 的审计时间非法`);
  }
  return {
    unitId: payload.unitId,
    routeId: payload.routeId,
    status: payload.status,
    platformMessageId: payload.platformMessageId ?? null,
    at: payload.at,
  };
}

export class DeliveryRepository {
  #storage;

  /**
   * @param {import("./sqlite.js").SqliteStorage} storage
   */
  constructor(storage) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function" ||
      typeof storage.year !== "function"
    ) {
      throw new TypeError("DeliveryRepository 需要已初始化能力完整的 SqliteStorage");
    }
    this.#storage = storage;
  }

  /**
   * route 是否已经由 ledger 登记。控制面命令可能先于普通消息到达，
   * 只有 route 已登记时才允许落持久 attempt；否则保持内存发送可用性。
   *
   * @param {string} routeId
   * @returns {boolean}
   */
  hasRoute(routeId) {
    if (!isNonEmptyString(routeId)) return false;
    const row = this.#main()
      .prepare("SELECT 1 AS ok FROM routes WHERE id = ?")
      .get(routeId);
    return Boolean(row);
  }

  /**
   * 幂等登记最小 route 元数据，供早于普通入站的控制面回复落持久 attempt。
   *
   * 只写 routes 表的平台/命名空间/账号/会话五元组，不创建身份、不采集事件、
   * 不触碰正文；route 已存在时直接返回，绝不覆盖既有记录。登记失败时调用方
   * 不得在账本之外外发。
   *
   * @param {import("../core/contracts.js").Route} route
   * @returns {Promise<{ok: true, value: {routeId: string, created: boolean}}
   *   | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async ensureRoute(route) {
    let routeId;
    try {
      routeId = routeKey(route);
    } catch (error) {
      return fail("INVALID_ROUTE", error.message);
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const existing = db
          .prepare("SELECT 1 AS present FROM routes WHERE id = ?")
          .get(routeId);
        if (existing) return ok({ routeId, created: false });
        db.prepare(
          `INSERT INTO routes (
             id, platform, namespace, bot_account_id, kind, external_id, enabled
           ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
        ).run(
          routeId,
          route.platform,
          route.namespace,
          route.botAccountId,
          route.conversationType,
          route.conversationId,
        );
        return ok({ routeId, created: true });
      }),
    );
  }

  /**
   * 平台回执关联：按完整 route + 真实平台消息 ID 查找本程序已发送的聊天
   * 单元。只认聊天消息 kind（text/face/image 与 legacy sticker），
   * poke/reaction 不产生聊天消息 ID。
   *
   * @param {{routeId: string, platformMessageId: string}} query
   * @returns {{unitId:string, planId:string, kind:string,
   *   platformMessageId:string}|null}
   */
  findSentMessageUnitByPlatformId({ routeId, platformMessageId } = {}) {
    if (!isNonEmptyString(routeId) || !isNonEmptyString(platformMessageId)) {
      return null;
    }
    const row = this.#main()
      .prepare(
        `SELECT u.id AS unit_id, u.plan_id, u.kind, u.platform_message_id
           FROM delivery_units u
           JOIN delivery_plans p ON p.id = u.plan_id
          WHERE p.route_id = ?
            AND u.platform_message_id = ?
            AND u.status = 'sent'
            AND u.kind IN (${CHAT_MESSAGE_KINDS_SQL})
          ORDER BY u.rowid DESC
          LIMIT 1`,
      )
      .get(routeId, platformMessageId);
    if (!row) return null;
    return {
      unitId: row.unit_id,
      planId: row.plan_id,
      kind: row.kind,
      platformMessageId: row.platform_message_id,
    };
  }

  /**
   * 该 route 上仍可能对应“本程序发送”的聊天单元：sending（平台回执尚未
   * 到达）、unknown（真实结果未知），以及已 sent 但平台 ID 缺失的单元。
   * 任一存在时，message_sent 不能断言是外部客户端发送。
   *
   * @param {string} routeId
   * @returns {Array<{unitId:string, planId:string, kind:string, status:string}>}
   */
  listUnsettledMessageUnits(routeId) {
    if (!isNonEmptyString(routeId)) return [];
    const rows = this.#main()
      .prepare(
        `SELECT u.id AS unit_id, u.plan_id, u.kind, u.status
           FROM delivery_units u
           JOIN delivery_plans p ON p.id = u.plan_id
          WHERE p.route_id = ?
            AND u.kind IN (${CHAT_MESSAGE_KINDS_SQL})
            AND (
              u.status IN ('sending', 'unknown')
              OR (u.status = 'sent' AND u.platform_message_id IS NULL)
            )
          ORDER BY u.rowid DESC`,
      )
      .all(routeId);
    return rows.map((row) => ({
      unitId: row.unit_id,
      planId: row.plan_id,
      kind: row.kind,
      status: row.status,
    }));
  }

  /**
   * 该 route 上最早一条聊天消息计划的时间。用于判断一条 message_sent
   * 是否发生在消息发送账本开始覆盖之前（例如 G1 首次绑定回执）。
   *
   * @param {string} routeId
   * @returns {number|null} UTC 毫秒
   */
  earliestMessagePlanCreatedAt(routeId) {
    if (!isNonEmptyString(routeId)) return null;
    const row = this.#main()
      .prepare(
        `SELECT MIN(p.created_at) AS first_at
           FROM delivery_plans p
           JOIN delivery_units u ON u.plan_id = p.id
          WHERE p.route_id = ?
            AND u.kind IN (${CHAT_MESSAGE_KINDS_SQL})`,
      )
      .get(routeId);
    return Number.isFinite(row?.first_at) ? row.first_at : null;
  }

  /**
   * 创建送达计划与有序单元；重复 planId 只有在内容一致时返回同一 IDs。
   *
   * @param {{routeId: string, turnId?: string|null, sourceEventIds?: string[],
   *   units: Array<{kind: string, payload: object}>, planId?: string|null}} input
   * @returns {Promise<{ok: true, value: {planId: string, unitIds: string[]}}
   *   | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async createPlan(input) {
    const normalized = normalizeCreatePlanInput(input);
    if (!normalized.ok) return normalized;
    const { routeId, turnId, sourceEventIds, units, planId, inputVersion, accessVersion } =
      normalized.value;

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const route = db
          .prepare("SELECT id FROM routes WHERE id = ?")
          .get(routeId);
        if (!route) {
          return fail(
            "ROUTE_NOT_FOUND",
            `route ${routeId} 未预注册，不能创建送达计划`,
          );
        }

        const existing = db
          .prepare(
            "SELECT id, route_id, turn_id, input_version, access_version FROM delivery_plans WHERE id = ?",
          )
          .get(planId);
        if (existing) {
          return this.#reuseExistingPlan(db, existing, {
            routeId,
            turnId,
            units,
            inputVersion,
            accessVersion,
          });
        }

        let resolvedTurnId = turnId;
        if (resolvedTurnId !== null) {
          const turn = db
            .prepare("SELECT id, route_id FROM turns WHERE id = ?")
            .get(resolvedTurnId);
          if (!turn) {
            return fail("TURN_NOT_FOUND", `turn ${resolvedTurnId} 不存在`);
          }
          if (turn.route_id !== routeId) {
            return fail(
              "TURN_ROUTE_MISMATCH",
              `turn ${resolvedTurnId} 不属于 route ${routeId}`,
            );
          }
        } else {
          // schema 要求 plan 必须关联 turn；新建 turn 只保存来源引用，不复制正文。
          resolvedTurnId = newId("turn");
          const now = Date.now();
          db.prepare(
            `INSERT INTO turns (
               id, route_id, source_ids_json, input_version, access_version,
               state, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'planned', ?, ?)`,
          ).run(
            resolvedTurnId,
            routeId,
            JSON.stringify(sourceEventIds),
            inputVersion,
            accessVersion,
            now,
            now,
          );
        }

        const now = Date.now();
        db.prepare(
          `INSERT INTO delivery_plans (
             id, turn_id, candidate_id, route_id, input_version,
             access_version, debug_session_id, status, created_at
           ) VALUES (?, ?, NULL, ?, ?, ?, NULL, 'pending', ?)`,
        ).run(planId, resolvedTurnId, routeId, inputVersion, accessVersion, now);

        const insertUnit = db.prepare(
          `INSERT INTO delivery_units (
             id, plan_id, ordinal, kind, payload_json, status,
             platform_message_id, updated_at
           ) VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?)`,
        );
        const unitIds = [];
        units.forEach((unit, ordinal) => {
          const unitId = newId("unit");
          insertUnit.run(
            unitId,
            planId,
            ordinal,
            unit.kind,
            unit.payloadJson,
            now,
          );
          unitIds.push(unitId);
        });

        return ok({ planId, unitIds });
      }),
    );
  }

  /**
   * @param {string} unitId
   * @returns {Promise<{ok: true, value: {
   *   unitId: string, planId: string, routeId: string, status: string,
   *   kind: string, payload: object, platformMessageId: string|null
   * } | null} | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async getUnit(unitId) {
    if (!isNonEmptyString(unitId)) {
      return fail("INVALID_UNIT_ID", "unitId 必须是非空字符串");
    }
    const row = this.#main()
      .prepare(
        `SELECT u.id, u.plan_id, p.route_id, u.status, u.kind,
                u.payload_json, u.platform_message_id
           FROM delivery_units u
           JOIN delivery_plans p ON p.id = u.plan_id
          WHERE u.id = ?`,
      )
      .get(unitId);
    if (!row) return ok(null);

    let payload;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      throw new Error(`delivery unit ${unitId} 的 payload_json 无法解析`);
    }
    if (!isRecord(payload)) {
      throw new Error(`delivery unit ${unitId} 的 payload_json 不是对象`);
    }

    return ok({
      unitId: row.id,
      planId: row.plan_id,
      routeId: row.route_id,
      status: row.status,
      kind: row.kind,
      payload,
      platformMessageId: row.platform_message_id,
    });
  }

  /**
   * 只有 pending 单元可进入 sending；同事务追加 attempt（最多一次）。
   *
   * @param {string} unitId
   * @returns {Promise<{ok: true, value: {unitId: string, attemptId: string,
   *   attemptNo: number}} | {ok: false, code: string, retryable: boolean,
   *   message: string}>}
   */
  async begin(unitId) {
    if (!isNonEmptyString(unitId)) {
      return fail("INVALID_UNIT_ID", "unitId 必须是非空字符串");
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const unit = this.#selectUnit(db, unitId);
        if (!unit) {
          return fail("UNIT_NOT_FOUND", `delivery unit ${unitId} 不存在`);
        }
        if (unit.status !== "pending") {
          return fail(
            "UNIT_NOT_PENDING",
            `delivery unit ${unitId} 当前状态为 ${unit.status}，不能开始发送`,
          );
        }
        const attempts = db
          .prepare(
            "SELECT COUNT(*) AS count FROM delivery_attempts WHERE unit_id = ?",
          )
          .get(unitId);
        if (Number(attempts.count) > 0) {
          return fail(
            "UNIT_ALREADY_ATTEMPTED",
            `delivery unit ${unitId} 已有 attempt，最多只允许一次发送尝试`,
          );
        }

        const now = Date.now();
        const attemptId = newId("attempt");
        const attemptNo = 1;
        db.prepare(
          `INSERT INTO delivery_attempts (
             id, unit_id, attempt_no, started_at, finished_at, status,
             error_code
           ) VALUES (?, ?, ?, ?, NULL, 'started', NULL)`,
        ).run(attemptId, unitId, attemptNo, now);
        db.prepare(
          "UPDATE delivery_units SET status = 'sending', updated_at = ? WHERE id = ?",
        ).run(now, unitId);

        return ok({ unitId, attemptId, attemptNo });
      }),
    );
  }

  /**
   * 明确成功回执：sending/unknown -> sent；sent 幂等且不覆盖不同回执。
   * 平台成功但无 messageId 时允许 null；不自动触发发送。
   *
   * @param {string} unitId
   * @param {{platformMessageId?: string|null}} [options]
   * @returns {Promise<{ok: true, value: {unitId: string, status: string,
   *   platformMessageId: string|null}} | {ok: false, code: string,
   *   retryable: boolean, message: string}>}
   */
  async recordSent(unitId, options = {}) {
    if (!isNonEmptyString(unitId)) {
      return fail("INVALID_UNIT_ID", "unitId 必须是非空字符串");
    }
    if (!isRecord(options)) {
      return fail("INVALID_OPTIONS", "options 必须是普通对象");
    }
    const platformMessageId = options.platformMessageId ?? null;
    if (platformMessageId !== null && !isNonEmptyString(platformMessageId)) {
      return fail(
        "INVALID_PLATFORM_MESSAGE_ID",
        "platformMessageId 必须是 null 或非空字符串",
      );
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const unit = this.#selectUnit(db, unitId);
        if (!unit) {
          return fail("UNIT_NOT_FOUND", `delivery unit ${unitId} 不存在`);
        }

        if (unit.status === "sent") {
          const existingId = unit.platform_message_id;
          if (
            platformMessageId !== null &&
            existingId !== null &&
            platformMessageId !== existingId
          ) {
            return fail(
              "RECEIPT_CONFLICT",
              `delivery unit ${unitId} 已记录平台回执 ${existingId}，不能改写成 ${platformMessageId}`,
            );
          }
          if (platformMessageId !== null && existingId === null) {
            db.prepare(
              "UPDATE delivery_units SET platform_message_id = ?, updated_at = ? WHERE id = ?",
            ).run(platformMessageId, Date.now(), unitId);
            return ok({
              unitId,
              status: "sent",
              platformMessageId,
            });
          }
          return ok({
            unitId,
            status: "sent",
            platformMessageId: existingId,
          });
        }

        if (unit.status !== "sending" && unit.status !== "unknown") {
          return fail(
            "UNIT_NOT_SENDING",
            `delivery unit ${unitId} 当前状态为 ${unit.status}，没有可确认的发送尝试`,
          );
        }

        const now = Date.now();
        const attemptNo = this.#latestAttemptNo(db, unitId);
        const resolvedMessageId =
          platformMessageId ?? unit.platform_message_id;
        db.prepare(
          `UPDATE delivery_units
              SET status = 'sent', platform_message_id = ?, updated_at = ?
            WHERE id = ?`,
        ).run(resolvedMessageId, now, unitId);
        // 晚到的成功回执把未完成/unknown attempt 收敛为 sent，但仍保留 attempt 行。
        db.prepare(
          `UPDATE delivery_attempts
              SET status = 'sent', finished_at = COALESCE(finished_at, ?),
                  error_code = NULL
            WHERE unit_id = ? AND (finished_at IS NULL OR status = 'unknown')`,
        ).run(now, unitId);
        this.#enqueueAudit(db, {
          unitId,
          routeId: unit.route_id,
          status: "sent",
          attemptNo,
          platformMessageId: resolvedMessageId,
          at: now,
        });

        return ok({
          unitId,
          status: "sent",
          platformMessageId: resolvedMessageId,
        });
      }),
    );
  }

  /**
   * 明确失败回执：确认未执行 -> failed；无法确认 -> unknown。
   * 保留 attempt 事实，不自动重发，不覆盖已 sent 事实。
   *
   * @param {string} unitId
   * @param {{code?: string, confirmedNotExecuted?: boolean}} [options]
   * @returns {Promise<{ok: true, value: {unitId: string, status: string}}
   *   | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async recordFailure(unitId, options = {}) {
    if (!isNonEmptyString(unitId)) {
      return fail("INVALID_UNIT_ID", "unitId 必须是非空字符串");
    }
    if (!isRecord(options)) {
      return fail("INVALID_OPTIONS", "options 必须是普通对象");
    }
    const {
      code = DEFAULT_SEND_FAILED,
      confirmedNotExecuted = false,
    } = options;
    if (!isNonEmptyString(code)) {
      return fail("INVALID_ERROR_CODE", "code 必须是非空字符串");
    }
    if (typeof confirmedNotExecuted !== "boolean") {
      return fail("INVALID_CONFIRMATION", "confirmedNotExecuted 必须是布尔值");
    }
    const target = confirmedNotExecuted ? "failed" : "unknown";

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const unit = this.#selectUnit(db, unitId);
        if (!unit) {
          return fail("UNIT_NOT_FOUND", `delivery unit ${unitId} 不存在`);
        }
        if (unit.status === "sent") {
          return fail(
            "SENT_UNIT_CONFLICT",
            `delivery unit ${unitId} 已 sent，不能记录失败回执`,
          );
        }
        if (unit.status === "cancelled") {
          return fail(
            "UNIT_NOT_SENDING",
            `delivery unit ${unitId} 已取消，没有发送尝试`,
          );
        }
        if (unit.status === "pending") {
          return fail(
            "UNIT_NOT_STARTED",
            `delivery unit ${unitId} 尚未 begin，不能记录失败回执`,
          );
        }
        if (unit.status === "failed") {
          if (target === "failed") return ok({ unitId, status: "failed" });
          return fail(
            "RECEIPT_CONFLICT",
            `delivery unit ${unitId} 已确认失败，不能用不确定回执改回 unknown`,
          );
        }
        if (unit.status === "unknown" && target === "unknown") {
          return ok({ unitId, status: "unknown" });
        }

        // sending -> failed/unknown，或 unknown 晚到“证明未执行” -> failed；
        // 两者都只记录事实，不自动创建新 attempt。
        const now = Date.now();
        const attemptNo = this.#latestAttemptNo(db, unitId);
        db.prepare(
          "UPDATE delivery_units SET status = ?, updated_at = ? WHERE id = ?",
        ).run(target, now, unitId);
        db.prepare(
          `UPDATE delivery_attempts
              SET status = ?, finished_at = COALESCE(finished_at, ?),
                  error_code = ?
            WHERE unit_id = ? AND (finished_at IS NULL OR status = 'unknown')`,
        ).run(target, now, code, unitId);
        this.#enqueueAudit(db, {
          unitId,
          routeId: unit.route_id,
          status: target,
          attemptNo,
          platformMessageId: unit.platform_message_id,
          at: now,
        });

        return ok({ unitId, status: target });
      }),
    );
  }

  /**
   * 自身已发送消息的撤回尝试事实。只追加 attempt，不改 sent 状态与正文；
   * 撤回成功/失败/未知/无能力都如实记录，重复回执不覆盖首条事实。
   *
   * @param {string} unitId
   * @param {{status: string, code?: string|null, platformMessageId?: string|null}} [options]
   * @returns {Promise<{ok: true, value: {unitId: string, status: string, attemptNo: number}}
   *   | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async recordRecall(unitId, options = {}) {
    if (!isNonEmptyString(unitId)) {
      return fail("INVALID_UNIT_ID", "unitId 必须是非空字符串");
    }
    if (!isRecord(options)) {
      return fail("INVALID_OPTIONS", "options 必须是普通对象");
    }
    const { status, code = null, platformMessageId = null } = options;
    if (!RECALL_STATUSES.has(status)) {
      return fail("INVALID_RECALL_STATUS", "status 不是允许的撤回事实");
    }
    if (code !== null && !isNonEmptyString(code)) {
      return fail("INVALID_ERROR_CODE", "code 必须是非空字符串或 null");
    }
    if (platformMessageId !== null && !isNonEmptyString(platformMessageId)) {
      return fail("INVALID_RECEIPT", "platformMessageId 必须是非空字符串或 null");
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const unit = this.#selectUnit(db, unitId);
        if (!unit) {
          return fail("UNIT_NOT_FOUND", `delivery unit ${unitId} 不存在`);
        }
        if (unit.status !== "sent") {
          return fail(
            "UNIT_NOT_SENT",
            `delivery unit ${unitId} 尚未确认发送，不能记录撤回`,
          );
        }
        if (
          platformMessageId !== null &&
          unit.platform_message_id !== null &&
          String(unit.platform_message_id) !== String(platformMessageId)
        ) {
          return fail(
            "RECEIPT_CONFLICT",
            `delivery unit ${unitId} 的平台消息 ID 不一致`,
          );
        }
        const existing = db
          .prepare(
            `SELECT attempt_no, status FROM delivery_attempts
              WHERE unit_id = ? AND status LIKE 'recall_%'
              ORDER BY attempt_no DESC LIMIT 1`,
          )
          .get(unitId);
        if (existing) {
          if (existing.status === status) {
            return ok({
              unitId,
              status,
              attemptNo: existing.attempt_no,
              idempotent: true,
            });
          }
          return fail(
            "RECEIPT_CONFLICT",
            `delivery unit ${unitId} 已有不同的撤回回执`,
          );
        }
        const now = Date.now();
        const attemptNo = this.#latestAttemptNo(db, unitId) + 1;
        db.prepare(
          `INSERT INTO delivery_attempts
             (id, unit_id, attempt_no, started_at, finished_at, status, error_code)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(newId("attempt"), unitId, attemptNo, now, now, status, code);
        return ok({ unitId, status, attemptNo });
      }),
    );
  }

  /**
   * 只取消尚未开始的单元；sending 保持到真实回执。
   *
   * @param {string} planId
   * @returns {Promise<{ok: true, value: {cancelled: number}}
   *   | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async cancelPending(planId) {
    if (!isNonEmptyString(planId)) {
      return fail("INVALID_PLAN_ID", "planId 必须是非空字符串");
    }

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const plan = db
          .prepare("SELECT id FROM delivery_plans WHERE id = ?")
          .get(planId);
        if (!plan) {
          return fail("PLAN_NOT_FOUND", `delivery plan ${planId} 不存在`);
        }
        const result = db
          .prepare(
            `UPDATE delivery_units
                SET status = 'cancelled', updated_at = ?
              WHERE plan_id = ? AND status = 'pending'`,
          )
          .run(Date.now(), planId);
        return ok({ cancelled: Number(result.changes) });
      }),
    );
  }

  /**
   * 撤回/撤权投影：只取消这些 route 上尚未开始的单元。sent/sending/unknown
   * 保留真实回执，绝不改写为取消或自动重发。
   *
   * @param {string[]} routeIds
   * @returns {Promise<{ok: true, value: {cancelled: number, routeIds: string[]}}>}
   */
  async cancelPendingForRoutes(routeIds) {
    const routes = Array.isArray(routeIds)
      ? [...new Set(routeIds.filter((id) => isNonEmptyString(id)))].sort()
      : [];
    if (routes.length === 0) {
      return ok({ cancelled: 0, routeIds: [] });
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const placeholders = routes.map(() => "?").join(", ");
        const result = db
          .prepare(
            `UPDATE delivery_units
                SET status = 'cancelled', updated_at = ?
              WHERE status = 'pending'
                AND plan_id IN (
                  SELECT id FROM delivery_plans WHERE route_id IN (${placeholders})
                )`,
          )
          .run(Date.now(), ...routes);
        return ok({ cancelled: Number(result.changes), routeIds: routes });
      }),
    );
  }

  /**
   * debug 撤权/接管：只取消所选 scope 下尚未开始的单元。sent/sending/unknown
   * 保持真实回执，绝不改写。scope 为 null/global 时匹配全部 route。
   *
   * @param {{type: "route", routeIds: string[]}|{type: "account", platform: string, namespace: string, botAccountId: string}|{type: "global"}|null} scope
   * @returns {Promise<{ok: true, value: {cancelled: number, routeIds: string[]}}>}
   */
  async cancelPendingForScope(scope) {
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const plans = db
          .prepare(
            `SELECT DISTINCT p.id AS plan_id, p.route_id AS route_id
               FROM delivery_plans p
               JOIN delivery_units u ON u.plan_id = p.id
              WHERE u.status = 'pending'`,
          )
          .all();
        const matched = plans.filter((plan) => matchesScope(plan.route_id, scope));
        const planIds = matched.map((plan) => plan.plan_id);
        const routeIds = [...new Set(matched.map((plan) => plan.route_id))].sort();
        let cancelled = 0;
        for (let offset = 0; offset < planIds.length; offset += 400) {
          const chunk = planIds.slice(offset, offset + 400);
          const placeholders = chunk.map(() => "?").join(", ");
          const result = db
            .prepare(
              `UPDATE delivery_units
                  SET status = 'cancelled', updated_at = ?
                WHERE status = 'pending' AND plan_id IN (${placeholders})`,
            )
            .run(Date.now(), ...chunk);
          cancelled += Number(result.changes);
        }
        return ok({ cancelled, routeIds });
      }),
    );
  }

  /**
   * 启动恢复：sending 与未完成 attempt 全部标为 unknown；幂等且不调用发送。
   *
   * @returns {Promise<{ok: true, value: {unknown: number}}>}
   */
  async recover() {
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const now = Date.now();
        const sending = db
          .prepare(
            `SELECT u.id, u.platform_message_id, p.route_id
               FROM delivery_units u
               JOIN delivery_plans p ON p.id = u.plan_id
              WHERE u.status = 'sending'
              ORDER BY u.plan_id, u.ordinal`,
          )
          .all();
        const markUnit = db.prepare(
          `UPDATE delivery_units
              SET status = 'unknown', updated_at = ?
            WHERE id = ? AND status = 'sending'`,
        );

        let unknown = 0;
        for (const unit of sending) {
          const result = markUnit.run(now, unit.id);
          if (Number(result.changes) !== 1) continue;
          unknown += 1;
          this.#enqueueAudit(db, {
            unitId: unit.id,
            routeId: unit.route_id,
            status: "unknown",
            attemptNo: this.#latestAttemptNo(db, unit.id),
            platformMessageId: unit.platform_message_id,
            at: now,
          });
        }

        // 不论对应单元是否已进入终态，未完成的 attempt 都不能再被后续流程当作成功。
        db.prepare(
          `UPDATE delivery_attempts
              SET status = 'unknown',
                  finished_at = COALESCE(finished_at, ?),
                  error_code = COALESCE(error_code, 'RECOVERED_UNKNOWN')
            WHERE finished_at IS NULL`,
        ).run(now);

        return ok({ unknown });
      }),
    );
  }

  /**
   * 消费送达审计 outbox：先落年库 event_audit，再标记 job 完成。
   * 审计 payload 只含 unitId/routeId/platformMessageId/status/时间，不复制正文。
   *
   * @returns {Promise<{ok: true, value: {flushed: number}}>}
   */
  async flushAudit() {
    return this.#storage.withWriteBarrier(() => {
      const jobs = this.#main()
        .prepare(
          `SELECT id, source_key, payload_json
             FROM outbox_jobs
            WHERE kind = ? AND state = 'pending'
            ORDER BY rowid`,
        )
        .all(AUDIT_JOB_KIND);

      let flushed = 0;
      for (const job of jobs) {
        const audit = parseAuditJob(job);
        const yearDb = this.#storage.year(utcYearOf(audit.at));

        // 年库先提交；若随后主库标记失败，恢复后重试会因 operation_key 唯一而幂等。
        this.#storage.transaction((db) => {
          db.prepare(
            `INSERT INTO event_audit (
               id, event_id, kind, operation_key, payload_json, created_at
             ) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(operation_key) DO NOTHING`,
          ).run(
            newId("audit"),
            audit.unitId,
            AUDIT_KINDS[audit.status],
            job.source_key,
            JSON.stringify({
              unitId: audit.unitId,
              routeId: audit.routeId,
              platformMessageId: audit.platformMessageId,
              status: audit.status,
              at: audit.at,
            }),
            audit.at,
          );
        }, yearDb);

        this.#storage.transaction((db) => {
          db.prepare(
            `UPDATE outbox_jobs
                SET state = 'done', attempts = attempts + 1, next_at = NULL
              WHERE id = ? AND state = 'pending'`,
          ).run(job.id);
        });
        flushed += 1;
      }

      return ok({ flushed });
    });
  }

  #main() {
    const main = this.#storage.main;
    if (!main) throw new Error("SqliteStorage.init() 尚未完成");
    return main;
  }

  #selectUnit(db, unitId) {
    return db
      .prepare(
        `SELECT u.id, u.plan_id, u.status, u.kind, u.payload_json,
                u.platform_message_id, p.route_id
           FROM delivery_units u
           JOIN delivery_plans p ON p.id = u.plan_id
          WHERE u.id = ?`,
      )
      .get(unitId);
  }

  #latestAttemptNo(db, unitId) {
    const row = db
      .prepare(
        "SELECT MAX(attempt_no) AS attemptNo FROM delivery_attempts WHERE unit_id = ?",
      )
      .get(unitId);
    return Number(row?.attemptNo ?? 0);
  }

  #enqueueAudit(db, { unitId, routeId, status, attemptNo, platformMessageId, at }) {
    // operation_key 由 unit + 状态 + attempt 确定；同一事实重复补写不会重复。
    const operationKey = JSON.stringify([
      "delivery_audit",
      unitId,
      status,
      attemptNo,
    ]);
    db.prepare(
      `INSERT INTO outbox_jobs (
         id, kind, source_key, payload_json, state, attempts, next_at
       ) VALUES (?, ?, ?, ?, 'pending', 0, NULL)
       ON CONFLICT(kind, source_key) DO NOTHING`,
    ).run(
      newId("outbox"),
      AUDIT_JOB_KIND,
      operationKey,
      JSON.stringify({
        unitId,
        routeId,
        platformMessageId,
        status,
        at,
      }),
    );
  }

  #reuseExistingPlan(db, existing, { routeId, turnId, units, inputVersion, accessVersion }) {
    if (existing.route_id !== routeId) {
      return fail(
        "PLAN_CONFLICT",
        `planId ${existing.id} 已属于其他 route，不能复用到 ${routeId}`,
      );
    }
    if (existing.input_version !== inputVersion || existing.access_version !== accessVersion) {
      return fail(
        "PLAN_VERSION_STALE",
        `planId ${existing.id} 的来源/权限版本已变化，不能复用旧计划`,
      );
    }
    if (turnId !== null && existing.turn_id !== turnId) {
      return fail(
        "PLAN_CONFLICT",
        `planId ${existing.id} 已关联其他 turn，不能改绑到 ${turnId}`,
      );
    }

    const existingUnits = db
      .prepare(
        `SELECT id, ordinal, kind, payload_json
           FROM delivery_units
          WHERE plan_id = ?
          ORDER BY ordinal`,
      )
      .all(existing.id);
    if (existingUnits.length !== units.length) {
      return fail(
        "PLAN_CONFLICT",
        `planId ${existing.id} 已存在且单元数量不同，不能静默覆盖`,
      );
    }
    for (let index = 0; index < units.length; index += 1) {
      const row = existingUnits[index];
      if (
        row.ordinal !== index ||
        row.kind !== units[index].kind ||
        row.payload_json !== units[index].payloadJson
      ) {
        return fail(
          "PLAN_CONFLICT",
          `planId ${existing.id} 已存在且单元内容不同，不能静默覆盖`,
        );
      }
    }

    return ok({
      planId: existing.id,
      unitIds: existingUnits.map((row) => row.id),
    });
  }
}
