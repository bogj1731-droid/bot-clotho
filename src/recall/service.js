// 03 授权回忆服务：只读编排，不提供发送、改好感、授予权限或写记忆接口。
// 读取顺序固定为：授权上下文 → 允许的元数据/证据组/当前版本 → 关键词匹配
// → 可选关系展开 → 排序/limit/字符预算 → 证据版本快照 → 受限模型视图。
// 读取绝不写 lastAccessedAt/lastConfirmedAt；失败时降级为空结果并标 partial。

import path from "node:path";
import { canRead } from "../security/access.js";
import { searchMatchQuality } from "../search.js";
import { normalizeVectorConfig } from "../vector/config.js";
import { VectorStore } from "../vector/store.js";
import { createVectorService } from "../vector/service.js";
import { createMemoryVectorSource } from "../vector/memory-source.js";
import { createVectorProvider } from "../extensions/vector-provider.js";
import { resolveRecallConfig } from "./config.js";
import { parseRecallIntent } from "./match.js";
import { expandAssociations, normalizeSupportSet } from "./graph.js";
import {
  decorateCandidateScore,
  rankRecallCandidates,
  toTimestampMs,
} from "./ranking.js";
import { buildRecallSnapshot, withModelRecallView } from "./handoff.js";

const SOURCE_VALUES = new Set(["auto", "memory", "history"]);
const MODE_VALUES = new Set(["prefetch", "explicit", "follow_up"]);
const ALLOWED_PURPOSES = new Set(["chat", "recall", "memory", "media_prompt"]);

const MEMORY_MISS_HINT =
  "没有找到相关长期记忆。可以改用 source=history 搜索当前会话聊天记录；如果是私人往事仍不确定，请如实说没有找到，不要编造。";
const MEMORY_DISABLED_HINT =
  "长期记忆已关闭，未查询长期记忆。可以改用 source=history 搜索当前会话聊天记录；如果是私人往事仍不确定，请如实说没有找到，不要编造。";
const NO_RESULTS_HINT =
  "本地没有找到相关记忆或当前会话记录。如果是私人往事，请如实说没有找到，不要编造。";
const PREFETCH_DISABLED_HINT = "自动预取已关闭（memory.maxInjected=0）。";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateQuery(query) {
  if (typeof query !== "string") throw new TypeError("recall.query 必须是字符串");
  const trimmed = query.trim();
  if (!trimmed) throw new TypeError("recall.query 不能为空");
  if (trimmed.length > 500) throw new TypeError("recall.query 过长");
  return trimmed;
}

function validateSource(source) {
  if (!SOURCE_VALUES.has(source)) {
    throw new TypeError("recall.source 必须是 auto、memory 或 history");
  }
  return source;
}

function validateLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new TypeError("recall.limit 必须是 1..50 的整数");
  }
  return limit;
}

function validateCharBudget(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError("recall.charBudget 必须是非负整数或 null");
  }
  return value;
}

function parseAsOf(asOf) {
  if (asOf === undefined || asOf === null) return null;
  if (typeof asOf === "number") {
    if (!Number.isFinite(asOf)) throw new TypeError("recall.asOf 必须是有效时间");
    return asOf;
  }
  if (asOf instanceof Date) {
    const time = asOf.getTime();
    if (!Number.isFinite(time)) throw new TypeError("recall.asOf 必须是有效时间");
    return time;
  }
  if (typeof asOf === "string") {
    const parsed = Date.parse(asOf);
    if (!Number.isFinite(parsed)) throw new TypeError("recall.asOf 必须是有效时间");
    return parsed;
  }
  throw new TypeError("recall.asOf 必须是毫秒时间或日期字符串");
}

function assertRecallAccess(access) {
  if (!isRecord(access)) {
    throw new TypeError("recall.access 必须是 AccessContext 对象");
  }
  if (!ALLOWED_PURPOSES.has(access.purpose)) {
    throw new TypeError("recall 不接受该访问用途");
  }
  // 用 canRead 校验最小可信形状；公开记录的来源仍受 canRead 复查。
  canRead(access, { status: "active", audience: { kind: "public" } });
}

function revOf(object) {
  const raw = object?.rev ?? object?.version;
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
}

function anchorIdOf(object) {
  return typeof object?.anchorId === "string" && object.anchorId.trim()
    ? object.anchorId
    : object?.id ?? null;
}

function textOfObject(object) {
  if (typeof object?.text === "string") return object.text;
  if (typeof object?.content === "string") return object.content;
  if (typeof object?.summary === "string") return object.summary;
  if (typeof object?.value?.text === "string") return object.value.text;
  return "";
}

function timeOfObject(object) {
  return {
    occurredAt: object?.occurredAt ?? object?.occurred_at ?? null,
    occurredTo: object?.occurredTo ?? object?.occurred_to ?? null,
    learnedAt:
      object?.learnedAt ??
      object?.learned_at ??
      object?.createdAt ??
      object?.created_at ??
      null,
    lastConfirmedAt:
      object?.lastConfirmedAt ?? object?.last_confirmed_at ?? null,
    validFrom: object?.validFrom ?? object?.valid_from ?? null,
    validTo: object?.validTo ?? object?.valid_to ?? null,
  };
}

