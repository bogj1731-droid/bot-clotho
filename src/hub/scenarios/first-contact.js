/**
 * 初见场景：真实好友建立成功 / bot 自身入群 → 短暂等待 → 至多一次本地模板欢迎。
 *
 * 边界（阶段6 A1/A5）：
 * - 入口只接受已归一化、已通过窄信任门的 friend_add / group_increase 通知；
 *   好友申请 approved 只是平台动作结果，不能替代“好友已建立”。
 * - 通知不是用户聊天文本，不进入 message-batcher/Engine，不伪造 user 回合、
 *   不写记忆、不产生 AI 正文或额外计费。
 * - 等待期（默认 5s，0..60s）内若真实用户先发消息，由 index 调
 *   cancelForInput() 取消独立欢迎，让既有正常首轮处理。
 * - 生命周期落 SQLite (first_contact_lifecycle)，按 (kind, route_id,
 *   subject_key) 唯一；重放/重加/重启不会再次形成候选。
 * - 真正发送走 Stage3Hub.runWork({type:"first_contact"}) → 原 actions、
 *   gateway ExpressionPlan/deliverPreparedPlan；sent 后显式写
 *   activity.noteBot 与 assistant-only 引用（真实已发送 unitId）。
 * - suppressed/failed/unknown 忠实记录，unknown 不自动重发；关闭时清 timer
 *   但不打断已 started 的真实传输，由 Stage3Hub.close 等待 settle。
 */

import { createHash, randomUUID } from "node:crypto";

import { fail, ok } from "../../core/contracts.js";
import { routeKey } from "../../core/keys.js";
import { firstContactSubject, selfNoticeSubject } from "../../core/notices.js";
import { buildExpressionPlan } from "../../gateway/expression-plan.js";
import { canFirstContactEvent } from "../runtime-policy.js";
import { buildCandidate, personaDescriptor } from "../candidates/catalog.js";
import { createGateContext } from "../candidates/integration.js";

/** 等待首轮输入的最长时限（与 config 校验一致）。 */
const MAX_WAIT_MS = 60_000;
const DEFAULT_WAIT_MS = 5_000;
/** 初见候选整体有效期（与 config 校验一致）。 */
const MIN_TTL_MINUTES = 1;
const MAX_TTL_MINUTES = 120;
const DEFAULT_TTL_MINUTES = 30;
/** 模板计划只需活到本轮发送；短 TTL 降低过期重放风险。 */
const PLAN_TTL_MS = 60_000;
const MAX_TEMPLATE_CHARS = 120;

/**
 * 内置纯文本兜底模板：每条只留一个自然信息缺口，不假设任何用户事实，
 * 不读取私密上下文，也不包含任何可执行占位符。
 */
const BUILTIN_TEMPLATES = Object.freeze({
  friend: Object.freeze([
    "刚加上好友，先打个招呼吧。你最近在忙什么？",
    "好友加上啦，怎么称呼你？",
    "加好啦，有空聊聊天？",
  ]),
  group: Object.freeze([
    "刚进群，先冒个泡。大家在聊什么？",
    "进群啦，有需要可以叫我。",
    "新来的，先跟大家打个招呼。",
  ]),
});

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function clampInteger(value, min, max, fallback) {
  if (!Number.isInteger(value) || value < min || value > max) return fallback;
  return value;
}

function stableIndex(seed, length) {
  const digest = createHash("sha256").update(seed).digest();
  return digest.readUInt32BE(0) % length;
}

function cancelledError() {
  const error = new Error("初见已取消");
  error.code = "FIRST_CONTACT_CANCELLED";
  return error;
}

/**
 * 从人格快照的纯数据模板池中取候选；非法/空池回退内置池。
 * 只允许字符串条目，绝不执行包内脚本或表达式。
 */
