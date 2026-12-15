/**
 * 阶段2 运行治理小 Hub：把身份、名单、来源墓碑、恢复日志与投递/控制串起来。
 *
 * 边界：
 * - AccessContext 只从“已落盘事实 + SQLite 中的真实版本”构造；本模块不
 *   接受模型调用方传入 actor/purpose/shareIds，也不提供伪造 admin_audit 的入口。
 * - 撤回/删除/撤权先由 SourceService 追加独立日志并投影来源版本；本模块再
 *   做跨模块投影（记忆证据状态、身份共享、名单条目、投递取消）。跨模块投影
 *   成功后才 completeProjection；失败则保留 pending 并阻断受影响 route。
 * - 未注册必要清理钩子时不假装完成：`derived_sources` 由来源版本判定失效，
 *   其它模块必须显式注册钩子才能参与完成判定。
 * - 不修改 engine/memory/conversation-state/user-understanding/stickers 的读链；
 *   本任务只提供下游可消费的接口与运行边界。
 */
import { createHash, randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import { identityKey, routeKey } from "../core/keys.js";
import { TRUSTED_NOTICE_KINDS } from "../core/notices.js";
import { makeAccessContext, canRead as canReadRecord } from "../security/access.js";
import { normalizeMetadata } from "../sources/journal.js";
import {
  normalizeAudience,
  normalizeSourceKeys,
  normalizeStringList,
  parseSourceKey,
  sourceKey,
} from "../sources/keys.js";

const PURPOSES = new Set(["chat", "recall", "memory", "media_prompt", "admin_audit"]);
const MAX_ACTION_ITEMS = 32;

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function toArray(value) {
  return Array.isArray(value) ? value : [];
}

function safeLog(logger, level, message) {
  try {
    logger?.[level]?.(message);
  } catch {
    // 日志失败不影响治理流程。
  }
}

function operationDigest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function factFrom(event, fact) {
  if (isRecord(fact)) return fact;
  if (event && isRecord(event.fact)) return event.fact;
  if (event && isRecord(event.route)) return event;
  return null;
}

function validRoute(route) {
  return (
    isRecord(route) &&
    nonEmptyString(route.platform) &&
    nonEmptyString(route.namespace) &&
    nonEmptyString(route.botAccountId) &&
    ["private", "group", "qzone_thread"].includes(route.conversationType) &&
    nonEmptyString(route.conversationId)
  );
}

function normalizeRef(ref) {
  if (
    !isRecord(ref) ||
    !nonEmptyString(ref.platform) ||
    !nonEmptyString(ref.namespace) ||
    !nonEmptyString(ref.externalId)
  ) {
    return null;
  }
  return {
    platform: ref.platform,
    namespace: ref.namespace,
    externalId: ref.externalId,
  };
}

function refForFact(fact) {
  if (!nonEmptyString(fact?.senderId)) return null;
  return normalizeRef({
    platform: fact.route.platform,
    namespace: fact.route.namespace,
    externalId: fact.senderId,
  });
}

function audienceForRoute(route) {
  const id = routeKey(route);
  if (route.conversationType === "private") {
    return { kind: "private", routeIds: [id] };
  }
  return { kind: "group", routeId: id };
}

function normalizeActions(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return { error: "actions 必须是数组" };
  if (input.length > MAX_ACTION_ITEMS) {
    return { error: `actions 最多 ${MAX_ACTION_ITEMS} 条` };
  }
  const actions = [];
  for (const [index, action] of input.entries()) {
    if (!isRecord(action) || !nonEmptyString(action.type)) {
      return { error: `actions[${index}] 必须是带 type 的对象` };
    }
    const { type } = action;
    if (type === "identity-share-remove") {
      if (!nonEmptyString(action.identityId) || !nonEmptyString(action.routeId)) {
        return {
          error: `actions[${index}] identity-share-remove 需要 identityId 与 routeId`,
        };
      }
      actions.push({
        type,
        identityId: action.identityId,
        routeId: action.routeId,
      });
      continue;
    }
    if (type === "identity-split") {
      if (
        !nonEmptyString(action.linkId) ||
        !nonEmptyString(action.fromIdentityId)
      ) {
        return {
          error: `actions[${index}] identity-split 需要 linkId 与 fromIdentityId`,
        };
      }
      actions.push({
        type,
        linkId: action.linkId,
        fromIdentityId: action.fromIdentityId,
      });
      continue;
    }
    if (type === "list-remove") {
      if (!nonEmptyString(action.entryId)) {
        return { error: `actions[${index}] list-remove 需要 entryId` };
      }
      actions.push({ type, entryId: action.entryId });
      continue;
    }
    if (type === "list-enabled") {
      if (
        !["allow", "deny"].includes(action.list) ||
        typeof action.enabled !== "boolean"
      ) {
        return {
          error: `actions[${index}] list-enabled 需要 list=allow|deny 与 enabled`,
        };
      }
      actions.push({ type, list: action.list, enabled: action.enabled });
      continue;
    }
    return { error: `actions[${index}] 不支持的 type ${type}` };
  }
  return actions;
}

export class GovernanceHub {
  #hooks = new Map();
  #routeCancelHandlers = [];
  #blockedRoutes = new Set();
  #extraBlockedRoutes = new Set();
  #ready = false;

  /**
   * @param {object} options
   * @param {object} options.storage SqliteStorage
   * @param {object} options.identity IdentityService
   * @param {object} options.sources SourceService
   * @param {object} options.lists ListService
   * @param {object|null} [options.delivery] DeliveryRepository
   * @param {object} [options.logger]
   * @param {Function} [options.now]
   */
  constructor({ storage, identity, sources, lists, delivery = null, logger = console, now = Date.now } = {}) {
    if (
      !isRecord(storage) ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("GovernanceHub 需要 SqliteStorage 兼容 storage");
    }
    if (!identity || typeof identity.resolve !== "function") {
      throw new TypeError("GovernanceHub 需要 identity service");
    }
    if (!sources || typeof sources.invalidate !== "function") {
      throw new TypeError("GovernanceHub 需要 sources service");
    }
    if (!lists || typeof lists.evaluate !== "function") {
      throw new TypeError("GovernanceHub 需要 lists service");
    }
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.storage = storage;
    this.identity = identity;
    this.sources = sources;
    this.lists = lists;
    this.delivery = delivery;
    this.logger = logger;
    this.now = now;
  }

  get ready() {
    return this.#ready;
  }

  /**
   * 启动时重放来源服务已追加但未完成的投影，并刷新 route 阻断集合。
   * @param {{recover?: boolean}} [options]
   */
  async init({ recover = true } = {}) {
    this.#ready = true;
    const result = { recovered: 0, pending: [], blockedRoutes: [] };
    if (recover) {
      const pending = await this.sources.pendingOperations();
      if (!pending.ok) {
        return { ok: false, code: pending.code, message: pending.message };
      }
      for (const operation of pending.value) {
        const projected = await this.projectOperation(operation.operationId);
        if (!projected.ok) {
          result.pending.push({
            operationId: operation.operationId,
            code: projected.code,
          });
        } else {
          result.recovered += 1;
        }
      }
      result.pending = (await this.sources.pendingOperations()).value ?? [];
    }
    result.blockedRoutes = await this.refreshBlockedRoutes();
    return { ok: true, value: result };
  }

  /**
   * 一次性导入旧 identityLinks 与 policy.allowedUsers。
   * 只做投影，不把数据库状态写回配置；显式新开关优先。
   */
  async importLegacy({ identityLinks = {}, policy = {}, access = {} } = {}) {
    const identityResult = await this.identity.importLegacy(
      isRecord(identityLinks) ? identityLinks : {},
      { operationId: "legacy-identity-links-v1" },
    );
    if (!identityResult.ok) return identityResult;
    const allowEnabled = access?.allowlist?.enabled;
    const denyEnabled = access?.denylist?.enabled;
    const listsResult = await this.lists.importLegacy(
      {
        allowedUsers: toArray(policy?.allowedUsers),
        platforms: ["qq", "onebot"],
        namespace: "default",
        ...(typeof allowEnabled === "boolean"
          ? { allowlistEnabled: allowEnabled }
          : {}),
        ...(typeof denyEnabled === "boolean"
          ? { denylistEnabled: denyEnabled }
          : {}),
      },
      { operationId: "legacy-lists-v1" },
    );
    if (!listsResult.ok) return listsResult;
    return ok({
      identity: identityResult.value,
      lists: listsResult.value,
      restricted: {
        identity: identityResult.value.restricted?.length ?? 0,
        lists: listsResult.value.restricted?.length ?? 0,
      },
    });
  }

  /**
   * 从可信事实构造 AccessContext；模型/HTTP 调用方不能传入 actor。
   * @param {{event?: object, fact?: object, purpose?: string, postKey?: string|null, persona?: object|null}} input
   */
  async trustedAccess({
    event = null,
    fact = null,
    purpose = "chat",
    postKey = null,
    persona = null,
  } = {}) {
    if (!PURPOSES.has(purpose)) {
      return fail("INVALID_PURPOSE", "不支持的访问用途");
    }
    const source = factFrom(event, fact);
    if (!source || !validRoute(source.route)) {
      return fail("INVALID_FACT", "缺少可信 route 事实");
    }
    const ref = refForFact(source);
    if (!ref) return fail("INVALID_FACT", "缺少可信发送者身份");
    const resolved = await this.identity.resolve(ref);
    if (!resolved.ok) return resolved;
    const state = await this.lists.getState();
    if (!state.ok) return state;
    const evaluation = await this.lists.evaluate({
      identityId: resolved.value.identityId,
      ref,
    });
    if (!evaluation.ok) return evaluation;
    const sharing = await this.identity.getSharing(resolved.value.identityId);
    if (!sharing.ok && sharing.code !== "IDENTITY_NOT_FOUND") return sharing;
    const sharedRouteIds = sharing.ok ? sharing.value.routeIds : [];
    const access = makeAccessContext({
      actor: {
        identityId: resolved.value.identityId,
        linkId: resolved.value.linkId,
        refs: [ref],
      },
      route: source.route,
      purpose,
      identityVersion: resolved.value.identityVersion,
      permissionVersion: state.value.permissionVersion,
      sharedRouteIds,
      postKey,
      persona,
    });
    return ok({
      access,
      identity: resolved.value,
      contact: evaluation.value,
      listState: state.value,
    });
  }

  /**
   * 名单/恢复门/route 阻断的联合投递检查。用于被动回复与主动外发。
   * 旧 local route 不经过远端名单，但仍受暂停/恢复门约束。
   */
  async canDeliver(event, { config = null, gate = null } = {}) {
    if (config?.policy?.paused === true) {
      return { allowed: false, reason: "paused" };
    }
    if (gate && !gate.isOutboundEnabled(config ?? undefined)) {
      return { allowed: false, reason: "outbound_disabled" };
    }
    const fact = factFrom(event, null);
    if (!fact) return { allowed: true, reason: "no_fact" };
    if (!validRoute(fact.route)) return { allowed: false, reason: "invalid_route" };
    const routeId = routeKey(fact.route);
    if (this.isRouteBlocked(routeId)) {
      return { allowed: false, reason: "route_blocked", routeId };
    }
    if (fact.route.platform === "local") {
      return { allowed: true, reason: "local", routeId };
    }
    const ref = refForFact(fact);
    if (!ref) return { allowed: false, reason: "missing_identity" };
    const resolved = await this.identity.resolve(ref);
    if (!resolved.ok) return { allowed: false, reason: "identity_unavailable" };
    const evaluation = await this.lists.evaluate({
      identityId: resolved.value.identityId,
      ref,
    });
    if (!evaluation.ok) return { allowed: false, reason: "lists_unavailable" };
    return {
      allowed: evaluation.value.allowed,
      reason: evaluation.value.reason,
      routeId,
      identity: resolved.value,
      permissionVersion: evaluation.value.permissionVersion,
    };
  }

  /**
   * 仅名单判定（好友申请、主动动作入口复用）。
   */
  async checkContact({ ref = null, identityId = null } = {}) {
    const normalized = ref === null ? null : normalizeRef(ref);
    if (identityId === null && normalized === null) {
      return fail("INVALID_CONTACT", "需要 identityId 或 ref");
    }
    const evaluation = await this.lists.evaluate({
      identityId,
      ref: normalized,
    });
    if (!evaluation.ok) return evaluation;
    return ok(evaluation.value);
  }

  async checkAction({ ref = null, identityId = null, action = "interact" } = {}) {
    const contact = await this.checkContact({ ref, identityId });
    if (!contact.ok) return contact;
    if (!contact.value.allowed) {
      return ok({ allowed: false, reason: contact.value.reason, action });
    }
    return ok({ allowed: true, reason: contact.value.reason, action });
  }

  // ---- 来源登记与访问 ----

  /**
   * 登记一条入站正文来源。notice 不当正文来源，调用方不得传 recall。
   */
  async observeInbound({ fact, eventId }) {
    if (!isRecord(fact) || !validRoute(fact.route)) {
      return fail("INVALID_FACT", "登记来源需要完整 route 事实");
    }
    if (fact.kind !== "message") {
      return ok({ skipped: true, reason: "not_message" });
    }
    if (!nonEmptyString(eventId)) {
      return fail("INVALID_SOURCE", "入站来源需要 ledger eventId");
    }
    const routeId = routeKey(fact.route);
    let key;
    try {
      key = nonEmptyString(fact.platformEventId)
        ? sourceKey({ routeId, platformMessageId: fact.platformEventId })
        : sourceKey({ routeId, eventId });
    } catch (error) {
      return fail("INVALID_SOURCE", error.message);
    }
    const audience = audienceForRoute(fact.route);
    const observed = await this.sources.observe({
      key,
      routeId,
      eventId,
      audience,
    });
    return observed;
  }

  /**
   * 登记一条可信通知来源：好友建立、bot 自身入群或自涉禁言/离群。
   *
   * notice 不是正文来源；这里只登记“平台确实发来过这条自涉通知”的最小
   * 来源事实，供初见生命周期的 source/access 快照使用。普通 notice、撤回
   * 与成员变动不走这里，调用方必须先过窄信任门。
   *
   * @param {{fact:object, eventId:string}} input
   */
  async observeTrustedNotice({ fact, eventId } = {}) {
    if (!isRecord(fact) || !validRoute(fact.route)) {
      return fail("INVALID_FACT", "登记通知来源需要完整 route 事实");
    }
    if (!TRUSTED_NOTICE_KINDS.includes(fact.kind)) {
      return ok({ skipped: true, reason: "not_trusted_notice" });
    }
    if (!nonEmptyString(eventId)) {
      return fail("INVALID_SOURCE", "通知来源需要 ledger eventId");
    }
    const routeId = routeKey(fact.route);
    let key;
    try {
      key = nonEmptyString(fact.platformEventId)
        ? sourceKey({ routeId, platformMessageId: fact.platformEventId })
        : sourceKey({ routeId, eventId });
    } catch (error) {
      return fail("INVALID_SOURCE", error.message);
    }
    const audience = audienceForRoute(fact.route);
    const observed = await this.sources.observe({
      key,
      routeId,
      eventId,
      audience,
    });
    if (!observed.ok) return observed;
    return ok({ key, routeId, eventId });
  }

  async getSource(key) {
    return this.sources.get(key);
  }

  async sourceSnapshot(keys) {
    return this.sources.snapshot(keys);
  }

  async sourceIsCurrent(snapshot) {
    return this.sources.isCurrent(snapshot);
  }

  canRead(access, record) {
    return canReadRecord(access, record);
  }

  /**
   * 处理撤回 notice。必须在正文采集/互动/@/paused 之前调用，且 notice 本身
   * 不作为正文来源登记。
   * - 已持有 source（即使采集关闭）→ 处理。
   * - 未持有，但 collection 明确授权该完整 route → 先写墓碑，后到原文仍墓碑。
   * - 其他 route → 忽略，不借机打开采集。
   */
  async handleRecallNotice(fact, { config = null } = {}) {
    if (!isRecord(fact) || fact.kind !== "recall" || !validRoute(fact.route)) {
      return fail("INVALID_RECALL", "撤回 notice 缺少可信事实");
    }
    if (!nonEmptyString(fact.platformEventId)) {
      return fail("INVALID_RECALL", "撤回 notice 缺少被撤回消息 ID");
    }
    const routeId = routeKey(fact.route);
    let key;
    try {
      key = sourceKey({ routeId, platformMessageId: fact.platformEventId });
    } catch (error) {
      return fail("INVALID_RECALL", error.message);
    }
    const held = await this.sources.get(key);
    if (!held.ok) return held;
    const collectionAuthorized = this.#isCollectionAuthorized(fact, config);
    if (held.value === null && !collectionAuthorized) {
      return ok({ status: "ignored", reason: "route_not_authorized" });
    }
    const operationId = `recall:${operationDigest(key).slice(0, 40)}`;
    const invalidated = await this.sources.invalidate({
      operationId,
      kind: "recall",
      sourceKeys: [key],
      routeIds: [routeId],
      metadata: { notice: "onebot" },
    });
    if (!invalidated.ok) {
      this.#extraBlockedRoutes.add(routeId);
      await this.refreshBlockedRoutes();
      return invalidated;
    }
    const projected = await this.projectOperation(operationId);
    if (!projected.ok) return projected;
    return ok({
      status: "invalidated",
      operationId,
      seq: invalidated.value.seq,
      sourceKey: key,
    });
  }

  /**
   * 管理员显式删除/撤权（也用于恢复日志的预先写入，但正常路径只追加新事实）。
   * `sourceKeys` 与 `routeIds` 可以都为空：此时只应用 metadata.actions，
   * 不对原 route 正文做删除或墓碑。
   */
  async invalidateSources({
    operationId = null,
    kind = "delete",
    sourceKeys = [],
    routeIds = [],
    actions = [],
    reason = "admin",
  } = {}) {
    if (!["delete", "revoke"].includes(kind)) {
      return fail("INVALID_INVALIDATION", "kind 必须是 delete 或 revoke");
    }
    let keys;
    let routes;
    try {
      keys = normalizeSourceKeys(sourceKeys, "sourceKeys", { allowEmpty: true });
      routes = normalizeStringList(routeIds, "routeIds", { allowEmpty: true });
    } catch (error) {
      return fail("INVALID_INVALIDATION", error.message);
    }
    const normalizedActions = normalizeActions(actions);
    if (!Array.isArray(normalizedActions)) {
      return fail("INVALID_ACTION", normalizedActions.error);
    }
    if (keys.length === 0 && routes.length === 0 && normalizedActions.length === 0) {
      return fail(
        "INVALID_INVALIDATION",
        "删除/撤权至少需要来源、route 或动作之一",
      );
    }
    const opId =
      nonEmptyString(operationId) ? operationId : `admin:${kind}:${randomUUID()}`;
    let metadata = {};
    try {
      metadata = normalizeMetadata({
        ...(normalizedActions.length > 0 ? { actions: normalizedActions } : {}),
        ...(nonEmptyString(reason) ? { reason } : {}),
      });
    } catch (error) {
      return fail("INVALID_INVALIDATION", error.message);
    }
    const invalidated = await this.sources.invalidate({
      operationId: opId,
      kind,
      sourceKeys: keys,
      routeIds: routes,
      metadata,
    });
    if (!invalidated.ok) {
      for (const routeId of routes) this.#extraBlockedRoutes.add(routeId);
      await this.refreshBlockedRoutes();
      return invalidated;
    }
    const projected = await this.projectOperation(opId);
    if (!projected.ok) return projected;
    for (const routeId of routes) this.#extraBlockedRoutes.delete(routeId);
    await this.refreshBlockedRoutes();
    return ok({
      operationId: opId,
      seq: invalidated.value.seq,
      affectedRouteIds: invalidated.value.affectedRouteIds,
      affectedArtifactIds: invalidated.value.affectedArtifactIds,
    });
  }

  /**
   * 完整跨模块投影：记忆证据状态 → metadata.actions → 投递取消 → 自定义钩子
   * → completeProjection。任一失败保留 pending 并阻断相关 route。
   */
  async projectOperation(operationId) {
    if (!nonEmptyString(operationId)) {
      return fail("INVALID_OPERATION", "operationId 必须是非空字符串");
    }
    const pending = await this.sources.pendingOperations();
    if (!pending.ok) return pending;
    const operation = pending.value.find((row) => row.operationId === operationId);
    if (!operation) {
      const completed = this.storage.main
        .prepare(
          "SELECT 1 AS present FROM revocations WHERE operation_id = ? AND projection_state = 'completed'",
        )
        .get(operationId);
      return completed
        ? ok({ operationId, alreadyCompleted: true })
        : fail("OPERATION_NOT_FOUND", "没有待投影的治理记录");
    }
    const affectedSourceKeys = this.#affectedSourceKeys(operation);
    try {
      const memories = await this.#applyMemoryStatuses(affectedSourceKeys, operation);
      if (!memories.ok) throw new GovernanceProjectionError(memories.code, memories.message);
      const actions = this.#actionsOf(operation);
      const appliedActions = await this.#applyActions(actions, operation);
      if (!appliedActions.ok) {
        throw new GovernanceProjectionError(appliedActions.code, appliedActions.message);
      }
      await this.#cancelDelivery(operation);
      await this.#runHooks(operation, affectedSourceKeys);
    } catch (error) {
      for (const routeId of operation.affectedRouteIds ?? []) {
        this.#extraBlockedRoutes.add(routeId);
      }
      await this.refreshBlockedRoutes();
      const code = error?.code ?? "PROJECTION_FAILED";
      safeLog(
        this.logger,
        "warn",
        `governance projection pending: ${operation.operationId} (${code})`,
      );
      return fail(code, "治理投影未完成，受影响 route 已阻断", {
        retryable: true,
      });
    }
    const completed = await this.sources.completeProjection(operationId);
    if (!completed.ok) {
      for (const routeId of operation.affectedRouteIds ?? []) {
        this.#extraBlockedRoutes.add(routeId);
      }
      await this.refreshBlockedRoutes();
      return completed;
    }
    for (const routeId of operation.affectedRouteIds ?? []) {
      this.#extraBlockedRoutes.delete(routeId);
    }
    await this.refreshBlockedRoutes();
    return ok({
      operationId,
      seq: operation.seq,
      affectedSourceKeys,
      affectedRouteIds: operation.affectedRouteIds ?? [],
    });
  }

  async projectAllPending() {
    const pending = await this.sources.pendingOperations();
    if (!pending.ok) return pending;
    const results = [];
    for (const operation of pending.value) {
      results.push(await this.projectOperation(operation.operationId));
    }
    return ok({ results });
  }

  async pendingOperations() {
    return this.sources.pendingOperations();
  }

  async blockedRoutes() {
    const blocked = await this.sources.blockedRoutes();
    if (!blocked.ok) return blocked;
    return ok([...new Set([...blocked.value, ...this.#extraBlockedRoutes])].sort());
  }

  async refreshBlockedRoutes() {
    const blocked = await this.sources.blockedRoutes();
    const routes = blocked.ok ? blocked.value : [];
    this.#blockedRoutes = new Set([...routes, ...this.#extraBlockedRoutes]);
    return [...this.#blockedRoutes].sort();
  }

  isRouteBlocked(routeId) {
    return this.#blockedRoutes.has(routeId);
  }

  markRouteBlocked(routeId) {
    if (nonEmptyString(routeId)) this.#extraBlockedRoutes.add(routeId);
    if (nonEmptyString(routeId)) this.#blockedRoutes.add(routeId);
  }

  async unmarkRouteBlocked(routeId) {
    this.#extraBlockedRoutes.delete(routeId);
    await this.refreshBlockedRoutes();
  }

  /**
   * 注册跨模块投影钩子。返回值用于反注册。钩子抛错或返回 {ok:false} 时
   * 投影保持 pending，route 阻断。
   */
  registerProjectionHook(name, handler) {
    if (!nonEmptyString(name)) throw new TypeError("钩子 name 必须非空");
    if (typeof handler !== "function" && typeof handler?.apply !== "function") {
      throw new TypeError("钩子必须是函数或带 apply 的对象");
    }
    if (this.#hooks.has(name)) throw new Error(`治理钩子已注册：${name}`);
    this.#hooks.set(name, handler);
    return () => {
      if (this.#hooks.get(name) === handler) this.#hooks.delete(name);
    };
  }

  /**
   * 注册受影响 route 的取消回调（如取消内存投递队列）。回调失败会让投影
   * 保持 pending，而不是假装完成。
   */
  registerRouteCancel(handler) {
    if (typeof handler !== "function") throw new TypeError("取消回调必须是函数");
    this.#routeCancelHandlers.push(handler);
    return () => {
      const index = this.#routeCancelHandlers.indexOf(handler);
      if (index >= 0) this.#routeCancelHandlers.splice(index, 1);
    };
  }

  // ---- 身份辅助 ----

  async getLinks(identityId) {
    return this.identity.getLinks(identityId);
  }

  async mergeIdentities(linkIds, { operationId = null, actor = "local-admin" } = {}) {
    if (!Array.isArray(linkIds) || linkIds.length < 2) {
      return fail("INVALID_MERGE", "merge 至少需要两个 link");
    }
    const opId = nonEmptyString(operationId)
      ? operationId
      : `admin:merge:${randomUUID()}`;
    return this.identity.merge(linkIds, { operationId: opId, reason: actor });
  }

  async splitIdentity(linkId, { operationId = null } = {}) {
    if (!nonEmptyString(linkId)) return fail("INVALID_SPLIT", "需要 linkId");
    const opId = nonEmptyString(operationId)
      ? operationId
      : `admin:split:${randomUUID()}`;
    return this.identity.split(linkId, { operationId: opId });
  }

  async setSharing(identityId, routeIds, { operationId = null } = {}) {
    if (!nonEmptyString(identityId)) {
      return fail("INVALID_SHARING", "需要 identityId");
    }
    const opId = nonEmptyString(operationId)
      ? operationId
      : `admin:share:${randomUUID()}`;
    return this.identity.setSharing(identityId, toArray(routeIds), {
      operationId: opId,
    });
  }

  async getSharing(identityId) {
    return this.identity.getSharing(identityId);
  }

  /**
   * 旧记忆 key 兼容：已导入的 alias 继续使用 identity-memory:<alias>，
   * 没有 alias 时退回原 private-memory:channel:userId。
   */
  legacyMemoryKey({ channel, userId } = {}) {
    if (!nonEmptyString(channel) || !nonEmptyString(userId)) {
      return null;
    }
    const alias = this.storage.main
      .prepare(
        `SELECT alias FROM identity_aliases
          WHERE platform = ? AND namespace = 'default' AND external_id = ?
          ORDER BY created_at ASC, alias ASC LIMIT 1`,
      )
      .get(channel, userId);
    if (alias?.alias) {
      return JSON.stringify(["identity-memory", alias.alias]);
    }
    return JSON.stringify(["private-memory", channel, userId]);
  }

  legacyLinkId({ channel, userId } = {}) {
    if (!nonEmptyString(channel) || !nonEmptyString(userId)) return null;
    return identityKey({
      platform: channel,
      namespace: "default",
      externalId: userId,
    });
  }

  // ---- 内部：投影 ----

  #isCollectionAuthorized(fact, config) {
    if (!isRecord(config) || !isRecord(config.collection)) return false;
    if (config.collection.enabled !== true) return false;
    let key;
    try {
      key = routeKey(fact.route);
    } catch {
      return false;
    }
    return toArray(config.collection.routes).some((route) => {
      if (!validRoute(route)) return false;
      try {
        return routeKey(route) === key;
      } catch {
        return false;
      }
    });
  }

  #affectedSourceKeys(operation) {
    const keys = new Set(toArray(operation.sourceKeys));
    for (const sourceKeyValue of this.storage.main
      .prepare("SELECT DISTINCT source_key FROM source_events WHERE operation_id = ?")
      .all(operation.operationId)) {
      keys.add(sourceKeyValue.source_key);
    }
    return [...keys];
  }

  async #applyMemoryStatuses(affectedSourceKeys, operation) {
    if (affectedSourceKeys.length === 0) return ok({ updated: 0 });
    const db = this.storage.main;
    const chunks = [];
    for (let index = 0; index < affectedSourceKeys.length; index += 400) {
      chunks.push(affectedSourceKeys.slice(index, index + 400));
    }
    const memories = new Map();
    for (const chunk of chunks) {
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT DISTINCT memory_key, memory_id FROM memory_evidence
            WHERE source_key IN (${placeholders})`,
        )
        .all(...chunk);
      for (const row of rows) {
        memories.set(`${row.memory_key}\u0000${row.memory_id}`, row);
      }
    }
    if (memories.size === 0) return ok({ updated: 0 });
    const updated = await this.storage.withWriteBarrier(() =>
      this.storage.transaction((tx) => {
        let count = 0;
        const now = this.now();
        for (const memory of memories.values()) {
          const current = tx
            .prepare(
              "SELECT status FROM store_memories WHERE key = ? AND id = ?",
            )
            .get(memory.memory_key, memory.memory_id);
          if (!current || current.status === "deleted") continue;
          const evidence = tx
            .prepare(
              `SELECT me.source_version, ss.status AS source_status, ss.version AS current_version
                 FROM memory_evidence me
                 LEFT JOIN source_status ss ON ss.source_key = me.source_key
                WHERE me.memory_key = ? AND me.memory_id = ?`,
            )
            .all(memory.memory_key, memory.memory_id);
          if (evidence.length === 0) continue;
          const active = evidence.some(
            (row) =>
              row.source_status === "active" &&
              row.current_version === row.source_version,
          );
          const nextStatus = active ? "confirmed" : "retracted_pending";
          if (current.status !== nextStatus) {
            tx.prepare(
              `UPDATE store_memories
                  SET status = ?, version = version + 1, updated_at = ?
                WHERE key = ? AND id = ? AND status <> 'deleted'`,
            ).run(nextStatus, now, memory.memory_key, memory.memory_id);
            count += 1;
          }
        }
        return count;
      }),
    );
    return ok({ updated });
  }

  #actionsOf(operation) {
    const actions = operation?.metadata?.actions;
    return Array.isArray(actions) ? actions : [];
  }

  async #applyActions(actions, operation) {
    let applied = 0;
    for (const action of actions) {
      if (action.type === "identity-share-remove") {
        const current = await this.identity.getSharing(action.identityId);
        if (!current.ok) {
          if (current.code === "IDENTITY_NOT_FOUND") continue;
          return current;
        }
        if (!current.value.routeIds.includes(action.routeId)) continue;
        const next = current.value.routeIds.filter(
          (routeId) => routeId !== action.routeId,
        );
        const result = await this.identity.setSharing(action.identityId, next, {
          operationId: `${operation.operationId}:share:${action.routeId}`,
        });
        if (!result.ok) return result;
        applied += 1;
        continue;
      }
      if (action.type === "identity-split") {
        const link = this.storage.main
          .prepare("SELECT identity_id FROM platform_links WHERE id = ?")
          .get(action.linkId);
        if (!link) continue;
        if (link.identity_id !== action.fromIdentityId) continue;
        const result = await this.identity.split(action.linkId, {
          operationId: `${operation.operationId}:split:${action.linkId}`,
        });
        if (!result.ok) return result;
        applied += 1;
        continue;
      }
      if (action.type === "list-remove") {
        const result = await this.lists.removeEntry(action.entryId, {
          operationId: `${operation.operationId}:list-remove:${action.entryId}`,
        });
        if (!result.ok) return result;
        applied += 1;
        continue;
      }
      if (action.type === "list-enabled") {
        const field = action.list === "allow" ? "allowlist" : "denylist";
        const result = await this.lists.setEnabled(
          { [field]: action.enabled },
          { operationId: `${operation.operationId}:list-enabled:${field}` },
        );
        if (!result.ok) return result;
        applied += 1;
        continue;
      }
      return fail("INVALID_ACTION", `不支持的治理动作 ${action.type}`);
    }
    return ok({ applied });
  }

  async #cancelDelivery(operation) {
    const routeIds = toArray(operation.affectedRouteIds);
    if (routeIds.length === 0) return;
    if (this.delivery && typeof this.delivery.cancelPendingForRoutes === "function") {
      const result = await this.delivery.cancelPendingForRoutes(routeIds);
      if (result && result.ok === false) {
        throw new GovernanceProjectionError(
          result.code ?? "DELIVERY_CANCEL_FAILED",
          result.message,
        );
      }
    }
    for (const handler of this.#routeCancelHandlers) {
      try {
        await handler({ routeIds: [...routeIds], operationId: operation.operationId });
      } catch {
        throw new GovernanceProjectionError(
          "ROUTE_CANCEL_FAILED",
          "受影响 route 的内存取消失败",
        );
      }
    }
  }

  async #runHooks(operation, affectedSourceKeys) {
    for (const [name, handler] of this.#hooks) {
      const fn = typeof handler === "function" ? handler : handler.apply;
      let result;
      try {
        result = await fn.call(handler, {
          operation,
          affectedSourceKeys,
          affectedRouteIds: toArray(operation.affectedRouteIds),
        });
      } catch {
        throw new GovernanceProjectionError(
          "HOOK_FAILED",
          `治理钩子 ${name} 执行失败`,
        );
      }
      if (result && result.ok === false) {
        throw new GovernanceProjectionError(
          result.code ?? "HOOK_FAILED",
          result.message ?? `治理钩子 ${name} 未完成`,
        );
      }
    }
  }
}

class GovernanceProjectionError extends Error {
  constructor(code, message = "治理投影失败") {
    super(message);
    this.name = "GovernanceProjectionError";
    this.code = code;
  }
}

export { normalizeActions };
