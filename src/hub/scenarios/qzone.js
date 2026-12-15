// 阶段7 A2：空间场景协调器。
//
// 该模块是空间“生产”的唯一 owner：由 ScenarioScheduler 驱动，负责有限窗口
// 内的评论轮询、可选的动态流浏览/点赞，以及旧的定时空间发布交接。所有空间
// 副作用都经 Stage3Hub 候选执行；持久意图表只记录 locator/状态/回执，帖子
// 正文、草稿与 outbox 仍由各自原权威文件持有。
//
// 关键不变量：
// - 同一账号+owner+帖子+节点+真实材料版本最多一次；unknown 不重放。
// - 旧 Autonomy 过期计划在交接时直接作废，不从 now 续命，也不补发。
// - 旧 seenComments 的 baseline/sent/unknown 先幂等导入，再开始新轮询。
// - 评论回复保留父节点（direct/threadId/replyToId），不降级为顶层。
// - feed/postLike 能力未安装时不产生任何平台调用，也不调用模型。
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { autonomyConfig, readinessReason } from "../../autonomy.js";
import { buildCandidate, personaDescriptor } from "../candidates/catalog.js";
import {
  createBudgetCheck,
  createGateContext,
  createRhythmCheck,
} from "../candidates/integration.js";
import { buildEnvironmentContext } from "../../weather.js";
import { collectComments, postKey as qzonePostKey } from "../../qzone-comments.js";
import { makeAccessContext } from "../../security/access.js";
import { sourceKey } from "../../sources/keys.js";
import { routeKey } from "../../core/keys.js";
import { loadPersonaSnapshot } from "../../persona/loader.js";

