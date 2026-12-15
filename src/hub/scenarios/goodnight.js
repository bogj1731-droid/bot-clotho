/**
 * 晚安场景：原 Rhythm 周期进入 preparing_sleep 的最后窗口内，向“最近仍有
 * 真实交流 + 关系足够近 + 明确欢迎主动消息”的少量内部身份，至多一次本地
 * 模板晚安。
 *
 * 边界（阶段6 A4/A5 / S6D）：
 * - 唯一节拍来自原 ScenarioScheduler；本模块不创建 interval，也不成为
 *   第二套作息权威。sleepCycleId 持久附着在原 rhythm_days 计划上，只由
 *   persona/时区/真实 sleepAt 决定；跨午夜、普通重启稳定。
 * - 候选只来自近期 store_history（真实 user 事件行 + 之后真实 sent unit）
 *   对应的既有合法私聊 route，不扫描好友/群成员，不从群观察猜私聊权限。
 * - 关系 closeness 与 contactPreference 复用原 RelationshipService；
 *   unknown/历史自由文本按 neutral，绝不把客气话/人格/模型判断猜成 welcome。
 * - 在外发前用同一事务原子预占 identity + sleepCycleId；uniqueness 保证同一
 *   内部身份同一周期跨平台至多一次。sent/unknown 保留占位，过期/重启不重放，
 *   不跨账号补投。
 * - 仅准备睡眠窗口内、且未超过真实 sleepAt 时外发；真实 sleep 后 0 次。
 *   普通 proactive 不因此获得夜间豁免。
 * - 正文只来自人格包/内置本地模板，零模型、零分类、零审校、零 judge；
 *   计划仍走 Stage3Hub.runWork → 原 actions/budget/ALS/gateway。
 * - 只有真实 sent unit 才写 assistant-only 引用与 activity.noteBot；unknown
 *   不写历史、不补发。新用户输入只取消 pending，在途传输等真实 settle。
 */

import { createHash, randomUUID } from "node:crypto";

import { routeKey } from "../../core/keys.js";
import { buildExpressionPlan } from "../../gateway/expression-plan.js";
import { normalizeContactPreference } from "../../memory/relationships.js";
import { buildCandidate, personaDescriptor } from "../candidates/catalog.js";
import { createGateContext } from "../candidates/integration.js";

/** 生命周期状态；sent/unknown 是保留占位的终态。 */
export const GOODNIGHT_CLAIM_STATES = Object.freeze([
  "pending",
  "sending",
  "sent",
  "suppressed",
  "cancelled",
  "expired",
  "failed",
  "unknown",
]);

/** 与 config.goodnight 校验保持一致的运行时默认值。 */
export const GOODNIGHT_DEFAULTS = Object.freeze({
  enabled: false,
  windowMinutes: 15,
  recentExchangeHours: 24,
  minCloseness: 70,
  maxIdentitiesPerCycle: 3,
  maxCandidates: 8,
});

/** 模板计划只需活到本轮发送。 */
const PLAN_TTL_MS = 60_000;
const MAX_TEMPLATE_CHARS = 80;

/**
 * 内置兜底模板：人格包缺少 goodnightTemplates 时使用；全部是本地纯文本，
 * 不含占位符，也不声称任何用户事实。
 */
export const BUILTIN_GOODNIGHT_TEMPLATES = Object.freeze([
  "该睡啦，晚安。",
  "困了就早点睡，晚安呀。",
  "今天先到这儿，晚安。",
  "去睡吧，明天见。",
]);

const GOODNIGHT_TEMPLATE_ID = /^goodnight:(\d+)$/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

/** 从 config 读取晚安设置；缺失/非法值收敛到安全默认。 */
export function goodnightSettings(config) {
  const raw = isPlainObject(config?.goodnight) ? config.goodnight : {};
  return {
    enabled: raw.enabled === true,
    windowMinutes: clampInt(
      raw.windowMinutes,
      1,
      15,
      GOODNIGHT_DEFAULTS.windowMinutes,
    ),
    recentExchangeHours: clampInt(
      raw.recentExchangeHours,
      1,
      24,
      GOODNIGHT_DEFAULTS.recentExchangeHours,
    ),
    minCloseness: clampInt(
      raw.minCloseness,
      1,
      100,
      GOODNIGHT_DEFAULTS.minCloseness,
    ),
    maxIdentitiesPerCycle: clampInt(
      raw.maxIdentitiesPerCycle,
      1,
      3,
      GOODNIGHT_DEFAULTS.maxIdentitiesPerCycle,
    ),
    maxCandidates: clampInt(
      raw.maxCandidates,
      1,
      16,
      GOODNIGHT_DEFAULTS.maxCandidates,
    ),
  };
}

/** 稳定选择模板：同一身份、同一周期始终得到同一条，便于幂等与复核。 */
function stableIndex(seed, size) {
  if (size <= 0) return 0;
  const digest = createHash("sha256").update(seed).digest();
  return digest.readUInt32BE(0) % size;
}

function templatePool(personaSnapshot) {
  const templates = Array.isArray(personaSnapshot?.goodnightTemplates)
    ? personaSnapshot.goodnightTemplates.filter(
        (item) =>
          typeof item === "string" &&
          item.trim() !== "" &&
          item.length <= MAX_TEMPLATE_CHARS,
      )
    : [];
  return templates.length > 0 ? templates : BUILTIN_GOODNIGHT_TEMPLATES;
}

