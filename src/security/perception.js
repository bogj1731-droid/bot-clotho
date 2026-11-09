// 阶段 2 的“已看到”感知：只存在进程内存，不写数据库，也不从数据库复活原文。
//
// 规则：已经进入模型输入的内容视为已看到，撤回后不重新抽取/重生成；同一 route 当前轮
// 里其余活跃消息被撤回时，只在本地做一次 80% 判断，最多保留 10 分钟。没有额外模型调用。
const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_RECHECK_CHANCE = 0.8;

export class Perception {
  #now;
  #random;
  #ttlMs;
  #chance;
  #logger;
  #seen = new Map();
  #rechecked = new Set();

  constructor({
    now = Date.now,
    random = Math.random,
    ttlMs = DEFAULT_TTL_MS,
    chance = DEFAULT_RECHECK_CHANCE,
    logger = null,
  } = {}) {
    if (typeof now !== "function" || typeof random !== "function") {
      throw new TypeError("Perception 需要 now/random 函数");
    }
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1) {
      throw new TypeError("Perception ttlMs 必须是正整数");
    }
    if (typeof chance !== "number" || chance < 0 || chance > 1) {
      throw new TypeError("Perception chance 必须在 0..1");
    }
    this.#now = now;
    this.#random = random;
    this.#ttlMs = ttlMs;
    this.#chance = chance;
    this.#logger = logger;
  }

  get size() {
    this.#prune();
    return this.#seen.size;
  }

  /**
   * 记录本 turn 实际进入模型输入的事件来源。主键使用 ledger 事件 ID；
   * 同时保留平台消息 ID 作为兼容别名，撤回时即使映射失败也能命中已见。
   */
  observeHistory({ event, access, history = [], sourceEventIds = [] } = {}) {
    const routeId = access?.routeId ?? null;
    if (!routeId) return;
    const at = this.#now();
    const ids = new Set(sourceEventIds);
    const platformMessageId = event?.fact?.platformMessageId;
    if (typeof platformMessageId === "string" && platformMessageId) {
      ids.add(platformMessageId);
    }
    for (const row of Array.isArray(history) ? history : []) {
      for (const eventId of row?.__sourceEventIds ?? []) {
        if (typeof eventId === "string" && eventId) ids.add(eventId);
      }
    }
    for (const eventId of ids) {
      if (typeof eventId !== "string" || !eventId) continue;
      this.#seen.set(`${routeId}|${eventId}`, { at, routeId, eventId });
    }
    this.#prune();
  }

  /** 该来源是否已经进入过模型输入（同一 route 的短时内存记录）。 */
  wasSeen(routeId, eventId) {
    this.#prune();
    return this.#seen.has(`${routeId}|${eventId}`);
  }

  /**
   * 撤回到达时的本地判断：已看到的来源不重抽；其余来源每 route+key 最多判断一次。
   * 返回 {regenerate, reason, key}。
   */
  onRecall({ routeIds = [], eventIds = [] } = {}) {
    this.#prune();
    const routes = new Set(
      (Array.isArray(routeIds) ? routeIds : [routeIds]).filter(
        (value) => typeof value === "string" && value,
      ),
    );
    const ids = (Array.isArray(eventIds) ? eventIds : [eventIds]).filter(
      (value) => typeof value === "string" && value,
    );
    for (const eventId of ids) {
      if (routes.size > 0) {
        let seen = false;
        for (const routeId of routes) {
          if (this.#seen.has(`${routeId}|${eventId}`)) {
            seen = true;
            break;
          }
        }
        if (seen) return { regenerate: false, reason: "seen", key: eventId };
      }
      const key = `${[...routes].sort().join(",")}|${eventId}`;
      if (this.#rechecked.has(key)) {
        return { regenerate: false, reason: "already_checked", key };
      }
      this.#rechecked.add(key);
      if (this.#random() < this.#chance) {
        return { regenerate: true, reason: "sampled", key };
      }
      return { regenerate: false, reason: "sampled_out", key };
    }
    return { regenerate: false, reason: "no_source", key: null };
  }

  /** 会话结束/治理投影完成时清空对应 route 的内存痕迹。 */
  clearRoutes(routeIds = []) {
    const routes = new Set(
      (Array.isArray(routeIds) ? routeIds : [routeIds]).filter(Boolean),
    );
    if (routes.size === 0) return;
    for (const [key, value] of this.#seen) {
      if (routes.has(value.routeId)) this.#seen.delete(key);
    }
    for (const key of this.#rechecked) {
      const prefix = key.split("|")[0] ?? "";
      const keyRoutes = new Set(prefix.split(",").filter(Boolean));
      for (const routeId of routes) {
        if (keyRoutes.has(routeId)) {
          this.#rechecked.delete(key);
          break;
        }
      }
    }
  }

  clear() {
    this.#seen.clear();
    this.#rechecked.clear();
  }

  #prune() {
    const cutoff = this.#now() - this.#ttlMs;
    for (const [key, value] of this.#seen) {
      if (!(value.at >= cutoff)) this.#seen.delete(key);
    }
  }
}
