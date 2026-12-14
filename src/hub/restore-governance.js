/**
 * 恢复后的治理重放。
 *
 * 恢复旧快照后，最新删除/撤权事实只存在于管理员显式提供的外部日志中。
 * 只有该日志完整、可重放、所有跨模块投影成功，才把 restore marker 标为
 * governance.complete；否则保持 pending 并写入错误码，启动门继续关闭普通
 * 业务读与外发。
 */
import { existsSync } from "node:fs";
import path from "node:path";

import { fail, ok } from "../core/contracts.js";
import { IdentityService } from "../identity/service.js";
import { ListService } from "../security/lists.js";
import { RevocationJournal } from "../sources/journal.js";
import { SourceService } from "../sources/service.js";
import { SqliteStorage } from "../storage/sqlite.js";
import { GovernanceHub } from "./governance.js";
import {
  readRestoreMarker,
  writeRestoreMarker,
} from "./restore-state.js";

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function externalOperations(journal) {
  journal.load();
  return journal.records().map((record) => ({
    operationId: record.operationId,
    seq: record.seq,
    kind: record.kind,
    sourceKeys: record.sourceKeys,
    routeIds: record.routeIds,
    metadata: record.metadata,
    createdAt: record.createdAt,
  }));
}

function markerFor(existing, { journalPath, lastSeq, status, error = null, now }) {
  const previous = existing?.governance;
  const governance = {
    status,
    journalPath,
    lastSeq,
    appliedAt: status === "complete" ? new Date(now()).toISOString() : null,
    error,
  };
  if (
    Number.isSafeInteger(previous?.backupWatermark) &&
    previous.backupWatermark >= 0
  ) {
    governance.backupWatermark = previous.backupWatermark;
  }
  if (typeof previous?.storageVersion === "string") {
    governance.storageVersion = previous.storageVersion;
  }
  if (previous?.backupFormatVersion === 1 || previous?.backupFormatVersion === 2) {
    governance.backupFormatVersion = previous.backupFormatVersion;
  }
  return {
    version: 2,
    outboundDisabled: true,
    restoredAt: existing?.restoredAt ?? new Date(now()).toISOString(),
    governance,
  };
}

