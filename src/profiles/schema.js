/**
 * 04-Profiles：画像表结构已由正式迁移 019-profile-schema 注册到 sqlite.js。
 * 本文件只保留兼容导出；新代码不得在服务内隐式建表。
 */
import { mainSql } from "../storage/migrations/019-profile-schema.js";

export { mainSql };

/** 仅兼容既有导入；正式链路使用 SqliteStorage.init() 的 019 迁移。 */
export function ensureProfileSchema(db) {
  if (!db || typeof db.exec !== "function") {
    throw new TypeError("db must provide exec(sql)");
  }
  db.exec(mainSql);
}
