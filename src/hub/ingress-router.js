import { routeKey } from "../core/keys.js";

/**
 * 入站事实的路由分发器（登记后处理器）。
 *
 * 只接收已经入账（accepted）的事实：不写账本、不去重、不重试、不调用平台 API。
 * 同一 route 按入账顺序串行执行，不同 route 并行；同一 kind 的处理器按注册
 * 顺序执行；处理器异常交给 onError 并停止该事件剩余处理器。
 */
export class IngressRouteDispatcher {
  constructor({ onError = null } = {}) {
    if (onError !== null && typeof onError !== "function") {
      throw new TypeError("onError 必须是函数或 null");
    }
    this.onError = onError;
    this._handlers = new Map();
    this._queues = new Map();
    this._nextHandlerId = 1;
  }

  /**
   * 登记某类标准事件的处理器。
   *
   * @param {string} kind 标准事件 kind
   * @param {(context: {standardEvent: object, legacyEvent: object, eventId: string}) => any} handler
   * @param {{filter?: ((context: {standardEvent: object, legacyEvent: object, eventId: string}) => any) | null}} [options]
   * @returns {() => boolean} 注销函数；重复调用安全
   */
  register(kind, handler, { filter = null } = {}) {
    if (typeof kind !== "string" || kind.trim() === "") {
      throw new TypeError("kind 必须是非空字符串");
    }
    if (typeof handler !== "function") {
      throw new TypeError("handler 必须是函数");
    }
    if (filter !== null && typeof filter !== "function") {
      throw new TypeError("filter 必须是函数或 null");
    }
    const entry = {
      id: this._nextHandlerId,
      kind,
      handler,
      filter,
      active: true,
    };
    this._nextHandlerId += 1;
    if (!this._handlers.has(kind)) this._handlers.set(kind, []);
    this._handlers.get(kind).push(entry);
    return () => {
      if (!entry.active) return false;
      entry.active = false;
      const list = this._handlers.get(kind);
      if (list) {
        const index = list.indexOf(entry);
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0) this._handlers.delete(kind);
      }
      return true;
    };
  }

  /**
   * 分发一条已 accepted 的事实。
   *
   * @param {{standardEvent: object, legacyEvent: object, eventId: string}} admitted
   * @returns {Promise<{routeId: string | null, eventId: string | null, handled: number, errors: number}>}
   */
  dispatch(admitted) {
    const { standardEvent = null, legacyEvent = null, eventId = null } =
      admitted ?? {};
    let routeId = null;
    try {
      routeId = routeKey(legacyEvent?.route ?? legacyEvent?.fact?.route);
    } catch (error) {
      this._reportError(error, {
        kind: standardEvent?.kind ?? legacyEvent?.kind ?? null,
        routeId: null,
        eventId,
        standardEvent,
        legacyEvent,
      });
      return Promise.resolve({ routeId: null, eventId, handled: 0, errors: 1 });
    }
    const previous = this._queues.get(routeId) ?? Promise.resolve();
    const next = previous
      .catch(() => {})
      .then(() => this._run(routeId, { standardEvent, legacyEvent, eventId }));
    this._queues.set(routeId, next);
    next.then(
      () => {
        if (this._queues.get(routeId) === next) this._queues.delete(routeId);
      },
      () => {
        if (this._queues.get(routeId) === next) this._queues.delete(routeId);
      },
    );
    return next;
  }

  async _run(routeId, { standardEvent, legacyEvent, eventId }) {
    const kind = standardEvent?.kind ?? legacyEvent?.kind ?? null;
    const context = { standardEvent, legacyEvent, eventId };
    const handlers =
      typeof kind === "string" ? [...(this._handlers.get(kind) ?? [])] : [];
    let handled = 0;
    let errors = 0;
    for (const entry of handlers) {
      if (!entry.active) continue;
      try {
        if (entry.filter !== null) {
          const accepted = await entry.filter(context);
          if (!accepted) continue;
        }
        await entry.handler(context);
        handled += 1;
      } catch (error) {
        errors += 1;
        this._reportError(error, {
          kind,
          routeId,
          eventId,
          handlerId: entry.id,
          standardEvent,
          legacyEvent,
        });
        break;
      }
    }
    return { routeId, eventId, handled, errors };
  }

  _reportError(error, context) {
    if (typeof this.onError !== "function") return;
    try {
      const result = this.onError(error, context);
      if (result && typeof result.catch === "function") {
        result.catch(() => {});
      }
    } catch {
      // 错误观察钩子自身失败不得影响队列与已入账事实。
    }
  }
}