function templatePool(personaSnapshot, kind) {
  const raw = personaSnapshot?.firstContactTemplates;
  const list = isPlainObject(raw) ? raw[kind] : null;
  const pool = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item !== "string") continue;
      const text = item.trim();
      if (!text || text.length > MAX_TEMPLATE_CHARS) continue;
      pool.push({ id: `persona:${kind}:${pool.length}`, text, source: "persona" });
    }
  }
  if (pool.length > 0) return pool;
  for (const text of BUILTIN_TEMPLATES[kind] ?? []) {
    pool.push({ id: `builtin:${kind}:${pool.length}`, text, source: "builtin" });
  }
  return pool;
}

/**
 * 初见协调器。
 *
 * 依赖全部由 index 注入真实实例：storage(SqliteStorage)、getConfig、
 * getPersona、stage3(Stage3Hub)、governance(GovernanceHub)、relationships、
 * activity(ActivityService)、store(Store)、readGate(ReadGate)、deliver
 * （index.deliverPreparedPlan 的绑定闭包）。
 */
export class FirstContactCoordinator {
  #storage;
  #getConfig;
  #getPersona;
  #stage3;
  #governance;
  #relationships;
  #activity;
  #store;
  #readGate;
  #deliver;
  #logger;
  #now;
  #timers;
  #candidateService;

  #closed = false;
  /** id -> {event, fact, route, access, sourceKey, sourceSnapshot, inputVersion, subject} */
  #contexts = new Map();
  /** id -> timeout handle */
  #timersById = new Map();
  /** id -> AbortController（仅发送阶段） */
  #controllers = new Map();
  #inflight = new Set();

  constructor({
    storage,
    getConfig,
    getPersona = null,
    stage3,
    governance,
    relationships = null,
    activity = null,
    store = null,
    readGate,
    deliver,
    logger = null,
    now = () => Date.now(),
    timers = null,
    candidateService = null,
  } = {}) {
    if (!storage || typeof storage.transaction !== "function") {
      throw new TypeError("FirstContactCoordinator 需要真实 SQLite storage");
    }
    if (typeof getConfig !== "function") {
      throw new TypeError("FirstContactCoordinator 需要 getConfig 函数");
    }
    if (!stage3 || typeof stage3.runWork !== "function") {
      throw new TypeError("FirstContactCoordinator 需要 Stage3Hub");
    }
    if (!governance || typeof governance.observeTrustedNotice !== "function") {
      throw new TypeError("FirstContactCoordinator 需要 GovernanceHub");
    }
    if (!readGate || typeof readGate.access !== "function") {
      throw new TypeError("FirstContactCoordinator 需要 ReadGate");
    }
    if (typeof deliver !== "function") {
      throw new TypeError("FirstContactCoordinator 需要 deliver 函数");
    }
    this.#storage = storage;
    this.#getConfig = getConfig;
    this.#getPersona = getPersona;
    this.#stage3 = stage3;
    this.#governance = governance;
    this.#relationships = relationships;
    this.#activity = activity;
    this.#store = store;
    this.#readGate = readGate;
    this.#deliver = deliver;
    this.#logger = logger;
    this.#now = now;
    const timerSet = timers ?? globalThis;
    if (typeof timerSet.setTimeout !== "function") {
      throw new TypeError("FirstContactCoordinator 需要 setTimeout");
    }
    this.#timers = timerSet;
    this.#candidateService = candidateService;
    if (candidateService) {
      candidateService.register({
        id: "first-contact",
        capability: "first_contact",
        produce: (ctx) => this.#produceCandidate(ctx),
        gateContext: (candidate, ctx) =>
          this.#candidateGateContext(candidate, ctx),
      });
    }
  }

