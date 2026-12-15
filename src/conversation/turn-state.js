/**
 * 04-Conversation · TurnState
 *
 * 一轮对话的状态与合法迁移。纯函数/纯数据，不读取存储、不调用模型、
 * 不发送、不提交。Coordinator 用它在每个边界检查取消/超时/去重，
 * 保证终态之后不会再生成、再规划或再投递。
 */

export const TURN_STATES = Object.freeze([
  "collecting",
  "context_building",
  "generating",
  "reviewing",
  "planning",
  "delivering",
  "committing",
  "committed",
  "silent",
  "suppressed",
  "expired",
  "cancelled",
  "failed",
  "unknown",
]);

export const TERMINAL_TURN_STATES = Object.freeze([
  "committed",
  "silent",
  "suppressed",
  "expired",
  "cancelled",
  "failed",
  "unknown",
]);

const TERMINAL_SET = new Set(TERMINAL_TURN_STATES);

const TRANSITIONS = Object.freeze({
  collecting: Object.freeze([
    "context_building",
    "cancelled",
    "suppressed",
    "expired",
    "failed",
  ]),
  context_building: Object.freeze([
    "generating",
    "silent",
    "suppressed",
    "cancelled",
    "expired",
    "failed",
  ]),
  generating: Object.freeze([
    "reviewing",
    "planning",
    "silent",
    "suppressed",
    "cancelled",
    "expired",
    "failed",
  ]),
  reviewing: Object.freeze([
    "planning",
    "silent",
    "suppressed",
    "cancelled",
    "expired",
    "failed",
  ]),
  planning: Object.freeze(["delivering", "suppressed", "cancelled", "expired", "failed"]),
  delivering: Object.freeze(["committing", "suppressed", "cancelled", "expired", "failed", "unknown"]),
  committing: Object.freeze(["committed", "failed", "unknown"]),
});

const ALLOWED = new Map(
  Object.entries(TRANSITIONS).map(([from, targets]) => [from, new Set(targets)]),
);

export class TurnStateError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "TurnStateError";
    this.code = code;
    Object.assign(this, details);
  }
}

export function isTerminalTurnState(state) {
  return TERMINAL_SET.has(state);
}

export function canTransitionTurnState(from, to) {
  if (from === to) return true;
  if (isTerminalTurnState(from)) return false;
  const allowed = ALLOWED.get(from);
  return Boolean(allowed && allowed.has(to));
}

export function assertTurnState(state) {
  if (!TURN_STATES.includes(state)) {
    throw new TurnStateError("INVALID_STATE", `未知的 TurnState：${String(state)}`, { state });
  }
  return state;
}

/**
 * 创建一轮的状态对象。state 本身保持可序列化，Coordinator 可直接写入
 * Turn 对象；事件/原因只作为只读审计元数据。
 */
export function createTurnState({
  turnId = null,
  conversationKey = null,
  initial = "collecting",
  now = Date.now,
  onTransition = null,
} = {}) {
  assertTurnState(initial);
  let state = initial;
  const clock = typeof now === "function" ? now : () => Date.now();
  const history = [
    {
      from: null,
      to: initial,
      at: Number.isFinite(clock()) ? clock() : Date.now(),
      reason: "created",
    },
  ];

  const record = {
    turnId,
    conversationKey,
    createdAt: history[0].at,
    updatedAt: history[0].at,
    reason: "created",
    terminal: isTerminalTurnState(initial),
    get state() {
      return state;
    },
    get history() {
      return history.slice();
    },
    canAdvance(to) {
      return canTransitionTurnState(state, to);
    },
    advance(to, { reason = null, at = null } = {}) {
      assertTurnState(to);
      if (to === state) return record;
      if (!canTransitionTurnState(state, to)) {
        throw new TurnStateError(
          "INVALID_TRANSITION",
          `TurnState 不能从 ${state} 迁移到 ${to}`,
          { from: state, to, turnId },
        );
      }
      const from = state;
      const time = Number.isFinite(at) ? at : Number.isFinite(clock()) ? clock() : Date.now();
      state = to;
      record.updatedAt = time;
      record.reason = reason;
      record.terminal = isTerminalTurnState(to);
      history.push({ from, to, at: time, reason });
      if (typeof onTransition === "function") {
        try {
          onTransition({ turnId, from, to, reason, at: time });
        } catch {
          // 审计回调失败不得破坏状态机的确定性。
        }
      }
      return record;
    },
    /**
     * 取消只在尚未进入 transport 时生效；已开始 transport 返回 locked，
     * 调用方必须等待真实 settle（成功/失败/unknown），不能伪回滚。
     */
    cancel({ reason = "cancelled", transportStarted = false, at = null } = {}) {
      if (isTerminalTurnState(state)) {
        return { changed: false, state, reason: "terminal" };
      }
      if (transportStarted || state === "committing") {
        return { changed: false, state, reason: "locked", locked: true };
      }
      if (state === "delivering") {
        // delivering 但 transport 尚未开始：允许在第一个单元前取消。
        const time = Number.isFinite(at) ? at : clock();
        const from = state;
        state = "cancelled";
        record.updatedAt = time;
        record.reason = reason;
        record.terminal = true;
        history.push({ from, to: "cancelled", at: time, reason });
        return { changed: true, state, reason };
      }
      record.advance("cancelled", { reason, at });
      return { changed: true, state, reason };
    },
    toJSON() {
      return {
        turnId,
        conversationKey,
        state,
        terminal: isTerminalTurnState(state),
        reason: record.reason,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        history: history.map((entry) => ({ ...entry })),
      };
    },
  };

  return record;
}

