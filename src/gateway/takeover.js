/**
 * 可核验外部客户端发送后的完整 route 接管。
 *
 * 复用 ActivityService.setTakeover（mode takeover + takeover_until），
 * 取消该 route 尚未开始的候选/回复单元/纠正；已经开始并进入平台的调用
 * 仍按真实 settle 记账。其他 route 不受影响。到期只让后续新候选恢复，
 * 不重放旧稿；显式解除复用 until=null。
 */

export const DEFAULT_TAKEOVER_MINUTES = 15;
export const MIN_TAKEOVER_MINUTES = 1;
export const MAX_TAKEOVER_MINUTES = 120;

/**
 * @param {unknown} value
 * @returns {number} 合法整数分钟，非法值回退默认 15
 */
export function normalizeTakeoverMinutes(value) {
  return Number.isInteger(value) &&
    value >= MIN_TAKEOVER_MINUTES &&
    value <= MAX_TAKEOVER_MINUTES
    ? value
    : DEFAULT_TAKEOVER_MINUTES;
}

/**
 * @param {object} deps
 * @param {() => object|null} deps.getActivity 惰性读取当前 ActivityService
 * @param {object|null} [deps.journal] DeliveryRepository
 * @param {object|null} [deps.queue] ConversationDeliveryQueue
 * @param {object|null} [deps.batcher] MessageBatcher（可提供 cancelRoute）
 * @param {((scope: object) => number)|null} [deps.cancelCorrections]
 * @param {() => object} deps.getConfig
 * @param {() => number} [deps.now]
 * @param {object} [deps.logger]
 */
export function createRouteTakeoverService({
  getActivity,
  journal = null,
  queue = null,
  batcher = null,
  cancelCorrections = null,
  cancelPending = null,
  getConfig,
  now = Date.now,
  logger = console,
} = {}) {
  if (typeof getActivity !== "function") {
    throw new TypeError("takeover service needs getActivity");
  }
  if (typeof getConfig !== "function") {
    throw new TypeError("takeover service needs getConfig");
  }

  async function set(routeId, { until, operationId }) {
    if (typeof routeId !== "string" || !routeId) {
      return { ok: false, code: "INVALID_ROUTE" };
    }
    const activity = getActivity();
    if (!activity || typeof activity.setTakeover !== "function") {
      return { ok: false, code: "ACTIVITY_UNAVAILABLE" };
    }
    const outcome = await activity.setTakeover(routeId, { until, operationId });
    if (!outcome?.ok) {
      return {
        ok: false,
        code: outcome?.code ?? "TAKEOVER_FAILED",
        message: outcome?.message ?? null,
      };
    }
    return { ok: true, value: outcome.value };
  }

  /**
   * 进入接管并取消当前 route 尚未开始的候选/单元/纠正。journal/queue/
   * batcher 的取消失败不改变 takeover 已生效的事实，但会记录原因。
   */
  async function engage(routeId, { reason = "external_self", operationId = null } = {}) {
    if (typeof routeId !== "string" || !routeId) {
      return { ok: false, code: "INVALID_ROUTE" };
    }
    const minutes = normalizeTakeoverMinutes(getConfig()?.gateway?.takeoverMinutes);
    const until = now() + minutes * 60_000;
    const entered = await set(routeId, {
      until,
      operationId: operationId ?? `takeover:${routeId}:${until}`,
    });
    if (!entered.ok) return entered;

    const cancelled = {
      units: 0,
      queue: 0,
      batch: 0,
      corrections: 0,
    };
    const failures = [];

    if (journal && typeof journal.cancelPendingForScope === "function") {
      const result = await journal.cancelPendingForScope({
        type: "route",
        routeIds: [routeId],
      });
      if (result?.ok) cancelled.units = result.value.cancelled;
      else failures.push(result?.code ?? "DELIVERY_CANCEL_FAILED");
    }
    try {
      cancelled.queue = queue?.cancel?.(routeId) ?? 0;
    } catch (error) {
      failures.push(error?.code ?? "QUEUE_CANCEL_FAILED");
    }
    try {
      cancelled.batch = batcher?.cancelRoute?.(routeId) ?? 0;
    } catch (error) {
      failures.push(error?.code ?? "BATCH_CANCEL_FAILED");
    }
    if (typeof cancelCorrections === "function") {
      try {
        cancelled.corrections = cancelCorrections({
          type: "route",
          routeIds: [routeId],
        });
      } catch (error) {
        failures.push(error?.code ?? "CORRECTION_CANCEL_FAILED");
      }
    }
    if (typeof cancelPending === "function") {
      try {
        cancelled.followUps = await cancelPending(routeId, reason);
      } catch (error) {
        failures.push(error?.code ?? "FOLLOWUP_CANCEL_FAILED");
      }
    }
    if (failures.length) {
      logger?.warn?.(`takeover cancellation incomplete: ${failures.join(",")}`);
    }

    return {
      ok: true,
      until,
      minutes,
      reason,
      mode: entered.value?.mode ?? "takeover",
      cancelled,
      cancellationFailures: failures,
    };
  }

  /** 显式解除接管；只恢复后续新鲜候选，不补发旧稿。 */
  async function release(routeId, { operationId = null } = {}) {
    if (typeof routeId !== "string" || !routeId) {
      return { ok: false, code: "INVALID_ROUTE" };
    }
    return set(routeId, {
      until: null,
      operationId: operationId ?? `release:${routeId}:${now()}`,
    });
  }

  async function status(routeId) {
    if (typeof routeId !== "string" || !routeId) {
      return { ok: false, code: "INVALID_ROUTE" };
    }
    const activity = getActivity();
    if (!activity || typeof activity.get !== "function") {
      return { ok: false, code: "ACTIVITY_UNAVAILABLE" };
    }
    return activity.get(routeId);
  }

  return { engage, release, status };
}