function tenseOf(object, temporal) {
  if (temporal === "past") return "past";
  const state = String(object?.factState ?? object?.state ?? "").toLowerCase();
  if (["planned", "scheduled", "promised", "planned_to_join"].includes(state)) {
    return "planned";
  }
  if (["occurred", "completed", "done", "cancelled", "canceled", "expired"].includes(state)) {
    return "past";
  }
  return "current";
}

function directRoleOf(object) {
  for (const value of [object?.roleLabel, object?.displayRole]) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "直接命中";
}

function validWindow(object) {
  return {
    from: toTimestampMs(object?.validFrom ?? object?.valid_from),
    to: toTimestampMs(object?.validTo ?? object?.valid_to),
  };
}

function isValidAt(object, time) {
  const { from, to } = validWindow(object);
  if (from !== null && time < from) return false;
  if (to !== null && time >= to) return false;
  return true;
}

function latestRevision(list, field) {
  return list.slice().sort((left, right) => {
    const leftTime = toTimestampMs(left?.[field]);
    const rightTime = toTimestampMs(right?.[field]);
    const leftValue = leftTime === null ? -Infinity : leftTime;
    const rightValue = rightTime === null ? -Infinity : rightTime;
    if (leftValue !== rightValue) return leftValue - rightValue;
    return revOf(left) - revOf(right);
  })[list.length - 1];
}

/**
 * 同一事项有多版本时，先按 asOf/当前或历史时态选出一版，再做关键词匹配。
 * 授权检查发生在选出之前（service 只把 canRead 通过的对象交给这里），
 * 所以 asOf 不能回到撤权前读取，也不能绕过当前来源/受众限制。
 */
function selectFactRevisions(objects, { asOfMs, nowMs, preferHistorical }) {
  const byId = new Map();
  for (const object of objects) {
    if (!byId.has(object.id)) byId.set(object.id, []);
    byId.get(object.id).push(object);
  }
  const selected = new Map();
  for (const [id, list] of byId) {
    const sorted = list
      .slice()
      .sort((left, right) => revOf(left) - revOf(right));
    const anyValidity = list.some((object) => {
      const window = validWindow(object);
      return window.from !== null || window.to !== null;
    });
    let chosen = null;
    let temporal = "current";

    if (asOfMs !== null) {
      const valid = sorted.filter((object) => isValidAt(object, asOfMs));
      if (valid.length) {
        chosen = latestRevision(valid, "validFrom");
        temporal = asOfMs < nowMs ? "past" : "current";
      }
    } else if (preferHistorical) {
      const ended = sorted.filter((object) => {
        const window = validWindow(object);
        return window.to !== null && window.to <= nowMs;
      });
      const current = sorted.filter((object) => isValidAt(object, nowMs));
      if (ended.length) {
        chosen = latestRevision(ended, "validTo");
        temporal = "past";
      } else if (current.length) {
        if (!anyValidity && sorted.length > 1) {
          chosen = sorted[sorted.length - 2];
          temporal = "past";
        } else {
          chosen = latestRevision(current, "validFrom");
          temporal = "current";
        }
      } else if (sorted.length) {
        // 无当前版本、只有已经失效/尚未开始的版本：不回答“现在怎样”，
        // 历史查询可以按过去时使用（未来版本也不得伪装成过去）。
        const usable = sorted.filter((object) => {
          const window = validWindow(object);
          return window.from === null || window.from <= nowMs;
        });
        if (usable.length) {
          chosen = latestRevision(usable, "validTo");
          temporal = "past";
        }
      }
    } else {
      const current = sorted.filter((object) => isValidAt(object, nowMs));
      if (current.length) {
        chosen = latestRevision(current, "validFrom");
        temporal = "current";
      }
    }

    if (chosen) {
      selected.set(id, {
        id,
        rev: revOf(chosen),
        object: chosen,
        temporal,
      });
    }
  }
  return selected;
}

function prepareFactsGraph(
  access,
  rawFacts,
  { asOfMs, nowMs, preferHistorical },
) {
  const rawObjects = Array.isArray(rawFacts?.objects) ? rawFacts.objects : [];
  const rawEdges = Array.isArray(rawFacts?.edges) ? rawFacts.edges : [];
  let missingEvidence = false;

  const authorizedObjects = [];
  for (const object of rawObjects) {
    if (!isRecord(object)) continue;
    if (typeof object.id !== "string" || !object.id.trim()) continue;
    let readable = false;
    try {
      readable = canRead(access, object);
    } catch {
      readable = false;
    }
    if (!readable) continue;
    if (!normalizeSupportSet(object.supportSet).length) {
      missingEvidence = true;
      continue;
    }
    authorizedObjects.push(object);
  }

  const nodes = selectFactRevisions(authorizedObjects, {
    asOfMs,
    nowMs,
    preferHistorical,
  });

  const edges = [];
  const seen = new Set();
  for (const edge of rawEdges) {
    if (!isRecord(edge)) continue;
    if (typeof edge.id !== "string" || !edge.id.trim() || seen.has(edge.id)) {
      continue;
    }
    let readable = false;
    try {
      readable = canRead(access, edge);
    } catch {
      readable = false;
    }
    if (!readable) continue;
    if (!normalizeSupportSet(edge.supportSet).length) {
      missingEvidence = true;
      continue;
    }
    seen.add(edge.id);
    edges.push(edge);
  }

  return { nodes, edges, missingEvidence };
}

