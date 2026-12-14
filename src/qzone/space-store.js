// T10 / A10: 空间增量 SQLite 仓储。
//
// 边界：
// - 只写本模块新增的游标/帖子/评论状态表，以及既有 013 迁移定义的
//   qzone_intents / qzone_attempts（与场景协调器共用同一权威，不新建第二套意图表）。
// - 不存帖子/评论正文、草稿、Cookie 或账号凭据；只存稳定 locator、受众版本、
//   决策、状态与协议回执摘要。
// - 同步 API，调用方（QzoneSpaceService）按账号串行化，避免同一事件的
//   claim/transition 被并发打断。
export const QZONE_SPACE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS qzone_feed_cursor (
  account_id TEXT NOT NULL,
  feed_kind TEXT NOT NULL,
  target_key TEXT NOT NULL,
  cursor TEXT,
  initialized_at INTEGER NOT NULL,
  last_poll_at INTEGER,
  last_success_at INTEGER,
  PRIMARY KEY (account_id, feed_kind, target_key)
);

CREATE TABLE IF NOT EXISTS qzone_post_state (
  account_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  posted_at INTEGER,
  audience_rev TEXT,
  audience_kind TEXT,
  like_decision TEXT,
  like_decision_reason TEXT,
  like_state TEXT NOT NULL DEFAULT 'none',
  like_reason TEXT,
  like_intent_key TEXT,
  last_checked_at INTEGER,
  PRIMARY KEY (account_id, owner_id, post_id)
);
CREATE INDEX IF NOT EXISTS idx_qzone_post_state_decision
  ON qzone_post_state (account_id, like_decision, like_state);