const MINUTE_MS = 60_000;
const MAX_SEEN_PER_POLL = 50;
const COMMENT_INTENT_TTL_MS = 15 * MINUTE_MS;
const LIKE_INTENT_TTL_MS = 5 * MINUTE_MS;
const ACTIVE_STATES = new Set(["generating", "sending", "accepted", "unknown"]);
const LEGACY_STATES = Object.freeze({
  baseline: "baseline",
  replied: "sent",
  unknown: "unknown",
  dry_run: "dry_run",
  filtered: "filtered",
  skipped: "skipped",
  not_for_alice: "skipped",
  out_of_window: "skipped",
  root_pending: "skipped",
});
const PUBLISH_STATUSES = new Set(["sent", "blocked", "failed", "unknown", "duplicate"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hash(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function iso(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function randomBetween(min, max) {
  const low = Number.isFinite(min) ? Math.max(0, min) : 5;
  const high = Number.isFinite(max) ? Math.max(low, max) : 20;
  return low + Math.random() * (high - low);
}

function sleep(ms) {
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function hourInTimezone(date, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      hourCycle: "h23",
    }).formatToParts(date);
    const hour = Number(parts.find((part) => part.type === "hour")?.value);
    return Number.isInteger(hour) ? hour : date.getHours();
  } catch {
    return date.getHours();
  }
}

function isQuietHour(hour, { start = 23, end = 8 } = {}) {
  if (!Number.isInteger(start) || !Number.isInteger(end)) return false;
  if (start === end) return false;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

function safeError(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function isWorkBlock(error) {
  const code = typeof error?.code === "string" ? error.code : "";
  return (
    code.startsWith("STAGE3_") ||
    code.startsWith("BUDGET_") ||
    code.startsWith("DEBUG_") ||
    error?.name === "BudgetError" ||
    error?.name === "BudgetGuardError"
  );
}

function positiveInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const integer = Math.floor(number);
  if (integer < min) return fallback;
  return Math.min(max, integer);
}

async function readFileOrNull(file) {
  try {
    const buffer = await readFile(file);
    return { buffer, text: buffer.toString("utf8") };
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

/**
 * 空间意图/尝试/交接/调度的 SQLite 仓储。所有方法同步，避免同一 Node 事件
 * 循环内 claim 与 insert 被其他轮询打断。
 */
export class QzoneIntentStore {
  constructor({ storage, now = () => Date.now() }) {
    if (!storage?.main?.prepare) {
      throw new TypeError("QzoneIntentStore 需要已初始化的 SqliteStorage");
    }
    this.storage = storage;
    this.now = now;
  }

  #db() {
    return this.storage.main;
  }

  get(dedupeKey) {
    return (
      this.#db()
        .prepare("SELECT * FROM qzone_intents WHERE dedupe_key = ?")
        .get(String(dedupeKey)) ?? null
    );
  }

  latestForNode({ account, action, owner = null, postId = null, nodeId = null }) {
    return (
      this.#db()
        .prepare(
          `SELECT * FROM qzone_intents
            WHERE account = ? AND action = ? AND owner IS ? AND post_id IS ? AND node_id IS ?
            ORDER BY updated_at DESC, created_at DESC
            LIMIT 1`,
        )
        .get(String(account), String(action), owner, postId, nodeId) ?? null
    );
  }

  claim({
    dedupeKey,
    account,
    action,
    owner = null,
    postId = null,
    nodeId = null,
    parentId = null,
    materialVersion = null,
    state = "pending",
    reason = null,
    expiresAt = null,
  }) {
    const key = String(dedupeKey);
    const existing = this.get(key);
    if (existing) return { created: false, intent: existing, duplicate: true };
    const node = this.latestForNode({ account, action, owner, postId, nodeId });
    if (node) {
      const sameVersion =
        node.material_version !== null && node.material_version === materialVersion;
      const legacy = node.legacy === 1;
      if (legacy || sameVersion || ACTIVE_STATES.has(node.state)) {
        return { created: false, intent: node, duplicate: true };
      }
    }
    const current = this.now();
    try {
      this.#db()
        .prepare(
          `INSERT INTO qzone_intents
            (dedupe_key, account, action, owner, post_id, node_id, parent_id,
             material_version, legacy, state, reason, provider_id, record_id,
             result_json, created_at, updated_at, expires_at, sent_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, NULL, ?, ?, ?, NULL)`,
        )
        .run(
          key,
          String(account),
          String(action),
          owner,
          postId,
          nodeId,
          parentId,
          materialVersion,
          String(state),
          reason,
          current,
          current,
          expiresAt,
        );
    } catch (error) {
      // 并发/重启下的唯一键冲突按已存在处理，绝不覆盖历史回执。
      if (!/UNIQUE|PRIMARY KEY/i.test(String(error?.message ?? error))) throw error;
      return { created: false, intent: this.get(key), duplicate: true };
    }
    return { created: true, intent: this.get(key) };
  }

  transition(
    dedupeKey,
    {
      from = null,
      to,
      reason,
      providerId,
      recordId,
      result,
      sentAt,
      expiresAt,
    } = {},
  ) {
    const sets = ["state = ?", "updated_at = ?"];
    const values = [String(to), this.now()];
    if (reason !== undefined) {
      sets.push("reason = ?");
      values.push(reason === null ? null : String(reason).slice(0, 500));
    }
    if (providerId !== undefined) {
      sets.push("provider_id = ?");
      values.push(providerId === null ? null : String(providerId));
    }
    if (recordId !== undefined) {
      sets.push("record_id = ?");
      values.push(recordId === null ? null : String(recordId));
    }
    if (result !== undefined) {
      sets.push("result_json = ?");
      values.push(result === null ? null : JSON.stringify(result).slice(0, 4000));
    }
    if (sentAt !== undefined) {
      sets.push("sent_at = ?");
      values.push(sentAt);
    }
    if (expiresAt !== undefined) {
      sets.push("expires_at = ?");
      values.push(expiresAt);
    }
    let sql = `UPDATE qzone_intents SET ${sets.join(", ")} WHERE dedupe_key = ?`;
    values.push(String(dedupeKey));
    if (from) {
      const froms = (Array.isArray(from) ? from : [from]).map(String);
      sql += ` AND state IN (${froms.map(() => "?").join(", ")})`;
      values.push(...froms);
    }
    const info = this.#db()
      .prepare(sql)
      .run(...values);
    return { ok: Number(info.changes) > 0, intent: this.get(dedupeKey) };
  }

  recover(now = this.now()) {
    const db = this.#db();
    const expired = db
      .prepare(
        `UPDATE qzone_intents
            SET state = 'expired', reason = COALESCE(reason, 'expired_before_restart'),
                updated_at = ?
          WHERE state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(now, now);
    const unknown = db
      .prepare(
        `UPDATE qzone_intents
            SET state = 'unknown', reason = COALESCE(reason, 'restart_interrupted'),
                updated_at = ?
          WHERE state IN ('generating', 'sending', 'accepted')`,
      )
      .run(now);
    return {
      expired: Number(expired.changes),
      unknown: Number(unknown.changes),
    };
  }

  hasSentNode({ account, action, owner = null, postId = null, nodeId = null }) {
    const row = this.#db()
      .prepare(
        `SELECT 1 AS present FROM qzone_intents
          WHERE account = ? AND action = ? AND owner IS ? AND post_id IS ? AND node_id IS ?
            AND state = 'sent'
          LIMIT 1`,
      )
      .get(String(account), String(action), owner, postId, nodeId);
    return Boolean(row);
  }

  recentSent({ account, action, since }) {
    return this.#db()
      .prepare(
        `SELECT * FROM qzone_intents
          WHERE account = ? AND action = ? AND state = 'sent'
            AND sent_at IS NOT NULL AND sent_at >= ?
          ORDER BY sent_at DESC`,
      )
      .all(String(account), String(action), since);
  }

  countByAction({ account, action }) {
    const row = this.#db()
      .prepare(
        "SELECT COUNT(*) AS total FROM qzone_intents WHERE account = ? AND action = ?",
      )
      .get(String(account), String(action));
    return Number(row?.total ?? 0);
  }

  attemptStart({ id, dedupeKey, transport = null, startedAt = this.now() }) {
    this.#db()
      .prepare(
        `INSERT INTO qzone_attempts
          (id, dedupe_key, transport, dispatched, status, provider_id, error_code,
           detail, started_at, finished_at)
         VALUES (?, ?, ?, NULL, 'started', NULL, NULL, NULL, ?, NULL)`,
      )
      .run(String(id), String(dedupeKey), transport, startedAt);
  }

  attemptFinish(
    id,
    {
      status,
      dispatched = null,
      providerId = null,
      errorCode = null,
      detail = null,
      finishedAt = this.now(),
    } = {},
  ) {
    this.#db()
      .prepare(
        `UPDATE qzone_attempts
            SET status = ?, dispatched = ?, provider_id = ?, error_code = ?,
                detail = ?, finished_at = ?
          WHERE id = ?`,
      )
      .run(
        status === undefined ? null : String(status),
        dispatched === null ? null : dispatched ? 1 : 0,
        providerId,
        errorCode,
        detail === null ? null : String(detail).slice(0, 500),
        finishedAt,
        String(id),
      );
  }

  schedule(id) {
    return (
      this.#db().prepare("SELECT * FROM qzone_schedule WHERE id = ?").get(String(id)) ?? null
    );
  }

  setSchedule({ id, nextAt = null, lastAt = null, status = null }) {
    this.#db()
      .prepare(
        `INSERT INTO qzone_schedule (id, next_at, last_at, status, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           next_at = excluded.next_at,
           last_at = excluded.last_at,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(String(id), nextAt, lastAt, status, this.now());
    return this.schedule(id);
  }

  handoff(source) {
    return (
      this.#db().prepare("SELECT * FROM qzone_handoffs WHERE source = ?").get(String(source)) ??
      null
    );
  }

  recordHandoff({ source, digest, detail = null }) {
    this.#db()
      .prepare(
        `INSERT INTO qzone_handoffs (source, digest, imported_at, detail_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source) DO UPDATE SET
           digest = excluded.digest,
           imported_at = excluded.imported_at,
           detail_json = excluded.detail_json`,
      )
      .run(String(source), String(digest), this.now(), detail === null ? null : JSON.stringify(detail));
    return this.handoff(source);
  }

  importLegacyIntent({
    dedupeKey,
    account,
    action,
    owner = null,
    postId = null,
    nodeId = null,
    parentId = null,
    state,
    reason = null,
    sentAt = null,
    createdAt = null,
  }) {
    const current = this.now();
    this.#db()
      .prepare(
        `INSERT OR IGNORE INTO qzone_intents
          (dedupe_key, account, action, owner, post_id, node_id, parent_id,
           material_version, legacy, state, reason, provider_id, record_id,
           result_json, created_at, updated_at, expires_at, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'legacy', 1, ?, ?, NULL, NULL, NULL, ?, ?, NULL, ?)`,
      )
      .run(
        String(dedupeKey),
        String(account),
        String(action),
        owner,
        postId,
        nodeId,
        parentId,
        String(state),
        reason,
        createdAt ?? current,
        current,
        sentAt,
      );
  }
}

/**
 * 空间场景协调器。由 ScenarioScheduler 每 60 秒调用 tick()；生产环境不再
 * 启动 QzoneCommentsManager 与 Autonomy 的定时器。
 */
export class QzoneScenarioCoordinator {
  constructor({
    root = null,
    storage,
    sources = null,
    readGate = null,
    getConfig,
    stage3,
    edge,
    qzone,
    comments = null,
    route = null,
    personaId = "alice",
    timeZone = "Asia/Shanghai",
    now = () => new Date(),
    logger = null,
    isReady = null,
    canInteractUser = null,
    friendIds = null,
    weather = null,
    fetchImpl = null,
    getPersona = null,
    governance = null,
    candidateService = null,
  }) {
    if (!storage?.main) throw new TypeError("QzoneScenarioCoordinator 需要 storage");
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (typeof stage3?.runWork !== "function") {
      throw new TypeError("stage3 必须提供 runWork");
    }
    if (typeof edge?.replyComment !== "function" || typeof edge?.capabilities !== "function") {
      throw new TypeError("edge 必须提供 replyComment/capabilities");
    }
    if (typeof qzone?.publish !== "function") {
      throw new TypeError("qzone 必须提供 publish");
    }
    if (route !== null && (!isPlainObject(route) || Array.isArray(route))) {
      throw new TypeError("route 必须是普通对象或 null");
    }
    this.storage = storage;
    this.sources = sources;
    this.readGate = readGate;
    this.getConfig = getConfig;
    this.stage3 = stage3;
    this.edge = edge;
    this.qzone = qzone;
    this.comments = comments;
    this.route = route;
    this.personaId = personaId;
    this.timeZone = timeZone;
    this.now = now;
    this.logger = logger;
    this.isReady = isReady;
    this.canInteractUser = canInteractUser;
    this.friendIds = friendIds;
    this.weather = weather;
    this.fetchImpl = fetchImpl;
    this.getPersona = typeof getPersona === "function" ? getPersona : null;
    this.governance = governance;
    this.candidateService = candidateService;
    this.store = new QzoneIntentStore({ storage, now: () => this.#nowMs() });
    if (candidateService) {
      for (const [id, capability, operation] of [
        ["qzone-comment", "space_comment", "comment"],
        ["qzone-like", "space_like", "like"],
        ["qzone-publish", "space_publish", "publish"],
      ]) {
        candidateService.register({
          id,
          capability,
          produce: (context) =>
            this.#produceQzoneCandidate({ ...context, operation }),
          gateContext: (candidate, context) =>
            this.#qzoneGateContext(candidate, {
              ...context,
              operation,
            }),
        });
      }
    }
    this.initialized = false;
    this.stopped = false;
    this.inflight = null;
    this.legacyImportedFor = new Set();
    this.root = root ? path.resolve(root) : null;
  }

  async #runQzoneWork({ producerId, context, workOptions, work }) {
    if (!this.candidateService) return this.stage3.runWork(workOptions, work);
    const serviceResult = await this.candidateService.run(producerId, {
      ...context,
      workOptions,
      work,
    });
    const first = serviceResult?.results?.[0];
    if (!first) {
      const error = new Error("空间候选未产生");
      error.code = "CANDIDATE_NOT_PRODUCED";
      throw error;
    }
    if (!first.executed) {
      const error = new Error(first.reason ?? "空间候选未通过统一门");
      error.code = first.code ?? "CANDIDATE_DENIED";
      throw error;
    }
    if (!first.ok) throw first.error ?? new Error(first.reason ?? "空间候选执行失败");
    return first.value;
  }

  async #produceQzoneCandidate(context) {
    const operation = context.operation;
    const capability =
      operation === "comment"
        ? "space_comment"
        : operation === "like"
          ? "space_like"
          : "space_publish";
    const account = this.#account();
    let persona = null;
    if (this.getPersona) {
      try {
        persona = await this.getPersona({
          routeId: routeKey(this.route),
          route: this.route,
          purpose: capability,
        });
      } catch {
        persona = null;
      }
    }
    const descriptor = personaDescriptor(persona) ?? {
      personaId: null,
      bindingRev: null,
      packageRev: null,
      bindingActive: null,
      personaSource: null,
    };
    const now = this.#nowMs();
    const ttl =
      operation === "comment"
        ? COMMENT_INTENT_TTL_MS
        : operation === "like"
          ? LIKE_INTENT_TTL_MS
          : 30 * MINUTE_MS;
    const source = context.source ?? null;
    const postId =
      context.tid ?? context.owner ?? context.self ?? context.postId ?? null;
    const evidenceRefs =
      operation === "publish"
        ? [`qzone-publish:${account}:${context.slot ?? ""}`]
        : [source?.eventId ?? `qzone:${operation}:${account}`];
    return [
      buildCandidate(
        {
          producer: "qzone-scenario",
          capability,
          dedupeKey: context.dedupeKey,
          route: this.route,
          accountId: account,
          persona: descriptor,
          target: { kind: "space", surface: "qzone", operation },
          intent: {
            kind: operation,
            postId: postId === null ? null : String(postId).slice(0, 128),
            commentId:
              context.comment?.id === undefined || context.comment?.id === null
                ? null
                : String(context.comment.id).slice(0, 128),
            slot: context.slot === undefined ? null : String(context.slot).slice(0, 64),
          },
          evidenceRefs,
          sourceKeys: source?.key ? [source.key] : [],
          templateRef: operation === "like" ? "qzone-like" : null,
          expiresAt: new Date(now + ttl).toISOString(),
          metadata: {
            operation,
            materialVersion: context.materialVersion ?? null,
            owner: context.self ?? context.owner ?? null,
          },
        },
        { now },
      ),
    ];
  }

  async #qzoneGateContext(candidate, context) {
    const config = context.config ?? {};
    const operation = context.operation;
    const account = this.#account();
    const source = context.source ?? null;
    const access =
      source?.access ??
      makeAccessContext({
        actor: { identityId: `qzone:${account}` },
        route: this.route,
        purpose: "chat",
        identityVersion: 0,
        permissionVersion: 0,
        postKey: null,
      });
    const policy = config?.policy ?? {};
    return createGateContext({
      candidate,
      context: { now: this.#nowMs(), config, purpose: candidate.capability },
      getConfig: this.getConfig,
      readGate: this.readGate,
      governance: this.governance,
      stage3: this.stage3,
      getPersona: this.getPersona,
      access,
      switchEnabled: async () => {
        if (config?.qzone?.enabled !== true) return false;
        if (policy.paused === true || policy.autoActions === false) return false;
        if (config?.demo === true) return false;
        if (typeof this.isReady === "function") {
          let ready = false;
          try {
            ready = this.isReady() === true;
          } catch {
            ready = false;
          }
          if (!ready) return false;
        }
        if (operation === "comment" && config?.qzoneComments?.enabled !== true) {
          return false;
        }
        if (operation === "like") {
          const capabilities = this.edge.capabilities?.() ?? {};
          if (capabilities?.feed?.available !== true) return false;
          if (config?.qzone?.scenario?.browse !== true) return false;
        }
        if (operation === "publish") {
          const autonomy = autonomyConfig(config);
          if (!(autonomy.enabled === true && config?.qzone?.autoPublish === true)) {
            return false;
          }
        }
        if (operation === "comment" && context.comment?.uin) {
          if (!(await this.#authorAllowed(context.comment.uin, config))) return false;
        }
        const window = await this.#windowState(config);
        if (!window.awake) return false;
        const activity = await this.#activityState();
        if (activity?.error || activity?.mode === "takeover") return false;
        return true;
      },
      idempotencyCheck: async () => {
        const row = this.store.get(candidate.dedupeKey);
        if (row) {
          return {
            ok: false,
            code: "idempotency_duplicate",
            reason: "空间意图已存在",
          };
        }
        return { ok: true };
      },
      sourceCheck: async () => {
        if (operation === "publish") {
          return { ok: true, version: context.materialVersion ?? null };
        }
        if (!source?.eventId || !source?.key) {
          return { ok: false, code: "source_unavailable", reason: "缺少空间来源" };
        }
        if (
          this.readGate &&
          source.snapshot &&
          !(await this.readGate.snapshotIsCurrent(source.snapshot))
        ) {
          return { ok: false, code: "source_stale", reason: "空间来源已变化" };
        }
        return { ok: true, version: source.snapshot?.digest ?? source.key };
      },
      rhythmCheck: createRhythmCheck({
        stage3: this.stage3,
        personaId: this.personaId,
      }),
      budgetCheck: createBudgetCheck({ stage3: this.stage3 }),
    });
  }

  #nowMs() {
    return this.now().getTime();
  }

  #account() {
    return String(this.route?.botAccountId ?? "").trim();
  }

  #routeReady() {
    try {
      routeKey(this.route);
      return true;
    } catch {
      return false;
    }
  }

  async init() {
    if (this.initialized) return this;
    this.store.recover(this.#nowMs());
    this.initialized = true;
    return this;
  }

  async reconcile() {
    await this.init();
    return this.status();
  }

  /**
   * 手动“立即检查”沿用同一 SQL owner，避免旧 Comments 轮询与场景轮询双写。
   * 仍尊重平台/暂停/恢复/作息门；只跳过调度时间，不跳过安全门。
   */
  async manualPoll() {
    await this.init();
    const config = await this.getConfig();
    const account = this.#account();
    if (!account || !this.#routeReady()) {
      return { ok: false, code: "route_not_ready" };
    }
    await this.#importLegacyIfNeeded(config, account);
    if (config?.qzoneComments?.enabled !== true) {
      return { ok: false, code: "comments_disabled" };
    }
    if (config?.qzone?.enabled !== true) return { ok: false, code: "qzone_disabled" };
    if (config?.policy?.paused === true) return { ok: false, code: "paused" };
    if (config?.policy?.autoActions === false) {
      return { ok: false, code: "auto_actions_disabled" };
    }
    if (config?.demo === true) return { ok: false, code: "demo_mode" };
    if (typeof this.isReady === "function") {
      let ready = false;
      try {
        ready = this.isReady() === true;
      } catch {
        ready = false;
      }
      if (!ready) return { ok: false, code: "restore_not_ready" };
    }
    const window = await this.#windowState(config);
    if (!window.awake) return { ok: false, code: window.reason };
    return this.#pollComments({ config, account, force: true });
  }

  /**
   * 显式 @ 的跨会话去重权威。旧实现把 `<owner>_<tid>_external` 写回
   * data/qzone-comments.json；阶段7起统一落入 qzone_intents，与自己的说说
   * 评论、调度轮询共用同一套 sent/unknown/legacy 事实，旧 key 由历史导入
   * 映射到 node_id='external'，不会再次回复已回过的 @。
   */
  claimExplicitMention({ account, owner, tid, requester, expiresAt = null } = {}) {
    const accountId = String(account ?? "").trim();
    const ownerId = String(owner ?? "").trim();
    const postId = String(tid ?? "").trim();
    if (!accountId || !ownerId || !postId) {
      return { ok: false, code: "invalid_mention" };
    }
    const dedupeKey = `qzone_comment:${accountId}:${ownerId}:${postId}:external`;
    const existing = this.store.get(dedupeKey);
    if (existing) {
      const retryable =
        existing.state === "failed" ||
        existing.state === "skipped" ||
        existing.state === "expired" ||
        existing.state === "dry_run";
      if (!retryable) {
        return { ok: false, code: "duplicate", dedupeKey, intent: existing };
      }
      const retried = this.store.transition(dedupeKey, {
        from: ["failed", "skipped", "expired", "dry_run"],
        to: "pending",
        reason: `retry_mention:${String(requester ?? "").slice(0, 80)}`,
        providerId: null,
        recordId: null,
        result: null,
        sentAt: null,
        expiresAt,
      });
      if (!retried.ok) {
        return { ok: false, code: "duplicate", dedupeKey, intent: retried.intent };
      }
      return { ok: true, created: true, retried: true, dedupeKey, intent: retried.intent };
    }
    const claimed = this.store.claim({
      dedupeKey,
      account: accountId,
      action: "comment",
      owner: ownerId,
      postId,
      nodeId: "external",
      parentId: null,
      materialVersion: null,
      state: "pending",
      reason: `mention:${String(requester ?? "").slice(0, 120)}`,
      expiresAt,
    });
    if (!claimed.created) {
      return {
        ok: false,
        code: claimed.intent?.legacy === 1 ? "legacy" : "duplicate",
        dedupeKey,
        intent: claimed.intent,
      };
    }
    return { ok: true, created: true, dedupeKey, intent: claimed.intent };
  }

  finishExplicitMention({ dedupeKey, status, reason = null, result = null } = {}) {
    const key = String(dedupeKey ?? "").trim();
    if (!key) return { ok: false, code: "invalid_mention" };
    if (!["sent", "unknown", "failed", "skipped", "dry_run"].includes(status)) {
      return { ok: false, code: "invalid_status" };
    }
    const current = this.store.get(key);
    if (!current) return { ok: false, code: "not_found" };
    const transitioned = this.store.transition(key, {
      from: ["pending", "generating", "sending"],
      to: status,
      reason,
      result,
      sentAt: status === "sent" ? this.#nowMs() : undefined,
    });
    return transitioned.ok
      ? { ok: true, dedupeKey: key, intent: transitioned.intent }
      : { ok: false, code: "state_conflict", intent: transitioned.intent };
  }

  /**
   * 显式 @ 的持久阶段推进。必须在“开始调模型”前落 generating、在“实际发送”前
   * 落 sending；崩溃恢复时这两态都收敛为 unknown，既不重付费也不重发。
   */
  advanceExplicitMention({ dedupeKey, from, to } = {}) {
    const key = String(dedupeKey ?? "").trim();
    if (!key) return { ok: false, code: "invalid_mention" };
    const allowed =
      (from === "pending" && to === "generating") ||
      (from === "generating" && to === "sending");
    if (!allowed) return { ok: false, code: "invalid_transition" };
    const transitioned = this.store.transition(key, { from, to });
    return transitioned.ok
      ? { ok: true, dedupeKey: key, intent: transitioned.intent }
      : { ok: false, code: "state_conflict", intent: transitioned.intent };
  }

  status() {
    const account = this.#account();
    return {
      initialized: this.initialized,
      running: !this.stopped && Boolean(this.inflight),
      account,
      schedules: account
        ? ["publish", "comments", "like"].map((kind) => this.store.schedule(`${kind}:${account}`))
        : [],
      intents: account
        ? {
            publish: this.store.countByAction({ account, action: "publish" }),
            comment: this.store.countByAction({ account, action: "comment" }),
            like: this.store.countByAction({ account, action: "like" }),
            browse: this.store.countByAction({ account, action: "browse" }),
          }
        : null,
    };
  }

  async tick() {
    if (this.stopped) return { skipped: true, reason: "stopped" };
    if (this.inflight) return this.inflight;
    const task = this.#runTick().finally(() => {
      if (this.inflight === task) this.inflight = null;
    });
    this.inflight = task;
    return task;
  }

  async stop() {
    this.stopped = true;
    if (this.inflight) await this.inflight.catch(() => {});
    return this.status();
  }

  async #runTick() {
    await this.init();
    const config = await this.getConfig();
    const account = this.#account();
    if (!account || !this.#routeReady()) {
      return { skipped: true, reason: "route_not_ready" };
    }
    await this.#importLegacyIfNeeded(config, account);
    await this.#ensureSchedules(config, account);

    const qzoneConfig = config?.qzone ?? {};
    if (qzoneConfig.enabled !== true) return { skipped: true, reason: "qzone_disabled" };
    const policy = config?.policy ?? {};
    if (policy.paused === true) return { skipped: true, reason: "paused" };
    if (policy.autoActions === false) {
      return { skipped: true, reason: "auto_actions_disabled" };
    }
    if (config?.demo === true) return { skipped: true, reason: "demo_mode" };
    if (typeof this.isReady === "function") {
      let ready = false;
      try {
        ready = this.isReady() === true;
      } catch {
        ready = false;
      }
      if (!ready) return { skipped: true, reason: "restore_not_ready" };
    }
    const window = await this.#windowState(config);
    if (!window.awake) return { skipped: true, reason: window.reason };

    const results = {};
    const commentsConfig = config?.qzoneComments ?? {};
    if (commentsConfig.enabled === true) {
      results.comments = await this.#pollComments({ config, account });
    }
    const scenarioConfig = config?.qzone?.scenario ?? {};
    if (scenarioConfig.browse === true) {
      results.like = await this.#pollFeed({ config, account });
    }
    const autonomy = autonomyConfig(config);
    if (autonomy.enabled === true && qzoneConfig.autoPublish === true) {
      results.publish = await this.#publishDue({ config, account, autonomy });
    }
    return results;
  }

  async #ensureSchedules(config, account) {
    const now = this.#nowMs();
    const scenarioConfig = config?.qzone?.scenario ?? {};
    const autonomy = autonomyConfig(config);
    const publishId = `publish:${account}`;
    if (!this.store.schedule(publishId) && autonomy.enabled === true) {
      this.store.setSchedule({
        id: publishId,
        nextAt: now + autonomy.intervalMinutes * MINUTE_MS,
        status: "scheduled",
      });
    }
    const commentsId = `comments:${account}`;
    if (!this.store.schedule(commentsId) && config?.qzoneComments?.enabled === true) {
      const hasIntent = this.store.countByAction({ account, action: "comment" }) > 0;
      this.store.setSchedule({
        id: commentsId,
        nextAt: now,
        status: hasIntent ? "idle" : "baseline_pending",
      });
    }
    const likeId = `like:${account}`;
    if (!this.store.schedule(likeId) && scenarioConfig.browse === true) {
      const interval = positiveInt(scenarioConfig.intervalMinutes, 15, 5, 1440);
      this.store.setSchedule({
        id: likeId,
        nextAt: now + interval * MINUTE_MS,
        status: "scheduled",
      });
    }
  }

  async #importLegacyIfNeeded(config, account) {
    if (this.legacyImportedFor.has(account)) return;
    this.legacyImportedFor.add(account);
    const root = this.root ?? process.cwd();
    await this.#importAutonomy(root, config, account);
    await this.#importComments(root, account);
  }

  async #importAutonomy(root, config, account) {
    let file = null;
    try {
      file = await readFileOrNull(path.join(root, "data", "autonomy.json"));
    } catch (error) {
      this.logger?.warn?.("空间交接读取 autonomy.json 失败", { message: safeError(error) });
      return;
    }
    const digest = file ? hash(file.buffer) : "missing";
    const previous = this.store.handoff("autonomy");
    if (previous?.digest === digest) return;
    let detail = { nextAt: null, catchUpDropped: false };
    if (file) {
      let parsed = null;
      try {
        parsed = JSON.parse(file.text);
      } catch {
        detail = { error: "invalid_json" };
      }
      if (isPlainObject(parsed)) {
        const nextAtMs = Date.parse(String(parsed.nextAt ?? ""));
        const scheduleId = `publish:${account}`;
        const autonomy = autonomyConfig(config);
        if (Number.isFinite(nextAtMs)) {
          detail = {
            nextAt: iso(nextAtMs),
            catchUpDropped: nextAtMs <= this.#nowMs(),
            lastStatus: parsed.lastStatus ?? null,
          };
          if (!this.store.schedule(scheduleId)) {
            if (nextAtMs > this.#nowMs()) {
              this.store.setSchedule({
                id: scheduleId,
                nextAt: nextAtMs,
                status: "legacy_future",
              });
            } else {
              this.store.setSchedule({
                id: scheduleId,
                nextAt: this.#nowMs() + autonomy.intervalMinutes * MINUTE_MS,
                status: "missed_no_catchup",
              });
            }
          }
        }
      }
    }
    this.store.recordHandoff({ source: "autonomy", digest, detail });
  }

  async #importComments(root, account) {
    let file = null;
    try {
      file = await readFileOrNull(path.join(root, "data", "qzone-comments.json"));
    } catch (error) {
      this.logger?.warn?.("空间交接读取 qzone-comments.json 失败", { message: safeError(error) });
      return;
    }
    const digest = file ? hash(file.buffer) : "missing";
    const previous = this.store.handoff("qzone-comments");
    if (previous?.digest === digest) return;
    let imported = 0;
    let invalid = false;
    if (file) {
      let parsed = null;
      try {
        parsed = JSON.parse(file.text);
      } catch {
        invalid = true;
      }
      if (isPlainObject(parsed)) {
        const postPrefixes = new Map();
        for (const collection of [parsed.ownPosts, parsed.externalPosts]) {
          if (!isPlainObject(collection)) continue;
          for (const [key, record] of Object.entries(collection)) {
            if (!isPlainObject(record)) continue;
            const owner = record.owner ?? null;
            const tid = record.tid ?? null;
            if (owner === null || tid === null) continue;
            postPrefixes.set(`${owner}_${tid}_`, { owner: String(owner), tid: String(tid) });
            postPrefixes.set(`${key}_`, { owner: String(owner), tid: String(tid) });
          }
        }
        const seen = isPlainObject(parsed.seenComments) ? parsed.seenComments : {};
        for (const [seenKey, value] of Object.entries(seen)) {
          const state = LEGACY_STATES[value?.status] ?? "skipped";
          const at = Date.parse(String(value?.at ?? ""));
          let matched = null;
          for (const [prefix, post] of postPrefixes) {
            if (seenKey.startsWith(prefix) && seenKey.length > prefix.length) {
              matched = { post, nodeId: seenKey.slice(prefix.length) };
              break;
            }
          }
          const owner = matched?.post.owner ?? null;
          const tid = matched?.post.tid ?? null;
          const nodeId = matched?.nodeId ?? seenKey;
          const dedupeKey = matched
            ? `qzone_comment:${account}:${owner}:${tid}:${nodeId}:legacy`
            : `qzone_comment:${account}:legacy:${seenKey}:legacy`;
          this.store.importLegacyIntent({
            dedupeKey,
            account,
            action: "comment",
            owner,
            postId: tid,
            nodeId,
            parentId: null,
            state,
            reason: "legacy_seen",
            sentAt: state === "sent" && Number.isFinite(at) ? at : null,
            createdAt: Number.isFinite(at) ? at : null,
          });
          imported += 1;
        }
      }
    }
    this.store.recordHandoff({
      source: "qzone-comments",
      digest,
      detail: { imported, invalid },
    });
  }

  async #windowState(config) {
    try {
      const rhythm = this.stage3?.rhythm;
      if (rhythm && typeof rhythm.current === "function") {
        const result = await rhythm.current({
          personaId: this.personaId,
          timeZone: this.timeZone,
        });
        if (result?.ok) {
          const state = result.value?.state;
          if (state === "sleep" || state === "preparing_sleep") {
            return { awake: false, reason: "rhythm_sleep" };
          }
        }
      }
    } catch {
      // 作息不可用时退回本地安静时段，不让调度直接崩溃。
    }
    const autonomy = autonomyConfig(config);
    const timeZone = this.timeZone || autonomy.timezone;
    if (isQuietHour(hourInTimezone(this.now(), timeZone), autonomy.quietHours)) {
      return { awake: false, reason: "quiet_hours" };
    }
    return { awake: true };
  }

  async #friendIds() {
    if (typeof this.friendIds === "function") {
      try {
        const value = await this.friendIds();
        return value instanceof Set ? value : new Set(Array.from(value ?? []).map(String));
      } catch {
        return new Set();
      }
    }
    try {
      const value = await this.edge.getFriendIds();
      return value instanceof Set ? value : new Set(Array.from(value ?? []).map(String));
    } catch {
      return new Set();
    }
  }

  async #authorAllowed(uin, config, friendIds) {
    const value = String(uin ?? "").trim();
    if (!value) return false;
    const settings = config?.qzoneComments ?? {};
    const blocked = Array.isArray(settings.blockedUsers)
      ? settings.blockedUsers.map(String)
      : [];
    if (blocked.includes(value)) return false;
    const allowed = Array.isArray(settings.allowedUsers)
      ? settings.allowedUsers.map(String)
      : [];
    let rulesAllow = false;
    if (allowed.includes(value)) rulesAllow = true;
    else if (settings.onlyFriends === false) rulesAllow = true;
    else {
      const friends = friendIds ?? (await this.#friendIds());
      rulesAllow = friends.has(value);
    }
    if (!rulesAllow) return false;
    if (typeof this.canInteractUser === "function") {
      try {
        return Boolean(await this.canInteractUser(value));
      } catch {
        return false;
      }
    }
    return true;
  }

  #commentMaterial(comment) {
    return hash(
      [
        String(comment?.content ?? ""),
        String(comment?.uin ?? ""),
        String(comment?.threadId ?? ""),
        String(comment?.replyToId ?? ""),
        String(comment?.parentId ?? ""),
      ].join("|"),
    );
  }

  async #commentMaterialNow(self, tid, nodeId) {
    const tree = await this.edge.fetchCommentTree(self, tid);
    const list = Array.isArray(tree)
      ? tree
      : tree?.commentlist ?? tree?.commentList ?? [];
    const comments = collectComments({ tid, commentlist: list });
    const found = comments.find((comment) => comment.id === nodeId);
    return found ? this.#commentMaterial(found) : null;
  }

  #replyArgs(self, tid, comment, content, settings) {
    return {
      owner: self,
      tid,
      commentId: comment.replyToId ?? comment.id,
      commentUin: comment.uin,
      nick: comment.name,
      content,
      direct: comment.direct === true,
      threadId: comment.threadId,
      fallbackToThread: settings.nestedReplyFallback === true,
    };
  }

  #sendStillAllowed(config) {
    const settings = config?.qzoneComments ?? {};
    return (
      settings.enabled === true &&
      config?.qzone?.enabled === true &&
      config?.policy?.paused !== true &&
      config?.policy?.autoActions !== false &&
      config?.demo !== true &&
      settings.dryRun !== true
    );
  }

  async #commentSource({ self, tid, comment }) {
    const routeId = routeKey(this.route);
    const eventId = `qzone-comment:${self}:${tid}:${comment.id}`;
    const postKey = qzonePostKey(self, tid);
    const key = sourceKey({ routeId, eventId });
    if (this.sources && typeof this.sources.observe === "function") {
      const observed = await this.sources.observe({
        key,
        routeId,
        eventId,
        audience: { kind: "source_post", postKey },
      });
      if (observed && observed.ok === false) {
        const error = new Error(observed.message ?? "空间来源登记失败");
        error.code = observed.code ?? "SOURCE_INVALID";
        throw error;
      }
    }
    const snapshot = this.readGate
      ? await this.readGate.captureSnapshot({ eventIds: [eventId] })
      : { sources: [], keys: [] };
    const access = makeAccessContext({
      actor: { identityId: `qzone:${self}` },
      route: this.route,
      purpose: "chat",
      identityVersion: 0,
      permissionVersion: 0,
      postKey,
    });
    return { key, eventId, snapshot, access };
  }

  async #pollComments({ config, account, force = false }) {
    const id = `comments:${account}`;
    const schedule = this.store.schedule(id);
    const startedAt = this.#nowMs();
    if (!force && (!schedule?.next_at || startedAt < schedule.next_at)) {
      return { skipped: true, reason: "not_due" };
    }
    const settings = config?.qzoneComments ?? {};
    const pollMs = positiveInt(settings.pollMinutes, 5, 2, 60) * MINUTE_MS;
    let self = account;
    try {
      const session = await this.edge.ensureSession({
        maxAgeMs: positiveInt(settings.cookieRefreshMinutes, 10, 1, 1440) * MINUTE_MS,
      });
      self = String(session?.uin ?? account);
      const moods = await this.edge.fetchMoods(self, 10);
      const list = Array.isArray(moods) ? moods : [];
      if (schedule.status === "baseline_pending" || !schedule.status) {
        const stats = await this.#baselineComments({ self, moods: list, account });
        this.store.setSchedule({
          id,
          nextAt: startedAt + pollMs,
          lastAt: startedAt,
          status: "idle",
        });
        return { ok: true, baseline: true, ...stats };
      }
      const stats = await this.#replyToComments({ config, account, self, moods: list });
      const activeMs = positiveInt(settings.activePollMinutes, 2, 1, 30) * MINUTE_MS;
      const activeWindowMs =
        positiveInt(settings.activeWindowMinutes, 60, 5, 1440) * MINUTE_MS;
      const recentlyActive =
        this.store.recentSent({ account, action: "comment", since: startedAt - activeWindowMs })
          .length > 0;
      const baseMs = recentlyActive ? activeMs : pollMs;
      const jitterPercent = positiveInt(settings.pollJitterPercent, 20, 0, 50);
      const jitter = 1 + ((Math.random() * 2 - 1) * jitterPercent) / 100;
      const nextAt = startedAt + Math.max(MINUTE_MS, Math.round(baseMs * jitter));
      this.store.setSchedule({ id, nextAt, lastAt: startedAt, status: "idle" });
      return { ok: true, ...stats };
    } catch (error) {
      if (error?.auth === true || error?.code === "COOKIE_UNAVAILABLE") {
        this.edge.invalidateSession?.();
      }
      this.store.setSchedule({
        id,
        nextAt: startedAt + pollMs,
        lastAt: startedAt,
        status: "error",
      });
      this.logger?.warn?.("空间评论轮询失败", { message: safeError(error) });
      return { ok: false, reason: String(error?.code ?? error?.message ?? "qzone_error") };
    }
  }

  async #baselineComments({ self, moods, account }) {
    const stats = { posts: 0, comments: 0, baseline: 0 };
    for (const mood of moods) {
      const tid = String(mood?.tid ?? "").trim();
      if (!tid) continue;
      stats.posts += 1;
      let tree;
      try {
        tree = await this.edge.fetchCommentTree(self, tid);
      } catch (error) {
        this.logger?.debug?.("空间基线读取评论失败", { message: safeError(error) });
        continue;
      }
      const list = Array.isArray(tree) ? tree : tree?.commentlist ?? tree?.commentList ?? [];
      const comments = collectComments({ tid, commentlist: list });
      for (const comment of comments) {
        stats.comments += 1;
        if (comment.uin === self) continue;
        const dedupeKey = `qzone_comment:${account}:${self}:${tid}:${comment.id}:baseline`;
        const result = this.store.claim({
          dedupeKey,
          account,
          action: "comment",
          owner: self,
          postId: tid,
          nodeId: comment.id,
          parentId: comment.parentId || null,
          materialVersion: "baseline",
          state: "baseline",
          reason: "legacy_baseline",
        });
        if (result.created) stats.baseline += 1;
      }
    }
    return stats;
  }

  async #replyToComments({ config, account, self, moods }) {
    const settings = config?.qzoneComments ?? {};
    const stats = {
      posts: 0,
      comments: 0,
      replied: 0,
      dryRun: 0,
      filtered: 0,
      skipped: 0,
      expired: 0,
      unknown: 0,
    };
    const maxPerCycle = positiveInt(settings.maxRepliesPerCycle, 3, 0, 10);
    const maxPerHour = positiveInt(settings.maxRepliesPerHour, 6, 0, 30);
    const ownTrackHours = positiveInt(settings.ownTrackHours, 168, 0, 168);
    const cutoff = ownTrackHours === 0 ? null : this.#nowMs() - ownTrackHours * 60 * MINUTE_MS;
    const friendIds = settings.onlyFriends === false ? new Set() : await this.#friendIds();
    const repliedThreads = new Set();
    let repliesThisCycle = 0;
    let hourReplies = this.store.recentSent({
      account,
      action: "comment",
      since: this.#nowMs() - 60 * MINUTE_MS,
    }).length;
    const limitReached = () =>
      (maxPerCycle > 0 && repliesThisCycle >= maxPerCycle) ||
      (maxPerHour > 0 && hourReplies >= maxPerHour);

    for (const mood of moods) {
      if (limitReached()) break;
      const tid = String(mood?.tid ?? "").trim();
      if (!tid) continue;
      const createdAt = Number(mood?.created_time ?? 0) * 1000;
      if (cutoff !== null && Number.isFinite(createdAt) && createdAt > 0 && createdAt < cutoff) {
        continue;
      }
      stats.posts += 1;
      let tree;
      try {
        tree = await this.edge.fetchCommentTree(self, tid);
      } catch (error) {
        this.logger?.warn?.("空间评论读取失败", { tid, message: safeError(error) });
        continue;
      }
      const list = Array.isArray(tree) ? tree : tree?.commentlist ?? tree?.commentList ?? [];
      const comments = collectComments({ tid, commentlist: list });
      for (const comment of comments) {
        if (limitReached()) break;
        stats.comments += 1;
        if (comment.uin === self) continue;
        if (!String(comment.content ?? "").trim()) continue;
        const materialVersion = this.#commentMaterial(comment);
        const existing = this.store.latestForNode({
          account,
          action: "comment",
          owner: self,
          postId: tid,
          nodeId: comment.id,
        });
        if (existing) {
          const pendingOrActive =
            existing.state === "pending" || ACTIVE_STATES.has(existing.state);
          if (
            existing.legacy === 1 ||
            existing.state === "baseline" ||
            existing.material_version === materialVersion ||
            pendingOrActive
          ) {
            continue;
          }
        }
        if (comment.direct === true) {
          const parentReplied =
            repliedThreads.has(comment.threadId) ||
            this.store.hasSentNode({
              account,
              action: "comment",
              owner: self,
              postId: tid,
              nodeId: comment.threadId,
            });
          if (!parentReplied) {
            stats.skipped += 1;
            continue;
          }
        }
        const allowed = await this.#authorAllowed(comment.uin, config, friendIds);
        if (!allowed) {
          this.#recordCommentSkip({ account, self, tid, comment, state: "filtered" });
          stats.filtered += 1;
          continue;
        }
        if (settings.dryRun === true) {
          this.#recordCommentSkip({ account, self, tid, comment, state: "dry_run" });
          stats.dryRun += 1;
          continue;
        }
        const dedupeKey = `qzone_comment:${account}:${self}:${tid}:${comment.id}:${materialVersion}`;
        let source;
        try {
          source = await this.#commentSource({ self, tid, comment });
        } catch (error) {
          this.logger?.warn?.("空间评论来源登记失败", { message: safeError(error) });
          continue;
        }
        const outcome = await this.#runCommentIntent({
          account,
          self,
          tid,
          mood,
          comment,
          config,
          settings,
          materialVersion,
          dedupeKey,
          source,
        });
        if (outcome.status === "sent") {
          repliesThisCycle += 1;
          hourReplies += 1;
          repliedThreads.add(comment.threadId);
          stats.replied += 1;
        } else if (outcome.status === "unknown") {
          stats.unknown += 1;
        } else if (outcome.status === "expired") {
          stats.expired += 1;
        } else if (outcome.status === "filtered") {
          stats.filtered += 1;
        } else if (outcome.status === "dry_run") {
          stats.dryRun += 1;
        } else if (outcome.status === "blocked" || outcome.status === "failed") {
          stats.skipped += 1;
        }
      }
    }
    return stats;
  }

  #recordCommentSkip({ account, self, tid, comment, state }) {
    const materialVersion = this.#commentMaterial(comment);
    const dedupeKey = `qzone_comment:${account}:${self}:${tid}:${comment.id}:${materialVersion}`;
    this.store.claim({
      dedupeKey,
      account,
      action: "comment",
      owner: self,
      postId: tid,
      nodeId: comment.id,
      parentId: comment.parentId || null,
      materialVersion,
      state,
      reason: state,
    });
  }

  async #runCommentIntent({
    account,
    self,
    tid,
    mood,
    comment,
    config,
    settings,
    materialVersion,
    dedupeKey,
    source,
  }) {
    let claimed = false;
    const workOptions = {
      type: "qzone_comment",
      route: this.route,
      access: source.access,
      sourceEventIds: [source.eventId],
      sourceSnapshot: source.snapshot,
      dedupeKey,
      joinExisting: false,
    };
    const work = async (scope) => {
          const claim = this.store.claim({
            dedupeKey,
            account,
            action: "comment",
            owner: self,
            postId: tid,
            nodeId: comment.id,
            parentId: comment.parentId || null,
            materialVersion,
            state: "pending",
            expiresAt: this.#nowMs() + COMMENT_INTENT_TTL_MS,
          });
          if (!claim.created) return { status: "duplicate" };
          claimed = true;
          this.store.transition(dedupeKey, { from: "pending", to: "generating" });
          let decision;
          try {
            decision = await this.comments.composeReply({
              kind: "own",
              post: { content: mood?.content ?? "" },
              comment,
              config: scope?.config ?? config,
              chat: scope?.chat ?? null,
            });
          } catch (error) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: isWorkBlock(error) ? "blocked" : "failed",
              reason: String(error?.code ?? error?.message ?? "generation_failed").slice(0, 200),
            });
            throw error;
          }
          if (!decision?.reply || !decision.text) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "skipped",
              reason: "declined",
            });
            return { status: "declined" };
          }
          const delayMs =
            randomBetween(settings.delayMinSeconds ?? 5, settings.delayMaxSeconds ?? 20) * 1000;
          await sleep(delayMs);
          const latestConfig = await this.getConfig();
          if (!this.#sendStillAllowed(latestConfig)) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "blocked",
              reason: "config_changed",
            });
            return { status: "blocked" };
          }
          const latestWindow = await this.#windowState(latestConfig);
          if (!latestWindow.awake) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "blocked",
              reason: latestWindow.reason,
            });
            return { status: "blocked", reason: latestWindow.reason };
          }
          const activity = await this.#activityState();
          if (activity?.error) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "blocked",
              reason: "activity_unavailable",
            });
            return { status: "blocked", reason: "activity_unavailable" };
          }
          if (activity?.mode === "takeover") {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "blocked",
              reason: "takeover",
            });
            return { status: "blocked", reason: "takeover" };
          }
          if (!(await this.#authorAllowed(comment.uin, latestConfig))) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "filtered",
              reason: "audience_changed",
            });
            return { status: "filtered" };
          }
          const freshMaterial = await this.#commentMaterialNow(self, tid, comment.id);
          if (freshMaterial !== materialVersion) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "expired",
              reason: "material_changed",
            });
            return { status: "expired" };
          }
          if (
            this.readGate &&
            source.snapshot &&
            !(await this.readGate.snapshotIsCurrent(source.snapshot))
          ) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "expired",
              reason: "source_stale",
            });
            return { status: "expired" };
          }
          if (scope) {
            await scope.beforeSideEffect();
            await scope.beforeSend();
          }
          this.store.transition(dedupeKey, { from: "generating", to: "sending" });
          const attemptId = `qatt_${randomUUID()}`;
          this.store.attemptStart({
            id: attemptId,
            dedupeKey,
            transport: "qzone-web-compat",
            startedAt: this.#nowMs(),
          });
          try {
            const result = await this.edge.replyComment(
              this.#replyArgs(self, tid, comment, decision.text, settings),
            );
            const state = result?.ok === true ? "sent" : "unknown";
            this.store.transition(dedupeKey, {
              from: "sending",
              to: state,
              sentAt: state === "sent" ? this.#nowMs() : null,
              providerId: result?.providerId ?? null,
              recordId: result?.recordId ?? null,
              result: result ?? null,
            });
            this.store.attemptFinish(attemptId, {
              status: state,
              dispatched: 1,
              providerId: result?.providerId ?? null,
              detail: result?.ok === true ? null : "reply_ok_false",
            });
            return { status: state };
          } catch (error) {
            const ambiguous =
              typeof this.edge.isAmbiguousFailure === "function"
                ? this.edge.isAmbiguousFailure(error)
                : true;
            const state = ambiguous ? "unknown" : "failed";
            const code = String(error?.code ?? "QZONE_REPLY_FAILED");
            this.store.transition(dedupeKey, {
              from: "sending",
              to: state,
              reason: code.slice(0, 200),
            });
            this.store.attemptFinish(attemptId, {
              status: state,
              dispatched: ambiguous ? 1 : 0,
              errorCode: code,
              detail: safeError(error),
            });
            return { status: state, code };
          }
    };
    try {
      const outcome = await this.#runQzoneWork({
        producerId: "qzone-comment",
        context: {
          operation: "comment",
          dedupeKey,
          source,
          config,
          settings,
          materialVersion,
          account,
          self,
          tid,
          mood,
          comment,
        },
        workOptions,
        work,
      });
      return outcome ?? { status: "blocked" };
    } catch (error) {
      if (claimed) {
        const row = this.store.get(dedupeKey);
        if (row && ["pending", "generating", "sending"].includes(row.state)) {
          this.store.transition(dedupeKey, {
            from: row.state,
            to: isWorkBlock(error) ? "blocked" : "failed",
            reason: String(error?.code ?? error?.message ?? "work_failed").slice(0, 200),
          });
        }
      }
      this.logger?.debug?.("空间评论候选未执行", { message: safeError(error) });
      return { status: isWorkBlock(error) ? "blocked" : "failed" };
    }
  }

  async #pollFeed({ config, account }) {
    const id = `like:${account}`;
    const schedule = this.store.schedule(id);
    const startedAt = this.#nowMs();
    if (!schedule?.next_at || startedAt < schedule.next_at) {
      return { skipped: true, reason: "not_due" };
    }
    const settings = config?.qzone?.scenario ?? {};
    const interval = positiveInt(settings.intervalMinutes, 15, 5, 1440) * MINUTE_MS;
    const maxTargets = positiveInt(settings.maxTargets, 3, 1, 10);
    const advance = (status = "idle") =>
      this.store.setSchedule({
        id,
        nextAt: this.#nowMs() + interval,
        lastAt: startedAt,
        status,
      });
    const capabilities = this.edge.capabilities?.() ?? {};
    if (capabilities?.feed?.available !== true) {
      advance("feed_unavailable");
      return { ok: true, skipped: true, reason: "feed_unavailable", liked: 0 };
    }
    let items;
    try {
      items = await this.edge.fetchFeed({ limit: maxTargets });
    } catch (error) {
      advance("feed_unavailable");
      return { ok: false, reason: String(error?.code ?? "feed_error"), liked: 0 };
    }
    const list = Array.isArray(items) ? items : [];
    const stats = { browsed: 0, liked: 0, skipped: 0 };
    const friendIds = settings.onlyFriends === false ? new Set() : await this.#friendIds();
    for (const item of list.slice(0, maxTargets)) {
      const owner = String(item?.owner ?? item?.uin ?? "").trim();
      const tid = String(item?.tid ?? item?.postId ?? "").trim();
      if (!owner || !tid || owner === account) {
        stats.skipped += 1;
        continue;
      }
      const audience = this.#feedAudience(item, owner, tid);
      if (!audience) {
        stats.skipped += 1;
        continue;
      }
      if (!(await this.#authorAllowed(owner, config, friendIds))) {
        stats.skipped += 1;
        continue;
      }
      const materialVersion = hash(
        [tid, String(item?.createdAt ?? ""), String(item?.content ?? "").slice(0, 500)].join("|"),
      );
      const browseKey = `qzone_browse:${account}:${owner}:${tid}:${materialVersion}`;
      const browse = this.store.claim({
        dedupeKey: browseKey,
        account,
        action: "browse",
        owner,
        postId: tid,
        nodeId: tid,
        materialVersion,
        state: "seen",
        reason: "browse_once",
      });
      if (!browse.created) {
        stats.skipped += 1;
        continue;
      }
      stats.browsed += 1;
      if (settings.postLike !== true) continue;
      if (capabilities?.postLike?.available !== true) {
        stats.skipped += 1;
        continue;
      }
      const likeKey = `qzone_like:${account}:${owner}:${tid}:${materialVersion}`;
      let source;
      try {
        source = await this.#likeSource({ account, owner, tid, audience, materialVersion });
      } catch (error) {
        this.logger?.warn?.("空间点赞来源登记失败", { message: safeError(error) });
        stats.skipped += 1;
        continue;
      }
      const outcome = await this.#runLikeIntent({
        account,
        owner,
        tid,
        materialVersion,
        dedupeKey: likeKey,
        source,
        config,
      });
      if (outcome.status === "sent") stats.liked += 1;
      else stats.skipped += 1;
    }
    advance("idle");
    return { ok: true, ...stats };
  }

  #feedAudience(item, owner, tid) {
    const kind = String(item?.audience ?? item?.visitorType ?? "").trim().toLowerCase();
    if (kind === "public") return { kind: "public" };
    if (kind === "source_post" || kind === "friends" || kind === "friend") {
      return { kind: "source_post", postKey: qzonePostKey(owner, tid) };
    }
    return null;
  }

  async #likeSource({ account, owner, tid, audience, materialVersion }) {
    const routeId = routeKey(this.route);
    const eventId = `qzone-post:${owner}:${tid}:${materialVersion}`;
    const postKey = audience.kind === "source_post" ? audience.postKey : null;
    const key = sourceKey({ routeId, eventId });
    if (this.sources && typeof this.sources.observe === "function") {
      const observed = await this.sources.observe({
        key,
        routeId,
        eventId,
        audience,
      });
      if (observed && observed.ok === false) {
        const error = new Error(observed.message ?? "空间点赞来源登记失败");
        error.code = observed.code ?? "SOURCE_INVALID";
        throw error;
      }
    }
    const snapshot = this.readGate
      ? await this.readGate.captureSnapshot({ eventIds: [eventId] })
      : { sources: [], keys: [] };
    const access = makeAccessContext({
      actor: { identityId: `qzone:${account}` },
      route: this.route,
      purpose: "chat",
      identityVersion: 0,
      permissionVersion: 0,
      postKey,
    });
    return { key, eventId, snapshot, access };
  }

  async #runLikeIntent({ account, owner, tid, materialVersion, dedupeKey, source, config }) {
    let claimed = false;
    const workOptions = {
      type: "qzone_like",
      route: this.route,
      access: source.access,
      sourceEventIds: [source.eventId],
      sourceSnapshot: source.snapshot,
      dedupeKey,
      joinExisting: false,
    };
    const work = async (scope) => {
          const claim = this.store.claim({
            dedupeKey,
            account,
            action: "like",
            owner,
            postId: tid,
            nodeId: tid,
            materialVersion,
            state: "pending",
            expiresAt: this.#nowMs() + LIKE_INTENT_TTL_MS,
          });
          if (!claim.created) return { status: "duplicate" };
          claimed = true;
          this.store.transition(dedupeKey, { from: "pending", to: "sending" });
          const activity = await this.#activityState();
          if (activity?.error) {
            this.store.transition(dedupeKey, {
              from: "sending",
              to: "blocked",
              reason: "activity_unavailable",
            });
            return { status: "blocked", reason: "activity_unavailable" };
          }
          if (activity?.mode === "takeover") {
            this.store.transition(dedupeKey, {
              from: "sending",
              to: "blocked",
              reason: "takeover",
            });
            return { status: "blocked", reason: "takeover" };
          }
          const attemptId = `qatt_${randomUUID()}`;
          this.store.attemptStart({
            id: attemptId,
            dedupeKey,
            transport: "qzone-web-compat",
            startedAt: this.#nowMs(),
          });
          try {
            const result = await scope.planSideEffect(
              { action: "like", params: Object.freeze({ owner, tid }) },
              () => this.edge.likePost({ owner, tid }),
            );
            const state =
              result?.ambiguous === true || result?.ok === false ? "unknown" : "sent";
            this.store.transition(dedupeKey, {
              from: "sending",
              to: state,
              sentAt: state === "sent" ? this.#nowMs() : null,
              providerId: result?.providerId ?? null,
              result: result ?? null,
            });
            this.store.attemptFinish(attemptId, {
              status: state,
              dispatched: state === "sent" ? 1 : 1,
              providerId: result?.providerId ?? null,
            });
            return { status: state };
          } catch (error) {
            const ambiguous =
              typeof this.edge.isAmbiguousFailure === "function"
                ? this.edge.isAmbiguousFailure(error)
                : true;
            const state = ambiguous ? "unknown" : "failed";
            const code = String(error?.code ?? "QZONE_LIKE_FAILED");
            this.store.transition(dedupeKey, {
              from: "sending",
              to: state,
              reason: code.slice(0, 200),
            });
            this.store.attemptFinish(attemptId, {
              status: state,
              dispatched: ambiguous ? 1 : 0,
              errorCode: code,
              detail: safeError(error),
            });
            return { status: state, code };
          }
    };
    try {
      const outcome = await this.#runQzoneWork({
        producerId: "qzone-like",
        context: {
          operation: "like",
          dedupeKey,
          source,
          config,
          settings: config?.qzone?.scenario ?? {},
          materialVersion,
          account,
          owner,
          tid,
        },
        workOptions,
        work,
      });
      return outcome ?? { status: "blocked" };
    } catch (error) {
      if (claimed) {
        const row = this.store.get(dedupeKey);
        if (row && ["pending", "sending"].includes(row.state)) {
          this.store.transition(dedupeKey, {
            from: row.state,
            to: isWorkBlock(error) ? "blocked" : "failed",
            reason: String(error?.code ?? error?.message ?? "work_failed").slice(0, 200),
          });
        }
      }
      return { status: isWorkBlock(error) ? "blocked" : "failed" };
    }
  }

  async #publishDue({ config, account, autonomy }) {
    const id = `publish:${account}`;
    const schedule = this.store.schedule(id);
    const startedAt = this.#nowMs();
    if (!schedule?.next_at || startedAt < schedule.next_at) {
      return { skipped: true, reason: "not_due" };
    }
    const intervalMs = autonomy.intervalMinutes * MINUTE_MS;
    if (startedAt - schedule.next_at > intervalMs) {
      this.store.setSchedule({
        id,
        nextAt: startedAt + intervalMs,
        lastAt: startedAt,
        status: "missed_no_catchup",
      });
      return { skipped: true, reason: "missed_no_catchup" };
    }
    const slot = iso(schedule.next_at);
    const materialVersion = hash(
      [autonomy.prompt, config?.ai?.systemPrompt ?? "", slot].join("|"),
    );
    const dedupeKey = `qzone_publish:${account}:${materialVersion}`;
    const existing = this.store.get(dedupeKey);
    if (existing) {
      this.store.setSchedule({
        id,
        nextAt: startedAt + intervalMs,
        lastAt: startedAt,
        status: "duplicate",
      });
      return { skipped: true, reason: "duplicate" };
    }
    let claimed = false;
    let result = null;
    const workOptions = {
      type: "qzone_publish",
      route: this.route,
      sourceEventIds: [],
      dedupeKey,
      joinExisting: false,
    };
    const work = async (scope) => {
          const claim = this.store.claim({
            dedupeKey,
            account,
            action: "publish",
            nodeId: slot,
            materialVersion,
            state: "pending",
            expiresAt: this.#nowMs() + 30 * MINUTE_MS,
          });
          if (!claim.created) return { status: "duplicate" };
          claimed = true;
          this.store.transition(dedupeKey, { from: "pending", to: "generating" });
          let text;
          try {
            text = await this.#generatePublishText({ config, autonomy, scope });
          } catch (error) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: isWorkBlock(error) ? "blocked" : "failed",
              reason: String(error?.code ?? error?.message ?? "generation_failed").slice(0, 200),
            });
            throw error;
          }
          if (!text) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "failed",
              reason: "invalid_generated_text",
            });
            return { status: "failed", reason: "invalid_generated_text" };
          }
          const latestConfig = await this.getConfig();
          const latestAutonomy = autonomyConfig(latestConfig);
          const latestWindow = await this.#windowState(latestConfig);
          const activity = await this.#activityState();
          const blockedReason =
            this.stopped
              ? "stopped"
              : readinessReason(latestConfig, latestAutonomy)
                ? readinessReason(latestConfig, latestAutonomy)
                : !latestWindow.awake
                  ? latestWindow.reason
                  : activity?.error
                    ? "activity_unavailable"
                    : activity?.mode === "takeover"
                      ? "takeover"
                      : null;
          if (blockedReason) {
            this.store.transition(dedupeKey, {
              from: "generating",
              to: "blocked",
              reason: blockedReason,
            });
            return { status: "blocked", reason: blockedReason };
          }
          if (scope) await scope.beforeSend();
          this.store.transition(dedupeKey, { from: "generating", to: "sending" });
          const attemptId = `qatt_${randomUUID()}`;
          this.store.attemptStart({
            id: attemptId,
            dedupeKey,
            transport: "native-onebot",
            startedAt: this.#nowMs(),
          });
          let publishResult;
          try {
            publishResult = await this.qzone.publish(text, {
              images: [],
              route: this.route,
            });
          } catch (error) {
            const code = String(error?.code ?? "QZONE_PUBLISH_FAILED");
            this.store.transition(dedupeKey, {
              from: "sending",
              to: "failed",
              reason: code.slice(0, 200),
            });
            this.store.attemptFinish(attemptId, {
              status: "failed",
              dispatched: null,
              errorCode: code,
              detail: safeError(error),
            });
            return { status: "failed", code };
          }
          const rawStatus = String(publishResult?.status ?? "failed");
          const status = PUBLISH_STATUSES.has(rawStatus) ? rawStatus : "failed";
          this.store.transition(dedupeKey, {
            from: "sending",
            to: status,
            reason: publishResult?.reason ?? null,
            providerId: publishResult?.providerId ?? null,
            recordId: publishResult?.recordId ?? null,
            result: publishResult ?? null,
            sentAt: status === "sent" ? this.#nowMs() : null,
          });
          this.store.attemptFinish(attemptId, {
            status,
            dispatched: status === "sent" || status === "unknown" ? 1 : null,
            providerId: publishResult?.providerId ?? null,
            detail: publishResult?.reason ?? null,
          });
          return { status };
    };
    try {
      result = await this.#runQzoneWork({
        producerId: "qzone-publish",
        context: {
          operation: "publish",
          dedupeKey,
          source: null,
          config,
          autonomy,
          materialVersion,
          slot,
          account,
        },
        workOptions,
        work,
      });
    } catch (error) {
      if (claimed) {
        const row = this.store.get(dedupeKey);
        if (row && ["pending", "generating", "sending"].includes(row.state)) {
          this.store.transition(dedupeKey, {
            from: row.state,
            to: isWorkBlock(error) ? "blocked" : "failed",
            reason: String(error?.code ?? error?.message ?? "work_failed").slice(0, 200),
          });
        }
      }
      result = { status: isWorkBlock(error) ? "blocked" : "failed" };
      this.logger?.debug?.("空间发布候选未执行", { message: safeError(error) });
    } finally {
      this.store.setSchedule({
        id,
        nextAt: this.#nowMs() + intervalMs,
        lastAt: this.#nowMs(),
        status: result?.status ?? "done",
      });
    }
    return result ?? { status: "failed" };
  }

  async #generatePublishText({ config, autonomy, scope }) {
    const current = this.now();
    let weather = null;
    if (typeof this.weather === "function") {
      try {
        weather = await this.weather({ fetchImpl: this.fetchImpl, now: () => current });
      } catch (error) {
        this.logger?.debug?.("空间发布天气读取失败", { message: safeError(error) });
      }
    }
    const environment = buildEnvironmentContext({
      weather,
      now: current,
      timeZone: this.timeZone || autonomy.timezone,
    });
    const persona = await loadPersonaSnapshot({
      config,
      warn: (message) => this.logger?.warn?.(message),
    });
    const chat = scope?.chat;
    if (typeof chat !== "function") throw new TypeError("stage3 scope.chat 不可用");
    const generated = await chat({
      config: config.ai,
      messages: [
        {
          role: "system",
          content: [
            persona.systemPrompt,
            `你的名字是${persona.name}。`,
            environment,
            "环境信息只作背景，不要机械复述时间或逐项播报天气。按时间自然写：中午可以问大家吃饭没，下午问上课/上班，晚上提醒早睡，深夜关心休息；天气只作为氛围或关心，不要编造未提供的天气。",
            "你正在为本人准备一条 QQ 空间动态；只返回正文，不虚构现实经历。",
          ].join("\n\n"),
        },
        { role: "user", content: autonomy.prompt },
      ],
      timeoutMs: 45_000,
    });
    const text = typeof generated?.content === "string" ? generated.content.trim() : "";
    if (!text || text.length > 5000) return null;
    return text;
  }

  async #activityState() {
    const activity = this.stage3?.activity;
    if (!activity || typeof activity.get !== "function") return null;
    try {
      const result = await activity.get(routeKey(this.route));
      if (!result?.ok) return { error: result?.code ?? "activity_unavailable" };
      return { mode: result.value?.mode ?? null };
    } catch (error) {
      return { error: safeError(error) };
    }
  }
}

export function createQzoneScenarioCoordinator(options) {
  return new QzoneScenarioCoordinator(options);
}