function makeFactCandidate(object, options) {
  const {
    rev,
    temporal,
    q,
    tier,
    exactReference,
    lexical,
    direct,
    order,
    path = [],
    role = null,
    explain = null,
    supportSet = null,
    sourceSnapshot = undefined,
    predicate = "direct",
  } = options;
  return {
    key: `fact:${object.id}@${rev}`,
    id: object.id,
    rev,
    anchorId: anchorIdOf(object),
    predicate,
    speaker:
      typeof object.speaker === "string"
        ? object.speaker
        : isRecord(object.speaker) && typeof object.speaker.id === "string"
          ? object.speaker.id
          : null,
    factState: object.factState ?? "reported",
    time: timeOfObject(object),
    supportSet: normalizeSupportSet(
      supportSet === null ? object.supportSet : supportSet,
    ),
    path: Array.isArray(path) ? path : [],
    direct: direct === true,
    exactReference: exactReference === true,
    quality: q,
    q,
    tier: tier ?? (direct ? "direct" : "association"),
    lexical: lexical ?? 0,
    importance: object.importance,
    temporalClass:
      object.temporalClass ??
      object.halfLifeClass ??
      object.stability ??
      object.category ??
      object.type ??
      null,
    temporalState: temporal,
    tense: tenseOf(object, temporal),
    role: role ?? (direct ? directRoleOf(object) : "关联"),
    explain,
    kind: "fact",
    text: textOfObject(object),
    order,
    sourceSnapshot:
      sourceSnapshot === undefined ? (object.sourceSnapshot ?? null) : sourceSnapshot,
    audience: object.audience ?? null,
    object,
  };
}

function makeLegacyCandidate(row, query, order) {
  if (!isRecord(row) || typeof row.id !== "string" || !row.id) return null;
  const text = typeof row.text === "string" ? row.text : "";
  if (!text.trim()) return null;
  const match = searchMatchQuality(text, query, {
    id: row.id,
    anchorId: row.anchorId ?? row.id,
  });
  if (!match) return null;
  const rev = Number.isSafeInteger(row.version)
    ? row.version
    : Number.isSafeInteger(row.rev)
      ? row.rev
      : 1;
  const supportSet = normalizeSupportSet(row.supportSet);
  return {
    key: `memory:${row.id}@${rev}`,
    id: row.id,
    rev,
    anchorId: typeof row.anchorId === "string" ? row.anchorId : row.id,
    predicate: "direct",
    speaker: typeof row.speaker === "string" ? row.speaker : null,
    factState: row.factState ?? "reported",
    time: timeOfObject(row),
    supportSet: supportSet.length ? supportSet : [`memory:${row.id}`],
    path: [],
    direct: true,
    exactReference: match.exactReference,
    quality: match.quality,
    q: match.quality,
    tier: match.tier,
    lexical: match.lexical,
    importance: row.importance,
    temporalClass: row.type ?? null,
    temporalState: "current",
    tense: tenseOf(row, "current"),
    role: "直接记忆",
    explain: null,
    kind: "memory",
    text,
    order,
    sourceSnapshot: row.sourceSnapshot ?? null,
    audience: row.audience ?? null,
    _backing: "store_memory",
    _row: row,
  };
}

function makeHistoryCandidate(
  row,
  { query, conversationKey, order, backing },
) {
  if (!isRecord(row)) return null;
  const text =
    typeof row.content === "string"
      ? row.content
      : typeof row.text === "string"
        ? row.text
        : "";
  if (!text.trim()) return null;
  const at =
    row.at ?? row.time ?? row.timestamp ?? row.occurredAt ?? row.occurred_at ?? null;
  const match = searchMatchQuality(text, query, {
    id: row.id ?? row.messageId ?? null,
    anchorId: null,
  });
  if (!match) return null;
  const role =
    typeof row.role === "string" && row.role.trim() ? row.role.trim() : "history";
  const kindPrefix = backing === "platform" ? "platform" : "history";
  const rawId = row.id ?? row.messageId ?? null;
  const id =
    typeof rawId === "string" && rawId
      ? `${kindPrefix}:${rawId}`
      : `${kindPrefix}:${conversationKey ?? "local"}:${order}`;
  return {
    key: `${kindPrefix}:${String(rawId ?? order)}@0`,
    id,
    rev: 0,
    anchorId: null,
    predicate: "history",
    speaker: role,
    factState: "observed",
    time: {
      occurredAt: at,
      occurredTo: null,
      learnedAt: row.learnedAt ?? at,
      lastConfirmedAt: row.lastConfirmedAt ?? null,
      validFrom: null,
      validTo: null,
    },
    supportSet: normalizeSupportSet(row.supportSet),
    path: [],
    direct: true,
    exactReference: match.exactReference,
    quality: match.quality,
    q: match.quality,
    tier: match.tier,
    lexical: match.lexical,
    importance: row.importance,
    temporalClass: "event",
    temporalState: "past",
    tense: "past",
    role,
    explain: null,
    kind: "history",
    text,
    order,
    sourceSnapshot: row.sourceSnapshot ?? null,
    audience: row.audience ?? null,
    _backing: backing,
    _row: row,
  };
}