CREATE TABLE IF NOT EXISTS qzone_comment_state (
  account_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  post_id TEXT NOT NULL,
  comment_id TEXT NOT NULL,
  parent_comment_id TEXT,
  root_comment_id TEXT,
  author_id TEXT,
  first_seen INTEGER NOT NULL,
  created_at INTEGER,
  audience_rev TEXT,
  decision TEXT,
  state TEXT NOT NULL DEFAULT 'seen',
  reason TEXT,
  intent_key TEXT,
  last_checked_at INTEGER,
  PRIMARY KEY (account_id, owner_id, post_id, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_qzone_comment_state_state
  ON qzone_comment_state (account_id, state);
`;

const POST_FIELDS = Object.freeze([
  "posted_at",
  "audience_rev",
  "audience_kind",
  "like_decision",
  "like_decision_reason",
  "like_state",
  "like_reason",
  "like_intent_key",
  "last_checked_at",
]);

const COMMENT_FIELDS = Object.freeze([
  "parent_comment_id",
  "root_comment_id",
  "audience_rev",
  "decision",
  "state",
  "reason",
  "intent_key",
  "last_checked_at",
]);

function isUniqueViolation(error) {
  return /UNIQUE|PRIMARY KEY/i.test(String(error?.message ?? error));
}

function boundedString(value, max = 500) {
  if (value === undefined || value === null) return null;
  return String(value).slice(0, max);
}

export class QzoneSpaceStore {
  constructor({ storage, now = () => Date.now() } = {}) {
    if (!storage?.main?.prepare) {
      throw new TypeError("QzoneSpaceStore 需要已初始化的 SqliteStorage");
    }
    if (typeof now !== "function") throw new TypeError("QzoneSpaceStore 的 now 必须是函数");
    this.storage = storage;
    this.now = now;
    this.schemaReady = false;
  }

  #db() {
    return this.storage.main;
  }

  #tableExists(name) {
    return Boolean(
      this.#db()
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(String(name)),
    );
  }

  ensureSchema() {
    if (this.schemaReady) return this;
    // 意图/尝试表由既有 013 迁移持有；必须复用，避免两套空间状态。
    if (!this.#tableExists("qzone_intents") || !this.#tableExists("qzone_attempts")) {
      throw new Error(
        "QzoneSpaceStore 需要既有 qzone_intents/qzone_attempts 表（013 迁移）",
      );
    }
    this.#db().exec(QZONE_SPACE_SCHEMA_SQL);
    this.schemaReady = true;
    return this;
  }

  // ----- 游标 -----

  getCursor(accountId, feedKind, targetKey) {
    return (
      this.#db()
        .prepare(
          `SELECT * FROM qzone_feed_cursor
            WHERE account_id = ? AND feed_kind = ? AND target_key = ?`,
        )
        .get(String(accountId), String(feedKind), String(targetKey)) ?? null
    );
  }

  insertCursorIfAbsent({ accountId, feedKind, targetKey, initializedAt }) {
    const current = this.now();
    this.#db()
      .prepare(
        `INSERT OR IGNORE INTO qzone_feed_cursor
          (account_id, feed_kind, target_key, cursor, initialized_at, last_poll_at, last_success_at)
         VALUES (?, ?, ?, NULL, ?, NULL, NULL)`,
      )
      .run(
        String(accountId),
        String(feedKind),
        String(targetKey),
        Number.isFinite(initializedAt) ? initializedAt : current,
      );
    return this.getCursor(accountId, feedKind, targetKey);
  }

  updateCursor({ accountId, feedKind, targetKey, cursor = null, lastPollAt = null, lastSuccessAt = null }) {
    this.#db()
      .prepare(
        `UPDATE qzone_feed_cursor
            SET cursor = ?, last_poll_at = ?, last_success_at = ?
          WHERE account_id = ? AND feed_kind = ? AND target_key = ?`,
      )
      .run(
        cursor === null || cursor === undefined ? null : String(cursor),
        lastPollAt,
        lastSuccessAt,
        String(accountId),
        String(feedKind),
        String(targetKey),
      );
    return this.getCursor(accountId, feedKind, targetKey);
  }

  // ----- 帖子状态 -----

  getPost(accountId, ownerId, postId) {
    return (
      this.#db()
        .prepare(
          `SELECT * FROM qzone_post_state
            WHERE account_id = ? AND owner_id = ? AND post_id = ?`,
        )
        .get(String(accountId), String(ownerId), String(postId)) ?? null
    );
  }

  insertPostIfAbsent({
    accountId,
    ownerId,
    postId,
    firstSeen,
    postedAt = null,
    audienceRev = null,
    audienceKind = null,
    likeDecision = null,
    likeDecisionReason = null,
    likeState = "none",
    likeReason = null,
    lastCheckedAt = null,
  }) {
    const current = this.now();
    const existed = this.getPost(accountId, ownerId, postId) !== null;
    try {
      this.#db()
        .prepare(
          `INSERT OR IGNORE INTO qzone_post_state
            (account_id, owner_id, post_id, first_seen, posted_at, audience_rev,
             audience_kind, like_decision, like_decision_reason, like_state,
             like_reason, like_intent_key, last_checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(
          String(accountId),
          String(ownerId),
          String(postId),
          firstSeen ?? current,
          postedAt ?? null,
          audienceRev ?? null,
          audienceKind ?? null,
          likeDecision ?? null,
          boundedString(likeDecisionReason, 120),
          String(likeState ?? "none"),
          boundedString(likeReason, 200),
          lastCheckedAt ?? current,
        );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const post = this.getPost(accountId, ownerId, postId);
    return { created: !existed && Boolean(post), post };
  }

  updatePost(accountId, ownerId, postId, fields = {}) {
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!POST_FIELDS.includes(key)) throw new TypeError(`未知帖子状态字段：${key}`);
      sets.push(`${key} = ?`);
      values.push(
        key === "like_decision_reason" || key === "like_reason"
          ? boundedString(value, 200)
          : value,
      );
    }
    if (sets.length > 0) {
      values.push(String(accountId), String(ownerId), String(postId));
      this.#db()
        .prepare(
          `UPDATE qzone_post_state SET ${sets.join(", ")}
            WHERE account_id = ? AND owner_id = ? AND post_id = ?`,
        )
        .run(...values);
    }
    return this.getPost(accountId, ownerId, postId);
  }

  // ----- 评论状态 -----

  getComment(accountId, ownerId, postId, commentId) {
    return (
      this.#db()
        .prepare(
          `SELECT * FROM qzone_comment_state
            WHERE account_id = ? AND owner_id = ? AND post_id = ? AND comment_id = ?`,
        )
        .get(String(accountId), String(ownerId), String(postId), String(commentId)) ?? null
    );
  }

  insertCommentIfAbsent({
    accountId,
    ownerId,
    postId,
    commentId,
    parentCommentId = null,
    rootCommentId = null,
    authorId = null,
    firstSeen,
    createdAt = null,
    audienceRev = null,
    state = "seen",
    lastCheckedAt = null,
  }) {
    const current = this.now();
    const existed = this.getComment(accountId, ownerId, postId, commentId) !== null;
    try {
      this.#db()
        .prepare(
          `INSERT OR IGNORE INTO qzone_comment_state
            (account_id, owner_id, post_id, comment_id, parent_comment_id,
             root_comment_id, author_id, first_seen, created_at, audience_rev,
             decision, state, reason, intent_key, last_checked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?)`,
        )
        .run(
          String(accountId),
          String(ownerId),
          String(postId),
          String(commentId),
          parentCommentId === null ? null : String(parentCommentId),
          rootCommentId === null ? null : String(rootCommentId),
          authorId === null ? null : String(authorId),
          firstSeen ?? current,
          createdAt ?? null,
          audienceRev ?? null,
          String(state ?? "seen"),
          lastCheckedAt ?? current,
        );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const comment = this.getComment(accountId, ownerId, postId, commentId);
    return { created: !existed && Boolean(comment), comment };
  }

  updateComment(accountId, ownerId, postId, commentId, fields = {}) {
    const sets = [];
    const values = [];
    for (const [key, value] of Object.entries(fields)) {
      if (!COMMENT_FIELDS.includes(key)) throw new TypeError(`未知评论状态字段：${key}`);
      sets.push(`${key} = ?`);
      values.push(key === "reason" ? boundedString(value, 200) : value);
    }
    if (sets.length > 0) {
      values.push(String(accountId), String(ownerId), String(postId), String(commentId));
      this.#db()
        .prepare(
          `UPDATE qzone_comment_state SET ${sets.join(", ")}
            WHERE account_id = ? AND owner_id = ? AND post_id = ? AND comment_id = ?`,
        )
        .run(...values);
    }
    return this.getComment(accountId, ownerId, postId, commentId);
  }

  // ----- 既有 qzone_intents / qzone_attempts（与场景协调器共用） -----

  getIntent(dedupeKey) {
    return (
      this.#db()
        .prepare("SELECT * FROM qzone_intents WHERE dedupe_key = ?")
        .get(String(dedupeKey)) ?? null
    );
  }

  claimIntent({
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
    const existing = this.getIntent(key);
    if (existing) return { created: false, intent: existing, duplicate: true };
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
          owner === null ? null : String(owner),
          postId === null ? null : String(postId),
          nodeId === null ? null : String(nodeId),
          parentId === null ? null : String(parentId),
          materialVersion === null ? null : String(materialVersion),
          String(state),
          boundedString(reason, 200),
          current,
          current,
          expiresAt,
        );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      return { created: false, intent: this.getIntent(key), duplicate: true };
    }
    return { created: true, intent: this.getIntent(key) };
  }

  transitionIntent(
    dedupeKey,
    { from = null, to, reason, providerId, recordId, result, sentAt, expiresAt } = {},
  ) {
    const sets = ["state = ?", "updated_at = ?"];
    const values = [String(to), this.now()];
    if (reason !== undefined) {
      sets.push("reason = ?");
      values.push(boundedString(reason, 500));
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
    const info = this.#db().prepare(sql).run(...values);
    return { ok: Number(info.changes) > 0, intent: this.getIntent(dedupeKey) };
  }

  countRecentSent({ account, action, since }) {
    const row = this.#db()
      .prepare(
        `SELECT COUNT(*) AS total FROM qzone_intents
          WHERE account = ? AND action = ? AND state = 'sent'
            AND sent_at IS NOT NULL AND sent_at >= ?`,
      )
      .get(String(account), String(action), since);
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
      .run(String(id), String(dedupeKey), transport === null ? null : String(transport), startedAt);
  }

  attemptFinish(
    id,
    { status, dispatched = null, providerId = null, errorCode = null, detail = null, finishedAt = this.now() } = {},
  ) {
    this.#db()
      .prepare(
        `UPDATE qzone_attempts
            SET status = ?, dispatched = ?, provider_id = ?, error_code = ?,
                detail = ?, finished_at = ?
          WHERE id = ?`,
      )
      .run(
        status === undefined || status === null ? null : String(status),
        dispatched === null ? null : dispatched ? 1 : 0,
        providerId === null ? null : String(providerId),
        errorCode === null ? null : boundedString(errorCode, 200),
        detail === null ? null : boundedString(detail, 500),
        finishedAt,
        String(id),
      );
  }

  /**
   * 启动时只收敛本模块的 qzone_space:* 意图，绝不改写其他场景（评论/发布）
   * 留下的 unknown/sent 事实；任何未完成调用收敛为 unknown，后续只读不重发。
   */
  recoverSpaceState(now = this.now()) {
    const db = this.#db();
    const intents = db
      .prepare(
        `UPDATE qzone_intents
            SET state = 'unknown', reason = COALESCE(reason, 'restart_interrupted'),
                updated_at = ?
          WHERE dedupe_key LIKE 'qzone_space:%'
            AND state IN ('generating', 'sending', 'accepted')`,
      )
      .run(now);
    const expired = db
      .prepare(
        `UPDATE qzone_intents
            SET state = 'expired', reason = COALESCE(reason, 'expired_before_restart'),
                updated_at = ?
          WHERE dedupe_key LIKE 'qzone_space:%'
            AND state = 'pending' AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .run(now, now);
    const likesCalling = db
      .prepare(
        `UPDATE qzone_post_state
            SET like_state = CASE (
                  SELECT i.state FROM qzone_intents i
                   WHERE i.dedupe_key = qzone_post_state.like_intent_key
                )
                  WHEN 'sent' THEN 'sent'
                  WHEN 'failed' THEN 'failed'
                  ELSE 'unknown'
                END,
                like_reason = COALESCE(like_reason, 'restart_reconciled'),
                last_checked_at = ?
          WHERE like_state = 'calling'`,
      )
      .run(now);
    const likesCandidate = db
      .prepare(
        `UPDATE qzone_post_state
            SET like_state = 'cancelled', like_reason = 'restart_before_call',
                last_checked_at = ?
          WHERE like_state = 'candidate'`,
      )
      .run(now);
    const commentsCalling = db
      .prepare(
        `UPDATE qzone_comment_state
            SET state = CASE (
                  SELECT i.state FROM qzone_intents i
                   WHERE i.dedupe_key = qzone_comment_state.intent_key
                )
                  WHEN 'sent' THEN 'sent'
                  WHEN 'failed' THEN 'failed'
                  ELSE 'unknown'
                END,
                reason = COALESCE(reason, 'restart_reconciled'),
                last_checked_at = ?
          WHERE state = 'calling'`,
      )
      .run(now);
    return {
      intentsUnknown: Number(intents.changes),
      intentsExpired: Number(expired.changes),
      likesUnknown: Number(likesCalling.changes),
      likesCancelled: Number(likesCandidate.changes),
      commentsUnknown: Number(commentsCalling.changes),
    };
  }

  /**
   * 睡眠/撤权等门在投递前关闭时，取消尚未调用的候选；不清除已 sent/unknown 的历史。
   */
  cancelCandidateLikes(accountId, reason = "cancelled_before_call", now = this.now()) {
    const info = this.#db()
      .prepare(
        `UPDATE qzone_post_state
            SET like_state = 'cancelled',
                like_reason = ?,
                last_checked_at = ?
          WHERE account_id = ? AND like_state = 'candidate'`,
      )
      .run(String(reason).slice(0, 200), now, String(accountId));
    return Number(info.changes ?? 0);
  }

  // ----- 状态查询（设置页展示用） -----

  postStats(accountId) {
    const db = this.#db();
    const totals = db
      .prepare(
        `SELECT
           COUNT(*) AS seen,
           SUM(CASE WHEN like_state = 'sent' THEN 1 ELSE 0 END) AS like_sent,
           SUM(CASE WHEN like_state = 'unknown' THEN 1 ELSE 0 END) AS like_unknown,
           SUM(CASE WHEN like_state = 'failed' THEN 1 ELSE 0 END) AS like_failed,
           SUM(CASE WHEN like_state = 'cancelled' THEN 1 ELSE 0 END) AS like_cancelled,
           SUM(CASE WHEN like_decision = 'skip' THEN 1 ELSE 0 END) AS like_skipped
         FROM qzone_post_state
         WHERE account_id = ?`,
      )
      .get(String(accountId));
    const reasons = db
      .prepare(
        `SELECT like_decision_reason AS reason, COUNT(*) AS total
           FROM qzone_post_state
          WHERE account_id = ? AND like_decision = 'skip'
          GROUP BY like_decision_reason
          ORDER BY total DESC, reason ASC`,
      )
      .all(String(accountId));
    return {
      seenPosts: Number(totals?.seen ?? 0),
      likeSent: Number(totals?.like_sent ?? 0),
      likeUnknown: Number(totals?.like_unknown ?? 0),
      likeFailed: Number(totals?.like_failed ?? 0),
      likeCancelled: Number(totals?.like_cancelled ?? 0),
      likeSkipped: Number(totals?.like_skipped ?? 0),
      skippedByReason: Object.fromEntries(
        reasons.map((row) => [String(row.reason ?? "unknown"), Number(row.total ?? 0)]),
      ),
    };
  }

  commentStats(accountId) {
    const rows = this.#db()
      .prepare(
        `SELECT state, COUNT(*) AS total
           FROM qzone_comment_state
          WHERE account_id = ?
          GROUP BY state`,
      )
      .all(String(accountId));
    const total = rows.reduce((sum, row) => sum + Number(row.total ?? 0), 0);
    return {
      seenComments: total,
      byState: Object.fromEntries(
        rows.map((row) => [String(row.state ?? "unknown"), Number(row.total ?? 0)]),
      ),
    };
  }
}
