import { createHash } from "node:crypto";

import {
  guardLearningReply,
  validateProposal,
  UNVERIFIED_LEARNING_REPLY,
} from "../learning/attention-service.js";
import {
  normalizeCandidate,
  validateCandidate,
} from "../background/candidates.js";

/**
 * 02-Learning：gateway 已发送结果 → 学习候选提交的唯一桥接层。
 *
 * 边界：
 * - 只记录真实 `sent` 单元（delivery/unit 标识 + 最终发送文本）；草稿、审校
 *   删除、failed/unknown 的未发送单元不会成为证据。
 * - 依赖发送事实的 `promise` 候选必须用最终实际发送文本与 delivery ID 确认；
 *   重复通知幂等，不重复提交同一候选证据。
 * - 复用 attention-service 的 validateProposal 与 guardLearningReply，不新建
 *   第二套候选校验或“已记住”回复守卫。
 *
 * 适配方式：把 gateway 的 `sentUnits`（每项至少含 unitId/platformMessageId
 * 之一与最终 text）交给 `recordDeliveryResult`；只有这些已确认发送的单元会
 * 进入该轮证据表。之后对模型提案调用 `confirmProposals`。
 */

export { guardLearningReply, UNVERIFIED_LEARNING_REPLY };

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeText(value) {
  return typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
}

function freezeEvidence(record) {
  return Object.freeze({ ...record });
}

/**
 * 每轮已确认发送单元的证据表（内存、有限保留；不保存草稿）。
 */
export class LearningDeliveryTracker {
  #turns = new Map();
  #now;
  #maxTurns;

  constructor({ now = () => Date.now(), maxTurns = 256 } = {}) {
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.#now = now;
    this.#maxTurns =
      Number.isSafeInteger(maxTurns) && maxTurns > 0 ? maxTurns : 256;
  }

  get size() {
    return this.#turns.size;
  }