function publicResult(candidate) {
  const path = (candidate.path ?? []).map((step) => {
    const { sourceSnapshot: _ignored, ...rest } = step;
    return {
      ...rest,
      supportSet: [...(step.supportSet ?? [])],
    };
  });
  return {
    id: candidate.id,
    rev: candidate.rev,
    anchorId: candidate.anchorId ?? null,
    predicate: candidate.predicate,
    speaker: candidate.speaker ?? null,
    factState: candidate.factState ?? "reported",
    time: { ...candidate.time },
    supportSet: [...candidate.supportSet],
    path,
    text: candidate.text,
    role: candidate.role,
    tense: candidate.tense,
    direct: candidate.direct === true,
    exactReference: candidate.exactReference === true,
    quality: candidate.quality,
    q: candidate.q,
    tier: candidate.tier,
    lexical: candidate.lexical,
    score: candidate.score,
    importance: candidate.importance ?? null,
    importanceTerm: candidate.importanceTerm,
    decay: candidate.decay,
    ageDays: candidate.ageDays,
    halfLifeDays: candidate.halfLifeDays,
    halfLifeClass: candidate.halfLifeClass,
    temporalState: candidate.temporalState,
    explain: candidate.explain ?? null,
    kind: candidate.kind,
  };
}

function resultCharLength(candidate) {
  return Math.min(500, Array.from(String(candidate.text ?? "")).length);
}

function selectCandidates(ranked, { limit, extraItems, charBudget }) {
  const selected = [];
  let extras = 0;
  for (const candidate of ranked) {
    if (selected.length >= limit) break;
    if (candidate.direct !== true) {
      if (extras >= extraItems) continue;
      extras += 1;
    }
    selected.push(candidate);
  }
  if (charBudget !== null && charBudget !== undefined) {
    let total = selected.reduce((sum, candidate) => sum + resultCharLength(candidate), 0);
    while (total > charBudget && selected.length) {
      // 先删最弱的关联补项；没有补项时才动直接证据。
      let index = -1;
      for (let cursor = selected.length - 1; cursor >= 0; cursor -= 1) {
        if (selected[cursor].direct !== true) {
          index = cursor;
          break;
        }
      }
      if (index === -1) index = selected.length - 1;
      total -= resultCharLength(selected[index]);
      selected.splice(index, 1);
    }
  }
  return selected;
}

export class RecallService {
  constructor(options = {}) {
    this.store = options.store ?? null;
    this.memoryService = options.memoryService ?? null;
    this.gate = options.gate ?? options.readGate ?? null;
    this.configInput = options.config ?? {};
    this.now =
      typeof options.now === "function"
        ? options.now
        : options.now !== undefined
          ? () => options.now
          : () => Date.now();
    this.factsProvider = options.factsProvider ?? null;
    this.vectorService = options.vectorService ?? null;
    this.historyProvider = options.historyProvider ?? null;
    this.platformHistory = options.platformHistory ?? null;
    this.charBudget = validateCharBudget(options.charBudget);
  }

  _config() {
    const config =
      typeof this.configInput === "function" ? this.configInput() : this.configInput;
    return isRecord(config) ? config : {};
  }

  _nowMs() {
    let value;
    try {
      value = this.now();
    } catch {
      return Date.now();
    }
    const time = toTimestampMs(value);
    return time === null ? Date.now() : time;
  }

  async _loadFacts(access, context) {
    const provider = this.factsProvider;
    if (!provider) return { objects: [], edges: [] };
    let data;
    if (typeof provider === "function") {
      data = await provider(access, context);
    } else if (typeof provider.load === "function") {
      data = await provider.load(access, context);
    } else if (typeof provider.eligible === "function") {
      data = await provider.eligible(access, context);
    } else {
      throw new TypeError("factsProvider 必须是函数或含 load/eligible 的对象");
    }
    if (data === null || data === undefined) return { objects: [], edges: [] };
    if (Array.isArray(data)) return { objects: data, edges: [] };
    if (!isRecord(data)) {
      throw new TypeError("factsProvider 返回格式无效");
    }
    return {
      objects: Array.isArray(data.objects) ? data.objects : [],
      edges: Array.isArray(data.edges) ? data.edges : [],
    };
  }

