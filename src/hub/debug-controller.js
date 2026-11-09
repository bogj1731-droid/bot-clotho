import { DebugSessionService } from "./debug-session.js";

/**
 * DebugSessionService 的薄包装：T03 的底座只在回调里给
 * {sessionId, version, reason}，没有 scope。这里记录最后一次会话快照，
 * 让撤销回调能按 route/account/global 精确取消候选与待发单元。
 * 不改变底座的撤销顺序与错误语义。
 */
export class DebugController {
  #service;
  #sessions = new Map();
  #onInvalidate;

  constructor({
    now,
    onInvalidate = async () => {},
    setTimer,
    clearTimer,
  } = {}) {
    if (typeof onInvalidate !== "function") {
      throw new TypeError("onInvalidate 必须是函数");
    }
    this.#onInvalidate = onInvalidate;
    this.#service = new DebugSessionService({
      now,
      setTimer,
      clearTimer,
      onInvalidate: async (info) => {
        const view = this.#sessions.get(info.sessionId) ?? null;
        try {
          return await this.#onInvalidate({
            ...info,
            scope: view?.scope ?? null,
            ignoreCost: view?.ignoreCost === true,
          });
        } finally {
          this.#sessions.delete(info.sessionId);
        }
      },
    });
  }

  async start(options) {
    const result = await this.#service.start(options);
    if (result.ok) {
      this.#sessions.set(result.value.sessionId, result.value);
    }
    return result;
  }

  async update(sessionId, changes) {
    const result = await this.#service.update(sessionId, changes);
    if (result.ok) {
      for (const [id, view] of this.#sessions) {
        if (id !== result.value.sessionId) this.#sessions.delete(id);
      }
      this.#sessions.set(result.value.sessionId, result.value);
    }
    return result;
  }

  stop(sessionId, options) {
    return this.#service.stop(sessionId, options);
  }

  status() {
    return this.#service.status();
  }

  capture(route) {
    const token = this.#service.capture(route);
    if (!token) return null;
    const view = this.#sessions.get(token.sessionId);
    return Object.freeze({
      ...token,
      ignoreCost: view?.ignoreCost === true,
    });
  }

  isCurrent(token) {
    return this.#service.isCurrent(token);
  }

  effectiveConfig(config, route) {
    return this.#service.effectiveConfig(config, route);
  }

  scopeFor(sessionId) {
    return this.#sessions.get(sessionId)?.scope ?? null;
  }

  ignoreCostFor(sessionId) {
    return this.#sessions.get(sessionId)?.ignoreCost === true;
  }

  close() {
    return this.#service.close();
  }
}
