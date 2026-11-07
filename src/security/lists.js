// 授权名单的持久实现：黑白名单独立开关、黑名单优先、平台原 ID 证据与权限版本。
//
// 边界（PRD A1）：
// - 黑白名单是两套独立开关；deny 命中优先于 allow；启用白名单但表为空时拒绝。
// - list_ref_evidence 保留平台原 ID 依据，绑定/解绑、身份拆分都不删除；identityId
//   只是辅助关联，不是名单依据本身。
// - 名单只是准入事实，不代表管理员权限，也不读取昵称/头像做猜测。
// - 所有写操作共用 SqliteStorage.withWriteBarrier，且只在同步事务内做查询；
//   事务中不 await，也不在屏障里再调用会取屏障的公共方法。
import { randomUUID } from "node:crypto";

import { fail, ok } from "../core/contracts.js";
import { identityKey } from "../core/keys.js";

const LIST_KINDS = Object.freeze(["allow", "deny"]);
const LEGACY_MARKER = "legacy_lists_v1";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function refKeyOf(ref) {
  return JSON.stringify([ref.platform, ref.namespace, ref.externalId]);
}

function compareRefs(a, b) {
  return (
    a.platform.localeCompare(b.platform) ||
    a.namespace.localeCompare(b.namespace) ||
    a.externalId.localeCompare(b.externalId)
  );
}

// 复用 core/keys 的 PlatformRef 校验，错误信息带上列表字段路径。
function normalizeRef(ref, path = "ref") {
  if (!isRecord(ref)) {
    throw new TypeError(`${path} 必须是普通对象`);
  }
  try {
    identityKey(ref);
  } catch (error) {
    throw new TypeError(`${path}: ${error.message}`);
  }
  return {
    platform: ref.platform,
    namespace: ref.namespace,
    externalId: ref.externalId,
  };
}

// 去重并按平台/namespace/externalId 排序，保证同一输入得到同一持久顺序。
function normalizeRefs(refs, path = "refs") {
  if (!Array.isArray(refs) || refs.length === 0) {
    throw new TypeError(`${path} 必须是非空数组`);
  }
  const byKey = new Map();
  for (const [index, ref] of refs.entries()) {
    const normalized = normalizeRef(ref, `${path}[${index}]`);
    byKey.set(refKeyOf(normalized), normalized);
  }
  return [...byKey.values()].sort(compareRefs);
}

function readPermissionVersion(db) {
  const row = db
    .prepare("SELECT value FROM list_meta WHERE key = 'permission_version'")
    .get();
  const version = row ? Number.parseInt(row.value, 10) : 0;
  return Number.isSafeInteger(version) && version >= 0 ? version : 0;
}