  async _loadLocalHistory(access, { query, conversationKey, config }) {
    if (typeof this.historyProvider === "function") {
      const rows = await this.historyProvider(access, {
        query,
        limit: config.maxPerKey,
        conversationKey,
      });
      if (!Array.isArray(rows)) {
        throw new TypeError("historyProvider 必须返回数组");
      }
      return { rows, backing: "provider_history", unavailable: false };
    }
    if (!this.store) return { rows: [], backing: null, unavailable: false };
    if (
      !this.gate ||
      typeof this.gate.filterHistoryRows !== "function" ||
      typeof this.store.searchHistory !== "function"
    ) {
      return { rows: [], backing: "store_history", unavailable: true };
    }
    if (!conversationKey) {
      return { rows: [], backing: "store_history", unavailable: true };
    }
    const rows = await this.store.searchHistory(conversationKey, query, {
      limit: config.maxPerKey,
      access,
      gate: this.gate,
    });
    return {
      rows: Array.isArray(rows) ? rows : [],
      backing: "store_history",
      unavailable: false,
    };
  }

  async _loadPlatformHistory(access, { query, platformHistory = null }) {
    const provider =
      typeof platformHistory === "function" ? platformHistory : this.platformHistory;
    if (typeof provider !== "function") {
      return { rows: [], unavailable: false };
    }
    if (!this.gate || typeof this.gate.filterRemoteHistory !== "function") {
      // 无法确认平台历史来源时不能采用。
      return { rows: [], unavailable: true };
    }
    const fetched = await provider(access, { query });
    const rows = Array.isArray(fetched) ? fetched : [];
    const filtered = await this.gate.filterRemoteHistory(access, rows);
    return {
      rows: Array.isArray(filtered) ? filtered : [],
      unavailable: false,
    };
  }

  _emptyResult({ access, asOfMs, nowMs, source, hint, partial = false }) {
    const snapshot = buildRecallSnapshot({
      items: [],
      gateSnapshot: null,
      access,
      asOf: asOfMs,
      nowMs,
    });
    const result = {
      found: false,
      source,
      results: [],
      snapshot,
      partial,
    };
    if (hint) result.hint = hint;
    Object.defineProperty(result, "__sourceSnapshot", {
      value: snapshot,
      enumerable: false,
      configurable: true,
      writable: false,
    });
    return withModelRecallView(result);
  }

