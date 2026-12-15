// 唯一的历史提交 authority：assistant 历史只接受「已由 gateway 确认发送」的
// unitId；user 原始事实只在首次提交写入；final 时才收敛关系/状态/记忆钩子。
// Engine 只保留兼容签名的方法转发，不再保留第二份事实实现。
import { eventSourceIds } from "../core/conversation.js";

function normalizeSupplements(userTexts) {
  if (!Array.isArray(userTexts)) return [];
  return userTexts
    .map((item) => {
      if (typeof item === "string") {
        return { text: item.trim(), sourceEventIds: [] };
      }
      if (!item || typeof item !== "object") return null;
      const sourceEventIds = Array.isArray(item.sourceEventIds)
        ? item.sourceEventIds.filter((id) => typeof id === "string" && id)
        : [];
      return {
        text: typeof item.text === "string" ? item.text.trim() : "",
        sourceEventIds,
      };
    })
    .filter((item) => item && item.text && item.sourceEventIds.length);
}

async function currentAccess(engine, turn) {
  if (!turn.access) return true;
  return engine._commitAccessCurrent(turn.event, turn.access, turn.sourceSnapshot);
}

function understandingOptions(engine, turn) {
  return {
    access: turn.access,
    sourceSnapshot: turn.evidenceSnapshot ?? turn.sourceSnapshot,
    verifySnapshot: turn.sourceSnapshot
      ? () => engine._commitAccessCurrent(turn.event, turn.access, turn.sourceSnapshot)
      : null,
  };
}

function updateConversationState(engine, turn) {
  try {
    return engine.conversationState.updateTurn({
      conversationKey: turn.stateKey,
      event: turn.event,
      config: turn.config,
      review: turn.stateReview,
      styleFlags: turn.styleFlags,
      access: turn.access,
      sourceSnapshot: turn.sourceSnapshot,
      sources: engine.sources,
      verify: turn.sourceSnapshot
        ? () => engine._commitAccessCurrent(turn.event, turn.access, turn.sourceSnapshot)
        : null,
    });
  } catch {
    engine._logWarning("保存会话短期状态失败");
    return undefined;
  }
}

async function evidenceKeysFor(engine, turn) {
  if (Array.isArray(turn.evidenceKeys) && turn.evidenceKeys.length) {
    return turn.evidenceKeys;
  }
  if (turn.access && engine.readGate) {
    return engine.readGate.sourceKeysForEventIds(eventSourceIds(turn.event));
  }
  return [];
}

function scheduleMemory(engine, turn, evidenceKeys) {
  engine._scheduleMemory({
    event: turn.event,
    memoryKey: turn.memoryKey,
    history: turn.history,
    config: turn.config,
    explicitRemembered: turn.explicitRemembered,
    access: turn.access,
    evidenceKeys,
    evidenceSnapshot: turn.evidenceSnapshot,
    sourceSnapshot: turn.sourceSnapshot,
  });
}

function syncDedupe(engine, turn, { finalized = false } = {}) {
  const cached = engine._dedupe.get(engine._requestKey(turn.event));
  if (!cached?.turn) return;
  cached.turn.committed = turn.committed;
  cached.turn.deliveredAssistantCount = turn.deliveredAssistantCount;
  cached.turn.deliveredUserSupplementCount = turn.deliveredUserSupplementCount;
  if (finalized) cached.turn.finalized = true;
}

/**
 * @param {import("../engine.js").Engine} engine
 * @param {object} reply
 * @param {{assistantUnitId?: string|null}} options
 */
export async function commitTurn(engine, reply, { assistantUnitId = null } = {}) {
  const turn = reply?.turn;
  if (
    !turn ||
    turn.committed ||
    (turn.deliveredAssistantCount ?? 0) > 0 ||
    (turn.deliveredUserSupplementCount ?? 0) > 0
  ) {
    return false;
  }
  const hasAssistant =
    typeof turn.assistantText === "string" && turn.assistantText.trim() !== "";
  if (hasAssistant && typeof assistantUnitId !== "string") {
    throw new TypeError("提交 assistant 历史需要已发送的投递单元");
  }
  const accessOk = await currentAccess(engine, turn);
  turn.stale = !accessOk;
  const stage3Entry = engine._stage3TurnEntry(turn);
  const learningAllowed =
    (await engine._stage3CanLearn(stage3Entry)) &&
    !turn.weakMedia &&
    !turn.localCommand;
  const messages = [];
  const sourceIds = eventSourceIds(turn.event);
  if (sourceIds.length) {
    messages.push({
      role: "user",
      content: turn.userText,
      sourceEventIds: sourceIds,
    });
  }
  if (hasAssistant && accessOk) {
    messages.push({
      role: "assistant",
      content: turn.assistantText,
      unitId: assistantUnitId,
    });
  }
  if (messages.length) {
    await engine.store.append(turn.conversationKey, messages);
    if (learningAllowed) {
      // 学习只做本地入队/通知，不得阻塞或回滚已提交历史。
      engine._recordUnderstanding(
        turn.event,
        messages.map((message) => ({ role: message.role, content: message.content })),
        understandingOptions(engine, turn),
      );
    }
  }
  if (hasAssistant && accessOk) {
    await engine._applyRelationshipTurn(turn, {
      entry: stage3Entry,
      learningAllowed,
    });
  }
  turn.committed = true;
  syncDedupe(engine, turn);
  if (
    accessOk &&
    learningAllowed &&
    (turn.stateReview || turn.styleFlags) &&
    engine.conversationState
  ) {
    await updateConversationState(engine, turn);
  }
  if (hasAssistant && accessOk && learningAllowed) {
    scheduleMemory(engine, turn, await evidenceKeysFor(engine, turn));
  }
  turn.finalized = true;
  return true;
}

