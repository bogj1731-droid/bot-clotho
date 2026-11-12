/**
 * 身份拆分后的关系迁移边界。
 *
 * 身份层只记录“link 从旧 identity 移到新 identity”，不保存关系来源的归属；
 * 因此这里只用主库事实反查可证明的来源：来源事件必须由被拆 link 登记
 * （event_locator.sender_link_id），且该来源在旧主体上仍有 applied 关系变更。
 * 无法证明的来源绝不猜测迁移，关系保留为受限 legacy；同一 operationId 的
 * splitUser 自身幂等，重放不会重复搬移或产生第二份基线。
 */

const MAX_PROVABLE_SOURCES = 500;
const MAX_ALIAS_DEPTH = 8;

function logLine(logger, level, message) {
  try {
    const sink = logger?.[level] ?? logger?.log;
    sink?.call(logger, message);
  } catch {
    // 日志失败不影响治理结果。
  }
}

/** 关系主体 key；与 RelationshipService 的 subjectKeyOf 保持一致。 */
export function relationshipSubjectKey(identityId) {
  return JSON.stringify(["user", identityId]);
}

/**
 * 旧 identity 主体的规范 key：关系合并可能把旧主体作为 alias 挂在 survivor 下，
 * 这里沿 merged_into 链找到当前实际持有来源变更的主体。
 */
function canonicalRelationshipKey(db, identityId) {
  let key = relationshipSubjectKey(identityId);
  const seen = new Set();
  for (let depth = 0; depth < MAX_ALIAS_DEPTH; depth += 1) {
    const row = db
      .prepare("SELECT merged_into FROM relationships WHERE subject_key = ?")
      .get(key);
    if (!row || row.merged_into === null || row.merged_into === undefined) {
      break;
    }
    if (seen.has(key)) break;
    seen.add(key);
    key = row.merged_into;
  }
  return key;
}

/**
 * 仅返回“由该 link 的原始事件登记、且仍 applied 于旧主体”的来源键。
 * 空数组表示没有可证明归属，调用方必须保留受限 legacy，不能猜。
 */
export function provableSplitSourceKeys(db, linkId, previousIdentityId) {
  if (!db || !linkId || !previousIdentityId) return [];
  const rows = db
    .prepare(
      `SELECT DISTINCT ss.source_key
         FROM source_status ss
         JOIN event_locator el ON el.event_id = ss.event_id
        WHERE el.sender_link_id = ? AND ss.status = 'active'`,
    )
    .all(String(linkId));
  if (rows.length === 0) return [];
  const subjectKey = canonicalRelationshipKey(db, previousIdentityId);
  const applied = new Set(
    db
      .prepare(
        `SELECT DISTINCT source_key FROM relationship_changes
          WHERE subject_key = ? AND applied = 1`,
      )
      .all(subjectKey)
      .map((row) => row.source_key),
  );
  return [...new Set(rows.map((row) => row.source_key))]
    .filter((key) => applied.has(key))
    .sort();
}

/**
 * 拆分关系并返回结构化结果；不吞掉 RelationshipService 的真实错误。
 * - applied=false + reason="no_provable_sources"：诚实保留受限 legacy
 * - applied=false + reason=<code>：来源可证明但迁移失败，调用方记 warn
 * - applied=true：仅搬移可证明来源
 */
export async function applyRelationshipSplit({
  db,
  relationships,
  logger = null,
  linkId,
  previousIdentityId,
  newIdentityId,
  operationId,
}) {
  const sourceKeys = provableSplitSourceKeys(db, linkId, previousIdentityId);
  if (sourceKeys.length === 0) {
    logLine(
      logger,
      "info",
      `identity split: relationship kept as restricted legacy (no provable source mapping): ${previousIdentityId} -> ${newIdentityId}`,
    );
    return { applied: false, reason: "no_provable_sources", sourceKeys: [] };
  }
  if (sourceKeys.length > MAX_PROVABLE_SOURCES) {
    // 有可证明来源但超出单次迁移上限：保留 legacy 并如实报告，不截断后猜测。
    logLine(
      logger,
      "warn",
      `identity split: relationship kept as restricted legacy (provable sources exceed limit): ${sourceKeys.length}`,
    );
    return { applied: false, reason: "too_many_sources", sourceKeys };
  }
  const result = await relationships.splitUser({
    operationId,
    fromId: previousIdentityId,
    toId: newIdentityId,
    sourceKeys,
  });
  if (!result?.ok) {
    const code = result?.code ?? "unknown";
    logLine(
      logger,
      "warn",
      `relationship split after identity split failed: ${code}`,
    );
    return { applied: false, reason: code, sourceKeys };
  }
  logLine(
    logger,
    "info",
    `identity split: relationship sources moved: ${previousIdentityId} -> ${newIdentityId} (${result.value?.transferred ?? 0})`,
  );
  return {
    applied: true,
    reason: "moved",
    sourceKeys,
    transferred: result.value?.transferred ?? 0,
  };
}