  /**
   * 授权回忆入口。
   * @param {object} access AccessContext
   * @param {{query:string, source?:string, mode?:string, limit?:number, asOf?:number|string|Date, memoryKey?:string, conversationKey?:string, charBudget?:number|null, scopeKeys?:string[]}} options
   */
  async recall(access, options = {}) {
    if (!isRecord(options)) throw new TypeError("recall 选项必须是对象");
    const query = validateQuery(options.query);
    const requestedSource = validateSource(options.source ?? "auto");
    const mode = options.mode ?? "explicit";
    if (!MODE_VALUES.has(mode)) {
      throw new TypeError("recall.mode 必须是 prefetch、explicit 或 follow_up");
    }
    assertRecallAccess(access);

    const config = resolveRecallConfig(this._config());
    const nowMs = this._nowMs();
    const asOfMs = parseAsOf(options.asOf);
    const intent = parseRecallIntent(query);
    const limitOption =
      options.limit === undefined || options.limit === null
        ? mode === "prefetch"
          ? config.maxInjected
          : 10
        : validateLimit(options.limit);
    const charBudget =
      options.charBudget === undefined
        ? this.charBudget
        : validateCharBudget(options.charBudget);
    const memoryKey =
      typeof options.memoryKey === "string" && options.memoryKey
        ? options.memoryKey
        : null;
    const conversationKey =
      typeof options.conversationKey === "string" && options.conversationKey
        ? options.conversationKey
        : null;

    if (mode === "prefetch" && config.maxInjected === 0) {
      return this._emptyResult({
        access,
        asOfMs,
        nowMs,
        source: requestedSource === "memory" ? "memory" : "none",
        hint: PREFETCH_DISABLED_HINT,
        partial: !config.associationValid,
      });
    }

    const limit =
      mode === "prefetch" ? Math.min(limitOption, config.maxInjected) : limitOption;
    const association = config.association;
    const associationEnabled = config.associationValid && association.enabled;
    const halfLifeDays = association.halfLifeDays;
    let partial = !config.associationValid;
    let order = 0;

    let memoryCandidates = [];
    if (requestedSource !== "history" && config.memoryEnabled) {
      const directCandidates = [];

      if (this.memoryService) {
        if (
          memoryKey &&
          typeof this.memoryService.read === "function"
        ) {
          try {
            const extraKeys = Array.isArray(access.legacyMemoryKeys)
              ? access.legacyMemoryKeys.filter((key) => typeof key === "string" && key)
              : [];
            const keys = [...new Set([memoryKey, ...extraKeys])];
            const result = await this.memoryService.read(access, {
              keys,
              limit: config.maxPerKey,
              asOf: asOfMs,
            });
            if (result?.partial === true) partial = true;
            for (const row of Array.isArray(result?.items) ? result.items : []) {
              const candidate = makeLegacyCandidate(
                {
                  ...row,
                  id: row.id ?? row.memoryId,
                  version: row.version ?? row.revision,
                  supportSet: row.supportSet ?? (row.memoryId ? [`memory:${row.memoryId}`] : undefined),
                },
                query,
                order,
              );
              if (candidate) {
                directCandidates.push(candidate);
                order += 1;
              }
            }
          } catch {
            partial = true;
          }
        } else {
          // 缺少授权记忆服务或记忆键时绝不无授权直读，也不回落旧 Store。
          partial = true;
        }
      } else if (this.store && memoryKey) {
        // 未注入 MemoryService：没有新的授权读取门面时保守降级，不直读旧表。
        partial = true;
      }

      let factsPrepared = null;
      if (this.factsProvider) {
        try {
          const rawFacts = await this._loadFacts(access, {
            asOf: asOfMs,
            memoryKey,
            conversationKey,
            scopeKeys: Array.isArray(options.scopeKeys) ? options.scopeKeys : null,
          });
          factsPrepared = prepareFactsGraph(access, rawFacts, {
            asOfMs,
            nowMs,
            preferHistorical: intent.preferHistorical,
          });
          if (factsPrepared.missingEvidence) partial = true;
        } catch {
          partial = true;
          factsPrepared = null;
        }
      }

      const factsDirect = [];
      if (factsPrepared) {
        for (const node of factsPrepared.nodes.values()) {
          const object = node.object;
          const match = searchMatchQuality(textOfObject(object), query, {
            id: object.id,
            anchorId: anchorIdOf(object),
          });
          if (!match) continue;
          const candidate = makeFactCandidate(object, {
            rev: node.rev,
            temporal: node.temporal,
            q: match.quality,
            tier: match.tier,
            exactReference: match.exactReference,
            lexical: match.lexical,
            direct: true,
            order,
            predicate: "direct",
          });
          factsDirect.push(candidate);
          directCandidates.push(candidate);
          order += 1;
        }
      }

      const allCandidates = directCandidates.slice();
      if (
        associationEnabled &&
        factsPrepared &&
        factsDirect.length &&
        association.extraItems > 0
      ) {
        const maxExpansions =
          mode === "follow_up" || (mode === "explicit" && intent.followUp) ? 2 : 1;
        try {
          const expanded = expandAssociations({
            seeds: factsDirect.map((candidate) => ({
              id: candidate.id,
              rev: candidate.rev,
              q: candidate.q,
              order: candidate.order,
            })),
            nodes: factsPrepared.nodes,
            edges: factsPrepared.edges,
            minEdgeScore: association.minEdgeScore,
            extraItems: association.extraItems,
            maxExpansions,
            predicateFilter: intent.predicateFilter,
            preferredPredicates: intent.preferredPredicates,
          });
          for (const expansion of expanded.expansions) {
            const node = factsPrepared.nodes.get(expansion.id);
            if (!node) continue;
            const candidate = makeFactCandidate(node.object, {
              rev: node.rev,
              temporal: node.temporal,
              q: expansion.q,
              tier: "association",
              exactReference: false,
              lexical: 0,
              direct: false,
              order,
              predicate: expansion.predicate,
              path: expansion.path,
              role: expansion.role,
              explain: expansion.explain,
              supportSet: expansion.supportSet,
              sourceSnapshot: expansion.sourceSnapshot ?? null,
            });
            allCandidates.push(candidate);
            order += 1;
          }
        } catch {
          partial = true;
        }
      }
      // 可选语义召回：仅在 03 已过滤的 allowedIdsAndRevs 内进行，向量层仍会复查
      // ReadGate/修订号。任何未就绪、失败或非 ok 状态都静默回退到原有关键词召回。
      if (this.vectorService && factsPrepared && query) {
        try {
          const allowedIdsAndRevs = [];
          for (const node of factsPrepared.nodes.values()) {
            allowedIdsAndRevs.push({ id: node.object.id, rev: node.rev });
          }
          if (allowedIdsAndRevs.length) {
            const result = await this.vectorService.search(access, {
              query,
              allowedIdsAndRevs,
              limit: 5,
            });
            if (result?.status === "ok" && Array.isArray(result.hits)) {
              const seen = new Set(allCandidates.map((candidate) => candidate.key));
              for (const hit of result.hits) {
                if (!hit || typeof hit.id !== "string") continue;
                const node = factsPrepared.nodes.get(hit.id);
                if (!node || node.rev !== hit.rev) continue;
                const similarity =
                  typeof hit.similarity === "number" && Number.isFinite(hit.similarity)
                    ? Math.max(0, Math.min(1, hit.similarity))
                    : 0;
                const candidate = makeFactCandidate(node.object, {
                  rev: node.rev,
                  temporal: node.temporal,
                  q: similarity,
                  tier: "vector",
                  exactReference: false,
                  lexical: 0,
                  // 向量命中是对当前查询的直接语义召回，不属于 association 补项，
                  // 因此不占用 extraItems 名额。
                  direct: true,
                  order,
                  predicate: "semantic",
                  role: "语义相似",
                  explain: "向量语义检索",
                });
                if (seen.has(candidate.key)) continue;
                seen.add(candidate.key);
                allCandidates.push(candidate);
                order += 1;
              }
            }
          }
        } catch {
          // 向量失败只降级，不影响关键词/关联召回，也不追加 partial。
        }
      }
      memoryCandidates = allCandidates;
    }

    let finalCandidates = [];
    let resultSource = "none";
    let origin = null;
    let hint = null;

    if (requestedSource === "memory") {
      finalCandidates = memoryCandidates;
      resultSource = "memory";
      if (!finalCandidates.length) {
        hint = config.memoryEnabled ? MEMORY_MISS_HINT : MEMORY_DISABLED_HINT;
      }
    } else if (requestedSource === "auto" && memoryCandidates.length) {
      finalCandidates = memoryCandidates;
      resultSource = "memory";
    } else {
      let local = {
        rows: [],
        backing: null,
        unavailable: false,
      };
      try {
        local = await this._loadLocalHistory(access, {
          query,
          conversationKey,
          config,
        });
      } catch {
        partial = true;
        local = { rows: [], backing: null, unavailable: false };
      }
      if (local.unavailable) partial = true;
      const historyCandidates = [];
      for (const row of local.rows) {
        const candidate = makeHistoryCandidate(row, {
          query,
          conversationKey,
          order,
          backing: local.backing ?? "store_history",
        });
        if (candidate) {
          historyCandidates.push(candidate);
          order += 1;
        }
      }
      if (historyCandidates.length) {
        finalCandidates = historyCandidates;
        resultSource = "history";
        origin = "local";
      } else {
        let platform = { rows: [], unavailable: false };
        try {
          platform = await this._loadPlatformHistory(access, {
            query,
            platformHistory: options.platformHistory,
          });
        } catch {
          partial = true;
        }
        if (platform.unavailable) partial = true;
        const remoteCandidates = [];
        for (const row of platform.rows) {
          const candidate = makeHistoryCandidate(row, {
            query,
            conversationKey: null,
            order,
            backing: "platform",
          });
          if (candidate) {
            remoteCandidates.push(candidate);
            order += 1;
          }
        }
        if (remoteCandidates.length) {
          finalCandidates = remoteCandidates;
          resultSource = "history";
          origin = "platform";
        } else {
          finalCandidates = [];
          resultSource = "none";
          hint = NO_RESULTS_HINT;
        }
      }
    }

    const decorated = finalCandidates.map((candidate) =>
      decorateCandidateScore(candidate, { nowMs, halfLifeDays }),
    );
    const ranked = rankRecallCandidates(decorated);
    let selected = selectCandidates(ranked, {
      limit,
      extraItems: associationEnabled ? association.extraItems : 0,
      charBudget,
    });

    const memoryRows = [];
    const historyRows = [];
    const remoteMessages = [];
    for (const candidate of selected) {
      if (candidate._backing === "store_memory") memoryRows.push(candidate._row);
      else if (candidate._backing === "store_history") historyRows.push(candidate._row);
      else if (candidate._backing === "platform") remoteMessages.push(candidate._row);
    }

    let gateSnapshot = null;
    let snapshotFailure = false;
    const hasGateBacked =
      memoryRows.length > 0 || historyRows.length > 0 || remoteMessages.length > 0;
    if (hasGateBacked) {
      if (this.gate && typeof this.gate.captureSnapshot === "function") {
        try {
          gateSnapshot = await this.gate.captureSnapshot({
            memoryRows,
            historyRows,
            remoteMessages,
          });
          if (!gateSnapshot) snapshotFailure = true;
        } catch {
          snapshotFailure = true;
        }
      } else {
        snapshotFailure = true;
      }
    }
    if (snapshotFailure) {
      partial = true;
      // 没有可靠快照的仓储/平台/私有结果退出；只保留自身带证据组的授权事实。
      selected = selected.filter(
        (candidate) =>
          candidate.kind === "fact" &&
          normalizeSupportSet(candidate.supportSet).length > 0,
      );
    }

    const snapshot = buildRecallSnapshot({
      items: selected,
      gateSnapshot: snapshotFailure ? null : gateSnapshot,
      access,
      asOf: asOfMs,
      nowMs,
    });
    const results = selected.map(publicResult);
    const found = results.length > 0;
    let source;
    if (found) source = resultSource;
    else source = requestedSource === "memory" ? "memory" : "none";
    if (!found && !hint) {
      hint =
        requestedSource === "memory"
          ? config.memoryEnabled
            ? MEMORY_MISS_HINT
            : MEMORY_DISABLED_HINT
          : NO_RESULTS_HINT;
    }

    const result = {
      found,
      source,
      results,
      snapshot,
      partial,
    };
    if (origin && found && source === "history") result.origin = origin;
    if (hint) result.hint = hint;
    Object.defineProperty(result, "__sourceSnapshot", {
      value: snapshot,
      enumerable: false,
      configurable: true,
      writable: false,
    });
    return withModelRecallView(result);
  }

