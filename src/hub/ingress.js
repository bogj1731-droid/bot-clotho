import { assertEvent, fail, ok } from "../core/contracts.js";

/**
 * 入站采集门：先做显式采集授权，再进入账本登记。
 *
 * 本服务不判断互动/暂停，也不启动任何发送或 AI 调用；canCollect 由后续接线
 * 所有者传入，返回 true 才允许登记事实。授权为 false 时零落盘。
 */
export class IngressService {
  constructor({ ledger, canCollect } = {}) {
    if (!ledger || typeof ledger.register !== "function") {
      throw new TypeError("ledger 必须提供 register(event)");
    }
    if (typeof canCollect !== "function") {
      throw new TypeError("canCollect 必须是必需函数");
    }
    this.ledger = ledger;
    this.canCollect = canCollect;
  }

  /**
   * @param {object} event 原始 Event（由 contracts.assertEvent 校验）
   * @returns {Promise<{ok: true, value: {eventId: string | null, status: "accepted" | "duplicate" | "not_collected"}} | {ok: false, code: string, retryable: boolean, message: string}>}
   */
  async accept(event) {
    try {
      assertEvent(event);
    } catch (error) {
      if (error instanceof TypeError) {
        return fail("INVALID_EVENT", error.message);
      }
      throw error;
    }

    const collected = await this.canCollect(event);
    if (!collected) {
      return ok({ eventId: null, status: "not_collected" });
    }

    const result = await this.ledger.register(event);
    if (!result || result.ok !== true) return result;
    return ok({
      eventId: result.value.eventId,
      status: result.value.status,
    });
  }
}