function templateIndexFromId(templateId, fallbackSeed, size) {
  const match =
    typeof templateId === "string" ? GOODNIGHT_TEMPLATE_ID.exec(templateId) : null;
  const index = match ? Number(match[1]) : stableIndex(fallbackSeed, size);
  return Number.isSafeInteger(index) ? Math.abs(index) % size : 0;
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/**
 * 单进程内的晚安协调器。tick() 由 ScenarioScheduler 复用 60s 节拍调用。
 */
export class GoodnightCoordinator {
  #storage;
  #getConfig;
  #getPersona;
  #stage3;
  #readGate;
  #identity;
  #relationships;
  #activity;
  #store;
  #deliver;
  #chatExit;
  #logger;
  #now;
  #timeZone;
  #personaId;
  #candidateService;
  #ticking = false;
  #closed = false;
  #inflight = new Set();

  constructor({
    storage,
    getConfig,
    getPersona = null,
    stage3,
    readGate,
    identity,
    relationships,
    activity = null,
    store,
    deliver,
    chatExit = null,
    logger = console,
    now = Date.now,
    timeZone = "Asia/Shanghai",
    personaId = "alice",
    candidateService = null,
  } = {}) {
    if (!storage || typeof storage.transaction !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 SqliteStorage");
    }
    if (!stage3 || typeof stage3.runWork !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 Stage3Hub.runWork");
    }
    if (!readGate || typeof readGate.access !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 ReadGate");
    }
    if (!identity || typeof identity.resolve !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 IdentityService");
    }
    if (!relationships || typeof relationships.get !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 RelationshipService");
    }
    if (!store || typeof store.append !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 Store");
    }
    if (typeof deliver !== "function") {
      throw new TypeError("GoodnightCoordinator 需要 deliver");
    }
    this.#storage = storage;
    this.#getConfig = getConfig;
    this.#getPersona = getPersona;
    this.#stage3 = stage3;
    this.#readGate = readGate;
    this.#identity = identity;
    this.#relationships = relationships;
    this.#activity = activity;
    this.#store = store;
    this.#deliver = deliver;
    this.#chatExit = chatExit;
    this.#logger = logger;
    this.#now = typeof now === "function" ? now : Date.now;
    this.#timeZone = timeZone;
    this.#personaId = personaId;
    this.#candidateService = candidateService;
    if (candidateService) {
      candidateService.register({
        id: "goodnight",
        capability: "goodnight",
        produce: (context) => this.#produceCandidate(context),
        gateContext: (candidate, context) =>
          this.#candidateGateContext(candidate, context),
      });
    }
  }

  async #produceCandidate({ claim, candidate, ctx, scene }) {
    const persona = await this.#personaSnapshot({
      routeId: candidate.routeId ?? routeKey(candidate.route),
      route: candidate.route,
    });
    const descriptor = personaDescriptor(persona) ?? {
      personaId: null,
      bindingRev: null,
      packageRev: null,
      bindingActive: null,
      personaSource: null,
    };
    const sourceEventId = claim.sourceEventId ?? candidate.userEventId ?? null;
    const evidenceRefs = [claim.id];
    if (typeof sourceEventId === "string" && sourceEventId) {
      evidenceRefs.push(sourceEventId);
    }
    const sourceKeys = Array.isArray(scene?.sourceKeys) ? scene.sourceKeys : [];
    return [
      buildCandidate(
        {
          producer: "goodnight",
          capability: "goodnight",
          dedupeKey: `goodnight:${ctx.cycleId}:${candidate.identityId}`,
          route: candidate.route,
          accountId: candidate.route?.botAccountId ?? null,
          persona: descriptor,
          target: {
            kind: "chat",
            conversationType: candidate.route?.conversationType ?? "private",
          },
          intent: {
            kind: "goodnight",
            sleepCycleId: ctx.cycleId,
            identityId: candidate.identityId,
          },
          evidenceRefs,
          sourceKeys,
          templateRef: claim.templateId ?? "goodnight",
          expiresAt: new Date(Number(ctx.expiresAt)).toISOString(),
          metadata: {
            cycleId: ctx.cycleId,
            personaId: this.#personaId,
            identityId: candidate.identityId,
            closeness: candidate.closeness,
          },
        },
        { now: this.#nowMillis() },
      ),
    ];
  }

  #candidateGateContext(candidate, { claim, candidate: sceneCandidate, ctx, scene }) {
    return createGateContext({
      candidate,
      context: { now: this.#nowMillis(), purpose: "goodnight" },
      getConfig: this.#getConfig,
      readGate: this.#readGate,
      stage3: this.#stage3,
      getPersona: this.#getPersona,
      access: scene?.access ?? null,
      accessRequest: scene?.event
        ? { event: scene.event, purpose: "chat" }
        : null,
      switchEnabled: () => {
        const settings = goodnightSettings(this.#config());
        const at = this.#nowMillis();
        const route = this.#db()
          .prepare(
            "SELECT kind, enabled FROM routes WHERE id = ? AND kind = 'private' AND enabled = 1",
          )
          .get(sceneCandidate.routeId ?? routeKey(sceneCandidate.route));
        return (
          settings.enabled === true &&
          at < Number(ctx.sleepAt) &&
          at < Number(ctx.expiresAt) &&
          Boolean(route)
        );
      },
      idempotencyCheck: async () => {
        const current = this.#readClaim(claim.id);
        if (!current || current.state !== "pending") {
          return { ok: false, code: "idempotency_duplicate", reason: "晚安占位状态已变化" };
        }
        if (this.#nowMillis() >= Number(ctx.expiresAt)) {
          return { ok: false, code: "CANDIDATE_EXPIRED", reason: "晚安窗口已结束" };
        }
        return { ok: true, version: current.updated_at };
      },
    });
  }

  #nowMillis() {
    const value = Number(this.#now());
    if (!Number.isFinite(value)) throw new RangeError("now 必须返回毫秒时间戳");
    return value;
  }

  #warn(message, error) {
    try {
      this.#logger?.warn?.(`晚安：${message}`, error?.message ?? "");
    } catch {
      // 日志失败不影响场景。
    }
  }

  #config() {
    try {
      return this.#getConfig?.() ?? {};
    } catch (error) {
      this.#warn("读取配置失败", error);
      return {};
    }
  }

  async #personaSnapshot(context = null) {
    if (!this.#getPersona) return null;
    try {
      return await this.#getPersona({
        routeId: context?.routeId ?? null,
        route: context?.route ?? null,
        purpose: "goodnight",
      });
    } catch {
      return null;
    }
  }

  #db() {
    return this.#storage.main;
  }

  /** 重启恢复：pending 视为过期不重放；在途 sending 结果未知，保留占位。 */
  async init() {
    const at = this.#nowMillis();
    await this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        db.prepare(
          `UPDATE goodnight_claims
              SET state = 'expired', reason = 'restart', updated_at = ?
            WHERE state = 'pending'`,
        ).run(at);
        db.prepare(
          `UPDATE goodnight_claims
              SET state = 'unknown', reason = 'restart_inflight', updated_at = ?
            WHERE state = 'sending'`,
        ).run(at);
      }),
    );
    return { ok: true };
  }

  /** 当前是否处于可外发的准备睡眠最后窗口；不发送、不占用任何身份。 */
  async inspectWindow() {
    const settings = goodnightSettings(this.#config());
    const rhythm = this.#stage3?.rhythm;
    if (!rhythm || typeof rhythm.ensureDay !== "function") {
      return { ok: false, available: false, reason: "no_rhythm" };
    }
    const config = this.#config();
    const ensured = await rhythm.ensureDay({
      personaId: this.#personaId,
      timeZone: this.#timeZone,
      config: {
        wakeHour: config?.rhythm?.wakeHour,
        sleepStartHour: config?.rhythm?.sleepStartHour,
      },
    });
    if (!ensured?.ok) {
      return { ok: false, available: false, reason: "rhythm_unavailable" };
    }
    const current = await rhythm.current({
      personaId: this.#personaId,
      timeZone: this.#timeZone,
    });
    if (!current?.ok) {
      return { ok: false, available: false, reason: "rhythm_unavailable" };
    }
    const view = current.value ?? {};
    const now = this.#nowMillis();
    const sleepAt = Number(view.sleepAt);
    const cycleId =
      typeof view.sleepCycleId === "string" ? view.sleepCycleId : null;
    const windowMs = settings.windowMinutes * 60_000;
    const ready =
      settings.enabled === true &&
      view.state === "preparing_sleep" &&
      Number.isFinite(sleepAt) &&
      now < sleepAt &&
      sleepAt - now <= windowMs &&
      isNonEmptyString(cycleId);
    return {
      ok: true,
      available: true,
      enabled: settings.enabled,
      state: view.state ?? null,
      clockState: view.state ?? null,
      sleepAt: Number.isFinite(sleepAt) ? sleepAt : null,
      sleepCycleId: cycleId,
      now,
      windowMs,
      ready,
      reason: ready ? null : settings.enabled ? "outside_window" : "disabled",
    };
  }

  /**
   * 一个调度节拍：至多形成一个可发送候选（一次 tick 至多外发一条）。
   * 被门拒绝时忠实返回原因，不修改 sent/unknown 占位。
   */
  async tick() {
    if (this.#closed) return { status: "closed" };
    if (this.#ticking) return { status: "busy" };
    this.#ticking = true;
    try {
      const settings = goodnightSettings(this.#config());
      if (!settings.enabled) return { status: "disabled" };
      const window = await this.inspectWindow();
      if (!window.available) return { status: window.reason ?? "rhythm_unavailable" };
      if (!window.ready) {
        return {
          status:
            window.state === "sleep"
              ? "sleeping"
              : window.state === "preparing_sleep"
                ? "waiting"
                : "not_preparing",
          state: window.state,
        };
      }
      const cycleId = window.sleepCycleId;
      const now = window.now;
      const sleepAt = window.sleepAt;
      const cutoff = now - settings.recentExchangeHours * 3_600_000;
      const candidates = await this.#candidates({
        settings,
        cutoff,
      });
      if (candidates.length === 0) return { status: "none" };
      const expiresAt = Math.min(sleepAt, now + window.windowMs);
      for (const candidate of candidates) {
        const claimed = await this.#claim(candidate, {
          cycleId,
          settings,
          now,
          expiresAt,
        });
        if (!claimed.claimed) {
          if (claimed.quota === true) break;
          continue;
        }
        const result = await this.#process(claimed, candidate, {
          cycleId,
          sleepAt,
          expiresAt,
          cutoff,
          settings,
          now,
        });
        return {
          ...result,
          claimId: claimed.id,
          identityId: candidate.identityId,
          sleepCycleId: cycleId,
        };
      }
      return { status: "none" };
    } finally {
      this.#ticking = false;
    }
  }

  /**
   * 近期真实交流候选：store_history 里同一 conversation 内“真实 user 事件行
   * → 之后真实 sent unit（assistant delivery 行）”，且 route 仍是合法启用私聊。
   */
  async #candidates({ settings, cutoff }) {
    const db = this.#db();
    const recent = db
      .prepare(
        `SELECT s.conversation_key AS conversationKey,
                r.id AS routeId,
                r.platform AS platform,
                r.namespace AS namespace,
                r.bot_account_id AS botAccountId,
                r.external_id AS externalId,
                MAX(s.at) AS lastAt
           FROM store_history s
           JOIN routes r ON r.id = s.route_id
          WHERE s.at >= ?
            AND r.kind = 'private'
            AND r.enabled = 1
            AND r.platform <> 'local'
          GROUP BY s.conversation_key
          ORDER BY lastAt DESC
          LIMIT ?`,
      )
      .all(cutoff, Math.max(settings.maxCandidates * 4, 16));

    const candidates = [];
    const seenIdentities = new Set();
    for (const row of recent) {
      if (candidates.length >= settings.maxCandidates) break;
      const route = {
        id: row.routeId,
        platform: row.platform,
        namespace: row.namespace,
        botAccountId: row.botAccountId,
        conversationType: "private",
        conversationId: row.externalId,
        externalId: row.externalId,
      };
      const exchange = this.#recentExchange(row.conversationKey, cutoff);
      if (!exchange) continue;

      // 只从已存在的平台链接解析规范身份；绝不为“晚安”新建链接/身份。
      const link = db
        .prepare(
          `SELECT 1 AS present FROM platform_links
            WHERE platform = ? AND namespace = ? AND external_id = ?
              AND status = 'active'`,
        )
        .get(route.platform, route.namespace, route.conversationId);
      if (!link) continue;
      let resolved;
      try {
        resolved = await this.#identity.resolve({
          platform: route.platform,
          namespace: route.namespace,
          externalId: route.conversationId,
        });
      } catch (error) {
        this.#warn("解析候选人身份失败", error);
        continue;
      }
      if (!resolved?.ok) continue;
      const identityId = resolved.value?.identityId;
      if (!isNonEmptyString(identityId) || seenIdentities.has(identityId)) {
        continue;
      }
      // 同周期已有占位（含 sent/unknown/cancelled）时由 #claim 拒绝，
      // 唯一约束是跨平台/重启的最终防线；这里只做只读候选筛选。
      const view = await this.#relationships.get(
        { type: "user", id: identityId },
        { known: false },
      );
      if (!view?.ok) continue;
      const relationship = view.value ?? {};
      if (
        Number(relationship.closeness ?? 0) < settings.minCloseness ||
        normalizeContactPreference(relationship.contactPreference) !== "welcome"
      ) {
        continue;
      }
      candidates.push({
        route,
        routeId: row.routeId,
        conversationKey: row.conversationKey,
        identityId,
        identityVersion: resolved.value?.identityVersion ?? 0,
        closeness: Number(relationship.closeness ?? 0),
        lastAt: Number(row.lastAt ?? 0),
        userEventId: exchange.userEventId,
        unitId: exchange.unitId,
      });
      seenIdentities.add(identityId);
    }
    candidates.sort(
      (left, right) =>
        right.closeness - left.closeness || right.lastAt - left.lastAt,
    );
    return candidates.slice(0, settings.maxCandidates);
  }

  /** 同一会话内最近一条真实 user 事件 + 之后真实 sent unit。 */
  #recentExchange(conversationKey, cutoff) {
    if (!isNonEmptyString(conversationKey)) return null;
    const rows = this.#db()
      .prepare(
        `SELECT role, kind, source_event_id AS sourceEventId,
                unit_id AS unitId, at
           FROM store_history
          WHERE conversation_key = ? AND at >= ?
          ORDER BY id ASC`,
      )
      .all(conversationKey, cutoff);
    let lastUser = null;
    for (const row of rows) {
      if (
        row.role === "user" &&
        row.kind === "event" &&
        isNonEmptyString(row.sourceEventId)
      ) {
        lastUser = row;
      }
    }
    if (!lastUser) return null;
    for (const row of rows) {
      if (
        row.role === "assistant" &&
        row.kind === "delivery" &&
        isNonEmptyString(row.unitId) &&
        Number(row.at) >= Number(lastUser.at)
      ) {
        return {
          userEventId: lastUser.sourceEventId,
          unitId: row.unitId,
          userAt: Number(lastUser.at),
          unitAt: Number(row.at),
        };
      }
    }
    return null;
  }

  /**
   * 原子预占：同一事务内检查同身份是否已有占位、cycle 内不同身份是否超限，
   * 再插入 pending。UNIQUE(persona,cycle,identity) 是跨平台/重启的最终防线。
   */
  async #claim(candidate, { cycleId, settings, now, expiresAt }) {
    const pool = templatePool(
      await this.#personaSnapshot({
        routeId: candidate.routeId ?? routeKey(candidate.route),
        route: candidate.route,
      }),
    );
    const templateIndex = stableIndex(
      `${cycleId}:${candidate.identityId}`,
      pool.length,
    );
    const templateId = `goodnight:${templateIndex}`;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        // 身份可能刚被显式 merge/split：以真实 link 当前归属为准，避免在旧
        // identity_id 上重复占位，或按已失效归属补投。
        const link = db
          .prepare(
            `SELECT identity_id AS identityId FROM platform_links
              WHERE platform = ? AND namespace = ? AND external_id = ?
                AND status = 'active'`,
          )
          .get(
            candidate.route.platform,
            candidate.route.namespace,
            candidate.route.conversationId,
          );
        if (!link) {
          return { claimed: false, reason: "identity_unavailable" };
        }
        const identityId = link.identityId;
        if (identityId !== candidate.identityId) {
          return { claimed: false, reason: "identity_changed" };
        }
        // 同人同周期去重按真实 link 归属匹配：早先 sent/unknown 的 claim 若
        // 因显式 merge 改挂到当前身份，仍必须抑制；split 后 link 归新身份，
        // 不会把旧 claim 盲迁过去。
        const existing = db
          .prepare(
            `SELECT c.id, c.state
               FROM goodnight_claims c
               LEFT JOIN routes r ON r.id = c.route_id
               LEFT JOIN platform_links l
                 ON l.platform = c.platform
                AND l.namespace = c.namespace
                AND l.external_id = r.external_id
                AND l.status = 'active'
              WHERE c.persona_id = ? AND c.sleep_cycle_id = ?
                AND (c.identity_id = ? OR l.identity_id = ?)
              LIMIT 1`,
          )
          .get(this.#personaId, cycleId, identityId, identityId);
        if (existing) {
          return { claimed: false, reason: `existing_${existing.state}` };
        }
        const count = db
          .prepare(
            `SELECT COUNT(DISTINCT identity_id) AS total FROM goodnight_claims
              WHERE persona_id = ? AND sleep_cycle_id = ?`,
          )
          .get(this.#personaId, cycleId);
        if (Number(count?.total ?? 0) >= settings.maxIdentitiesPerCycle) {
          return { claimed: false, quota: true, reason: "quota" };
        }
        const id = randomUUID();
        try {
          db.prepare(
            `INSERT INTO goodnight_claims (
               id, persona_id, sleep_cycle_id, identity_id, subject_key,
               route_id, platform, namespace, state, reason, template_id,
               unit_id, source_event_id, source_key, created_at, updated_at,
               expires_at, sent_at
             ) VALUES (
               ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?, NULL,
               ?, ?, ?, NULL
             )`,
          ).run(
            id,
            this.#personaId,
            cycleId,
            identityId,
            JSON.stringify(["user", identityId]),
            candidate.routeId,
            candidate.route.platform,
            candidate.route.namespace,
            templateId,
            candidate.userEventId,
            now,
            now,
            expiresAt,
          );
        } catch (error) {
          // 唯一约束并发冲突：视为已有占位，不重试、不刷新窗口。
          return { claimed: false, reason: "conflict", error };
        }
        return {
          claimed: true,
          id,
          templateId,
          sourceEventId: candidate.userEventId,
        };
      }),
    );
  }

  /** 发送前复核：route/身份/关系/近期交流/farewell 任一变化即抑制。 */
  async #eligible({ route, identityId, settings, cutoff, event }) {
    const routeId = routeKey(route);
    const db = this.#db();
    const routeRow = db
      .prepare("SELECT kind, enabled FROM routes WHERE id = ?")
      .get(routeId);
    if (!routeRow || routeRow.kind !== "private" || Number(routeRow.enabled) !== 1) {
      return { ok: false, reason: "route_unavailable" };
    }
    const link = db
      .prepare(
        `SELECT identity_id AS identityId FROM platform_links
          WHERE platform = ? AND namespace = ? AND external_id = ?
            AND status = 'active'`,
      )
      .get(route.platform, route.namespace, route.conversationId);
    if (!link || link.identityId !== identityId) {
      return { ok: false, reason: "identity_changed" };
    }
    let resolved;
    try {
      resolved = await this.#identity.resolve({
        platform: route.platform,
        namespace: route.namespace,
        externalId: route.conversationId,
      });
    } catch {
      return { ok: false, reason: "identity_unavailable" };
    }
    if (!resolved?.ok || resolved.value?.identityId !== identityId) {
      return { ok: false, reason: "identity_changed" };
    }
    const view = await this.#relationships.get(
      { type: "user", id: identityId },
      { known: false },
    );
    if (!view?.ok) return { ok: false, reason: "relationship_unavailable" };
    const relationship = view.value ?? {};
    if (Number(relationship.closeness ?? 0) < settings.minCloseness) {
      return { ok: false, reason: "not_close" };
    }
    if (normalizeContactPreference(relationship.contactPreference) !== "welcome") {
      return { ok: false, reason: "not_welcome" };
    }
    const exchange = this.#recentExchange(routeId, cutoff);
    if (!exchange) return { ok: false, reason: "no_recent_exchange" };
    if (this.#chatExit && typeof this.#chatExit.getTerminatedAt === "function") {
      try {
        const terminatedAt = this.#chatExit.getTerminatedAt(event);
        if (terminatedAt) return { ok: false, reason: "farewell" };
      } catch {
        // 旧状态不可读时不因此伪造 farewell；继续用其它门。
      }
    }
    return { ok: true, exchange, relationship };
  }

  #syntheticEvent(route, now) {
    return {
      id: `goodnight-${now}-${randomUUID().slice(0, 8)}`,
      channel: route.platform,
      scope: "private",
      userId: route.conversationId,
      conversationId: route.conversationId,
      text: "",
      timestamp: new Date(now).toISOString(),
      fact: { route, senderId: route.conversationId, direction: "in" },
    };
  }

  async #process(claim, candidate, ctx) {
    const now = this.#nowMillis();
    if (now >= ctx.expiresAt || now >= ctx.sleepAt) {
      await this.#transition(claim.id, ["pending"], "expired", {
        reason: "window_closed",
      });
      return { status: "expired", reason: "window_closed" };
    }
    const event = this.#syntheticEvent(candidate.route, now);
    const access = await this.#readGate.access({ event, purpose: "chat" });
    if (!access) {
      await this.#transition(claim.id, ["pending"], "suppressed", {
        reason: "access_unavailable",
      });
      return { status: "suppressed", reason: "access_unavailable" };
    }
    const sourceEventIds = [claim.sourceEventId];
    let sourceKeys = [];
    try {
      sourceKeys = await this.#readGate.sourceKeysForEventIds(sourceEventIds);
    } catch {
      sourceKeys = [];
    }
    if (!Array.isArray(sourceKeys) || sourceKeys.length === 0) {
      await this.#transition(claim.id, ["pending"], "suppressed", {
        reason: "source_unavailable",
      });
      return { status: "suppressed", reason: "source_unavailable" };
    }
    let sourceSnapshot = null;
    try {
      sourceSnapshot = await this.#readGate.captureSnapshot({
        eventIds: sourceEventIds,
      });
      if (!(await this.#readGate.snapshotIsCurrent(sourceSnapshot))) {
        await this.#transition(claim.id, ["pending"], "suppressed", {
          reason: "source_stale",
        });
        return { status: "suppressed", reason: "source_stale" };
      }
    } catch (error) {
      this.#warn("来源快照失败", error);
      await this.#transition(claim.id, ["pending"], "suppressed", {
        reason: "source_snapshot_failed",
      });
      return { status: "suppressed", reason: "source_snapshot_failed" };
    }
    const eligibility = await this.#eligible({
      route: candidate.route,
      identityId: candidate.identityId,
      settings: ctx.settings,
      cutoff: ctx.cutoff,
      event,
    });
    if (!eligibility.ok) {
      await this.#transition(claim.id, ["pending"], "suppressed", {
        reason: eligibility.reason,
      });
      return { status: "suppressed", reason: eligibility.reason };
    }

    const workOptions = {
      type: "goodnight",
      route: candidate.route,
      access,
      sourceEventIds,
      sourceKeys,
      sourceSnapshot,
      collectionAllowed: true,
      dedupeKey: `goodnight:${ctx.cycleId}:${candidate.identityId}`,
      notBefore: now,
      expiresAt: ctx.expiresAt,
    };
    const work = (scope) =>
      this.#deliverClaim(scope, claim, candidate, {
        ...ctx,
        event,
        access,
        sourceEventIds,
        sourceSnapshot,
      });
    let outcome;
    try {
      if (this.#candidateService) {
        const result = await this.#candidateService.run("goodnight", {
          claim,
          candidate,
          ctx,
          scene: { event, access, sourceEventIds, sourceKeys, sourceSnapshot },
          workOptions,
          work,
        });
        const first = result?.results?.[0];
        if (!first) {
          throw Object.assign(new Error(result?.error?.message ?? "候选未产出"), {
            code: result?.error?.code ?? "CANDIDATE_NOT_PRODUCED",
          });
        }
        if (!first.executed) {
          throw Object.assign(new Error(first.reason ?? "候选未放行"), {
            code: first.code ?? "CANDIDATE_DENIED",
          });
        }
        if (!first.ok) {
          throw (
            first.error ??
            Object.assign(new Error(first.reason ?? "候选执行失败"), {
              code: first.code ?? "CANDIDATE_FAILED",
            })
          );
        }
        outcome = first.value ?? { status: "failed", reason: "empty_outcome" };
      } else {
        outcome = await this.#stage3.runWork(workOptions, work);
      }
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : null;
      if (
        code === "STAGE3_SLEEP" ||
        code === "STAGE3_BLOCKED" ||
        code === "DEBUG_SESSION_INVALID" ||
        code === "switch_disabled" ||
        code === "capability_unavailable" ||
        code === "route_access_denied" ||
        code === "permission_denied" ||
        code === "permission_route_mismatch" ||
        code === "idempotency_duplicate" ||
        (typeof code === "string" && code.startsWith("source_")) ||
        (typeof code === "string" && code.startsWith("persona_"))
      ) {
        await this.#transition(claim.id, ["pending", "sending"], "suppressed", {
          reason: code,
        });
        return { status: "suppressed", reason: code };
      }
      if (code === "STAGE3_STALE" || code === "CANDIDATE_EXPIRED") {
        await this.#transition(claim.id, ["pending"], "expired", {
          reason: code,
        });
        return { status: "expired", reason: code };
      }
      this.#warn("候选失败", error);
      await this.#transition(claim.id, ["pending"], "failed", {
        reason: code ?? "stage3_error",
      });
      return { status: "failed", reason: code ?? "stage3_error" };
    }
    return outcome;
  }

  async #deliverClaim(scope, claim, candidate, context) {
    const pending = this.#readClaim(claim.id);
    if (!pending || pending.state !== "pending") {
      return { status: "cancelled", reason: "not_pending" };
    }

    const at = this.#nowMillis();
    if (at >= context.expiresAt || at >= context.sleepAt) {
      await this.#transition(claim.id, ["pending"], "expired", {
        reason: "window_closed",
      });
      return { status: "expired", reason: "window_closed" };
    }
    const eligibility = await this.#eligible({
      route: candidate.route,
      identityId: candidate.identityId,
      settings: context.settings,
      cutoff: context.cutoff,
      event: context.event,
    });
    if (!eligibility.ok) {
      await this.#transition(claim.id, ["pending"], "suppressed", {
        reason: eligibility.reason,
      });
      return { status: "suppressed", reason: eligibility.reason };
    }

    const pool = templatePool(
      await this.#personaSnapshot({
        routeId: candidate.routeId ?? routeKey(candidate.route),
        route: candidate.route,
      }),
    );
    const index = templateIndexFromId(
      claim.templateId,
      `${context.cycleId}:${candidate.identityId}`,
      pool.length,
    );
    const template = pool[index];
    const planRouteId = routeKey(candidate.route);
    const plan = buildExpressionPlan({
      text: template,
      conversationKey: planRouteId,
      route: candidate.route,
      access: context.access,
      sourceSnapshot: context.sourceSnapshot,
      sourceEventIds: context.sourceEventIds,
      maxUnits: 1,
      now: at,
      ttlMs: PLAN_TTL_MS,
      inputVersion: Number.isSafeInteger(context.access?.inputVersion)
        ? context.access.inputVersion
        : 1,
    });
    const sentText = plan.units?.[0]?.payload?.text ?? template;
    const reply = {
      conversationKey: planRouteId,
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
        sourceEventIds: context.sourceEventIds,
        inputVersion: Number.isSafeInteger(context.access?.inputVersion)
          ? context.access.inputVersion
          : 1,
        accessVersion: context.access?.permissionVersion ?? 0,
        beforeSend: async () => {
          const current = this.#readClaim(claim.id);
          if (!current || current.state !== "pending") {
            throw codedError("GOODNIGHT_CANCELLED");
          }
          // 排队/延迟后复核当前配置、周期与窗口，而不是沿用 tick 时快照。
          const window = await this.inspectWindow();
          if (!window.available) {
            await this.#transition(claim.id, ["pending"], "suppressed", {
              reason: "rhythm_unavailable",
            });
            throw codedError("GOODNIGHT_CANCELLED");
          }
          if (window.enabled !== true) {
            await this.#transition(claim.id, ["pending"], "suppressed", {
              reason: "disabled",
            });
            throw codedError("GOODNIGHT_CANCELLED");
          }
          if (window.sleepCycleId !== context.cycleId) {
            await this.#transition(claim.id, ["pending"], "expired", {
              reason: "cycle_changed",
            });
            throw codedError("GOODNIGHT_EXPIRED");
          }
          const now = this.#nowMillis();
          if (
            now >= context.expiresAt ||
            now >= (window.sleepAt ?? context.sleepAt)
          ) {
            await this.#transition(claim.id, ["pending"], "expired", {
              reason: "window_closed",
            });
            throw codedError("GOODNIGHT_EXPIRED");
          }
          if (!window.ready) {
            await this.#transition(claim.id, ["pending"], "suppressed", {
              reason: "outside_window",
            });
            throw codedError("GOODNIGHT_CANCELLED");
          }
          const recheck = await this.#eligible({
            route: candidate.route,
            identityId: candidate.identityId,
            settings: goodnightSettings(this.#config()),
            cutoff: context.cutoff,
            event: context.event,
          });
          if (!recheck.ok) {
            await this.#transition(claim.id, ["pending"], "suppressed", {
              reason: recheck.reason,
            });
            throw codedError("GOODNIGHT_CANCELLED");
          }
          if (scope && typeof scope.beforeSend === "function") {
            await scope.beforeSend();
          }
          // 真实 transport 前的最后一步：仍在 pending 才占用发送位。
          const claimed = await this.#transition(claim.id, ["pending"], "sending");
          if (!claimed) throw codedError("GOODNIGHT_CANCELLED");
        },
        onStatus: (status, extra) => {
          if (status === "suppressed") {
            suppressedReason = extra?.reason ?? suppressedReason;
          }
        },
      });
    } catch (error) {
      const code = typeof error?.code === "string" ? error.code : "";
      const latest = this.#readClaim(claim.id);
      if (latest?.state === "pending") {
        // 尚未跨过真实 transport 边界：按真实原因落定，不伪造 unknown。
        if (code === "GOODNIGHT_EXPIRED") {
          await this.#transition(claim.id, ["pending"], "expired", {
            reason: "window_closed",
          });
          return { status: "expired", reason: "window_closed" };
        }
        if (code === "GOODNIGHT_CANCELLED") {
          await this.#transition(claim.id, ["pending"], "cancelled", {
            reason: "cancelled",
          });
          return { status: "cancelled", reason: "cancelled" };
        }
        await this.#transition(claim.id, ["pending"], "suppressed", {
          reason: code || "deliver_error",
        });
        return { status: "suppressed", reason: code || "deliver_error" };
      }
      if (latest?.state === "sending") {
        // 已开始真实传输：等真实 settle；异常记 unknown，绝不伪取消。
        await this.#transition(claim.id, ["sending"], "unknown", {
          reason: "deliver_error",
        });
        this.#warn("发送结果未知", error);
        return { status: "unknown", reason: "deliver_error" };
      }
      // 已被 cancelForInput/cancelForRoute 或其它 CAS 落定：返回既有事实。
      return {
        status:
          latest?.state === "expired"
            ? "expired"
            : latest?.state === "suppressed"
              ? "suppressed"
              : "cancelled",
        reason: latest?.reason ?? "cancelled",
      };
    }

    const sentUnits = Array.isArray(outcome?.sentUnits) ? outcome.sentUnits : [];
    const status = typeof outcome?.status === "string" ? outcome.status : "unknown";
    const unitId = isNonEmptyString(sentUnits[0]?.unitId)
      ? sentUnits[0].unitId
      : null;

    if (unitId !== null && (status === "sent" || status === "partial")) {
      const claimed = await this.#transition(claim.id, ["sending"], "sent", {
        reason: status,
        unitId,
      });
      if (!claimed) {
        return { status: "cancelled", reason: "settled_after_cancel" };
      }
      await this.#recordSent(candidate.route, sentText, unitId);
      return { status: "sent", unitId };
    }
    if (status === "suppressed") {
      await this.#transition(claim.id, ["pending", "sending"], "suppressed", {
        reason: suppressedReason ?? "suppressed",
      });
      return { status: "suppressed", reason: suppressedReason ?? "suppressed" };
    }
    if (status === "failed") {
      const reason = typeof outcome?.reason === "string" ? outcome.reason : "failed";
      await this.#transition(claim.id, ["pending", "sending"], "failed", { reason });
      return { status: "failed", reason };
    }
    // 没有真实 sent unit 或 gateway 结果 unknown：不写历史、不 noteBot、不补发。
    const reason = unitId === null ? "missing_unit" : `status_${status}`;
    await this.#transition(claim.id, ["pending", "sending"], "unknown", { reason });
    return { status: "unknown", reason };
  }

  async #recordSent(route, text, unitId) {
    const routeId = routeKey(route);
    if (this.#activity && typeof this.#activity.noteBot === "function") {
      try {
        const noted = await this.#activity.noteBot({ routeId, unitId });
        if (!noted?.ok) {
          this.#warn(`activity.noteBot 失败：${noted?.code ?? "unknown"}`);
        }
      } catch (error) {
        this.#warn("activity.noteBot 异常", error);
      }
    } else {
      this.#warn("缺少 ActivityService，无法记录 bot 活动");
    }
    try {
      await this.#store.append(routeId, [
        { role: "assistant", content: text, unitId },
      ]);
    } catch (error) {
      this.#warn("assistant-only 引用写入失败", error);
    }
  }

  #readClaim(id) {
    return (
      this.#db()
        .prepare("SELECT * FROM goodnight_claims WHERE id = ?")
        .get(id) ?? null
    );
  }

  /** CAS 状态迁移；只有仍在预期态时生效。 */
  async #transition(id, expected, next, { reason = null, unitId = null } = {}) {
    const states = Array.isArray(expected) ? expected : [expected];
    if (states.length === 0) return false;
    const at = this.#nowMillis();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const placeholders = states.map(() => "?").join(", ");
        const result = db
          .prepare(
            `UPDATE goodnight_claims
                SET state = ?, reason = ?, unit_id = COALESCE(?, unit_id),
                    sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END,
                    updated_at = ?
              WHERE id = ? AND state IN (${placeholders})`,
          )
          .run(next, reason, unitId, next, at, at, id, ...states);
        return Number(result.changes ?? 0) > 0;
      }),
    );
  }

  /** 新用户输入只取消 pending；sending 在途必须等真实 settle。 */
  async cancelForInput(event) {
    if (this.#closed) return 0;
    const route = event?.fact?.route;
    if (!route || route.platform === "local") return 0;
    if (event?.fact?.direction && event.fact.direction !== "in") return 0;
    let routeId;
    try {
      routeId = routeKey(route);
    } catch {
      return 0;
    }
    return this.cancelForRoute(routeId, "user_input");
  }

  async cancelForRoute(routeId, reason = "cancelled") {
    if (this.#closed || !isNonEmptyString(routeId)) return 0;
    const at = this.#nowMillis();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const result = db
          .prepare(
            `UPDATE goodnight_claims
                SET state = 'cancelled', reason = ?, updated_at = ?
              WHERE route_id = ? AND state = 'pending'`,
          )
          .run(reason, at, routeId);
        return Number(result.changes ?? 0);
      }),
    );
  }

  async cancelAll(reason = "cancelled") {
    if (this.#closed) return 0;
    const at = this.#nowMillis();
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const result = db
          .prepare(
            `UPDATE goodnight_claims
                SET state = 'cancelled', reason = ?, updated_at = ?
              WHERE state = 'pending'`,
          )
          .run(reason, at);
        return Number(result.changes ?? 0);
      }),
    );
  }

  /** 关闭只停止后续 tick；在途传输由 Stage3Hub/gateway 等真实 settle。 */
  async close() {
    this.#closed = true;
    return { closed: true };
  }

  async drain() {
    await Promise.allSettled([...this.#inflight]);
    return { drained: true };
  }

  /** 测试/运维只读视图：按周期列出占位。 */
  async inspectClaims({ sleepCycleId } = {}) {
    const db = this.#db();
    const rows = isNonEmptyString(sleepCycleId)
      ? db
          .prepare(
            `SELECT * FROM goodnight_claims
              WHERE persona_id = ? AND sleep_cycle_id = ?
              ORDER BY created_at, id`,
          )
          .all(this.#personaId, sleepCycleId)
      : db
          .prepare(
            `SELECT * FROM goodnight_claims
              WHERE persona_id = ?
              ORDER BY created_at DESC, id`,
          )
          .all(this.#personaId);
    return rows;
  }
}
