import { routeKey } from "../core/keys.js";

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
 * prepare 中完成 createPlan/begin；服务端响应真正写出（finish）后才
 * recordSent 并提交历史。客户端在响应写出前断开时不记录已发送，单元
 * 保持 sending/unknown，重启不会自动重发。
 */
export class LocalChatService {
  constructor({
    engine,
    journal,
    ingress,
    ledger,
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
    this.engine = engine;
    this.journal = journal;
    this.ingress = ingress;
    this.ledger = ledger;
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
    const prepared = { event, eventId, reply, planId: null, unitId: null, assistantText: null };
    const payload = publicReply(reply);
    if (reply?.duplicate || reply?.suppressed) {
      await this.#mark(eventId, "suppressed");
      return { payload, finalize: async () => {} };
    }
    if (!reply?.turn) {
      await this.#mark(eventId, "handled");
      return { payload, finalize: async () => {} };
    }
    const assistantText =
      typeof reply.turn.assistantText === "string" && reply.turn.assistantText.trim()
        ? reply.turn.assistantText
        : null;
    if (assistantText) {
      const created = await this.journal.createPlan({
        routeId: routeKey(LOCAL_ROUTE),
        sourceEventIds: [eventId],
        inputVersion: 1,
        accessVersion: reply?.turn?.access?.permissionVersion ?? 1,
        units: [{ kind: "text", payload: { text: assistantText } }],
      });
      if (!created.ok) {
        await this.#mark(eventId, "handled");
        const error = new Error(created.message ?? "本机投递计划创建失败");
        error.code = created.code ?? "LOCAL_PLAN_FAILED";
        throw error;
      }
      prepared.planId = created.value.planId;
      prepared.unitId = created.value.unitIds[0];
      prepared.assistantText = assistantText;
      const begun = await this.journal.begin(prepared.unitId);
      if (!begun.ok) {
        await this.#mark(eventId, "handled");
        const error = new Error(begun.message ?? "本机投递单元创建失败");
        error.code = begun.code ?? "LOCAL_BEGIN_FAILED";
        throw error;
      }
    }
    return {
      payload,
      finalize: async () => {
        try {
          if (prepared.unitId) {
            const recorded = await this.journal.recordSent(prepared.unitId, {
              platformMessageId: null,
            });
            if (!recorded.ok) {
              throw new Error(recorded.message ?? "本机投递回执保存失败");
            }
            await this.engine.commitDeliveredTurn(prepared.reply, {
              assistantText: prepared.assistantText,
              assistantUnitId: prepared.unitId,
              userTexts: [],
              final: true,
            });
          } else if (prepared.reply?.turn) {
            await this.engine.commitDeliveredTurn(prepared.reply, {
              assistantText: null,
              userTexts: [],
              final: true,
            });
          }
          await this.#mark(eventId, "handled");
        } catch (error) {
          this.logger?.warn?.(
            "本机聊天历史提交失败",
            String(error?.message ?? error),
          );
          await this.#mark(eventId, "handled");
          throw error;
        }
      },
    };
  }

  async #mark(eventId, state) {
    try {
      await this.ledger.markProcessed(eventId, state);
    } catch {
      // 账本状态失败不应重新触发模型或发送。
    }
  }
}