  async #produceCandidate({ row, sceneContext }) {
    let persona = null;
    try {
      persona = this.#getPersona
        ? await this.#getPersona({
            routeId: sceneContext.access?.routeId ?? row.route_id,
            route: sceneContext.route,
            purpose: "first_contact",
          })
        : null;
    } catch {
      persona = null;
    }
    const descriptor = personaDescriptor(persona) ?? {
      personaId: null,
      bindingRev: null,
      packageRev: null,
      bindingActive: null,
      personaSource: null,
    };
    return [
      buildCandidate(
        {
          producer: "first-contact",
          capability: "first_contact",
          dedupeKey: `first_contact:${row.kind}:${row.route_id}`,
          route: sceneContext.route,
          accountId: sceneContext.route?.botAccountId ?? null,
          persona: descriptor,
          target: {
            kind: "chat",
            conversationType: sceneContext.route?.conversationType ?? null,
          },
          intent: { kind: "welcome", lifecycleId: row.id, eventId: row.event_id },
          evidenceRefs: [row.id, row.event_id].filter(
            (value) => typeof value === "string" && value,
          ),
          sourceKeys: [sceneContext.sourceKey],
          templateRef: `first-contact:${row.kind}`,
          expiresAt: new Date(Number(row.expires_at)).toISOString(),
          metadata: {
            kind: row.kind,
            subjectKey: row.subject_key,
            realm: "first_contact",
          },
        },
        { now: this.#now() },
      ),
    ];
  }

  #candidateGateContext(candidate, { row, sceneContext }) {
    return createGateContext({
      candidate,
      context: { now: this.#now(), purpose: "first_contact" },
      getConfig: this.#getConfig,
      readGate: this.#readGate,
      governance: this.#governance,
      stage3: this.#stage3,
      getPersona: this.#getPersona,
      access: sceneContext.access,
      accessRequest: { event: sceneContext.event, purpose: "chat" },
      switchEnabled: () => canFirstContactEvent(this.#getConfig(), sceneContext.event),
      idempotencyCheck: async () => {
        const current = this.#readRow(row.id);
        if (!current || current.state !== "pending") {
          return { ok: false, code: "idempotency_duplicate", reason: "生命周期状态已变化" };
        }
        if (this.#now() >= Number(current.expires_at)) {
          return { ok: false, code: "CANDIDATE_EXPIRED", reason: "初见候选已过期" };
        }
        if (await this.#historyExists(row.route_id)) {
          return { ok: false, code: "idempotency_duplicate", reason: "已有历史" };
        }
        return { ok: true, version: current.updated_at };
      },
    });
  }

  /**
   * 重启恢复：等待中的候选作废（不延续 TTL、不自动补发），已进入发送的
   * 候选标记 unknown（结果不可证明，等待真实平台查询而不是重发）。
   */
  async init() {
    if (this.#closed) return fail("CLOSED", "初见协调器已关闭");
    const at = this.#now();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const pending = db
          .prepare(
            "UPDATE first_contact_lifecycle SET state = 'cancelled', reason = 'restart', updated_at = ? WHERE state = 'pending'",
          )
          .run(at);
        const sending = db
          .prepare(
            "UPDATE first_contact_lifecycle SET state = 'unknown', reason = 'restart_inflight', updated_at = ? WHERE state = 'sending'",
          )
          .run(at);
        return ok({
          cancelled: Number(pending.changes ?? 0),
          unknown: Number(sending.changes ?? 0),
        });
      }),
    );
  }

  /**
   * 接收一条已通过 ingress 的可信通知；只有 friend_add / group_increase 会
   * 形成候选。返回 ok({status})，status ∈ pending|suppressed|failed|ignored|duplicate。
   *
   * @param {{fact:object, ledgerEventId:string, ...}} event
   */
  async ingest(event) {
    if (this.#closed) return fail("CLOSED", "初见协调器已关闭");
    const fact = event?.fact;
    const subject = firstContactSubject(fact);
    if (subject === null) {
      return ok({ status: "ignored", reason: "not_first_contact" });
    }
    const config = this.#getConfig();
    if (!canFirstContactEvent(config, event)) {
      return ok({ status: "suppressed", reason: "gate" });
    }
    const eventId = nonEmptyString(event.ledgerEventId);
    if (eventId === null) {
      return ok({ status: "suppressed", reason: "no_ledger_event" });
    }

    // 同一 (kind, route, subject) 的生命周期只有一条：重放/重启都返回
    // duplicate，绝不重新欢迎或刷新第一印象。
    const prior = this.#readSubjectRow(subject);
    if (prior) {
      return ok({ status: "duplicate", id: prior.id, state: prior.state });
    }

    const existing = await this.#existingContact(event, subject);
    if (existing !== null) {
      return ok({ status: "suppressed", reason: existing });
    }

    const observed = await this.#governance.observeTrustedNotice({
      fact,
      eventId,
    });
    if (!observed?.ok) {
      return ok({ status: "failed", reason: observed?.code ?? "source_failed" });
    }
    const sourceKey = nonEmptyString(observed.value?.key);
    if (sourceKey === null) {
      return ok({ status: "suppressed", reason: "no_source" });
    }
    const snapshotResult = await this.#governance.sourceSnapshot([sourceKey]);
    if (!snapshotResult?.ok) {
      return ok({ status: "failed", reason: "snapshot_failed" });
    }
    const sources = Array.isArray(snapshotResult.value?.sources)
      ? snapshotResult.value.sources
      : [];
    const access = await this.#readGate.access({ event, purpose: "chat" });
    if (!access) {
      return ok({ status: "suppressed", reason: "no_access" });
    }

    const settings = isPlainObject(config?.firstContact)
      ? config.firstContact
      : {};
    const waitMs = clampInteger(
      settings.waitMs,
      0,
      MAX_WAIT_MS,
      DEFAULT_WAIT_MS,
    );
    const ttlMinutes = clampInteger(
      settings.ttlMinutes,
      MIN_TTL_MINUTES,
      MAX_TTL_MINUTES,
      DEFAULT_TTL_MINUTES,
    );
    const at = this.#now();
    const notBefore = at + waitMs;
    const expiresAt = notBefore + ttlMinutes * 60_000;
    const id = `fc_${randomUUID().replaceAll("-", "")}`;

    let created = false;
    try {
      created = await this.#storage.withWriteBarrier(() =>
        this.#storage.transaction((db) => {
          const result = db
            .prepare(
              "INSERT INTO first_contact_lifecycle " +
                "(id, kind, route_id, subject_key, state, reason, event_id, source_key, " +
                "template_id, unit_id, created_at, updated_at, not_before, expires_at, sent_at) " +
                "VALUES (?, ?, ?, ?, 'pending', NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, NULL) " +
                "ON CONFLICT (kind, route_id, subject_key) DO NOTHING",
            )
            .run(
              id,
              subject.kind,
              subject.routeId,
              subject.subjectKey,
              eventId,
              sourceKey,
              at,
              at,
              notBefore,
              expiresAt,
            );
          return Number(result.changes ?? 0) > 0;
        }),
      );
    } catch (error) {
      this.#warn("初见生命周期写入失败", error);
      return ok({ status: "failed", reason: "lifecycle_write_failed" });
    }
    if (!created) {
      return ok({ status: "duplicate", reason: "lifecycle_exists" });
    }

    this.#contexts.set(id, {
      event,
      fact,
      route: fact.route,
      access,
      sourceKey,
      sourceSnapshot: Object.freeze({ sources: Object.freeze([...sources]) }),
      inputVersion: sources[0]?.version ?? 1,
      subject,
    });
    this.#arm(id, waitMs);
    return ok({ id, status: "pending", routeId: subject.routeId });
  }

  /**
   * 真实用户先发来消息（等待期内）→ 取消同 route 的待发独立欢迎。
   * 只处理可互动入站 message；普通群消息、撤回、通知不会取消。
   */
  async cancelForInput(event) {
    if (this.#closed) return ok({ cancelled: 0 });
    const fact = event?.fact;
    if (!fact || fact.kind !== "message" || fact.direction !== "in") {
      return ok({ cancelled: 0 });
    }
    if (event.interactionEligible === false) return ok({ cancelled: 0 });
    const route = fact.route;
    if (!route || typeof route !== "object") return ok({ cancelled: 0 });
    let routeId;
    try {
      routeId = routeKey(route);
    } catch {
      return ok({ cancelled: 0 });
    }
    const cancelled = await this.#cancelRoute(routeId, "user_input");
    return ok({ cancelled });
  }

  /** bot 自身被禁言/踢出/离群 → 取消等待中的同群初见。 */
  async cancelForSelfNotice(fact) {
    if (this.#closed) return ok({ cancelled: 0 });
    const subject = selfNoticeSubject(fact);
    if (subject === null) return ok({ cancelled: 0 });
    const cancelled = await this.#cancelRoute(subject.routeId, subject.kind);
    return ok({ cancelled });
  }

  /** 清等待 timer，不打断已 started 的真实发送（交给 Stage3Hub.close）。 */
  close() {
    this.#closed = true;
    for (const handle of this.#timersById.values()) {
      this.#timers.clearTimeout(handle);
    }
    this.#timersById.clear();
    this.#contexts.clear();
  }

  /** 等待本场景已启动的工作 settle（shutdown 收尾用）。 */
  async drain() {
    await Promise.allSettled([...this.#inflight]);
  }

  async #existingContact(event, subject) {
    const history = await this.#historyExists(subject.routeId);
    if (history) return "existing_history";
    if (subject.kind !== "friend_add") return null;
    if (!this.#relationships || typeof this.#relationships.get !== "function") {
      return null;
    }
    const access = await this.#readGate.access({ event, purpose: "chat" });
    const identityId = access?.actor?.identityId ?? null;
    if (typeof identityId !== "string" || !identityId.trim()) return null;
    try {
      // 只读检查：关系不存在时会建立 known=false 基线，但绝不能借读取
      // 把陌生人标成已认识（那会跳过所有初见）。
      const view = await this.#relationships.get({
        type: "user",
        id: identityId,
      });
      if (view?.ok && view.value?.known === true) return "existing_relationship";
    } catch {
      // 关系不可用不阻止初见；发送阶段仍有 access/名单门。
    }
    return null;
  }

  async #historyExists(routeId) {
    if (!this.#store || typeof this.#store.history !== "function") return false;
    try {
      const history = await this.#store.history(routeId);
      return Array.isArray(history) && history.length > 0;
    } catch {
      return false;
    }
  }

  #arm(id, delayMs) {
    const handle = this.#timers.setTimeout(() => {
      this.#timersById.delete(id);
      this.#track(
        this.#fire(id).catch((error) => {
          this.#warn("初见触发失败", error);
          return this.#transition(id, ["pending"], "failed", {
            reason: error?.code ?? "fire_error",
          });
        }),
      );
    }, Math.max(0, delayMs));
    handle?.unref?.();
    this.#timersById.set(id, handle);
  }

  #track(promise) {
    this.#inflight.add(promise);
    promise
      .catch(() => {})
      .finally(() => {
        this.#inflight.delete(promise);
      });
  }

  async #fire(id) {
    if (this.#closed) return null;
    const row = this.#readRow(id);
    if (!row || row.state !== "pending") {
      this.#contexts.delete(id);
      return null;
    }
    const context = this.#contexts.get(id);
    if (!context) {
      await this.#transition(id, ["pending"], "cancelled", {
        reason: "missing_context",
      });
      return null;
    }
    const at = this.#now();
    if (at >= Number(row.expires_at)) {
      await this.#transition(id, ["pending"], "expired", { reason: "ttl" });
      this.#contexts.delete(id);
      return null;
    }
    const config = this.#getConfig();
    if (!canFirstContactEvent(config, context.event)) {
      await this.#transition(id, ["pending"], "suppressed", { reason: "gate" });
      this.#contexts.delete(id);
      return null;
    }
    if (await this.#historyExists(row.route_id)) {
      await this.#transition(id, ["pending"], "suppressed", {
        reason: "existing_history",
      });
      this.#contexts.delete(id);
      return null;
    }

    const controller = new AbortController();
    this.#controllers.set(id, controller);
    const workOptions = {
      type: "first_contact",
      event: context.event,
      access: context.access,
      route: context.route,
      sourceKeys: [context.sourceKey],
      sourceSnapshot: context.sourceSnapshot,
      collectionAllowed: true,
      dedupeKey: `first_contact:${row.kind}:${row.route_id}`,
      notBefore: this.#now(),
      expiresAt: Math.max(Number(row.expires_at), this.#now() + 1),
    };
    const work = (scope) =>
      this.#deliverGreeting(scope, row, context, controller);
    try {
      if (this.#candidateService) {
        const outcome = await this.#candidateService.run("first-contact", {
          row,
          sceneContext: context,
          workOptions,
          work,
        });
        const result = outcome?.results?.[0];
        if (!result) {
          throw Object.assign(new Error(outcome?.error?.message ?? "候选未产出"), {
            code: outcome?.error?.code ?? "CANDIDATE_NOT_PRODUCED",
          });
        }
        if (!result.executed) {
          throw Object.assign(new Error(result.reason ?? "候选未放行"), {
            code: result.code ?? "CANDIDATE_DENIED",
          });
        }
        if (!result.ok) {
          throw (
            result.error ??
            Object.assign(new Error(result.reason ?? "候选执行失败"), {
              code: result.code ?? "CANDIDATE_FAILED",
            })
          );
        }
        return result.value;
      }
      return await this.#stage3.runWork(workOptions, work);
    } catch (error) {
      if (this.#closed || controller.signal.aborted) {
        await this.#transition(id, ["pending", "sending"], "cancelled", {
          reason: "cancelled",
        });
        return null;
      }
      const code = typeof error?.code === "string" ? error.code : null;
      if (
        code === "STAGE3_SLEEP" ||
        code === "STAGE3_BLOCKED" ||
        code === "DEBUG_SESSION_INVALID"
      ) {
        await this.#transition(id, ["pending", "sending"], "suppressed", {
          reason: code,
        });
        return null;
      }
      if (code === "STAGE3_STALE" || code === "CANDIDATE_EXPIRED") {
        await this.#transition(id, ["pending", "sending"], "expired", {
          reason: code,
        });
        return null;
      }
      if (
        typeof code === "string" &&
        (code === "switch_disabled" ||
          code === "capability_unavailable" ||
          code === "route_access_denied" ||
          code === "permission_denied" ||
          code === "permission_route_mismatch" ||
          code === "idempotency_duplicate" ||
          code.startsWith("source_") ||
          code.startsWith("persona_"))
      ) {
        await this.#transition(id, ["pending", "sending"], "suppressed", {
          reason: code,
        });
        return null;
      }
      this.#warn("初见候选失败", error);
      await this.#transition(id, ["pending", "sending"], "failed", {
        reason: code ?? "stage3_error",
      });
      return null;
    } finally {
      this.#controllers.delete(id);
      this.#contexts.delete(id);
    }
  }

  /**
   * 发送回调：排队/延迟期间保持 pending，真正 transport 前才 CAS
   * pending→sending；开始传输后按 gateway 真实 settle 记 sent/unknown，
   * 绝不把发送边界前的取消伪造成已发送的 unknown。
   */
  async #deliverGreeting(scope, row, context, controller) {
    const template = await this.#pickTemplate(row, context);
    const at = this.#now();
    const plan = buildExpressionPlan({
      text: template.text,
      conversationKey: row.route_id,
      route: context.route,
      access: context.access,
      sourceSnapshot: context.sourceSnapshot,
      sourceEventIds: [row.event_id],
      maxUnits: 1,
      now: at,
      ttlMs: PLAN_TTL_MS,
      inputVersion: context.inputVersion,
    });

    // 发送与历史都使用 plan 里真实文本单元（gateway 可能做文本归一化），
    // 避免 assistant-only 引用与平台实际收到内容不一致。
    const sentText = plan.units?.[0]?.payload?.text ?? template.text;
    const reply = {
      conversationKey: row.route_id,
      text: sentText,
      deferredCommit: true,
    };
    let suppressedReason = null;
    let outcome;
    try {
      outcome = await this.#deliver({
        event: context.event,
        reply,
        plan,
        access: context.access,
        sourceEventIds: [row.event_id],
        inputVersion: context.inputVersion,
        accessVersion: context.access.permissionVersion ?? 0,
        signal: controller.signal,
        beforeSend: async () => {
          const current = this.#readRow(row.id);
          if (!current || current.state !== "pending") {
            throw cancelledError();
          }
          if (scope && typeof scope.beforeSend === "function") {
            await scope.beforeSend();
          }
          // 真实 transport 前的最后一步：仍在 pending 才占用发送位。
          const claimed = await this.#transition(row.id, ["pending"], "sending");
          if (!claimed) throw cancelledError();
        },
        onStatus: (status, extra) => {
          if (status === "suppressed") {
            suppressedReason = extra?.reason ?? suppressedReason;
          }
        },
      });
    } catch (error) {
      const current = this.#readRow(row.id);
      const code = typeof error?.code === "string" ? error.code : null;
      if (current?.state === "pending") {
        // 尚未跨过真实 transport 边界：取消/关闭落 cancelled，其余发送
        // 边界失败落 failed；不得伪造成已开始传输的 unknown。
        if (
          controller.signal.aborted ||
          this.#closed ||
          code === "FIRST_CONTACT_CANCELLED"
        ) {
          await this.#transition(row.id, ["pending"], "cancelled", {
            reason:
              controller.signal.aborted || this.#closed ? "aborted" : "cancelled",
          });
          return { status: "cancelled" };
        }
        await this.#transition(row.id, ["pending"], "failed", {
          reason: code ?? "deliver_error",
        });
        this.#warn("初见发送边界失败", error);
        return { status: "failed" };
      }
      if (current?.state === "sending") {
        // 已开始真实传输：等真实 settle；异常只能记 unknown，绝不伪取消。
        await this.#transition(row.id, ["sending"], "unknown", {
          reason: code ?? "deliver_error",
        });
        this.#warn("初见发送结果未知", error);
        return { status: "unknown" };
      }
      // 已被 cancelForRoute/close 或其它 CAS 落定：返回既有事实，不覆盖。
      return {
        status: current?.state === "cancelled" ? "cancelled" : "unknown",
      };
    }

    const sentUnits = Array.isArray(outcome?.sentUnits)
      ? outcome.sentUnits
      : [];
    const status = typeof outcome?.status === "string" ? outcome.status : "unknown";
    const firstUnit = sentUnits[0] ?? null;
    const unitId = nonEmptyString(firstUnit?.unitId);

    if (unitId !== null && (status === "sent" || status === "partial")) {
      const claimed = await this.#transition(row.id, ["sending"], "sent", {
        reason: status,
        templateId: template.id,
        unitId,
      });
      if (!claimed) {
        return { status: "cancelled", reason: "settled_after_cancel" };
      }
      await this.#recordSent(row, context, sentText, unitId);
      return { status: "sent", unitId };
    }

    if (status === "suppressed") {
      await this.#transition(row.id, ["pending", "sending"], "suppressed", {
        reason: suppressedReason ?? "suppressed",
      });
      return { status: "suppressed" };
    }
    if (status === "failed") {
      await this.#transition(row.id, ["pending", "sending"], "failed", {
        reason: typeof outcome?.reason === "string" ? outcome.reason : "failed",
      });
      return { status: "failed" };
    }

    // 没有可引用的真实 sent unit，或 gateway 结果 unknown：不得写 assistant
    // 历史、不得 noteBot，也不自动重发。
    await this.#transition(row.id, ["pending", "sending"], "unknown", {
      reason: unitId === null ? "missing_unit" : `status_${status}`,
    });
    return { status: "unknown" };
  }

  async #pickTemplate(row, context) {
    let personaSnapshot = null;
    const trustedRouteId =
      typeof context?.access?.routeId === "string" && context.access.routeId
        ? context.access.routeId
        : row.route_id;
    try {
      personaSnapshot = this.#getPersona
        ? await this.#getPersona({
            routeId: trustedRouteId,
            route: context?.route ?? null,
            purpose: "first_contact",
          })
        : null;
    } catch {
      personaSnapshot = null;
    }
    // 生命周期 kind 是事件类型（friend_add/group_increase），模板池按
    // 受众键（friend/group）分区；两者不能混用。
    const audience = row.kind === "friend_add" ? "friend" : "group";
    const pool = templatePool(personaSnapshot, audience);
    const index = stableIndex(
      `${row.kind}:${row.subject_key}:${context.subject?.subjectKey ?? ""}`,
      pool.length,
    );
    return pool[index];
  }

  async #recordSent(row, context, text, unitId) {
    if (!this.#activity || typeof this.#activity.noteBot !== "function") {
      this.#warn("缺少 ActivityService，无法记录 bot 活动");
    } else {
      try {
        const noted = await this.#activity.noteBot({
          routeId: row.route_id,
          unitId,
        });
        if (!noted?.ok) {
          this.#warn(`activity.noteBot 失败：${noted?.code ?? "unknown"}`);
        }
      } catch (error) {
        this.#warn("activity.noteBot 异常", error);
      }
    }
    if (!this.#store || typeof this.#store.append !== "function") {
      this.#warn("缺少 Store，无法写 assistant-only 引用");
      return;
    }
    try {
      await this.#store.append(row.route_id, [
        { role: "assistant", content: text, unitId },
      ]);
    } catch (error) {
      this.#warn("assistant-only 引用写入失败", error);
    }
  }

  #readRow(id) {
    return (
      this.#storage.main
        .prepare("SELECT * FROM first_contact_lifecycle WHERE id = ?")
        .get(id) ?? null
    );
  }

  #readSubjectRow(subject) {
    return (
      this.#storage.main
        .prepare(
          "SELECT * FROM first_contact_lifecycle " +
            "WHERE kind = ? AND route_id = ? AND subject_key = ?",
        )
        .get(subject.kind, subject.routeId, subject.subjectKey) ?? null
    );
  }

  /** CAS 状态迁移；只有 expected 中任一状态可迁移，返回迁移后的新行或 null。 */
  async #transition(
    id,
    expected,
    next,
    { reason = null, templateId = null, unitId = null } = {},
  ) {
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const row = db
          .prepare("SELECT * FROM first_contact_lifecycle WHERE id = ?")
          .get(id);
        if (!row || !expected.includes(row.state)) return null;
        const at = this.#now();
        db.prepare(
          "UPDATE first_contact_lifecycle SET " +
            "state = ?, " +
            "reason = COALESCE(?, reason), " +
            "template_id = COALESCE(?, template_id), " +
            "unit_id = COALESCE(?, unit_id), " +
            "sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END, " +
            "updated_at = ? " +
            "WHERE id = ?",
        ).run(next, reason, templateId, unitId, next, at, at, id);
        return { ...row, state: next };
      }),
    );
  }

  async #cancelRoute(routeId, reason) {
    let rows;
    try {
      rows = this.#storage.main
        .prepare(
          "SELECT id FROM first_contact_lifecycle WHERE route_id = ? AND state = 'pending'",
        )
        .all(routeId);
    } catch {
      return 0;
    }
    let cancelled = 0;
    for (const row of rows) {
      this.#clearTimer(row.id);
      this.#contexts.delete(row.id);
      const controller = this.#controllers.get(row.id);
      if (controller) controller.abort();
      const changed = await this.#transition(row.id, ["pending"], "cancelled", {
        reason,
      });
      if (changed) cancelled += 1;
    }
    return cancelled;
  }

  #clearTimer(id) {
    const handle = this.#timersById.get(id);
    if (handle !== undefined) {
      this.#timers.clearTimeout(handle);
      this.#timersById.delete(id);
    }
  }

  #warn(message, error) {
    try {
      this.#logger?.warn?.(message, error);
    } catch {
      // 日志失败不影响场景状态。
    }
  }
}

export { BUILTIN_TEMPLATES, templatePool };