/**
 * 逐段提交已确认发送的 assistant 历史；部分成功绝不写入完整草稿。
 * @param {import("../engine.js").Engine} engine
 * @param {object} reply
 * @param {{assistantText?: string|null, assistantUnitId?: string|null, userTexts?: Array<string|{text: string, sourceEventIds: string[]}>, final?: boolean}} options
 */
export async function commitDeliveredTurn(
  engine,
  reply,
  { assistantText = null, assistantUnitId = null, userTexts = [], final = false } = {},
) {
  const turn = reply?.turn;
  if (!turn || turn.finalized) return false;
  const assistant =
    typeof assistantText === "string" && assistantText.trim() ? assistantText : null;
  if (assistant && typeof assistantUnitId !== "string") {
    throw new TypeError("提交 assistant 历史需要已发送的投递单元");
  }
  const supplements = normalizeSupplements(userTexts);
  return engine._serialize(turn.conversationKey, async () => {
    if (turn.finalized) return false;
    const accessOk = await currentAccess(engine, turn);
    turn.stale = !accessOk;
    const stage3Entry = engine._stage3TurnEntry(turn);
    const learningAllowed =
      (await engine._stage3CanLearn(stage3Entry)) &&
      !turn.weakMedia &&
      !turn.localCommand;
    const messages = [];
    const firstCommit = !turn.committed;
    if (firstCommit) {
      const sourceIds = eventSourceIds(turn.event);
      if (sourceIds.length) {
        messages.push({
          role: "user",
          content: turn.userText,
          sourceEventIds: sourceIds,
        });
      }
    }
    for (const supplement of supplements) {
      messages.push({
        role: "user",
        content: supplement.text,
        sourceEventIds: supplement.sourceEventIds,
      });
    }
    if (assistant && accessOk) {
      messages.push({
        role: "assistant",
        content: assistant,
        unitId: assistantUnitId,
      });
    }
    if (messages.length) {
      await engine.store.append(turn.conversationKey, messages);
      if (learningAllowed) {
        engine._recordUnderstanding(
          turn.event,
          messages.map((message) => ({ role: message.role, content: message.content })),
          understandingOptions(engine, turn),
        );
      }
    }
    if (firstCommit) turn.committed = true;
    if (assistant && accessOk) {
      turn.deliveredAssistantCount = (turn.deliveredAssistantCount ?? 0) + 1;
    }
    if (supplements.length) {
      turn.deliveredUserSupplementCount =
        (turn.deliveredUserSupplementCount ?? 0) + supplements.length;
    }
    syncDedupe(engine, turn);
    if (assistant && accessOk) {
      await engine._applyRelationshipTurn(turn, {
        entry: stage3Entry,
        learningAllowed,
      });
    }
    if (!final) return true;
    if (
      accessOk &&
      learningAllowed &&
      (turn.stateReview || turn.styleFlags) &&
      engine.conversationState
    ) {
      await updateConversationState(engine, turn);
    }
    if (accessOk && learningAllowed && (turn.deliveredAssistantCount ?? 0) > 0) {
      scheduleMemory(engine, turn, await evidenceKeysFor(engine, turn));
    }
    turn.finalized = true;
    syncDedupe(engine, turn, { finalized: true });
    return true;
  });
}

/**
 * 错字纠正的 assistant-only 历史追加：只写真实已发送的纠正文本，不重复写
 * user、不触发关系/长期记忆/理解学习，也不复活被撤回的旧 unit。
 *
 * @param {import("../engine.js").Engine} engine
 * @param {object} reply 原回复（提供 turn）
 * @param {{assistantText: string, assistantUnitId: string}} delivered
 * @returns {Promise<boolean>}
 */
export async function appendDeliveredCorrection(
  engine,
  reply,
  { assistantText, assistantUnitId } = {},
) {
  const turn = reply?.turn;
  if (!turn || typeof assistantText !== "string" || assistantText.trim() === "") {
    return false;
  }
  if (typeof assistantUnitId !== "string" || assistantUnitId === "") {
    throw new TypeError("纠正正文需要已发送的投递单元");
  }
  return engine._serialize(turn.conversationKey, async () => {
    const accessOk = await currentAccess(engine, turn);
    turn.stale = !accessOk;
    if (!accessOk) return false;
    await engine.store.append(turn.conversationKey, [
      {
        role: "assistant",
        content: assistantText,
        unitId: assistantUnitId,
      },
    ]);
    return true;
  });
}

/** 给 Engine 挂载唯一的提交服务；方法签名与旧 Engine 方法保持一致。 */
export function createDeliveryCommitService(engine) {
  if (!engine || typeof engine !== "object") {
    throw new TypeError("创建提交服务需要 Engine 实例");
  }
  return {
    commitTurn: (reply, options) => commitTurn(engine, reply, options),
    commitDeliveredTurn: (reply, options) =>
      commitDeliveredTurn(engine, reply, options),
  };
}
