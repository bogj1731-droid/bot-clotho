/**
 * 私聊绑定命令的最小控制面。
 *
 * 识别发生在普通 ledger/history/engine 之前；命令正文（含一次性 token）不写入
 * ledger、历史、投递单元、模型上下文或错误日志。发送只调用适配器的直接发送，
 * 不经过 delivery plan。群聊不识别、不回复、不展示码。
 */
import { routeKey } from "../core/keys.js";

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
   */
  constructor({ binding, getConfig, gate, canDeliver, logger = console, now = Date.now } = {}) {
    if (!binding || typeof binding.start !== "function") {
      throw new TypeError("BindingCommandRouter 需要 BindingService");
    }
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (!gate || typeof gate.isOutboundEnabled !== "function") {
      throw new TypeError("BindingCommandRouter 需要启动门");
    }
    if (typeof canDeliver !== "function") throw new TypeError("canDeliver 必须是函数");
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.binding = binding;
    this.getConfig = getConfig;
    this.gate = gate;
    this.canDeliver = canDeliver;
    this.logger = logger;
    this.now = now;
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

  async #send(adapter, event, text) {
    try {
      await adapter.send(event, { text });
      return { handled: true, status: "sent" };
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
}
