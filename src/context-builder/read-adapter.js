// Clotho 03 上下文只读适配：历史与短期状态经冻结 access/ReadGate 读取，不写库。
// 旧 store.history / ConversationState 的调用只允许留在此适配层。
function frozenAccess(access) {
  if (!access || typeof access !== "object") {
    const error = new Error("read-adapter 需要完整访问上下文");
    error.code = "read_denied";
    throw error;
  }
  return access;
}

export function createReadAdapter({
  store = null,
  gate = null,
  readGate = null,
  conversationState = null,
  now = Date.now,
  logger = null,
} = {}) {
  const gateImpl = readGate ?? gate ?? null;

  async function history(access, conversationKey, options = {}) {
    const acc = frozenAccess(access);
    if (!store || typeof store.history !== "function") return [];
    if (!conversationKey) return [];
    const limit = Number.isInteger(options.limit) ? options.limit : 30;
    const rows = await store.history(conversationKey, {
      limit,
      ...(options.before !== undefined ? { before: options.before } : {}),
      access: acc,
      ...(gateImpl ? { gate: gateImpl } : {}),
    });
    return Array.isArray(rows) ? rows : [];
  }

  async function state(access, stateKey, { event = null, config = {}, at = null, visible = true, withContext = true } = {}) {
    const acc = frozenAccess(access);
    if (!conversationState) {
      return { visibleState: null, conversationContext: null, visibleText: "", contextText: "", artifactIds: [] };
    }
    let visibleState = null;
    let conversationContext = null;
    let visibleText = "";
    let contextText = "";
    let artifactIds = [];
    if (visible && event && typeof conversationState.visibleContext === "function") {
      const result = await conversationState.visibleContext(event, config, acc);
      visibleState = result && typeof result === "object" ? result : null;
      visibleText = typeof result === "string" ? result : "";
    }
    if (withContext && stateKey && typeof conversationState.context === "function") {
      const result = await conversationState.context(stateKey, config, at ?? now(), { access: acc });
      conversationContext = result && typeof result === "object" ? result : null;
      contextText = typeof result === "string" ? result : "";
    }
    if (event && typeof conversationState.artifactIdsForInjection === "function") {
      artifactIds = conversationState.artifactIdsForInjection({ event, config }) ?? [];
    }
    return {
      visibleState,
      conversationContext,
      visibleText,
      contextText,
      artifactIds: Array.isArray(artifactIds) ? artifactIds.filter((id) => typeof id === "string") : [],
    };
  }

  return { history, state };
}

export function createContextReadAdapter(options = {}) {
  return createReadAdapter(options);
}
