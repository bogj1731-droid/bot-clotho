import { routeKey } from "../core/keys.js";
import { conversationKeyFor } from "../core/conversation.js";
import {
  conversationDeliveryKey,
  deliverExpressionPlan,
  deliveryCapabilities,
} from "../gateway/delivery.js";
import { buildExpressionPlan } from "../gateway/expression-plan.js";

const LOCAL_ROUTE = Object.freeze({
  platform: "local",
  namespace: "local",
  botAccountId: "local",
  conversationType: "private",
  conversationId: "local-owner",
});

const LOCAL_USER_ID = "local-owner";

function publicReply(reply) {
  if (!reply || typeof reply !== "object") return reply;
  const { turn, ...rest } = reply;
  return rest;
}

/**
 * 本机 Web 聊天入口：与 OneBot 共用账本、生成与持久投递语义。
 *
 * prepare 只生成草稿与内存表达计划，不创建/begin 投递单元，也不提交历史；
 * 服务端真正写出响应（HTTP finish）时才经 gateway 记录 sent 并提交历史。
 * 客户端在写出前断开时标记为未执行、不记录已发送；写出开始后断开记为
 * unknown，同样不提交历史、不自动重发；一次响应只允许一次幂等提交。
 */
export class LocalChatService {
  constructor({
    engine,
    journal,
    ingress,
    ledger,
    queue,
    getConfig = null,
    logger = console,
  } = {}) {
    if (!engine || typeof engine.handle !== "function") {
      throw new TypeError("engine 必须提供 handle");
    }
    if (!journal || typeof journal.createPlan !== "function") {
      throw new TypeError("journal 必须提供 createPlan");
    }
    if (!ingress || typeof ingress.accept !== "function") {
      throw new TypeError("ingress 必须提供 accept");
    }
    if (typeof ledger?.markProcessed !== "function") {
      throw new TypeError("ledger 必须提供 markProcessed");
    }
    if (!queue || typeof queue.enqueue !== "function") {
      throw new TypeError("queue 必须提供 enqueue");
    }
    this.engine = engine;
    this.journal = journal;
    this.ingress = ingress;
    this.ledger = ledger;
    this.queue = queue;
    this.getConfig = getConfig;
    this.logger = logger;
  }

