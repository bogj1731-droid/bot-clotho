/**
 * 私聊绑定命令的最小控制面。
 *
 * 识别发生在普通 ledger/history/engine 之前；命令正文（含一次性 token）只在
 * 内存中构造发送计划并交给平台，不写入 ledger、历史、持久投递 payload、模型
 * 上下文或错误日志。持久 attempt 只保存脱敏占位；route 尚未由 ledger 登记时
 * 先幂等登记最小 route 元数据，登记失败则不在账本之外外发。群聊不识别、不
 * 回复、不展示码。
 */
import { routeKey } from "../core/keys.js";
import { conversationKeyFor } from "../core/conversation.js";
import {
  ConversationDeliveryQueue,
  conversationDeliveryKey,
  deliverExpressionPlan,
  deliveryCapabilities,
} from "../gateway/delivery.js";
import { buildExpressionPlan } from "../gateway/expression-plan.js";

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

const START = /^\/绑定\s+发起\s*$/u;
const CLAIM = /^\/绑定\s+认领\s+(\S+)\s*$/u;
const CONFIRM = /^\/绑定\s+确认\s+(\S+)\s*$/u;

const MESSAGES = Object.freeze({
  BINDING_EXPIRED: "绑定申请已过期，请重新发起。",
  BINDING_NOT_CLAIMED: "对方还没有认领该申请。",
  BINDING_ATTEMPTS_EXCEEDED: "该申请尝试次数过多，请重新发起。",
  ALREADY_CLAIMED: "该申请已被认领，不能重复认领。",
  SAME_IDENTITY: "两端的身份已经相同，无需绑定。",
  NOT_PARTICIPANT: "你不是该绑定申请的参与方。",
  BINDING_NOT_FOUND: "绑定申请不存在或不可用。",
  INVALID_TOKEN: "绑定口令无效，请重新发起。",
  INVALID_ROUTE: "绑定只能在私聊中完成。",
});

function errorText(code) {
  return MESSAGES[code] ?? "绑定操作失败，请稍后再试。";
}

export class BindingCommandRouter {
  #seen = new Map();

  /**
   * @param {object} options
   * @param {object} options.binding BindingService
   * @param {Function} options.getConfig 返回已过启动门的配置
   * @param {object} options.gate loadRuntimeGate 返回值
   * @param {Function} options.canDeliver Hub.canDeliver
   * @param {object} [options.logger]
   * @param {Function} [options.now]
   * @param {object} [options.queue] 共享 ConversationDeliveryQueue
   * @param {object|null} [options.journal] DeliveryRepository
   * @param {object|null} [options.registry] 内存 sent-message registry，
   *   用于 route 尚未登记、没有持久 attempt 的控制面发送（G1）。
   */
  constructor({
    binding,
    getConfig,
    gate,
    canDeliver,
    logger = console,
    now = Date.now,
    queue = new ConversationDeliveryQueue(),
    journal = null,
    registry = null,
  } = {}) {
    if (!binding || typeof binding.start !== "function") {
      throw new TypeError("BindingCommandRouter 需要 BindingService");
    }
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (!gate || typeof gate.isOutboundEnabled !== "function") {
      throw new TypeError("BindingCommandRouter 需要启动门");
    }
    if (typeof canDeliver !== "function") throw new TypeError("canDeliver 必须是函数");
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    if (!queue || typeof queue.enqueue !== "function") {
      throw new TypeError("BindingCommandRouter 需要送达队列");
    }
    this.binding = binding;
    this.getConfig = getConfig;
    this.gate = gate;
    this.canDeliver = canDeliver;
    this.logger = logger;
    this.now = now;
    this.queue = queue;
    this.journal = journal;
    this.registry = registry;
  }

  /** 只匹配私聊 /绑定 命令；群聊永远返回 null。 */
  match(event) {
    if (!isRecord(event)) return null;
    const fact = isRecord(event.fact) ? event.fact : null;
    if (!fact || fact.kind !== "message" || fact.direction !== "in") return null;
    if (!isRecord(fact.route) || fact.route.conversationType !== "private") {
      return null;
    }
    if (!["onebot", "qq"].includes(fact.route.platform)) return null;
    const text =
      typeof event.text === "string"
        ? event.text.trim()
        : typeof fact.text === "string"
          ? fact.text.trim()
          : "";
    if (!text.startsWith("/绑定")) return null;
    let match = START.exec(text);
    if (match) return { command: "start" };
    match = CLAIM.exec(text);
    if (match) return { command: "claim", token: match[1] };
    match = CONFIRM.exec(text);
    if (match) return { command: "confirm", requestId: match[1] };
    if (text.startsWith("/绑定")) return { command: "invalid" };
    return null;
  }

