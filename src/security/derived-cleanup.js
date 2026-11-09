/**
 * 明确删除的正文清理：只清点名来源对应的授权原文与派生引用，
 * 保留事件行/去重墓碑、投递行与治理日志；撤回/撤权不经过本模块。
 */

function parseJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function redactEnvelope(segmentsJson) {
  const envelope = parseJson(segmentsJson, null);
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
    return JSON.stringify({ text: "", segments: [] });
  }
  return JSON.stringify({ ...envelope, text: "", segments: [] });
}

function redactPayload(payloadJson) {
  const payload = parseJson(payloadJson, null);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return JSON.stringify({});
  }
  return JSON.stringify({ ...payload, text: "", segments: [] });
}

function chunked(items, size = 400) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

/**
 * @param {{
 *   storage: object,
 *   affectedSourceKeys?: string[],
 *   logger?: object,
 * }} input
 */
export async function cleanupDeletedSources({
  storage,
  affectedSourceKeys = [],
  logger = null,
} = {}) {
  const keys = [
    ...new Set(
      (Array.isArray(affectedSourceKeys) ? affectedSourceKeys : []).filter(
        (key) => typeof key === "string" && key,
      ),
    ),
  ];
  if (!storage || keys.length === 0) return { ok: true, value: { changed: 0 } };

  await storage.withWriteBarrier(() => {
    const db = storage.main;
    const eventIds = new Set();
    for (const part of chunked(keys)) {
      const placeholders = part.map(() => "?").join(",");
      const rows = db
        .prepare(
          `SELECT event_id FROM source_status
            WHERE source_key IN (${placeholders}) AND event_id IS NOT NULL`,
        )
        .all(...part);
      for (const row of rows) if (row.event_id) eventIds.add(row.event_id);
    }

    const ids = [...eventIds];
    if (ids.length) {
      for (const year of storage.listYears()) {
        const yearDb = storage.year(year);
        const updates = [];
        for (const part of chunked(ids)) {
          const placeholders = part.map(() => "?").join(",");
          updates.push(
            ...yearDb
              .prepare(
                `SELECT id, segments_json FROM events WHERE id IN (${placeholders})`,
              )
              .all(...part),
          );
        }
        if (!updates.length) continue;
        storage.transaction((tx) => {
          const update = tx.prepare(
            "UPDATE events SET segments_json = ? WHERE id = ?",
          );
          for (const row of updates) {
            update.run(redactEnvelope(row.segments_json), row.id);
          }
        }, yearDb);
      }

      storage.transaction((tx) => {
        const deleteHistory = tx.prepare(
          "DELETE FROM store_history WHERE source_event_id = ?",
        );
        for (const id of ids) deleteHistory.run(id);

        const turnIds = new Set();
        for (const id of ids) {
          const rows = tx
            .prepare(
              "SELECT id, source_ids_json FROM turns WHERE source_ids_json LIKE ?",
            )
            .all(`%${id}%`);
          for (const turn of rows) {
            const sourceIds = parseJson(turn.source_ids_json, []);
            if (
              Array.isArray(sourceIds) &&
              sourceIds.some((sourceId) => eventIds.has(sourceId))
            ) {
              turnIds.add(turn.id);
            }
          }
        }
        if (turnIds.size) {
          const unitIds = [];
          for (const turnId of turnIds) {
            const plans = tx
              .prepare("SELECT id FROM delivery_plans WHERE turn_id = ?")
              .all(turnId);
            for (const plan of plans) {
              for (const unit of tx
                .prepare("SELECT id, payload_json FROM delivery_units WHERE plan_id = ?")
                .all(plan.id)) {
                unitIds.push(unit);
              }
            }
          }
          const updateUnit = tx.prepare(
            "UPDATE delivery_units SET payload_json = ?, updated_at = ? WHERE id = ?",
          );
          for (const unit of unitIds) {
            updateUnit.run(
              redactPayload(unit.payload_json),
              Date.now(),
              unit.id,
            );
          }
        }

        const evidenceRows = [];
        for (const part of chunked(keys)) {
          const placeholders = part.map(() => "?").join(",");
          evidenceRows.push(
            ...tx
              .prepare(
                `SELECT memory_id, source_key FROM memory_evidence
                  WHERE memory_id IN (
                    SELECT memory_id FROM memory_evidence
                     GROUP BY memory_id
                    HAVING COUNT(*) > 0
                       AND SUM(CASE WHEN source_key IN (${placeholders}) THEN 1 ELSE 0 END) = COUNT(*)
                  )`,
              )
              .all(...part),
          );
        }
        const memoryIds = [...new Set(evidenceRows.map((row) => row.memory_id))];
        if (memoryIds.length) {
          for (const part of chunked(memoryIds)) {
            const placeholders = part.map(() => "?").join(",");
            tx.prepare(
              `DELETE FROM store_memories WHERE id IN (${placeholders})`,
            ).run(...part);
            tx.prepare(
              `DELETE FROM memory_evidence WHERE memory_id IN (${placeholders})`,
            ).run(...part);
          }
        }
      });
    }
  });
  try {
    logger?.info?.("删除投影已清理授权原文与派生引用", {
      sources: keys.length,
    });
  } catch {
    // 日志失败不影响清理结果。
  }
  return { ok: true, value: { changed: keys.length } };
}
