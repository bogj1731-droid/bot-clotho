import { assertEvent, fail, ok } from "../core/contracts.js";
import {
  admitStandardEvent,
  createStandardEvent,
  standardEventToLegacyEvent,
  verifyStandardEventRegistration,
} from "../bridges/contract-v1/events.js";
import { BridgeContractError } from "../bridges/contract-v1/util.js";

function errorCode(error, fallback) {
  if (error instanceof BridgeContractError) return error.code;
  if (typeof error?.code === "string" && error.code) return error.code;
  return fallback;
}

function errorMessage(error) {
  return String(error?.message ?? error);
}

/**
 * 入站采集门：先做显式采集授权，再进入账本登记。
 *
 * 本服务不判断互动/暂停，也不启动任何发送或 AI 调用；canCollect 由后续接线
 * 所有者传入，返回 true 才允许登记事实。授权为 false 时零落盘。
 */
export class IngressService {
  constructor({
    ledger,
    canCollect,
    onAccepted = null,
    onDuplicate = null,
    onHookError = null,
  } = {}) {
    if (!ledger || typeof ledger.register !== "function") {
      throw new TypeError("ledger 必须提供 register(event)");
    }
    if (typeof canCollect !== "function") {
      throw new TypeError("canCollect 必须是必需函数");
    }
    if (onAccepted !== null && typeof onAccepted !== "function") {
      throw new TypeError("onAccepted 必须是函数或 null");
    }
    if (onDuplicate !== null && typeof onDuplicate !== "function") {
      throw new TypeError("onDuplicate 必须是函数或 null");
    }
    if (onHookError !== null && typeof onHookError !== "function") {
      throw new TypeError("onHookError 必须是函数或 null");
    }
    this.ledger = ledger;
    this.canCollect = canCollect;
    this.onAccepted = onAccepted;
    this.onDuplicate = onDuplicate;
    this.onHookError = onHookError;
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
    const outcome = {
      eventId: result.value.eventId,
      status: result.value.status,
    };
    if (typeof this.onAccepted === "function") {
      try {
        await this.onAccepted({
          event,
          eventId: outcome.eventId,
          status: outcome.status,
        });
      } catch (error) {
        if (typeof this.onHookError === "function") {
          try {
            await this.onHookError(error, event);
          } catch {
            // 观察钩子失败不能回滚已入账事实，也不改变 ingress 返回值。
          }
        }
      }
    }
    return ok(outcome);
  }

  /**
   * 标准事件入站边界（Bridge API v1）。
   *
   * 顺序：Schema 校验 → 注册/账号/时间预检 → 旧 Event 转换 → 路由/账号一致性
   * → canCollect（不采集零落盘）→ ledger.register（唯一持久写入）→ 用账本
   * eventId 重建规范 Standard Event → 仅 accepted 触发 onAccepted。
   * duplicate 不触发互动侧回调；任何失败都不产生二次登记或自动重试。
   *
   * @param {object} reported 模块上报的标准事件
   * @param {{registration: object, admission?: object, conversion?: {epoch?: string, sequence?: number}, adapter?: object | null}} options
   * @returns {Promise<{ok: true, value: {eventId: string | null, status: "accepted" | "duplicate" | "not_collected", standardEvent: object | null}} | {ok: false, code: string, retryable: boolean, message: string, details?: {ledgerEventId: string}}>}
   */
  async acceptStandard(
    reported,
    { registration, admission = {}, conversion = {}, adapter = null } = {},
  ) {
    void adapter;
    let draft;
    try {
      draft = createStandardEvent(reported);
    } catch (error) {
      return fail("BRIDGE_STANDARD_EVENT_INVALID", errorMessage(error));
    }

    let verified;
    try {
      verified = verifyStandardEventRegistration(draft, registration, admission);
    } catch (error) {
      if (error instanceof BridgeContractError) {
        return fail(error.code, errorMessage(error));
      }
      if (error instanceof TypeError) {
        return fail("BRIDGE_STANDARD_EVENT_INVALID", errorMessage(error));
      }
      throw error;
    }

    let legacy;
    try {
      legacy = standardEventToLegacyEvent(draft, {
        epoch: conversion?.epoch,
        sequence: conversion?.sequence,
      });
    } catch (error) {
      if (error instanceof BridgeContractError) {
        return fail(error.code, errorMessage(error));
      }
      if (error instanceof TypeError) {
        const weakKeyMissing = /platformEventId|epoch\/sequence/u.test(
          errorMessage(error),
        );
        return fail(
          weakKeyMissing
            ? "BRIDGE_EVENT_KEY_UNRESOLVED"
            : "BRIDGE_STANDARD_EVENT_INVALID",
          errorMessage(error),
        );
      }
      throw error;
    }

    const route = legacy.route;
    const admissionAccountId =
      admission?.accountId !== undefined && admission?.accountId !== null
        ? String(admission.accountId)
        : null;
    if (
      route.platform !== draft.platform ||
      route.namespace !== draft.namespace ||
      route.botAccountId !== draft.platformAccountId ||
      (admissionAccountId !== null &&
        admissionAccountId !== String(verified.value.accountId))
    ) {
      return fail(
        "ROUTE_ACCOUNT_MISMATCH",
        "标准事件与旧账本事件的路由或账号不一致",
      );
    }

    const collected = await this.canCollect(legacy);
    if (!collected) {
      return ok({ eventId: null, status: "not_collected", standardEvent: null });
    }

    const result = await this.ledger.register(legacy);
    if (!result || result.ok !== true) return result;
    const ledgerEventId = result.value.eventId;
    const status = result.value.status;

    let standardEvent;
    try {
      standardEvent = admitStandardEvent(draft, registration, {
        ...admission,
        accountId: verified.value.accountId,
        receivedAt: verified.value.receivedAt,
        eventId: ledgerEventId,
      });
    } catch (error) {
      const failure = fail(
        errorCode(error, "BRIDGE_STANDARD_EVENT_INVALID"),
        errorMessage(error),
      );
      failure.details = { ledgerEventId };
      return failure;
    }

    if (status === "accepted" && typeof this.onAccepted === "function") {
      try {
        await this.onAccepted({
          event: legacy,
          eventId: ledgerEventId,
          status: "accepted",
          standardEvent,
        });
      } catch (error) {
        if (typeof this.onHookError === "function") {
          try {
            await this.onHookError(error, legacy);
          } catch {
            // 观察钩子失败不能回滚已入账事实，也不改变 ingress 返回值。
          }
        }
      }
    } else if (status === "duplicate" && typeof this.onDuplicate === "function") {
      try {
        await this.onDuplicate({
          event: legacy,
          eventId: ledgerEventId,
          status: "duplicate",
          standardEvent,
        });
      } catch (error) {
        if (typeof this.onHookError === "function") {
          try {
            await this.onHookError(error, legacy);
          } catch {
            // 诊断钩子失败同样不能影响已入账事实。
          }
        }
      }
    }

    return ok({ eventId: ledgerEventId, status, standardEvent });
  }
}