  async prepare({ id, text, attachments = [] } = {}) {
    const now = Date.now();
    const fact = {
      route: LOCAL_ROUTE,
      platformEventId: id,
      kind: "message",
      direction: "in",
      senderId: LOCAL_USER_ID,
      text,
      segments: [],
      occurredAt: now,
      receivedAt: now,
      originalTimestamp: null,
      replyToKey: null,
      epoch: "local",
      sequence: 0,
      metadata: {},
    };
    const event = {
      id,
      channel: "local",
      userId: LOCAL_USER_ID,
      scope: "private",
      conversationId: LOCAL_USER_ID,
      text,
      attachments,
      timestamp: now,
      fact,
    };
    const accepted = await this.ingress.accept(fact);
    if (!accepted.ok) {
      const error = new Error(accepted.message ?? "本机消息登记失败");
      error.code = accepted.code ?? "LOCAL_INGRESS_FAILED";
      throw error;
    }
    const { eventId, status } = accepted.value;
    if (status === "not_collected") {
      return { payload: { text: "", suppressed: true }, finalize: async () => {} };
    }
    if (status === "duplicate") {
      return {
        payload: { text: "", suppressed: true, duplicate: true },
        finalize: async () => {},
      };
    }
    event.ledgerEventId = eventId;
    event.sourceEventIds = [eventId];
    // 恢复门/人工暂停必须同样阻止本机入口生成与“本机交付”。
    if (this.getConfig?.().policy?.paused) {
      await this.#mark(eventId, "suppressed");
      return {
        payload: { text: "", suppressed: true, paused: true },
        finalize: async () => {},
      };
    }
    let reply;
    try {
      reply = await this.engine.handle(event);
    } catch (error) {
      await this.#mark(eventId, "handled");
      throw error;
    }
    const payload = publicReply(reply);
    if (reply?.duplicate || reply?.suppressed) {
      await this.#mark(eventId, "suppressed");
      return { payload };
    }
    if (!reply?.turn) {
      await this.#mark(eventId, "handled");
      return { payload };
    }
    const assistantText =
      typeof reply.turn.assistantText === "string" && reply.turn.assistantText.trim()
        ? reply.turn.assistantText
        : null;
    if (!assistantText) {
      let finalized = false;
      return {
        payload,
        finalize: async () => {
          if (finalized) return;
          finalized = true;
          try {
            await this.engine.commitDeliveredTurn(reply, {
              assistantText: null,
              userTexts: [],
              final: true,
            });
            await this.#mark(eventId, "handled");
          } catch (error) {
            this.logger?.warn?.(
              "本机聊天历史提交失败",
              String(error?.code ?? error?.message ?? error),
            );
            await this.#mark(eventId, "handled");
            throw error;
          }
        },
      };
    }
    const accessVersion = reply.turn.access?.permissionVersion ?? 1;
    const plan = buildExpressionPlan({
      text: assistantText,
      route: LOCAL_ROUTE,
      conversationKey: conversationKeyFor(event),
      sourceEventIds: [eventId],
      access: reply.turn.access ?? null,
      inputVersion: 1,
    });
    let delivery = null;
    const deliver = (write) => {
      if (typeof write !== "function") {
        throw new TypeError("deliver 需要 write 回调");
      }
      if (!delivery) {
        delivery = this.#deliver({
          event,
          eventId,
          reply,
          plan,
          accessVersion,
          write,
        });
      }
      return delivery;
    };
    return { payload, deliver };
  }

  async #deliver({ event, eventId, reply, plan, accessVersion, write }) {
    try {
      const outcome = await deliverExpressionPlan({
        queue: this.queue,
        key: conversationDeliveryKey(event),
        event,
        reply,
        plan,
        capabilities: deliveryCapabilities("local"),
        delayMs: 0,
        requirePlatformMessageId: false,
        send: async (target, unitReply) => {
          const wire = { text: unitReply.text };
          if (Array.isArray(unitReply.faces) && unitReply.faces.length) {
            wire.faces = unitReply.faces;
          }
          if (Array.isArray(unitReply.images) && unitReply.images.length) {
            wire.images = unitReply.images;
          }
          if (unitReply.stickerOnly === true) wire.stickerOnly = true;
          return write(wire);
        },
        isAllowed: () => this.getConfig?.().policy?.paused !== true,
        verifyAllowed: async () => this.getConfig?.().policy?.paused !== true,
        journal: this.journal,
        routeId: routeKey(LOCAL_ROUTE),
        sourceEventIds: [eventId],
        inputVersion: 1,
        accessVersion,
      });
      if (outcome.status === "sent") {
        const sentUnit = outcome.sentUnits?.find(
          (unit) =>
            unit?.kind === "text" &&
            typeof unit.unitId === "string" &&
            unit.unitId,
        );
        await this.engine.commitDeliveredTurn(reply, {
          assistantText: sentUnit ? sentUnit.text : null,
          assistantUnitId: sentUnit?.unitId ?? null,
          userTexts: [],
          final: true,
        });
      }
      await this.#mark(eventId, "handled");
      return outcome;
    } catch (error) {
      this.logger?.warn?.(
        "本机投递或历史提交失败",
        String(error?.code ?? error?.message ?? error),
      );
      await this.#mark(eventId, "handled");
      throw error;
    }
  }

  async #mark(eventId, state) {
    try {
      await this.ledger.markProcessed(eventId, state);
    } catch {
      // 账本状态失败不应重新触发模型或发送。
    }
  }
}
