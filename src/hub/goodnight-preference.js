/**
 * 私聊“晚安偏好”控制命令：唯一可信的主动晚安偏好写入入口。
 *
 * - 只在私聊 onebot/qq 识别；命令本身是用户的明确表达，不做任何语义猜测。
 * - 只写原 RelationshipService.contact_preference（welcome/neutral/avoid），
 *   不创建身份、不新增受众、不写模型上下文、不进入历史/讲解库。
 * - 回复是固定本地文本，零模型；仍复用绑定命令的静默控制面发送路径
 *   （不写正文 payload、不进入聊天历史），失败时不谎称成功。
 */
import { routeKey } from "../core/keys.js";

const COMMAND = /^\/晚安偏好(?:\s+(.*))?$/u;

const PREFERENCE_WORDS = new Map([
  ["欢迎", "welcome"],
  ["welcome", "welcome"],
  ["一般", "neutral"],
  ["中性", "neutral"],
  ["neutral", "neutral"],
  ["不要", "avoid"],
  ["避免", "avoid"],
  ["avoid", "avoid"],
]);

const SHOW_WORDS = new Set(["", "查看", "状态", "show"]);

const LABELS = Object.freeze({
  welcome: "欢迎",
  neutral: "一般",
  avoid: "不要",
});

const MESSAGES = Object.freeze({
  show: (preference) =>
    `当前晚安偏好：${LABELS[preference]}。可设置：/晚安偏好 欢迎｜一般｜不要`,
  welcome:
    "已设置：欢迎。只有在我准备睡觉的窗口内、且最近有真实交流时，才可能收到一次主动晚安。",
  neutral:
    "已设置：一般。不会收到主动晚安；普通回复不受影响。",
  avoid: "已设置：不要。不会收到主动晚安；普通回复不受影响。",
  invalid: "用法：/晚安偏好 欢迎｜一般｜不要｜查看",
  identityFailed: "暂时无法识别你的身份，请稍后再试。",
  writeFailed: "设置失败，请稍后再试。",
});

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function normalizePreference(value) {
  if (value === "welcome" || value === "avoid") return value;
  return "neutral";
}

/** 私聊 /晚安偏好 控制命令；群聊返回 null，调用方可静默抑制。 */
export class GoodnightPreferenceCommand {
  #seen = new Map();

  constructor({
    identity,
    relationships,
    getConfig,
    gate,
    canDeliver,
    send,
    logger = console,
    now = Date.now,
  } = {}) {
    if (!identity || typeof identity.resolve !== "function") {
      throw new TypeError("GoodnightPreferenceCommand 需要 IdentityService");
    }
    if (!relationships || typeof relationships.setContactPreference !== "function") {
      throw new TypeError("GoodnightPreferenceCommand 需要 RelationshipService");
    }
    if (typeof getConfig !== "function") {
      throw new TypeError("getConfig 必须是函数");
    }
    if (!gate || typeof gate.isOutboundEnabled !== "function") {
      throw new TypeError("GoodnightPreferenceCommand 需要启动门");
    }
    if (typeof canDeliver !== "function") {
      throw new TypeError("canDeliver 必须是函数");
    }
    if (typeof send !== "function") {
      throw new TypeError("GoodnightPreferenceCommand 需要 send");
    }
    this.identity = identity;
    this.relationships = relationships;
    this.getConfig = getConfig;
    this.gate = gate;
    this.canDeliver = canDeliver;
    this.send = send;
    this.logger = logger;
    this.now = typeof now === "function" ? now : Date.now;
  }

  #shapedText(event) {
    const fact = isRecord(event?.fact) ? event.fact : null;
    if (!fact || fact.kind !== "message" || fact.direction !== "in") return null;
    if (!isRecord(fact.route)) return null;
    if (!["onebot", "qq"].includes(fact.route.platform)) return null;
    const text =
      typeof event.text === "string"
        ? event.text.trim()
        : typeof fact.text === "string"
          ? fact.text.trim()
          : "";
    return text.startsWith("/晚安偏好") ? text : null;
  }

  /** 只匹配私聊 /晚安偏好；群聊/网页本机返回 null。 */
  match(event) {
    const fact = isRecord(event?.fact) ? event.fact : null;
    if (
      !fact ||
      fact.kind !== "message" ||
      fact.direction !== "in" ||
      !isRecord(fact.route) ||
      fact.route.conversationType !== "private"
    ) {
      return null;
    }
    const text = this.#shapedText(event);
    if (text === null) return null;
    const match = COMMAND.exec(text);
    if (!match) return { action: "invalid" };
    const raw = String(match[1] ?? "").trim();
    if (SHOW_WORDS.has(raw)) return { action: "show" };
    const preference = PREFERENCE_WORDS.get(raw);
    if (preference) return { action: "set", preference };
    return { action: "invalid" };
  }

  /** 群聊出现同一前缀时静默抑制，避免模型复述偏好说明。 */
  isShaped(event) {
    return this.#shapedText(event) !== null;
  }

  #duplicate(event) {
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
      this.#seen.delete(this.#seen.keys().next().value);
    }
    return false;
  }

  async handle(adapter, event) {
    const parsed = this.match(event);
    if (!parsed) return { handled: false };
    if (this.#duplicate(event)) return { handled: true, status: "duplicate" };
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
      return {
        handled: true,
        status: "suppressed",
        reason: allowed?.reason ?? "policy",
      };
    }
    const fact = event.fact;
    if (!nonEmptyString(fact.senderId)) {
      return { handled: true, status: "suppressed", reason: "missing_sender" };
    }
    let resolved;
    try {
      resolved = await this.identity.resolve({
        platform: fact.route.platform,
        namespace: fact.route.namespace,
        externalId: String(fact.senderId),
      });
    } catch (error) {
      this.logger?.warn?.("晚安偏好身份解析失败", error?.message ?? "");
      return this.send(adapter, event, MESSAGES.identityFailed);
    }
    if (!resolved?.ok || !nonEmptyString(resolved.value?.identityId)) {
      return this.send(adapter, event, MESSAGES.identityFailed);
    }
    const subject = { type: "user", id: resolved.value.identityId };
    if (parsed.action === "invalid") {
      return this.send(adapter, event, MESSAGES.invalid);
    }
    if (parsed.action === "show") {
      const view = await this.relationships.get(subject, { known: false });
      const preference = view?.ok
        ? normalizePreference(view.value?.contactPreference)
        : "neutral";
      return this.send(adapter, event, MESSAGES.show(preference));
    }
    const sourceKey = nonEmptyString(fact.platformEventId)
      ? `explicit_pref:${routeKey(fact.route)}:${fact.platformEventId}`
      : `explicit_pref:${routeKey(fact.route)}:${fact.senderId}:${parsed.preference}:${this.now()}`;
    let written;
    try {
      written = await this.relationships.setContactPreference({
        subject,
        preference: parsed.preference,
        sourceKey,
      });
    } catch (error) {
      this.logger?.warn?.("晚安偏好写入失败", error?.message ?? "");
      return this.send(adapter, event, MESSAGES.writeFailed);
    }
    if (!written?.ok) {
      return this.send(adapter, event, MESSAGES.writeFailed);
    }
    return this.send(adapter, event, MESSAGES[parsed.preference]);
  }
}