  #ensureTurn(turnId, create = false) {
    const key = cleanId(turnId);
    if (!key) return null;
    let turn = this.#turns.get(key);
    if (!turn && create) {
      turn = { records: [], byId: new Map() };
      this.#turns.set(key, turn);
      if (this.#turns.size > this.#maxTurns) {
        const oldest = this.#turns.keys().next().value;
        if (oldest !== undefined) this.#turns.delete(oldest);
      }
    } else if (turn) {
      // 触碰即刷新 LRU 顺序。
      this.#turns.delete(key);
      this.#turns.set(key, turn);
    }
    return turn ?? null;
  }

  /**
   * 记录一个已确认发送的文本单元。
   * status 不是 "sent"（或给出 failed/unknown/draft）一律不记录。
   */
  recordUnit({
    turnId,
    deliveryId = null,
    unitId = null,
    planId = null,
    platformMessageId = null,
    text = null,
    status = "sent",
    kind = "text",
  } = {}) {
    if (status !== "sent") {
      return {
        recorded: false,
        duplicate: false,
        reason: "not_sent",
        status,
      };
    }
    const resolvedUnitId = cleanId(unitId);
    const resolvedDeliveryId = cleanId(deliveryId);
    const resolvedPlatformId = cleanId(platformMessageId);
    const ids = [
      resolvedDeliveryId,
      resolvedUnitId,
      resolvedPlatformId,
    ].filter(Boolean);
    if (!ids.length) {
      return {
        recorded: false,
        duplicate: false,
        reason: "invalid_delivery_id",
      };
    }
    if (kind !== "text") {
      return {
        recorded: false,
        duplicate: false,
        reason: "non_text_unit",
      };
    }
    const finalText = normalizeText(text);
    if (!finalText) {
      return { recorded: false, duplicate: false, reason: "empty_text" };
    }
    const turn = this.#ensureTurn(turnId, true);
    if (!turn) {
      return { recorded: false, duplicate: false, reason: "invalid_turn_id" };
    }
    // 任一标识已存在：同一文本→幂等重复；文本不同→冲突，不覆盖首次证据。
    for (const id of ids) {
      const existing = turn.byId.get(id);
      if (!existing) continue;
      if (existing.text === finalText) {
        return {
          recorded: false,
          duplicate: true,
          reason: "duplicate",
          evidence: freezeEvidence(existing),
        };
      }
      return {
        recorded: false,
        duplicate: false,
        reason: "conflicting_text",
        existing: freezeEvidence(existing),
      };
    }
    const record = {
      turnId: cleanId(turnId),
      deliveryId:
        resolvedDeliveryId ?? resolvedUnitId ?? resolvedPlatformId,
      unitId: resolvedUnitId,
      planId: cleanId(planId),
      platformMessageId: resolvedPlatformId,
      text: finalText,
      recordedAt: this.#now(),
    };
    const frozen = freezeEvidence(record);
    turn.records.push(frozen);
    for (const id of ids) turn.byId.set(id, frozen);
    return { recorded: true, duplicate: false, evidence: frozen };
  }

  /**
   * 批量记录 gateway 确认发送的单元数组。
   */
  recordSentUnits({
    turnId,
    sentUnits = [],
    planId = null,
    status = "sent",
  } = {}) {
    const results = [];
    let recorded = 0;
    let duplicates = 0;
    let ignored = 0;
    for (const unit of Array.isArray(sentUnits) ? sentUnits : []) {
      if (!isRecord(unit)) {
        ignored += 1;
        results.push({ recorded: false, duplicate: false, reason: "invalid_unit" });
        continue;
      }
      const result = this.recordUnit({
        turnId,
        deliveryId: unit.deliveryId ?? null,
        unitId: unit.unitId ?? null,
        planId: unit.planId ?? planId,
        platformMessageId: unit.platformMessageId ?? null,
        text: unit.text ?? unit.assistantText ?? null,
        status: unit.status ?? status,
        kind: unit.kind ?? "text",
      });
      if (result.recorded) recorded += 1;
      else if (result.duplicate) duplicates += 1;
      else ignored += 1;
      results.push(result);
    }
    return { recorded, duplicates, ignored, results };
  }

  /**
   * 适配 gateway deliver/commit 的结果：只信任 `sentUnits` 中已确认发送的
   * 单元（整体 unknown/partial 时已发送单元仍在 sentUnits 里，可安全记录）。
   */
  recordDeliveryResult({ turnId, result, planId = null } = {}) {
    if (!isRecord(result) || !Array.isArray(result.sentUnits)) {
      return {
        recorded: 0,
        duplicates: 0,
        ignored: 0,
        results: [],
        reason: "no_sent_units",
      };
    }
    return this.recordSentUnits({
      turnId,
      sentUnits: result.sentUnits,
      planId: result.planId ?? planId,
      status: "sent",
    });
  }

  evidenceIdsFor(turnId) {
    const turn = this.#ensureTurn(turnId);
    if (!turn) return [];
    const ids = [];
    for (const record of turn.records) {
      for (const id of [
        record.deliveryId,
        record.unitId,
        record.platformMessageId,
      ]) {
        if (id && !ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  }

  evidenceFor(turnId) {
    const turn = this.#ensureTurn(turnId);
    return turn ? turn.records.map((record) => freezeEvidence(record)) : [];
  }

  findEvidence(turnId, id) {
    const turn = this.#ensureTurn(turnId);
    const key = cleanId(id);
    if (!turn || !key) return null;
    return turn.byId.get(key) ?? null;
  }

  clear(turnId) {
    const key = cleanId(turnId);
    return key ? this.#turns.delete(key) : false;
  }
}

/**
 * 用最终已发送文本/ID 确认模型候选。复用 validateProposal；promise 额外要求：
 * - deliveryId（或 unitId/platformMessageId）确实属于本轮已发送单元；
 * - 若候选给出 evidence.quote，该引文必须仍在最终发送文本中；
 * - 若候选给出 evidence.text/sentText，必须与最终发送文本一致。
 */
export function confirmLearningProposals({
  tracker,
  turnId,
  scopeKey,
  sourceKeys = [],
  sources = null,
  allowedTargets = [],
  allowedFields = null,
  proposals = [],
  maxProposals = null,
  maxContentChars = null,
} = {}) {
  if (!(tracker instanceof LearningDeliveryTracker)) {
    throw new TypeError("confirmLearningProposals 需要 LearningDeliveryTracker");
  }
  if (typeof scopeKey !== "string" || !scopeKey.trim()) {
    throw new TypeError("confirmLearningProposals 需要 scopeKey");
  }
  const deliveredEvidence = tracker.evidenceIdsFor(turnId);
  const sourceEntries =
    Array.isArray(sources) && sources.length > 0
      ? sources
      : sourceKeys.map((sourceKey, index) => ({
          id: `s${index + 1}`,
          sourceKey,
          sourceVersion: 1,
          text: null,
        }));
  const list = Array.isArray(proposals) ? proposals : [];
  const candidates =
    Number.isSafeInteger(maxProposals) && maxProposals >= 0
      ? list.slice(0, maxProposals)
      : list;
  const valid = [];
  const rejected = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    let check;
    try {
      check = validateProposal(candidate, {
        scopeKey,
        sources: sourceEntries,
        allowedTargets,
        allowedFields,
        deliveredEvidence,
        ...(Number.isSafeInteger(maxContentChars) && maxContentChars > 0
          ? { maxContentChars }
          : {}),
      });
    } catch (error) {
      rejected.push({
        index,
        errors: ["validation_error"],
        message: error?.message ?? String(error),
      });
      continue;
    }
    if (!check.valid) {
      rejected.push({
        index,
        errors: [...(check.errors ?? [])],
        key: check.proposal?.key ?? null,
      });
      continue;
    }
    const proposal = check.proposal;
    if (proposal.type !== "promise") {
      valid.push({ index, proposal });
      continue;
    }
    const deliveryId = cleanId(proposal.evidence?.deliveryId);
    const record = tracker.findEvidence(turnId, deliveryId);
    const errors = [];
    if (!record) {
      errors.push("promise_not_delivered");
    } else {
      const quote = candidate?.evidence?.quote ?? candidate?.quote ?? null;
      if (typeof quote === "string" && quote.trim()) {
        if (!record.text.includes(normalizeText(quote))) {
          errors.push("promise_quote_not_sent");
        }
      }
      const claimedText =
        candidate?.evidence?.text ?? candidate?.sentText ?? null;
      if (typeof claimedText === "string" && claimedText.trim()) {
        if (normalizeText(claimedText) !== record.text) {
          errors.push("promise_text_mismatch");
        }
      }
    }
    if (errors.length) {
      rejected.push({ index, errors, key: proposal.key });
      continue;
    }
    valid.push({
      index,
      proposal,
      delivery: {
        deliveryId,
        unitId: record.unitId ?? null,
        platformMessageId: record.platformMessageId ?? null,
        text: record.text,
      },
    });
  }
  return { valid, rejected, deliveredEvidence };
}

/**
 * 面向集成方的小型桥：tracker + 候选确认 + 回复守卫。
 */
export class LearningCommitBridge {
  #tracker;
  #maxProposals;
  #maxContentChars;

  constructor({
    tracker = null,
    maxProposals = null,
    maxContentChars = null,
  } = {}) {
    this.#tracker =
      tracker instanceof LearningDeliveryTracker
        ? tracker
        : new LearningDeliveryTracker();
    this.#maxProposals = Number.isSafeInteger(maxProposals)
      ? maxProposals
      : null;
    this.#maxContentChars = Number.isSafeInteger(maxContentChars)
      ? maxContentChars
      : null;
  }

  get tracker() {
    return this.#tracker;
  }

  recordUnit(input) {
    try {
      return this.#tracker.recordUnit(input);
    } catch (error) {
      return {
        recorded: false,
        duplicate: false,
        reason: "record_failed",
        message: error?.message ?? String(error),
      };
    }
  }

  recordDeliveryResult({ turnId, result, planId = null } = {}) {
    return this.#tracker.recordDeliveryResult({ turnId, result, planId });
  }

  evidenceFor(turnId) {
    return this.#tracker.evidenceFor(turnId);
  }

  confirmProposals({
    turnId,
    scopeKey,
    sourceKeys = [],
    sources = null,
    allowedTargets = [],
    allowedFields = null,
    proposals = [],
  } = {}) {
    return confirmLearningProposals({
      tracker: this.#tracker,
      turnId,
      scopeKey,
      sourceKeys,
      sources,
      allowedTargets,
      allowedFields,
      proposals,
      maxProposals: this.#maxProposals,
      maxContentChars: this.#maxContentChars,
    });
  }

  guardReply(reply, { appliedCount = 0 } = {}) {
    return guardLearningReply(reply, { appliedCount });
  }
}

export function createLearningCommitBridge(options = {}) {
  return new LearningCommitBridge(options);
}

/**
 * 已通过 confirmLearningProposals 校验的提案 → 统一 Candidate 信封。
 * 本函数只做校验与映射，不写任何权威表；真正的 apply 必须交给
 * background/apply-service 并附带 epoch/来源/权限复核。
 */
export function candidateFromConfirmedProposal({
  proposal,
  jobKey,
  jobType = "passive_extract",
  scopeKey,
  authority = "memory",
  opId = null,
  epoch = 0,
  expectedVersion = null,
  sourceSnapshot = null,
  visibility = "private",
  mode = "active",
} = {}) {
  if (!isRecord(proposal)) {
    throw new TypeError("candidateFromConfirmedProposal 需要 proposal 对象");
  }
  if (typeof scopeKey !== "string" || !scopeKey.trim()) {
    throw new TypeError("candidateFromConfirmedProposal 需要 scopeKey");
  }
  const expectedRev =
    expectedVersion ?? proposal.expectedRev ?? null;
  // 优先使用校验器给出的真实来源引用（sourceRefs/sourceKeys），
  // 仅对旧的手写 proposal.sources 保留回退映射。
  let evidenceRefs = [];
  if (Array.isArray(proposal.sourceRefs) && proposal.sourceRefs.length) {
    for (const ref of proposal.sourceRefs) {
      const key = cleanId(ref?.sourceKey);
      if (!key) continue;
      const entry = { key };
      if (ref?.sourceVersion !== undefined && ref?.sourceVersion !== null) {
        entry.version = ref.sourceVersion;
      }
      evidenceRefs.push(entry);
    }
  } else if (Array.isArray(proposal.sourceKeys) && proposal.sourceKeys.length) {
    for (const key of proposal.sourceKeys) {
      const cleaned = cleanId(key);
      if (cleaned) evidenceRefs.push({ key: cleaned });
    }
  } else if (Array.isArray(proposal.sources)) {
    for (const item of proposal.sources) {
      const cleaned = cleanId(item);
      if (cleaned) evidenceRefs.push({ key: cleaned });
    }
  }
  const snapshot =
    sourceSnapshot && typeof sourceSnapshot === "object"
      ? sourceSnapshot
      : {
          keys: [...new Set(evidenceRefs.map((entry) => entry.key))],
        };
  let effectiveOpId = cleanId(opId);
  if (!effectiveOpId) {
    const basis = {
      scopeKey,
      action: proposal.action ?? null,
      type: proposal.type ?? null,
      key: proposal.key ?? null,
      target: proposal.target ?? null,
      expectedRev,
      field: proposal.field ?? null,
      value: proposal.value ?? null,
      content: proposal.content ?? null,
      sources: evidenceRefs.map((entry) =>
        entry.version === undefined ? entry.key : `${entry.key}@v${entry.version}`,
      ),
    };
    effectiveOpId = `op_${createHash("sha256")
      .update(JSON.stringify(basis))
      .digest("hex")
      .slice(0, 32)}`;
  }
  return normalizeCandidate(
    {
      jobKey,
      jobType,
      scopeKey,
      authority,
      action: proposal.action,
      payload: {
        type: proposal.type ?? null,
        field: proposal.field ?? null,
        target: proposal.target ?? null,
        expectedRev,
        value: proposal.value ?? null,
        quote: proposal.quote ?? null,
        confidence: proposal.confidence ?? null,
        importance: proposal.importance ?? null,
      },
      evidenceRefs,
      sourceSnapshot: snapshot,
      confidence: proposal.confidence ?? null,
      visibility,
      epoch,
      expectedVersion: expectedRev,
      opId: effectiveOpId,
      mode,
    },
    { now: Date.now() },
  );
}

/** 兼容门面：仅供 Apply 前统一校验，不是第二写入口。 */
export function validateLearningCandidate(input, options = {}) {
  return validateCandidate(input, options);
}
