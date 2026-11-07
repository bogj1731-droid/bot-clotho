/**
 * 稳定身份、归属历史、显式私聊共享与受限辅助资料。
 *
 * 身份键复用 core/keys 的 platform+namespace+externalId；Route 另含
 * botAccountId。身份不等于好友、路由或授权，本模块不直接修改名单、
 * 来源、memories 或 events 表。
 *
 * 公开方法均为 async，预期拒绝用 core/contracts 的 Result 返回。
 */
import { createHash, randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import { identityKey, routeKey } from "../core/keys.js";

const CONVERSATION_TYPES = new Set(["private", "group", "qzone_thread"]);
const DEFAULT_LEGACY_OPERATION = "legacy-identity-links-v1";
const LEGACY_PLATFORMS = new Set(["qq", "onebot"]);
const LEGACY_NAMESPACE = "default";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isUtcMillis(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function digestJson(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function validateRef(ref) {
  if (!isRecord(ref)) {
    return fail("INVALID_REF", "identity ref 必须是普通对象");
  }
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
  if (!isRecord(route)) {
    return fail("INVALID_ROUTE", "route 必须是普通对象");
  }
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
    return fail(
      "INVALID_ROUTE",
      "route.conversationType 必须是 private、group 或 qzone_thread",
    );
  }
  return null;
}

function refTuple(ref) {
  return [ref.platform, ref.namespace, ref.externalId];
}

/**
 * 身份服务：解析、归属历史、合并/拆分、管理员旧映射、显式共享、辅助资料。
 */
export class IdentityService {
  #storage;
  #now;

  /**
   * @param {import("../storage/sqlite.js").SqliteStorage} storage 已初始化存储
   * @param {{now?: () => number}} [options]
   */
  constructor(storage, { now = Date.now } = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function" ||
      !storage.main
    ) {
      throw new TypeError("storage 必须是已初始化的 SqliteStorage");
    }
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    this.#storage = storage;
    this.#now = now;
  }

  /**
   * 供同模块的绑定服务共享同一存储句柄；不是业务 API。
   * @returns {import("../storage/sqlite.js").SqliteStorage}
   */
  get storage() {
    return this.#storage;
  }

  #nowMillis() {
    const value = this.#now();
    if (!isUtcMillis(value)) {
      throw new TypeError("now() 必须返回 UTC 毫秒的非负安全整数");
    }
    return value;
  }

  /**
   * 幂等解析平台引用；沿用既有 link ID，不重编号，不改 events.sender_link_id。
   * @param {{platform: string, namespace: string, externalId: string}} ref
   * @returns {Promise<import("../core/contracts.js").OkResult|import("../core/contracts.js").FailResult>}
   */
  async resolve(ref) {
    const invalid = validateRef(ref);
    if (invalid) return invalid;
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => ok(this.#resolveSync(db, ref))),
    );
  }

  #resolveSync(db, ref) {
    const key = identityKey(ref);
    let link = db
      .prepare(
        `SELECT id, identity_id, version, status
           FROM platform_links
          WHERE platform = ? AND namespace = ? AND external_id = ?`,
      )
      .get(...refTuple(ref));
    const now = this.#nowMillis();
    if (!link) {
      db.prepare(
        `INSERT INTO identities (id, created_at, status, version)
         VALUES (?, ?, 'active', 1)
         ON CONFLICT DO NOTHING`,
      ).run(key, now);
      db.prepare(
        `INSERT INTO platform_links (
           id, platform, namespace, external_id, identity_id, version, status
         ) VALUES (?, ?, ?, ?, ?, 1, 'active')`,
      ).run(key, ref.platform, ref.namespace, ref.externalId, key);
      db.prepare(
        `INSERT INTO identity_link_history (
           link_id, identity_id, valid_from, valid_to, operation_id, source
         ) VALUES (?, ?, ?, NULL, 'identity:resolve', 'system')`,
      ).run(key, key, now);
      link = db
        .prepare(
          `SELECT id, identity_id, version, status
             FROM platform_links WHERE id = ?`,
        )
        .get(key);
    }
    const identity = db
      .prepare("SELECT version, status FROM identities WHERE id = ?")
      .get(link.identity_id);
    if (!identity) {
      throw new Error("platform_links 指向不存在的 identity");
    }
    return {
      identityId: link.identity_id,
      linkId: link.id,
      identityVersion: identity.version,
      linkVersion: link.version,
    };
  }

  /**
   * @param {string} identityId
   */
  async getLinks(identityId) {
    if (!isNonEmptyString(identityId)) {
      return fail("INVALID_IDENTITY", "identityId 必须是非空字符串");
    }
    const identity = this.#storage.main
      .prepare("SELECT id, version, status FROM identities WHERE id = ?")
      .get(identityId);
    if (!identity) {
      return fail("IDENTITY_NOT_FOUND", "身份不存在");
    }
    const rows = this.#storage.main
      .prepare(
        `SELECT id, platform, namespace, external_id, version, status
           FROM platform_links
          WHERE identity_id = ?
          ORDER BY platform, namespace, external_id, id`,
      )
      .all(identityId);
    return ok({
      identityId: identity.id,
      identityVersion: identity.version,
      status: identity.status,
      links: rows.map((row) => ({
        linkId: row.id,
        ref: {
          platform: row.platform,
          namespace: row.namespace,
          externalId: row.external_id,
        },
        version: row.version,
        status: row.status,
      })),
    });
  }

  /**
   * 合并多个 link 的归属；只追加归属历史，不改原事件，不增加共享。
   * 相同 operationId 重放返回同一结果，不同载荷明确冲突。
   * @param {string[]} linkIds
   * @param {{operationId?: string, reason?: string}} [options]
   */
  async merge(linkIds, { operationId, reason = "admin" } = {}) {
    if (!Array.isArray(linkIds) || linkIds.length < 2) {
      return fail("INVALID_LINKS", "merge 至少需要两个 link");
    }
    if (linkIds.some((value) => !isNonEmptyString(value))) {
      return fail("INVALID_LINKS", "linkIds 必须是非空字符串数组");
    }
    const ids = [...new Set(linkIds)];
    if (ids.length < 2) {
      return fail("INVALID_LINKS", "merge 至少需要两个不同的 link");
    }
    if (!isNonEmptyString(reason)) {
      return fail("INVALID_OPERATION", "reason 必须是非空字符串");
    }
    const opId = operationId === undefined ? `merge:${randomUUID()}` : operationId;
    if (!isNonEmptyString(opId)) {
      return fail("INVALID_OPERATION", "operationId 必须是非空字符串");
    }
    const payloadDigest = digestJson({
      kind: "merge",
      linkIds: [...ids].sort(),
      reason,
    });
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) =>
        this.#mergeSync(db, ids, opId, reason, payloadDigest),
      ),
    );
  }

  #mergeSync(db, linkIds, operationId, reason, payloadDigest) {
    const existing = db
      .prepare("SELECT * FROM identity_operations WHERE operation_id = ?")
      .get(operationId);
    if (existing) {
      if (
        existing.kind !== "merge" ||
        existing.payload_digest !== payloadDigest
      ) {
        return fail("OP_CONFLICT", "operationId 已用于不同的合并请求");
      }
      return ok(JSON.parse(existing.result_json));
    }

    const links = linkIds.map((id) =>
      db
        .prepare(
          `SELECT id, identity_id, version, status
             FROM platform_links WHERE id = ?`,
        )
        .get(id),
    );
    if (links.some((link) => !link)) {
      return fail("LINK_NOT_FOUND", "存在无效 link");
    }
    if (links.some((link) => link.status !== "active")) {
      return fail("LINK_INACTIVE", "存在非 active link");
    }

    const identityIds = [...new Set(links.map((link) => link.identity_id))];
    const identities = identityIds.map((id) =>
      db
        .prepare("SELECT id, created_at, version, status FROM identities WHERE id = ?")
        .get(id),
    );
    if (identities.some((identity) => !identity)) {
      return fail("IDENTITY_NOT_FOUND", "link 指向不存在的身份");
    }

    if (identities.length === 1) {
      const result = {
        identityId: identities[0].id,
        identityVersion: identities[0].version,
        affectedLinkIds: [...linkIds],
      };
      db.prepare(
        `INSERT INTO identity_operations (
           operation_id, kind, payload_digest, result_json, created_at
         ) VALUES (?, 'merge', ?, ?, ?)`,
      ).run(operationId, payloadDigest, JSON.stringify(result), this.#nowMillis());
      return ok(result);
    }

    const target = [...identities].sort((a, b) => {
      if (a.created_at !== b.created_at) return a.created_at - b.created_at;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })[0];
    const now = this.#nowMillis();

    for (const link of links) {
      if (link.identity_id === target.id) continue;
      db.prepare(
        `UPDATE identity_link_history
            SET valid_to = ?
          WHERE link_id = ? AND valid_to IS NULL`,
      ).run(now, link.id);
      db.prepare(
        `INSERT INTO identity_link_history (
           link_id, identity_id, valid_from, valid_to, operation_id, source
         ) VALUES (?, ?, ?, NULL, ?, ?)`,
      ).run(link.id, target.id, now, operationId, reason);
      db.prepare(
        `UPDATE platform_links
            SET identity_id = ?, version = version + 1
          WHERE id = ?`,
      ).run(target.id, link.id);
    }

    db.prepare(
      "UPDATE identities SET version = version + 1 WHERE id = ?",
    ).run(target.id);

    for (const identity of identities) {
      if (identity.id === target.id) continue;
      db.prepare(
        "UPDATE identities SET version = version + 1 WHERE id = ?",
      ).run(identity.id);
      const remaining = db
        .prepare(
          "SELECT COUNT(*) AS count FROM platform_links WHERE identity_id = ?",
        )
        .get(identity.id).count;
      if (remaining === 0) {
        db.prepare(
          "UPDATE identities SET status = 'merged' WHERE id = ?",
        ).run(identity.id);
        db.prepare(
          "DELETE FROM identity_private_shares WHERE identity_id = ?",
        ).run(identity.id);
      }
    }

    const targetVersion = db
      .prepare("SELECT version FROM identities WHERE id = ?")
      .get(target.id).version;
    const result = {
      identityId: target.id,
      identityVersion: targetVersion,
      affectedLinkIds: [...linkIds],
    };
    db.prepare(
      `INSERT INTO identity_operations (
         operation_id, kind, payload_digest, result_json, created_at
       ) VALUES (?, 'merge', ?, ?, ?)`,
    ).run(operationId, payloadDigest, JSON.stringify(result), now);
    return ok(result);
  }

  /**
   * 将单个 link 重归属到新身份；旧混合资料不搬，撤销相关显式共享并升版本。
   * @param {string} linkId
   * @param {{operationId?: string}} [options]
   */
  async split(linkId, { operationId } = {}) {
    if (!isNonEmptyString(linkId)) {
      return fail("INVALID_LINK", "linkId 必须是非空字符串");
    }
    const opId = operationId === undefined ? `split:${randomUUID()}` : operationId;
    if (!isNonEmptyString(opId)) {
      return fail("INVALID_OPERATION", "operationId 必须是非空字符串");
    }
    const payloadDigest = digestJson({ kind: "split", linkId });
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) =>
        this.#splitSync(db, linkId, opId, payloadDigest),
      ),
    );
  }

  #splitSync(db, linkId, operationId, payloadDigest) {
    const existing = db
      .prepare("SELECT * FROM identity_operations WHERE operation_id = ?")
      .get(operationId);
    if (existing) {
      if (existing.kind !== "split" || existing.payload_digest !== payloadDigest) {
        return fail("OP_CONFLICT", "operationId 已用于不同的拆分请求");
      }
      return ok(JSON.parse(existing.result_json));
    }

    const link = db
      .prepare(
        `SELECT id, platform, namespace, external_id, identity_id, version, status
           FROM platform_links WHERE id = ?`,
      )
      .get(linkId);
    if (!link) return fail("LINK_NOT_FOUND", "link 不存在");
    if (link.status !== "active") return fail("LINK_INACTIVE", "link 非 active");

    const now = this.#nowMillis();
    const newIdentityId = randomUUID();
    db.prepare(
      `INSERT INTO identities (id, created_at, status, version)
       VALUES (?, ?, 'active', 1)`,
    ).run(newIdentityId, now);
    db.prepare(
      `UPDATE identity_link_history
          SET valid_to = ?
        WHERE link_id = ? AND valid_to IS NULL`,
    ).run(now, link.id);
    db.prepare(
      `INSERT INTO identity_link_history (
         link_id, identity_id, valid_from, valid_to, operation_id, source
       ) VALUES (?, ?, ?, NULL, ?, 'split')`,
    ).run(link.id, newIdentityId, now, operationId);
    db.prepare(
      `UPDATE platform_links
          SET identity_id = ?, version = version + 1
        WHERE id = ?`,
    ).run(newIdentityId, link.id);
    db.prepare(
      "UPDATE identities SET version = version + 1 WHERE id = ?",
    ).run(link.identity_id);

    db.prepare(
      `DELETE FROM identity_private_shares
        WHERE identity_id = ? AND route_id IN (
          SELECT id FROM routes
           WHERE kind = 'private'
             AND platform = ? AND namespace = ? AND external_id = ?
        )`,
    ).run(link.identity_id, link.platform, link.namespace, link.external_id);

    const remaining = db
      .prepare("SELECT COUNT(*) AS count FROM platform_links WHERE identity_id = ?")
      .get(link.identity_id).count;
    if (remaining === 0) {
      db.prepare("UPDATE identities SET status = 'merged' WHERE id = ?").run(
        link.identity_id,
      );
      db.prepare(
        "DELETE FROM identity_private_shares WHERE identity_id = ?",
      ).run(link.identity_id);
    }

    const result = {
      identityId: newIdentityId,
      identityVersion: 1,
      affectedLinkIds: [link.id],
    };
    db.prepare(
      `INSERT INTO identity_operations (
         operation_id, kind, payload_digest, result_json, created_at
       ) VALUES (?, 'split', ?, ?, ?)`,
    ).run(operationId, payloadDigest, JSON.stringify(result), now);
    return ok(result);
  }

  /**
   * 显式设置该身份可共享的私聊 route 集合；只接受已证明属于该身份的路由。
   * @param {string} identityId
   * @param {string[]} routeIds
   * @param {{operationId?: string}} [options]
   */
  async setSharing(identityId, routeIds, { operationId } = {}) {
    if (!isNonEmptyString(identityId)) {
      return fail("INVALID_IDENTITY", "identityId 必须是非空字符串");
    }
    if (!Array.isArray(routeIds) || routeIds.some((id) => !isNonEmptyString(id))) {
      return fail("INVALID_SHARING", "routeIds 必须是非空字符串数组");
    }
    const opId = operationId === undefined ? null : operationId;
    if (opId !== null && !isNonEmptyString(opId)) {
      return fail("INVALID_OPERATION", "operationId 必须是非空字符串");
    }
    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) =>
        this.#setSharingSync(db, identityId, [...new Set(routeIds)], opId),
      ),
    );
  }

  #setSharingSync(db, identityId, routeIds, operationId) {
    const identity = db
      .prepare("SELECT version FROM identities WHERE id = ?")
      .get(identityId);
    if (!identity) return fail("IDENTITY_NOT_FOUND", "身份不存在");

    for (const routeId of routeIds) {
      const route = db
        .prepare(
          `SELECT id, platform, namespace, external_id, kind
             FROM routes WHERE id = ?`,
        )
        .get(routeId);
      if (!route) return fail("ROUTE_NOT_FOUND", "共享路由不存在");
      if (route.kind !== "private") {
        return fail("ROUTE_NOT_SHAREABLE", "只允许显式共享私聊路由");
      }
      const owned = db
        .prepare(
          `SELECT 1 AS present FROM platform_links
            WHERE identity_id = ? AND platform = ? AND namespace = ? AND external_id = ?`,
        )
        .get(identityId, route.platform, route.namespace, route.external_id);
      if (!owned) {
        return fail("ROUTE_NOT_OWNED", "路由未证明属于该身份");
      }
    }

    const current = db
      .prepare(
        "SELECT route_id FROM identity_private_shares WHERE identity_id = ?",
      )
      .all(identityId)
      .map((row) => row.route_id);
    const requested = new Set(routeIds);
    const changed =
      current.length !== requested.size ||
      current.some((routeId) => !requested.has(routeId));

    db.prepare(
      "DELETE FROM identity_private_shares WHERE identity_id = ?",
    ).run(identityId);
    const now = this.#nowMillis();
    const insert = db.prepare(
      `INSERT INTO identity_private_shares (
         identity_id, route_id, operation_id, created_at
       ) VALUES (?, ?, ?, ?)`,
    );
    for (const routeId of routeIds) {
      insert.run(identityId, routeId, operationId, now);
    }
    if (changed) {
      db.prepare(
        "UPDATE identities SET version = version + 1 WHERE id = ?",
      ).run(identityId);
    }
    const version = db
      .prepare("SELECT version FROM identities WHERE id = ?")
      .get(identityId).version;
    return ok({
      identityId,
      routeIds: [...requested].sort(),
      identityVersion: version,
    });
  }

  /**
   * @param {string} identityId
   */
  async getSharing(identityId) {
    if (!isNonEmptyString(identityId)) {
      return fail("INVALID_IDENTITY", "identityId 必须是非空字符串");
    }
    const identity = this.#storage.main
      .prepare("SELECT version FROM identities WHERE id = ?")
      .get(identityId);
    if (!identity) return fail("IDENTITY_NOT_FOUND", "身份不存在");
    const routeIds = this.#storage.main
      .prepare(
        `SELECT route_id FROM identity_private_shares
          WHERE identity_id = ? ORDER BY route_id`,
      )
      .all(identityId)
      .map((row) => row.route_id);
    return ok({ identityId, routeIds, identityVersion: identity.version });
  }

  /**
   * 写入辅助资料；字段带来源/link/route/有效期，绝不写可信记忆。
   * @param {{platform: string, namespace: string, externalId: string}} ref
   * @param {{route?: object, fields: object, source: string, fetchedAt?: number, expiresAt?: number|null}} options
   */
  async upsertProfile(ref, options = {}) {
    const invalidRef = validateRef(ref);
    if (invalidRef) return invalidRef;
    if (!isRecord(options)) {
      return fail("INVALID_PROFILE", "辅助资料参数必须是对象");
    }
    const { route, fields, source } = options;
    if (route !== undefined && route !== null) {
      const invalidRoute = validateRoute(route);
      if (invalidRoute) return invalidRoute;
    }
    if (!isRecord(fields) || Object.keys(fields).length === 0) {
      return fail("INVALID_PROFILE", "fields 必须是非空普通对象");
    }
    if (!isNonEmptyString(source)) {
      return fail("INVALID_PROFILE", "source 必须是非空字符串");
    }
    const fetchedAt = options.fetchedAt === undefined ? this.#nowMillis() : options.fetchedAt;
    if (!isUtcMillis(fetchedAt)) {
      return fail("INVALID_PROFILE", "fetchedAt 必须是 UTC 毫秒");
    }
    const expiresAt = options.expiresAt === undefined ? null : options.expiresAt;
    if (expiresAt !== null && !isUtcMillis(expiresAt)) {
      return fail("INVALID_PROFILE", "expiresAt 必须是 UTC 毫秒或 null");
    }
    if (expiresAt !== null && expiresAt < fetchedAt) {
      return fail("INVALID_PROFILE", "expiresAt 不能早于 fetchedAt");
    }
    const scope = route ? routeKey(route) : "";
    const serialized = [];
    for (const [field, value] of Object.entries(fields)) {
      if (!isNonEmptyString(field)) {
        return fail("INVALID_PROFILE", "字段名必须是非空字符串");
      }
      let valueJson;
      try {
        valueJson = JSON.stringify(value);
      } catch {
        return fail("INVALID_PROFILE", `字段 ${field} 不可序列化`);
      }
      if (valueJson === undefined) {
        return fail("INVALID_PROFILE", `字段 ${field} 不可序列化`);
      }
      serialized.push([field, valueJson]);
    }

    const resolved = await this.resolve(ref);
    if (!resolved.ok) return resolved;

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const now = this.#nowMillis();
        const upsert = db.prepare(
          `INSERT INTO auxiliary_profiles (
             link_id, route_id, source_type, field, value_json,
             fetched_at, expires_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (link_id, route_id, source_type, field)
           DO UPDATE SET
             value_json = excluded.value_json,
             fetched_at = excluded.fetched_at,
             expires_at = excluded.expires_at,
             updated_at = excluded.updated_at`,
        );
        for (const [field, valueJson] of serialized) {
          upsert.run(
            resolved.value.linkId,
            scope,
            source,
            field,
            valueJson,
            fetchedAt,
            expiresAt,
            now,
          );
        }
        return ok({
          linkId: resolved.value.linkId,
          identityId: resolved.value.identityId,
          routeId: scope === "" ? null : scope,
          fields: serialized.map(([field]) => field),
          source,
          fetchedAt,
          expiresAt,
        });
      }),
    );
  }

  /**
   * 读取未过期的辅助资料；route 省略时只返回无路由范围的字段。
   * @param {{platform: string, namespace: string, externalId: string}} ref
   * @param {{route?: object, now?: number}} [options]
   */
  async getProfiles(ref, options = {}) {
    const invalidRef = validateRef(ref);
    if (invalidRef) return invalidRef;
    if (!isRecord(options)) {
      return fail("INVALID_PROFILE", "辅助资料参数必须是对象");
    }
    const { route } = options;
    if (route !== undefined && route !== null) {
      const invalidRoute = validateRoute(route);
      if (invalidRoute) return invalidRoute;
    }
    const now = options.now === undefined ? this.#nowMillis() : options.now;
    if (!isUtcMillis(now)) {
      return fail("INVALID_PROFILE", "now 必须是 UTC 毫秒");
    }
    const scope = route ? routeKey(route) : "";
    const link = this.#storage.main
      .prepare(
        `SELECT id, identity_id FROM platform_links
          WHERE platform = ? AND namespace = ? AND external_id = ?`,
      )
      .get(...refTuple(ref));
    if (!link) {
      return ok({
        linkId: null,
        identityId: null,
        routeId: scope === "" ? null : scope,
        fields: [],
      });
    }

    const params = [link.id, now];
    let sql = `SELECT field, value_json, source_type, route_id, fetched_at, expires_at
                 FROM auxiliary_profiles
                WHERE link_id = ? AND (expires_at IS NULL OR expires_at > ?)`;
    if (scope === "") {
      sql += " AND route_id = ''";
    } else {
      sql += " AND (route_id = ? OR route_id = '')";
      params.push(scope);
    }
    sql += " ORDER BY (route_id = '') ASC, updated_at DESC, field ASC";
    const rows = this.#storage.main.prepare(sql).all(...params);
    const byField = new Map();
    for (const row of rows) {
      if (byField.has(row.field)) continue;
      let value;
      try {
        value = JSON.parse(row.value_json);
      } catch {
        continue;
      }
      byField.set(row.field, {
        field: row.field,
        value,
        source: row.source_type,
        linkId: link.id,
        routeId: row.route_id === "" ? null : row.route_id,
        fetchedAt: row.fetched_at,
        expiresAt: row.expires_at,
      });
    }
    return ok({
      linkId: link.id,
      identityId: link.identity_id,
      routeId: scope === "" ? null : scope,
      fields: [...byField.values()],
    });
  }

  /**
   * 导入旧 channel:userId => alias 管理员映射；仅 qq/onebot + default namespace。
   * 同一 alias 的多个平台引用归入同一身份（管理员映射，不伪造双端确认）。
   * @param {Record<string, string>} mapping
   * @param {{operationId?: string}} [options]
   */
  async importLegacy(mapping, { operationId = DEFAULT_LEGACY_OPERATION } = {}) {
    if (!isRecord(mapping)) {
      return fail("INVALID_MAPPING", "mapping 必须是普通对象");
    }
    if (!isNonEmptyString(operationId)) {
      return fail("INVALID_OPERATION", "operationId 必须是非空字符串");
    }
    const entries = Object.entries(mapping).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const payloadDigest = digestJson({ kind: "import-legacy", entries });

    const existing = this.#storage.main
      .prepare("SELECT * FROM identity_operations WHERE operation_id = ?")
      .get(operationId);
    if (existing) {
      if (
        existing.kind !== "import-legacy" ||
        existing.payload_digest !== payloadDigest
      ) {
        return fail("OP_CONFLICT", "operationId 已用于不同的旧映射");
      }
      return ok(JSON.parse(existing.result_json));
    }

    const restricted = [];
    const accepted = [];
    for (const [key, alias] of entries) {
      const parsed = this.#parseLegacyKey(key);
      if (!parsed.ok) {
        restricted.push({ key, reason: parsed.code });
        continue;
      }
      if (!isNonEmptyString(alias)) {
        restricted.push({ key, reason: "empty-alias" });
        continue;
      }
      const resolved = await this.resolve(parsed.value);
      if (!resolved.ok) {
        restricted.push({ key, reason: resolved.code });
        continue;
      }
      accepted.push({
        key,
        alias,
        ref: parsed.value,
        linkId: resolved.value.linkId,
      });
    }

    const byAlias = new Map();
    for (const entry of accepted) {
      if (!byAlias.has(entry.alias)) byAlias.set(entry.alias, []);
      byAlias.get(entry.alias).push(entry);
    }

    const aliasWrites = [];
    for (const [alias, rows] of byAlias) {
      const existingLinks = this.#storage.main
        .prepare("SELECT link_id FROM identity_aliases WHERE alias = ?")
        .all(alias)
        .map((row) => row.link_id);
      const linkIds = [...new Set([...existingLinks, ...rows.map((row) => row.linkId)])];
      let identityId = null;
      if (linkIds.length > 1) {
        const merged = await this.merge(linkIds, {
          operationId: `legacy:${operationId}:${alias}`,
          reason: "legacy-admin",
        });
        if (!merged.ok) {
          for (const row of rows) {
            restricted.push({ key: row.key, reason: merged.code });
          }
          continue;
        }
        identityId = merged.value.identityId;
      } else {
        const link = this.#storage.main
          .prepare("SELECT identity_id FROM platform_links WHERE id = ?")
          .get(linkIds[0]);
        identityId = link ? link.identity_id : null;
      }
      if (identityId === null) {
        for (const row of rows) {
          restricted.push({ key: row.key, reason: "link-not-found" });
        }
        continue;
      }
      for (const row of rows) {
        aliasWrites.push({ ...row, identityId });
      }
    }

    const imported = aliasWrites.length;
    const result = {
      operationId,
      imported,
      aliases: new Set(aliasWrites.map((row) => row.alias)).size,
      linkIds: [...new Set(aliasWrites.map((row) => row.linkId))],
      restricted,
    };

    return this.#storage.withWriteBarrier(() =>
      this.#storage.transaction((db) => {
        const now = this.#nowMillis();
        const insert = db.prepare(
          `INSERT INTO identity_aliases (
             alias, link_id, identity_id, platform, namespace, external_id,
             source, operation_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'legacy-admin', ?, ?)
           ON CONFLICT (alias, link_id) DO UPDATE SET
             identity_id = excluded.identity_id,
             operation_id = excluded.operation_id`,
        );
        for (const row of aliasWrites) {
          insert.run(
            row.alias,
            row.linkId,
            row.identityId,
            row.ref.platform,
            row.ref.namespace,
            row.ref.externalId,
            operationId,
            now,
          );
        }
        db.prepare(
          `INSERT INTO identity_operations (
             operation_id, kind, payload_digest, result_json, created_at
           ) VALUES (?, 'import-legacy', ?, ?, ?)`,
        ).run(operationId, payloadDigest, JSON.stringify(result), now);
        return ok(result);
      }),
    );
  }

  #parseLegacyKey(key) {
    const index = typeof key === "string" ? key.indexOf(":") : -1;
    if (index <= 0 || index >= key.length - 1) {
      return fail("invalid-key", "旧映射键必须是 channel:userId");
    }
    const channel = key.slice(0, index);
    const externalId = key.slice(index + 1);
    if (!LEGACY_PLATFORMS.has(channel)) {
      return fail("unsupported-channel", "只支持 qq/onebot 旧通道");
    }
    if (!isNonEmptyString(externalId)) {
      return fail("invalid-key", "userId 必须非空");
    }
    return ok({
      platform: channel,
      namespace: LEGACY_NAMESPACE,
      externalId,
    });
  }
}