function markerWatermark(marker) {
  const value = marker?.governance?.backupWatermark;
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * @param {object} options
 * @param {string} options.targetRoot 恢复后的状态根
 * @param {string} options.revocationsPath 管理员选定的最新独立治理日志
 * @param {Function} [options.now]
 * @param {object} [options.logger]
 * @returns {Promise<{ok:true,value:object}|{ok:false,code:string,message:string,retryable?:boolean}>}
 */
export async function applyRestoreGovernance({
  targetRoot,
  revocationsPath,
  now = Date.now,
  logger = console,
} = {}) {
  if (!isNonEmptyString(targetRoot)) {
    return fail("INVALID_TARGET_ROOT", "恢复目标目录必须是非空字符串");
  }
  if (!isNonEmptyString(revocationsPath)) {
    return fail("REVOCATIONS_REQUIRED", "恢复必须显式提供最新独立 revocations 日志");
  }
  const stateRoot = path.resolve(targetRoot);
  const journalPath = path.resolve(revocationsPath);
  let marker = await readRestoreMarker(stateRoot);
  const baseMarker = marker ??
    ({
      version: 2,
      outboundDisabled: true,
      restoredAt: new Date(now()).toISOString(),
    });

  if (!existsSync(journalPath)) {
    await writeRestoreMarker(
      stateRoot,
      markerFor(baseMarker, {
        journalPath,
        lastSeq: 0,
        status: "pending",
        error: "REVOCATIONS_MISSING",
        now,
      }),
    );
    return fail(
      "REVOCATIONS_MISSING",
      "提供的 revocations 日志不存在，普通读与外发保持关闭",
    );
  }

  const journal = new RevocationJournal(journalPath);
  let external;
  try {
    external = externalOperations(journal);
  } catch (error) {
    await writeRestoreMarker(
      stateRoot,
      markerFor(baseMarker, {
        journalPath,
        lastSeq: error?.lastSeq ?? 0,
        status: "pending",
        error: String(error?.code ?? "JOURNAL_READ_FAILED").slice(0, 64),
        now,
      }),
    );
    return fail(
      "REVOCATIONS_INVALID",
      "提供的 revocations 日志损坏或不完整，普通读与外发保持关闭",
    );
  }

  const externalLastSeq = external.length > 0 ? external.at(-1).seq : 0;
  const requiredSeq = markerWatermark(baseMarker);
  if (externalLastSeq < requiredSeq) {
    await writeRestoreMarker(
      stateRoot,
      markerFor(baseMarker, {
        journalPath,
        lastSeq: externalLastSeq,
        status: "pending",
        error: "REVOCATIONS_STALE",
        now,
      }),
    );
    return fail(
      "REVOCATIONS_STALE",
      `提供的 revocations 日志水位 ${externalLastSeq} 低于恢复备份要求 ${requiredSeq}，普通读与外发保持关闭`,
    );
  }

  const storage = new SqliteStorage(stateRoot);
  let hub = null;
  try {
    await storage.init();
    const identity = new IdentityService(storage, { now });
    const sources = new SourceService(storage, {
      journalPath: path.join(storage.dataDir, "revocations.jsonl"),
      now,
    });
    const listed = await sources.init();
    if (!listed.ok) {
      throw new Error(listed.message);
    }
    const lists = new ListService(storage, { now });
    hub = new GovernanceHub({ storage, identity, sources, lists, logger, now });

    // 外部日志必须覆盖数据库里已有的全部治理记录；否则它比当前快照旧，
    // 不能用来完成恢复。
    const externalByOperation = new Map(
      external.map((record) => [record.operationId, record]),
    );
    const rows = storage.main
      .prepare(
        "SELECT operation_id, journal_seq, seq FROM revocations ORDER BY seq ASC",
      )
      .all();
    for (const row of rows) {
      const record = externalByOperation.get(row.operation_id);
      if (!record || record.seq !== row.journal_seq) {
        throw new Error("REVOCATIONS_STALE");
      }
    }

    const replayed = await sources.replayJournal(journalPath);
    if (!replayed.ok) {
      throw new Error(replayed.code ?? "REVOCATIONS_REPLAY_FAILED");
    }

    // replayJournal 只写来源表；这里补做记忆状态、身份/名单动作与投递取消。
    const pending = await sources.pendingOperations();
    if (!pending.ok) throw new Error(pending.code);
    for (const operation of pending.value) {
      const projected = await hub.projectOperation(operation.operationId);
      if (!projected.ok) {
        throw new Error(projected.code ?? "PROJECTION_FAILED");
      }
    }
    const stillPending = await sources.pendingOperations();
    if (!stillPending.ok || stillPending.value.length > 0) {
      throw new Error("PROJECTION_PENDING");
    }

    await writeRestoreMarker(
      stateRoot,
      markerFor(baseMarker, {
        journalPath,
        lastSeq: replayed.value.lastSeq,
        status: "complete",
        now,
      }),
    );
    return ok({
      targetRoot: stateRoot,
      journalPath,
      applied: replayed.value.applied,
      lastSeq: replayed.value.lastSeq,
      markerVersion: 2,
    });
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z_]+$/u.test(error.message)
        ? error.message
        : String(error?.code ?? "RESTORE_GOVERNANCE_FAILED");
    await writeRestoreMarker(
      stateRoot,
      markerFor(baseMarker, {
        journalPath,
        lastSeq: external?.at(-1)?.seq ?? 0,
        status: "pending",
        error: code.slice(0, 64),
        now,
      }),
    );
    try {
      logger?.error?.(`restore governance pending: ${code.slice(0, 64)}`);
    } catch {
      // 日志失败不影响 marker。
    }
    return fail(
      "RESTORE_GOVERNANCE_FAILED",
      "恢复治理日志未成功应用，普通读与外发保持关闭",
      { retryable: true },
    );
  } finally {
    await storage.close();
  }
}