  async prefetch(access, options = {}) {
    return this.recall(access, { ...options, mode: "prefetch" });
  }

  async snapshotIsCurrent(snapshot) {
    if (!snapshot || !this.gate || typeof this.gate.snapshotIsCurrent !== "function") {
      return false;
    }
    try {
      return Boolean(await this.gate.snapshotIsCurrent(snapshot));
    } catch {
      return false;
    }
  }
}

export function createRecallService(options = {}) {
  return new RecallService(options);
}

function memoryClaimText(value) {
  if (!isRecord(value)) return null;
  const predicate = typeof value.predicate === "string" ? value.predicate.trim() : "";
  if (!predicate) return null;
  const typed = value.typedValue;
  let rendered;
  if (typeof typed === "string") rendered = typed.trim();
  else if (typeof typed === "number" && Number.isFinite(typed)) rendered = String(typed);
  else if (typeof typed === "boolean") rendered = typed ? "true" : "false";
  else if (isRecord(typed) && typeof typed.text === "string") rendered = typed.text.trim();
  else return null;
  if (!rendered) return null;
  return `${predicate}: ${rendered}`;
}

/**
 * 将授权 MemoryStore 的 claim 适配为 Recall factsProvider。只读、不扩权；
 * 仅在显式启用向量扩展时由装配代码注入，未启用时 Recall 默认行为不变。
 */