/**
 * 组装本轮的可追溯标识：turnId 绑定会话、attemptId 绑定同轮重试、
 * planId 绑定一次具体计划。调用方可注入 now/random 以保持测试确定性。
 */
export function createTurnId(
  conversationKey,
  { now = Date.now, random = Math.random, prefix = "turn" } = {},
) {
  const key = String(conversationKey ?? "conversation");
  let hash = 2166136261;
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const time = Number.isFinite(Number(now())) ? Number(now()) : Date.now();
  const entropy = Math.floor(
    Math.abs(Number(typeof random === "function" ? random() : Math.random())) *
      0xffffffff,
  );
  return `${prefix}_${(hash >>> 0).toString(36)}_${time.toString(36)}_${entropy.toString(36)}`;
}

export function createAttemptId(turnId, attempt = 1, { prefix = "attempt" } = {}) {
  const base = String(turnId ?? "turn");
  const index = Number.isInteger(attempt) && attempt > 0 ? attempt : 1;
  return `${prefix}_${base}_${index}`;
}

export function createPlanId(turnId, attemptId = null, { prefix = "plan" } = {}) {
  const base = String(turnId ?? "turn");
  const attempt = attemptId == null ? "" : `_${String(attemptId)}`;
  return `${prefix}_${base}${attempt}`;
}

/**
 * 仅从 JSON 恢复（不信任外部状态对象的方法）。恢复时重新校验迁移历史。
 */
export function restoreTurnState(serialized, options = {}) {
  if (!serialized || typeof serialized !== "object") {
    throw new TurnStateError("INVALID_STATE", "TurnState 序列化数据无效");
  }
  const history = Array.isArray(serialized.history) ? serialized.history : [];
  if (!history.length) {
    throw new TurnStateError("INVALID_STATE", "TurnState 缺少迁移历史");
  }
  const first = history[0]?.to;
  if (history[0]?.from != null) {
    throw new TurnStateError("INVALID_STATE", "TurnState 迁移历史缺少初始状态");
  }
  assertTurnState(first);
  const state = createTurnState({
    ...options,
    turnId: serialized.turnId ?? options.turnId ?? null,
    conversationKey: serialized.conversationKey ?? options.conversationKey ?? null,
    initial: first,
  });
  for (let index = 1; index < history.length; index += 1) {
    const entry = history[index];
    if (
      !entry ||
      typeof entry.to !== "string" ||
      typeof entry.from !== "string" ||
      entry.from !== state.state ||
      entry.to === state.state ||
      isTerminalTurnState(state.state)
    ) {
      throw new TurnStateError("INVALID_STATE", "TurnState 迁移历史损坏");
    }
    state.advance(entry.to, {
      reason: entry.reason ?? null,
      at: Number.isFinite(entry.at) ? entry.at : undefined,
    });
  }
  if (serialized.state !== state.state) {
    throw new TurnStateError("INVALID_STATE", "TurnState 终态与迁移历史不一致");
  }
  return state;
}

/**
 * 供 Coordinator 查询：终态集合（不可再迁移、不可再生成/投递）。
 */
export function terminalTurnStates() {
  return TERMINAL_TURN_STATES.slice();
}
