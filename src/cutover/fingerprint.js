/**
 * 只读写入指纹：切换成功后，若新根数据库任一表计数或独立撤权日志内容变化，
 * 就拒绝回滚，避免把切换后的新写入静默带回旧根或被覆盖。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { fail, ok } from "../core/contracts.js";
import { stableStringify, RevocationJournal } from "../sources/journal.js";
import { REVOCATIONS_REL } from "./constants.js";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function quoteIdentifier(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

/**
 * 计算 root 的只读写入指纹。只含表名/行数与撤权日志元数据，不含正文。
 * 失败返回 fail，调用方必须保持旧活动根不变。
 */
export function computeWriteFingerprintSync(root) {
  if (!isNonEmptyString(root)) {
    return fail("TARGET_INVALID", "root 必须是非空字符串");
  }
  const base = path.resolve(root);
  const mainFile = path.join(base, "data", "main.sqlite");
  if (!existsSync(mainFile)) {
    return fail("TARGET_MISSING", "目标根缺少 data/main.sqlite");
  }
  let db;
  try {
    db = new DatabaseSync(mainFile, { readOnly: true });
  } catch (error) {
    return fail("TARGET_DATABASE_INVALID", `无法只读打开目标主库：${error.message}`);
  }
  const tables = {};
  try {
    const rows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    for (const row of rows) {
      const name = String(row.name);
      const counted = db
        .prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(name)}`)
        .get();
      tables[name] = Number(counted.count);
    }
  } catch (error) {
    try {
      db.close();
    } catch {
      // 保留原始错误。
    }
    return fail("TARGET_DATABASE_INVALID", `无法读取目标主库表计数：${error.message}`);
  }
  try {
    db.close();
  } catch {
    // 只读连接关闭失败不改变读取结论。
  }
  if (Object.keys(tables).length === 0) {
    return fail("TARGET_DATABASE_INVALID", "目标主库没有任何数据表");
  }

  const journalFile = path.join(base, ...REVOCATIONS_REL.split("/"));
  let journal;
  if (!existsSync(journalFile)) {
    journal = { exists: false, size: 0, checksum: null, lastSeq: 0 };
  } else {
    try {
      const bytes = readFileSync(journalFile);
      const loaded = new RevocationJournal(journalFile).load();
      journal = {
        exists: true,
        size: bytes.length,
        checksum: createHash("sha256").update(bytes).digest("hex"),
        lastSeq: loaded.lastSeq,
      };
    } catch (error) {
      return fail(
        "GOVERNANCE_LOG_INVALID",
        `目标根独立撤权日志无效：${error?.code ?? error?.message ?? "UNKNOWN"}`,
      );
    }
  }
  return ok({ tables, journal });
}

export function sameWriteFingerprint(left, right) {
  return stableStringify(left) === stableStringify(right);
}