function bumpPermissionVersion(db, now) {
  const next = readPermissionVersion(db) + 1;
  db.prepare(
    "INSERT INTO list_meta (key, value, updated_at) VALUES ('permission_version', ?, ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(String(next), now);
  return next;
}

function readSetting(db, kind) {
  const row = db
    .prepare("SELECT enabled FROM list_settings WHERE list_kind = ?")
    .get(kind);
  return row ? row.enabled === 1 : false;
}

function hasSetting(db, kind) {
  const row = db
    .prepare("SELECT 1 AS present FROM list_settings WHERE list_kind = ?")
    .get(kind);
  return Boolean(row);
}

function writeSetting(db, kind, enabled, now) {
  db.prepare(
    "INSERT INTO list_settings (list_kind, enabled, updated_at) VALUES (?, ?, ?) " +
      "ON CONFLICT(list_kind) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
  ).run(kind, enabled ? 1 : 0, now);
}

function sameEntry(entry, input) {
  if (!entry) return false;
  if (
    entry.list !== input.list ||
    entry.identityId !== input.identityId ||
    entry.reason !== input.reason
  ) {
    return false;
  }
  if (entry.refs.length !== input.refs.length) return false;
  return input.refs.every(
    (ref, index) => refKeyOf(ref) === refKeyOf(entry.refs[index]),
  );
}

/**
 * 持久黑白名单服务。
 *
 * 所有公开方法都是 async Promise<Result<T>>；预期拒绝用 Result，程序错误
 * （例如存储未初始化）可抛异常。
 */
export class ListService {
  /**
   * @param {import("../storage/sqlite.js").SqliteStorage} storage
   * @param {{now?: () => number}} [options]
   */
  constructor(storage, { now = Date.now } = {}) {
    if (
      !storage ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("ListService 需要一个已初始化的 SqliteStorage");
    }
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    this.storage = storage;
    this.now = now;
  }

  get db() {
    const db = this.storage.main;
    if (!db) throw new Error("SQLite 主库尚未打开");
    return db;
  }

  /**
   * 读取当前名单状态。
   * @returns {Promise<{ok: true, value: {allowlist: object, denylist: object, permissionVersion: number}}>}
   */
  async getState() {
    return ok(this._readState(this.db));
  }

  /**
   * 只更新给出的开关；关闭名单保留 entries。无实际变化时不提升权限版本。
   * @param {{allowlist?: boolean, denylist?: boolean}} options
   * @param {{operationId?: string}} [control]
   */
  async setEnabled(options = {}, { operationId } = {}) {
    if (!isRecord(options)) {
      return fail("INVALID_ARGUMENT", "setEnabled 需要一个普通对象");
    }
    const request = {};
    for (const [field, kind] of [
      ["allowlist", "allow"],
      ["denylist", "deny"],
    ]) {
      const value = options[field];
      if (value === undefined) continue;
      if (typeof value !== "boolean") {
        return fail("INVALID_ARGUMENT", `${field} 必须是布尔值`);
      }
      request[kind] = value;
    }
    return this._mutate("set-enabled", operationId, request, (db, now) => {
      let changed = false;
      for (const [kind, value] of Object.entries(request)) {
        if (readSetting(db, kind) !== value) {
          writeSetting(db, kind, value, now);
          changed = true;
        }
      }
      if (changed) bumpPermissionVersion(db, now);
      return { changed, extra: {}, resultJson: {} };
    });
  }

  /**
   * 新增或更新名单条目。refs 是平台原 ID 证据，必须非空；identityId 只作辅助关联。
   * 同一 id 内容不变时不提升权限版本；新条目或内容变化提升一次。
   * @param {{id?: string|null, list: "allow"|"deny", identityId?: string|null, refs: object[], reason?: string}} options
   * @param {{operationId?: string}} [control]
   */
  async putEntry(options = {}, { operationId } = {}) {
    if (!isRecord(options)) {
      return fail("INVALID_ARGUMENT", "putEntry 需要一个普通对象");
    }
    const { id = null, list, identityId = null, refs, reason = "" } = options;
    if (!LIST_KINDS.includes(list)) {
      return fail("INVALID_ARGUMENT", "list 必须是 allow 或 deny");
    }
    if (id !== null && !isNonEmptyString(id)) {
      return fail("INVALID_ARGUMENT", "id 必须是非空字符串或 null");
    }
    if (identityId !== null && !isNonEmptyString(identityId)) {
      return fail("INVALID_ARGUMENT", "identityId 必须是非空字符串或 null");
    }
    if (typeof reason !== "string") {
      return fail("INVALID_ARGUMENT", "reason 必须是字符串");
    }
    let normalizedRefs;
    try {
      normalizedRefs = normalizeRefs(refs);
    } catch (error) {
      return fail("INVALID_ARGUMENT", error.message);
    }

    const entryId = id ?? `le_${randomUUID()}`;
    const request = {
      id,
      list,
      identityId,
      reason,
      refs: normalizedRefs,
    };
    return this._mutate("put-entry", operationId, request, (db, now) => {
      const existing = id === null ? null : this._findEntry(db, id);
      const input = { list, identityId, reason, refs: normalizedRefs };
      if (existing && sameEntry(existing, input)) {
        return {
          changed: false,
          extra: { entry: existing },
          resultJson: { entryId: existing.id },
        };
      }
      if (existing) {
        db.prepare(
          "UPDATE list_entries SET list_kind = ?, identity_id = ?, reason = ?, updated_at = ? WHERE id = ?",
        ).run(list, identityId, reason, now, id);
        db.prepare("DELETE FROM list_ref_evidence WHERE entry_id = ?").run(id);
      } else {
        db.prepare(
          "INSERT INTO list_entries (id, list_kind, identity_id, reason, created_at, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?)",
        ).run(entryId, list, identityId, reason, now, now);
      }
      const insertRef = db.prepare(
        "INSERT INTO list_ref_evidence (entry_id, platform, namespace, external_id, created_at) " +
          "VALUES (?, ?, ?, ?, ?)",
      );
      for (const ref of normalizedRefs) {
        insertRef.run(entryId, ref.platform, ref.namespace, ref.externalId, now);
      }
      bumpPermissionVersion(db, now);
      return {
        changed: true,
        extra: { entry: this._findEntry(db, entryId) },
        resultJson: { entryId },
      };
    });
  }

  /**
   * 删除条目；不存在时是幂等空操作，不提升权限版本。
   * @param {string} id
   * @param {{operationId?: string}} [control]
   */
  async removeEntry(id, { operationId } = {}) {
    if (!isNonEmptyString(id)) {
      return fail("INVALID_ARGUMENT", "id 必须是非空字符串");
    }
    return this._mutate("remove-entry", operationId, { id }, (db, now) => {
      const existing = this._findEntry(db, id);
      if (!existing) {
        return {
          changed: false,
          extra: { removed: false },
          resultJson: { removed: false },
        };
      }
      db.prepare("DELETE FROM list_ref_evidence WHERE entry_id = ?").run(id);
      db.prepare("DELETE FROM list_entries WHERE id = ?").run(id);
      bumpPermissionVersion(db, now);
      return {
        changed: true,
        extra: { removed: true },
        resultJson: { removed: true },
      };
    });
  }

  /**
   * 按身份或平台引用判定准入。deny 命中优先；启用空 allow 拒绝；两表都关闭时允许。
   * @param {{identityId?: string|null, ref?: object|null}} query
   * @returns {Promise<{ok: true, value: {allowed: boolean, reason: string, permissionVersion: number, matchedAllowIds: string[], matchedDenyIds: string[]}}>}
   */
  async evaluate(query = {}) {
    if (!isRecord(query)) {
      return fail("INVALID_ARGUMENT", "evaluate 需要一个普通对象");
    }
    const identityId = query.identityId ?? null;
    if (identityId !== null && !isNonEmptyString(identityId)) {
      return fail("INVALID_ARGUMENT", "identityId 必须是非空字符串或 null");
    }
    let ref = null;
    if (query.ref !== null && query.ref !== undefined) {
      try {
        ref = normalizeRef(query.ref);
      } catch (error) {
        return fail("INVALID_ARGUMENT", error.message);
      }
    }
    if (identityId === null && ref === null) {
      return fail("INVALID_ARGUMENT", "evaluate 至少需要 identityId 或 ref");
    }

    const state = this._readState(this.db);
    const matches = (entry) => {
      if (identityId !== null && entry.identityId === identityId) return true;
      if (ref === null) return false;
      const wanted = refKeyOf(ref);
      return entry.refs.some((candidate) => refKeyOf(candidate) === wanted);
    };

    const matchedDenyIds = state.denylist.enabled
      ? state.denylist.entries.filter(matches).map((entry) => entry.id)
      : [];
    if (matchedDenyIds.length > 0) {
      return ok({
        allowed: false,
        reason: "denylist_match",
        permissionVersion: state.permissionVersion,
        matchedAllowIds: [],
        matchedDenyIds,
      });
    }

    const matchedAllowIds = state.allowlist.enabled
      ? state.allowlist.entries.filter(matches).map((entry) => entry.id)
      : [];
    if (!state.allowlist.enabled) {
      return ok({
        allowed: true,
        reason: state.denylist.enabled ? "denylist_miss" : "lists_disabled",
        permissionVersion: state.permissionVersion,
        matchedAllowIds: [],
        matchedDenyIds: [],
      });
    }
    if (state.allowlist.entries.length === 0) {
      return ok({
        allowed: false,
        reason: "allowlist_empty",
        permissionVersion: state.permissionVersion,
        matchedAllowIds: [],
        matchedDenyIds: [],
      });
    }
    if (matchedAllowIds.length > 0) {
      return ok({
        allowed: true,
        reason: "allowlist_match",
        permissionVersion: state.permissionVersion,
        matchedAllowIds,
        matchedDenyIds: [],
      });
    }
    return ok({
      allowed: false,
      reason: "allowlist_miss",
      permissionVersion: state.permissionVersion,
      matchedAllowIds: [],
      matchedDenyIds: [],
    });
  }

  /**
   * 一次性导入旧 allowedUsers：按显式 platforms/default namespace 记录 refs，
   * 不套用到新通道/namespace；非空默认开、空默认关，显式开关优先；只迁一次。
   * @param {{allowedUsers?: string[], platforms?: string[], namespace?: string, allowlistEnabled?: boolean, denylistEnabled?: boolean}} options
   * @param {{operationId?: string}} [control]
   */
  async importLegacy(options = {}, { operationId = "legacy-lists-v1" } = {}) {
    if (!isRecord(options)) {
      return fail("INVALID_ARGUMENT", "importLegacy 需要一个普通对象");
    }
    const {
      allowedUsers = [],
      platforms = ["qq", "onebot"],
      namespace = "default",
      allowlistEnabled,
      denylistEnabled,
    } = options;

    if (!Array.isArray(allowedUsers)) {
      return fail("INVALID_ARGUMENT", "allowedUsers 必须是字符串数组");
    }
    const users = [];
    for (const value of allowedUsers) {
      if (!isNonEmptyString(value)) {
        return fail("INVALID_ARGUMENT", "allowedUsers 必须是非空字符串数组");
      }
      if (!users.includes(value)) users.push(value);
    }
    if (!Array.isArray(platforms) || platforms.length === 0) {
      return fail("INVALID_ARGUMENT", "platforms 必须是非空字符串数组");
    }
    const platformList = [];
    for (const value of platforms) {
      if (!isNonEmptyString(value)) {
        return fail("INVALID_ARGUMENT", "platforms 必须是非空字符串数组");
      }
      if (!platformList.includes(value)) platformList.push(value);
    }
    if (!isNonEmptyString(namespace)) {
      return fail("INVALID_ARGUMENT", "namespace 必须是非空字符串");
    }
    for (const [field, value] of [
      ["allowlistEnabled", allowlistEnabled],
      ["denylistEnabled", denylistEnabled],
    ]) {
      if (value !== undefined && typeof value !== "boolean") {
        return fail("INVALID_ARGUMENT", `${field} 必须是布尔值`);
      }
    }

    // 已迁移过就是无操作，不重开名单、不清 entries；先读一次避免重复请求参数
    // 触发 operationId 冲突。
    if (this._readMeta(this.db, LEGACY_MARKER) !== null) {
      return ok({
        ...this._readState(this.db),
        migrated: false,
        importedCount: 0,
        changed: false,
      });
    }

    const request = {
      allowedUsers: users,
      platforms: platformList,
      namespace,
      allowlistEnabled: allowlistEnabled ?? null,
      denylistEnabled: denylistEnabled ?? null,
    };
    return this._mutate("import-legacy", operationId, request, (db, now) => {
      if (this._readMeta(db, LEGACY_MARKER) !== null) {
        return {
          changed: false,
          extra: { migrated: false, importedCount: 0 },
          resultJson: { migrated: false, importedCount: 0 },
        };
      }

      let changed = false;
      const allowlistTarget =
        allowlistEnabled ??
        (hasSetting(db, "allow") ? readSetting(db, "allow") : users.length > 0);
      if (readSetting(db, "allow") !== allowlistTarget) {
        writeSetting(db, "allow", allowlistTarget, now);
        changed = true;
      }
      const denylistTarget =
        denylistEnabled ??
        (hasSetting(db, "deny") ? readSetting(db, "deny") : false);
      if (readSetting(db, "deny") !== denylistTarget) {
        writeSetting(db, "deny", denylistTarget, now);
        changed = true;
      }

      const covered = new Set();
      for (const entry of this._readEntries(db, "allow")) {
        for (const ref of entry.refs) covered.add(refKeyOf(ref));
      }
      const insertEntry = db.prepare(
        "INSERT INTO list_entries (id, list_kind, identity_id, reason, created_at, updated_at) " +
          "VALUES (?, 'allow', NULL, 'legacy allowedUsers', ?, ?)",
      );
      const insertRef = db.prepare(
        "INSERT INTO list_ref_evidence (entry_id, platform, namespace, external_id, created_at) " +
          "VALUES (?, ?, ?, ?, ?)",
      );
      let importedCount = 0;
      for (const user of users) {
        const missing = [];
        for (const platform of platformList) {
          const ref = {
            platform,
            namespace,
            externalId: user,
          };
          if (!covered.has(refKeyOf(ref))) missing.push(ref);
        }
        if (missing.length === 0) continue;
        const entryId = `le_${randomUUID()}`;
        insertEntry.run(entryId, now, now);
        for (const ref of missing) {
          insertRef.run(
            entryId,
            ref.platform,
            ref.namespace,
            ref.externalId,
            now,
          );
          covered.add(refKeyOf(ref));
        }
        importedCount += 1;
        changed = true;
      }

      db.prepare(
        "INSERT INTO list_meta (key, value, updated_at) VALUES (?, '1', ?) " +
          "ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).run(LEGACY_MARKER, now);
      if (changed) bumpPermissionVersion(db, now);
      return {
        changed,
        extra: { migrated: true, importedCount },
        resultJson: { migrated: true, importedCount },
      };
    });
  }

  // 读路径全部在调用线程同步完成；同一连接上的同步读不会与写事务交错。
  _readState(db) {
    return {
      allowlist: {
        enabled: readSetting(db, "allow"),
        entries: this._readEntries(db, "allow"),
      },
      denylist: {
        enabled: readSetting(db, "deny"),
        entries: this._readEntries(db, "deny"),
      },
      permissionVersion: readPermissionVersion(db),
    };
  }

  _readEntries(db, kind) {
    const rows = db
      .prepare(
        "SELECT e.id, e.list_kind, e.identity_id, e.reason, e.created_at, e.updated_at, " +
          "r.platform, r.namespace, r.external_id " +
          "FROM list_entries e " +
          "LEFT JOIN list_ref_evidence r ON r.entry_id = e.id " +
          "WHERE e.list_kind = ? " +
          "ORDER BY e.created_at ASC, e.id ASC, r.platform ASC, r.namespace ASC, r.external_id ASC",
      )
      .all(kind);
    const byId = new Map();
    for (const row of rows) {
      let entry = byId.get(row.id);
      if (!entry) {
        entry = {
          id: row.id,
          list: row.list_kind,
          identityId: row.identity_id ?? null,
          reason: row.reason,
          refs: [],
          createdAt: Number(row.created_at),
          updatedAt: Number(row.updated_at),
        };
        byId.set(row.id, entry);
      }
      if (row.platform !== null) {
        entry.refs.push({
          platform: row.platform,
          namespace: row.namespace,
          externalId: row.external_id,
        });
      }
    }
    return [...byId.values()];
  }

  _findEntry(db, id) {
    const row = db
      .prepare(
        "SELECT id, list_kind, identity_id, reason, created_at, updated_at " +
          "FROM list_entries WHERE id = ?",
      )
      .get(id);
    if (!row) return null;
    const refs = db
      .prepare(
        "SELECT platform, namespace, external_id FROM list_ref_evidence " +
          "WHERE entry_id = ? ORDER BY platform ASC, namespace ASC, external_id ASC",
      )
      .all(id);
    return {
      id: row.id,
      list: row.list_kind,
      identityId: row.identity_id ?? null,
      reason: row.reason,
      refs: refs.map((ref) => ({
        platform: ref.platform,
        namespace: ref.namespace,
        externalId: ref.external_id,
      })),
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  _readMeta(db, key) {
    const row = db
      .prepare("SELECT value FROM list_meta WHERE key = ?")
      .get(key);
    return row ? row.value : null;
  }

  // operationId 幂等：相同 kind + 相同请求 JSON 视为重试并回放，不同请求视为冲突。
  async _mutate(kind, operationId, request, apply) {
    const hasOperation = operationId !== undefined && operationId !== null;
    if (hasOperation && !isNonEmptyString(operationId)) {
      return fail("INVALID_ARGUMENT", "operationId 必须是非空字符串");
    }
    const requestJson = JSON.stringify(request);
    return this.storage.withWriteBarrier(() =>
      this.storage.transaction((db) => {
        const now = this.now();
        if (hasOperation) {
          const previous = db
            .prepare(
              "SELECT kind, request_json, result_json FROM list_operations WHERE operation_id = ?",
            )
            .get(operationId);
          if (previous) {
            if (previous.kind !== kind || previous.request_json !== requestJson) {
              return fail(
                "OPERATION_CONFLICT",
                `operationId ${operationId} 已用于不同的请求`,
              );
            }
            const extra = JSON.parse(previous.result_json);
            if (kind === "put-entry" && extra.entryId) {
              extra.entry = this._findEntry(db, extra.entryId);
            }
            return ok({
              ...this._readState(db),
              ...extra,
              changed: false,
              replayed: true,
            });
          }
        }
        const outcome = apply(db, now);
        if (outcome.failure) return outcome.failure;
        if (hasOperation) {
          db.prepare(
            "INSERT INTO list_operations (operation_id, kind, request_json, result_json, created_at) " +
              "VALUES (?, ?, ?, ?, ?)",
          ).run(
            operationId,
            kind,
            requestJson,
            JSON.stringify(outcome.resultJson ?? {}),
            now,
          );
        }
        return ok({
          ...this._readState(db),
          ...(outcome.extra ?? {}),
          changed: Boolean(outcome.changed),
        });
      }),
    );
  }
}