  /** 群聊出现 /绑定 时调用方应静默抑制，避免模型复述口令。 */
  isBindingShaped(event) {
    if (!isRecord(event)) return false;
    const fact = isRecord(event.fact) ? event.fact : null;
    if (!fact || fact.kind !== "message") return false;
    const text =
      typeof event.text === "string"
        ? event.text.trim()
        : typeof fact.text === "string"
          ? fact.text.trim()
          : "";
    return text.startsWith("/绑定");
  }

  #seenRecently(event) {
    const fact = event.fact;
    if (!nonEmptyString(fact.platformEventId)) return false;
    const key = `${routeKey(fact.route)}:${fact.platformEventId}`;
    const now = this.now();
    for (const [candidate, at] of this.#seen) {
      if (now - at > 600_000) this.#seen.delete(candidate);
    }
    if (this.#seen.has(key)) return true;
    this.#seen.set(key, now);
    if (this.#seen.size > 256) {
      const oldest = this.#seen.keys().next().value;
      this.#seen.delete(oldest);
    }
    return false;
  }

  #refAndRoute(event) {
    const fact = event.fact;
    return {
      ref: {
        platform: fact.route.platform,
        namespace: fact.route.namespace,
        externalId: String(fact.senderId),
      },
      route: fact.route,
    };
  }

  async handle(adapter, event) {
    const parsed = this.match(event);
    if (!parsed) return { handled: false };
    if (this.#seenRecently(event)) {
      return { handled: true, status: "duplicate" };
    }
    const config = this.getConfig();
    if (
      config?.policy?.paused === true ||
      !this.gate.isOutboundEnabled(config) ||
      !this.gate.isBusinessReadEnabled()
    ) {
      return { handled: true, status: "suppressed", reason: "gate" };
    }
    const allowed = await this.canDeliver(event, { config, gate: this.gate });
    if (!allowed?.allowed) {
      return { handled: true, status: "suppressed", reason: allowed?.reason ?? "policy" };
    }
    if (parsed.command === "invalid") {
      return this.#send(adapter, event, "绑定命令格式不正确。可用：/绑定 发起、/绑定 认领 <口令>、/绑定 确认 <申请号>。");
    }
    if (!nonEmptyString(event.fact.senderId)) {
      return { handled: true, status: "suppressed", reason: "missing_sender" };
    }
    const { ref, route } = this.#refAndRoute(event);
    if (parsed.command === "start") {
      const result = await this.binding.start({ initiator: ref, route });
      if (!result.ok) return this.#send(adapter, event, errorText(result.code));
      const { requestId, token } = result.value;
      return this.#send(
        adapter,
        event,
        [
          "绑定申请已创建，10 分钟内有效。",
          `申请号：${requestId}`,
          "请把下面这段一次性口令发给要绑定的另一位用户；对方私聊我发送：",
          `/绑定 认领 ${token}`,
        ].join("\n"),
      );
    }
    if (parsed.command === "claim") {
      const result = await this.binding.claim({
        token: parsed.token,
        claimant: ref,
        route,
      });
      if (!result.ok) return this.#send(adapter, event, errorText(result.code));
      return this.#send(
        adapter,
        event,
        `认领成功，申请号：${result.value.requestId}。请双方分别私聊我发送：/绑定 确认 ${result.value.requestId}`,
      );
    }
    const result = await this.binding.confirm({
      requestId: parsed.requestId,
      actor: ref,
    });
    if (!result.ok) return this.#send(adapter, event, errorText(result.code));
    if (result.value.status === "completed") {
      return this.#send(adapter, event, "绑定完成：两端身份已合并。");
    }
    return this.#send(
      adapter,
      event,
      `已记录你的确认，等待另一端确认。申请号：${parsed.requestId}`,
    );
  }

  /** 供同进程其它私有控制命令复用：静默控制面文本，不写历史/正文 payload。 */
  async sendControl(adapter, event, text) {
    return this.#send(adapter, event, text);
  }

  async #send(adapter, event, text) {
    try {
      const route = event.fact.route;
      const routeId = routeKey(route);
      const plan = buildExpressionPlan({
        text,
        conversationKey: conversationKeyFor(event),
        route,
        access: { purpose: "control", routeId, route },
        maxUnits: 1,
        now: this.now(),
        // 控制命令是可执行协议文本，必须逐字保留空格与口令，不能被
        // 普通正文的保护格式化改写。
        verbatimText: true,
      });
      // 控制面早于 ingress 时 route 可能尚未登记：先幂等登记最小 route 元
      // 数据，再把脱敏计划/单元/begin 落进持久账本，确保首条控制回复也有
      // durable attempt。登记失败则不在账本之外外发；下次命令可重试，不做
      // 永久禁用。绝不把命令正文或 token 写进持久 payload。
      if (this.journal) {
        const registered =
          typeof this.journal.hasRoute !== "function" ||
          this.journal.hasRoute(routeId) === true;
        if (!registered) {
          if (typeof this.journal.ensureRoute !== "function") {
            return {
              handled: true,
              status: "failed",
              errorCode: "ROUTE_NOT_REGISTERED",
            };
          }
          const ensured = await this.journal.ensureRoute(route);
          if (!ensured?.ok) {
            return {
              handled: true,
              status: "failed",
              errorCode: ensured?.code ?? "ROUTE_REGISTER_FAILED",
            };
          }
        }
      }
      const useJournal =
        Boolean(this.journal) &&
        (typeof this.journal.hasRoute !== "function" ||
          this.journal.hasRoute(routeId) === true);
      // 在队列/持久 attempt 之前登记内存 in-flight；回执后记录真实平台 ID，
      // 供 message_sent 关联。未登记 route 也能识别自己的控制面回声。
      const registryToken = this.registry?.begin?.(routeId) ?? null;
      let outcome;
      try {
        outcome = await deliverExpressionPlan({
          queue: this.queue,
          key: conversationDeliveryKey(event),
          event,
          reply: { text, faces: [], images: [] },
          plan,
          capabilities: deliveryCapabilities(event.channel),
          delayMs: 0,
          now: this.now,
          send: (target, unitReply) => adapter.send(target, unitReply),
          isAllowed: () => {
            const config = this.getConfig();
            return !(
              config?.policy?.paused === true ||
              !this.gate.isOutboundEnabled(config) ||
              !this.gate.isBusinessReadEnabled()
            );
          },
          verifyAllowed: async () => {
            const config = this.getConfig();
            const allowed = await this.canDeliver(event, {
              config,
              gate: this.gate,
            });
            return allowed?.allowed === true;
          },
          journal: useJournal ? this.journal : null,
          routeId,
          sourceEventIds: [],
          inputVersion: 0,
          accessVersion: 0,
          unitDescriptor: (unit) => ({
            kind: unit.kind,
            payload: { text: "[redacted]", redacted: true },
          }),
        });
      } finally {
        const platformMessageIds = Array.isArray(outcome?.sentUnits)
          ? outcome.sentUnits
              .map((unit) => unit?.platformMessageId)
              .filter((id) => typeof id === "string" && id)
          : [];
        this.registry?.end?.(routeId, registryToken, platformMessageIds);
      }
      return this.#outcome(outcome);
    } catch (error) {
      // 只记录错误码，绝不记录命令正文或 token。
      try {
        this.logger?.warn?.(`binding command send failed: ${error?.code ?? "UNKNOWN"}`);
      } catch {
        // 日志失败不影响控制面。
      }
      return { handled: true, status: "failed", errorCode: error?.code ?? "SEND_FAILED" };
    }
  }

  #outcome(outcome) {
    if (outcome?.status === "sent") {
      return { handled: true, status: "sent" };
    }
    if (outcome?.status === "suppressed") {
      return {
        handled: true,
        status: "suppressed",
        reason: outcome.reason ?? "suppressed",
      };
    }
    if (outcome?.status === "unknown") {
      return {
        handled: true,
        status: "unknown",
        errorCode: outcome.error?.code ?? "SEND_UNKNOWN",
      };
    }
    return {
      handled: true,
      status: "failed",
      errorCode: outcome?.error?.code ?? "SEND_FAILED",
    };
  }
}