export function createMemoryRecallFacts({ memory, limit = 500 } = {}) {
  const store = memory?.eligible && memory?.read ? memory : memory?.store;
  if (!store || typeof store.eligible !== "function" || typeof store.read !== "function") {
    throw new TypeError("createMemoryRecallFacts 需要 MemoryService 或 MemoryStore");
  }
  const max = Number.isSafeInteger(limit) && limit > 0 ? limit : 500;
  return {
    async load(access, context = {}) {
      const asOf = Number.isFinite(context.asOf) ? context.asOf : null;
      const metas = await store.eligible(access, { kind: "claim", asOf });
      const objects = [];
      for (const meta of Array.isArray(metas) ? metas : []) {
        if (objects.length >= max) break;
        if (!meta || typeof meta.id !== "string") continue;
        const current = await store.read(access, { id: meta.id, asOf });
        if (!current || current.rev !== meta.rev) continue;
        const text = memoryClaimText(current.value);
        if (!text) continue;
        objects.push({
          id: current.id,
          rev: current.rev,
          kind: "claim",
          status: current.status,
          factState: current.factState,
          importance: current.importance,
          text,
          predicate: current.value?.predicate ?? "direct",
          value: current.value,
          audience: current.supportSet?.audience ?? null,
          supportSet: [current.supportSet?.setId].filter(Boolean),
          sourceSnapshot: current.sourceSnapshot ?? null,
        });
      }
      return { objects, edges: [] };
    },
  };
}

/**
 * 组装可选的向量召回运行时。只有显式启用且配置/派生库/embedder 均就绪才返回
 * available=true；不自动启动索引/重建，不替换 Recall 或 Gateway。
 */
export async function createRecallVectorRuntime({
  config,
  memory,
  stateRoot = null,
  budget = null,
  logger = null,
  localTransport = undefined,
  remoteTransport = undefined,
  filePath = null,
  loader = undefined,
} = {}) {
  let normalized;
  try {
    normalized = normalizeVectorConfig(config?.vector ?? config ?? {});
  } catch {
    return {
      available: false,
      reason: "invalid_config",
      service: null,
      store: null,
      close: async () => {},
    };
  }
  if (normalized.status !== "ready") {
    return {
      available: false,
      reason: normalized.reason ?? normalized.status ?? "disabled",
      service: null,
      store: null,
      close: async () => {},
    };
  }
  let store = null;
  try {
    const sourceStore = memory?.eligible && memory?.read ? memory : memory?.store;
    if (!sourceStore) {
      return {
        available: false,
        reason: "memory_source_unavailable",
        service: null,
        store: null,
        close: async () => {},
      };
    }
    const derivedPath =
      filePath ??
      (typeof stateRoot === "string" && stateRoot.trim()
        ? path.join(stateRoot, "vectors.sqlite")
        : null);
    if (!derivedPath) {
      return {
        available: false,
        reason: "state_root_missing",
        service: null,
        store: null,
        close: async () => {},
      };
    }
    store = await VectorStore.open({
      filePath: derivedPath,
      ...(loader !== undefined ? { loader } : {}),
    });
    if (store.status !== "ready") {
      const reason = store.reason ?? "vector_store_unavailable";
      try {
        store.close();
      } catch {
        // ignore
      }
      return {
        available: false,
        reason,
        service: null,
        store: null,
        close: async () => {},
      };
    }
    const provider = createVectorProvider({
      config: normalized,
      ...(budget ? { budget } : {}),
      ...(localTransport !== undefined ? { localTransport } : {}),
      ...(remoteTransport !== undefined ? { remoteTransport } : {}),
    });
    const source = createMemoryVectorSource({ memory: sourceStore });
    const service = createVectorService({
      config: normalized,
      store,
      source,
      embedder: provider,
    });
    return {
      available: true,
      reason: null,
      service,
      store,
      provider,
      source,
      close: async () => {
        try {
          store.close();
        } catch {
          // ignore
        }
      },
    };
  } catch (error) {
    try {
      store?.close?.();
    } catch {
      // ignore
    }
    logger?.warn?.("vector runtime unavailable", {
      message: error?.message ?? String(error),
    });
    return {
      available: false,
      reason: "vector_runtime_unavailable",
      service: null,
      store: null,
      close: async () => {},
    };
  }
}
