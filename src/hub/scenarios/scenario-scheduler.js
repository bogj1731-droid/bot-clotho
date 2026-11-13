/**
 * 统一场景调度：生产环境唯一的 60 秒 tick owner。
 *
 * 生产者只暴露 tick()，可选 stop()。调度器不生成内容、不发送、不读写状态，
 * 也不引入按场景的永久 timer；某个生产者失败只影响它自己，其余场景继续。
 * 新增主动场景（例如晚安）在 start() 之前 register()，即接在同一 tick 上。
 */
const DEFAULT_TICK_MS = 60_000;

export class ScenarioScheduler {
  constructor({
    tickMs = DEFAULT_TICK_MS,
    logger = console,
    setIntervalImpl = globalThis.setInterval,
    clearIntervalImpl = globalThis.clearInterval,
  } = {}) {
    if (!Number.isSafeInteger(tickMs) || tickMs < 1) {
      throw new TypeError("tickMs 必须是正整数");
    }
    if (typeof setIntervalImpl !== "function" || typeof clearIntervalImpl !== "function") {
      throw new TypeError("调度器需要 setInterval/clearInterval");
    }
    this.tickMs = tickMs;
    this.logger = logger;
    this.setIntervalImpl = setIntervalImpl;
    this.clearIntervalImpl = clearIntervalImpl;
    this.producers = new Map();
    this.timer = null;
    this.started = false;
    this.inflight = null;
  }

  /**
   * 注册场景生产者。重复 id 覆盖并返回注销函数，方便测试或 D 模块替换。
   */
  register(id, { tick, stop = null } = {}) {
    if (typeof id !== "string" || !id) {
      throw new TypeError("生产者 id 必须是非空字符串");
    }
    if (typeof tick !== "function") {
      throw new TypeError("生产者必须提供 tick()");
    }
    if (stop !== null && typeof stop !== "function") {
      throw new TypeError("生产者 stop 必须是函数或 null");
    }
    this.producers.set(id, { tick, stop });
    return () => {
      if (this.producers.get(id)?.tick === tick) this.producers.delete(id);
    };
  }

  unregister(id) {
    return this.producers.delete(id);
  }

  inspect() {
    return [...this.producers.keys()];
  }

  async start() {
    if (this.started) return this;
    this.started = true;
    if (!this.timer) {
      this.timer = this.setIntervalImpl(() => {
        this.tick().catch((error) => this._warn("场景调度 tick 失败", error));
      }, this.tickMs);
      this.timer?.unref?.();
    }
    await this.tick();
    return this;
  }

  async tick() {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      const entries = [...this.producers.entries()];
      const settled = await Promise.allSettled(
        entries.map(async ([id, producer]) => {
          try {
            await producer.tick();
            return { id, ok: true };
          } catch (error) {
            this._warn(`场景生产者 ${id} tick 失败`, error);
            return { id, ok: false, error: String(error?.message ?? error) };
          }
        }),
      );
      return settled.map((result) =>
        result.status === "fulfilled"
          ? result.value
          : { id: "unknown", ok: false, error: String(result.reason?.message ?? result.reason) },
      );
    })();
    try {
      return await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  async stop() {
    this.started = false;
    if (this.timer) {
      this.clearIntervalImpl(this.timer);
      this.timer = null;
    }
    await this.inflight?.catch?.(() => {});
    const stops = [];
    for (const [id, producer] of this.producers.entries()) {
      if (typeof producer.stop !== "function") continue;
      stops.push(
        Promise.resolve()
          .then(() => producer.stop())
          .catch((error) => this._warn(`场景生产者 ${id} stop 失败`, error)),
      );
    }
    await Promise.allSettled(stops);
    return { stopped: true };
  }

  _warn(message, error) {
    try {
      this.logger?.warn?.(message, String(error?.message ?? error).slice(0, 300));
    } catch {
      // 日志失败不能影响调度。
    }
  }
}
