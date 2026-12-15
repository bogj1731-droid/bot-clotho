/**
 * 提交后观察器的有界本地入队通知。
 *
 * 实时提交路径只调用 notify()：同步、有界、不等待监听器、不调用模型/网络/
 * Apply；监听器异常只告警，不影响已提交历史。真正的学习输入登记/模型执行
 * 由监听器或统一 runner 稍后完成。
 */
import { isPlainObject } from "./job-envelope.js";

export const OBSERVATION_KINDS = Object.freeze([
  "turn_committed",
  "memory_material",
  "profile_material",
  "passive_event",
]);

export class BackgroundObserver {
  constructor({
    logger = console,
    maxQueue = 256,
    now = () => Date.now(),
  } = {}) {
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 1) {
      throw new TypeError("observer.maxQueue 必须是正整数");
    }
    this.logger = logger;
    this.maxQueue = maxQueue;
    this.now = now;
    this._listeners = new Map();
    this._queue = [];
    this._running = false;
    this._closed = false;
    this._dropped = 0;
    this._processed = 0;
    this._failed = 0;
    this._idle = Promise.resolve();
    this._nextSeq = 1;
  }

  /** 注册某类观察的异步处理器；返回取消函数。 */
  subscribe(kind, listener) {
    if (typeof kind !== "string" || !kind.trim()) {
      throw new TypeError("观察 kind 必须是非空字符串");
    }
    if (typeof listener !== "function") {
      throw new TypeError("观察监听器必须是函数");
    }
    if (this._closed) throw new Error("观察器已关闭");
    let set = this._listeners.get(kind);
    if (!set) {
      set = new Set();
      this._listeners.set(kind, set);
    }
    set.add(listener);
    return () => {
      set.delete(listener);
      if (!set.size) this._listeners.delete(kind);
    };
  }

  /**
   * 同步入队一条观察通知。永远不抛错、不返回监听器 Promise。
   * @returns {boolean} 是否入队（关闭/无效/队列满时 false）
   */
  notify(kind, payload = {}) {
    if (this._closed) return false;
    try {
      if (typeof kind !== "string" || !kind.trim()) return false;
      if (!isPlainObject(payload)) return false;
      if (this._queue.length >= this.maxQueue) {
        // 有界丢弃最旧项，避免慢学习拖垮内存；不复制正文到日志。
        this._queue.shift();
        this._dropped += 1;
      }
      this._queue.push({
        seq: this._nextSeq++,
        kind,
        payload,
        enqueuedAt: this.now(),
      });
      this._pump();
      return true;
    } catch {
      this._failed += 1;
      return false;
    }
  }

  _pump() {
    if (this._running || this._closed) return;
    this._running = true;
    this._idle = this._drain()
      .catch(() => {})
      .finally(() => {
        this._running = false;
        if (!this._closed && this._queue.length) this._pump();
      });
  }

  async _drain() {
    while (!this._closed && this._queue.length) {
      const item = this._queue.shift();
      const listeners = this._listeners.get(item.kind);
      if (!listeners?.size) continue;
      for (const listener of [...listeners]) {
        try {
          await listener(item.payload, item);
          this._processed += 1;
        } catch (error) {
          this._failed += 1;
          try {
            this.logger?.warn?.(
              "后台观察通知处理失败",
              item.kind,
              String(error?.message ?? error).slice(0, 300),
            );
          } catch {
            // 日志失败不影响提交。
          }
        }
      }
    }
  }

  stats() {
    return {
      queued: this._queue.length,
      processed: this._processed,
      failed: this._failed,
      dropped: this._dropped,
      closed: this._closed,
    };
  }

  async flush() {
    while (this._running || (!this._closed && this._queue.length)) {
      if (this._closed) {
        await this._idle.catch(() => {});
        break;
      }
      if (!this._running) this._pump();
      await this._idle.catch(() => {});
    }
  }

  close() {
    this._closed = true;
    this._queue.length = 0;
  }
}

export function createBackgroundObserver(options) {
  return new BackgroundObserver(options);
}
