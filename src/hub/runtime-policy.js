/**
 * 采集/互动策略与运行时外发门。
 *
 * 本模块只做纯判断与启动门计算：不读写真实配置、不登记账本、不启动服务。
 * 采集授权与互动资格分开：collection 只授予事实采集，不扩大回复资格。
 * 恢复 marker 由启动接线在 ledger/delivery 就绪后通过 setReady 放行；本模块
 * 只消费调用方传入的 stateRoot，不读取项目根的真实 data/config.json。
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { routeKey } from "../core/keys.js";

const CONVERSATION_TYPES = new Set(["private", "group", "qzone_thread"]);
const ROUTE_FIELDS = Object.freeze([
  "platform",
  "namespace",
  "botAccountId",
  "conversationType",
  "conversationId",
]);
const RESTORE_STATE_FILE = path.join("data", "restore-state.json");

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function isFact(value) {
  return (
    isPlainObject(value) &&
    isPlainObject(value.route) &&
    typeof value.kind === "string" &&
    value.kind.trim() !== "" &&
    (value.direction === "in" || value.direction === "out")
  );
}

/** fact 本身，或旧回调 event 上挂载的 .fact；直接旧 event 不算已落盘事实。 */
function resolveFact(event) {
  if (!isPlainObject(event)) return null;
  if (isFact(event.fact)) return event.fact;
  if (isFact(event)) return event;
  return null;
}

function validRoute(route) {
  if (!isPlainObject(route)) return false;
  for (const field of ROUTE_FIELDS) {
    const value = route[field];
    if (
      typeof value !== "string" ||
      value.trim() === "" ||
      value.includes("*")
    ) {
      return false;
    }
  }
  return CONVERSATION_TYPES.has(route.conversationType);
}

function safeRouteKey(route) {
  if (!validRoute(route)) return null;
  try {
    return routeKey(route);
  } catch {
    return null;
  }
}

function stringList(value) {
  return Array.isArray(value) ? value.map(String) : [];
}

function policyOf(config) {
  return isPlainObject(config.policy) ? config.policy : {};
}

function factSenderId(fact) {
  return typeof fact.senderId === "string" && fact.senderId.trim() !== ""
    ? fact.senderId
    : null;
}

/** 自身消息不参与原互动范围：出站、normalizer 自消息标记、发送者等于 bot。 */
function isSelfFact(fact) {
  if (fact.direction === "out") return true;
  if (fact.metadata?.selfMessage === true) return true;
  const senderId = factSenderId(fact);
  return senderId !== null && senderId === fact.route.botAccountId;
}

/** 原适配器的 bot 防循环：OneBot 额外 bot 账号名单。 */
function isBotSender(config, fact, senderId) {
  if (
    fact.metadata?.senderIsBot === true ||
    fact.metadata?.isBot === true ||
    fact.metadata?.bot === true
  ) {
    return true;
  }
  return stringList(config.onebot?.botUserIds).includes(senderId);
}

/**
 * 原互动 @ 规则：OneBot 群消息必须 @ 自身；QQ 只推送 GROUP_AT 群消息，
 * 因此 QQ 群事实天然满足 @。
 */
function isGroupMentionSatisfied(fact) {
  if (fact.route.conversationType !== "group") return true;
  if (fact.metadata?.mentionedSelf === true) return true;
  return fact.route.platform === "qq";
}

/**
 * 读取可选 collection。返回 null 表示未提供，此时走原互动范围兜底；
 * 返回对象表示显式 collection，配置畸形时 enabled=false 失败关闭，
 * 不回退到旧名单，避免悄悄扩大采集。
 */
function readCollection(config) {
  if (config.collection === undefined) return null;
  const collection = config.collection;
  if (
    !isPlainObject(collection) ||
    typeof collection.enabled !== "boolean" ||
    !Array.isArray(collection.routes)
  ) {
    return { enabled: false, routeKeys: new Set() };
  }
  const routeKeys = new Set();
  for (const route of collection.routes) {
    const key = safeRouteKey(route);
    if (key !== null) routeKeys.add(key);
  }
  return { enabled: collection.enabled, routeKeys };
}

/**
 * 采集门：只决定事实是否允许登记，不决定是否回复。
 * - 未提供 collection：原合法互动范围，但忽略 policy.paused；self/bot/未@群
 *   仍不采，旧空名单不等于全群采集授权。
 * - 提供 collection：enabled=true 且完整 route 精确命中才采；命中未@群也采，
 *   但不会因此获得互动资格。普通 allowedUsers/allowedGroups 不额外授权采集。
 *
 * @param {object} config 已校验配置（或合成配置）
 * @param {object} event fact，或携带 .fact 的旧回调 event
 * @returns {boolean}
 */
export function canCollectEvent(config, event) {
  if (!isPlainObject(config)) return false;
  const fact = resolveFact(event);
  if (!fact || !validRoute(fact.route)) return false;

  const collection = readCollection(config);
  if (collection) {
    if (!collection.enabled || collection.routeKeys.size === 0) return false;
    const key = safeRouteKey(fact.route);
    return key !== null && collection.routeKeys.has(key);
  }

  if (fact.kind !== "message" || fact.direction !== "in") return false;
  if (isSelfFact(fact)) return false;
  const senderId = factSenderId(fact);
  if (senderId === null) return false;
  if (isBotSender(config, fact, senderId)) return false;

  const policy = policyOf(config);
  const allowedUsers = stringList(policy.allowedUsers);
  if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) return false;

  if (fact.route.conversationType === "group") {
    if (!isGroupMentionSatisfied(fact)) return false;
    const allowedGroups = stringList(policy.allowedGroups);
    if (
      allowedGroups.length > 0 &&
      !allowedGroups.includes(fact.route.conversationId)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 互动门：原 policy（含 paused）与 @ 规则；collection 不授予互动资格。
 * self/bot/未@群、recall 等非 message 事实不互动。
 *
 * @param {object} config 已校验配置（或合成配置）
 * @param {object} event fact，或携带 .fact 的旧回调 event
 * @returns {boolean}
 */
export function canInteractEvent(config, event) {
  if (!isPlainObject(config)) return false;
  const fact = resolveFact(event);
  if (!fact || !validRoute(fact.route)) return false;

  const policy = policyOf(config);
  if (policy.paused === true) return false;
  if (fact.kind !== "message" || fact.direction !== "in") return false;
  if (isSelfFact(fact)) return false;
  const senderId = factSenderId(fact);
  if (senderId === null) return false;
  if (isBotSender(config, fact, senderId)) return false;

  const allowedUsers = stringList(policy.allowedUsers);
  if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) return false;

  if (fact.route.conversationType === "group") {
    if (!isGroupMentionSatisfied(fact)) return false;
    const allowedGroups = stringList(policy.allowedGroups);
    if (
      allowedGroups.length > 0 &&
      !allowedGroups.includes(fact.route.conversationId)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * 校验恢复 marker。版本、outboundDisabled、restoredAt 任一畸形都抛错，
 * 由启动入口阻止外发；不能把无效 marker 静默当成“未恢复”或 false。
 */
function assertRestoreMarker(marker, file) {
  if (!isPlainObject(marker)) {
    throw new Error(`restore marker 必须是对象：${file}`);
  }
  if (marker.version !== 1) {
    throw new Error(`restore marker 版本不受支持：${file}`);
  }
  if (typeof marker.outboundDisabled !== "boolean") {
    throw new Error(`restore marker outboundDisabled 必须是布尔值：${file}`);
  }
  if (
    typeof marker.restoredAt !== "string" ||
    Number.isNaN(Date.parse(marker.restoredAt))
  ) {
    throw new Error(`restore marker restoredAt 必须是有效时间：${file}`);
  }
}

async function readRestoreMarker(stateRoot) {
  if (typeof stateRoot !== "string" || stateRoot.trim() === "") {
    throw new TypeError("stateRoot 必须是非空字符串");
  }
  const file = path.join(path.resolve(stateRoot), RESTORE_STATE_FILE);
  let raw;
  try {
    raw = await readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let marker;
  try {
    marker = JSON.parse(raw);
  } catch {
    throw new Error(`restore marker 不是合法 JSON：${file}`);
  }
  assertRestoreMarker(marker, file);
  return marker;
}

/**
 * 读取 stateRoot/data/restore-state.json 并返回启动外发门。
 *
 * marker 不存在表示非恢复；存在且 outboundDisabled=true 时即使 setReady(true)
 * 也继续禁发。初始 ready=false，最终接线在 ledger.init/repair 与
 * delivery.recover 成功后调用 setReady(true)。普通取消 policy.paused 不能
 * 绕过恢复门；管理员手动把 marker.outboundDisabled 改为 false 并重启才解除。
 *
 * @param {string} stateRoot 状态根目录（不是项目根配置路径）
 * @returns {Promise<{
 *   setReady: (ready: boolean) => void,
 *   isOutboundEnabled: (config?: object) => boolean,
 *   effectiveConfig: (config: object) => object,
 *   status: (config?: object) => {ready: boolean, restoredOutboundDisabled: boolean, outboundEnabled: boolean},
 * }>}
 */
export async function loadRuntimeGate(stateRoot) {
  const marker = await readRestoreMarker(stateRoot);
  const restoredOutboundDisabled = marker?.outboundDisabled === true;
  let ready = false;

  function systemOutboundEnabled() {
    return ready && !restoredOutboundDisabled;
  }

  function isOutboundEnabled(config) {
    if (!systemOutboundEnabled()) return false;
    if (config === undefined) return true;
    if (!isPlainObject(config)) return false;
    return config.policy?.paused !== true;
  }

  function effectiveConfig(config) {
    if (!isPlainObject(config)) throw new TypeError("config 必须是对象");
    const next = structuredClone(config);
    if (!isPlainObject(next.policy)) next.policy = {};
    next.policy.paused =
      next.policy.paused === true || !ready || restoredOutboundDisabled;
    return next;
  }

  return {
    setReady(value) {
      if (typeof value !== "boolean") {
        throw new TypeError("ready 必须是布尔值");
      }
      ready = value;
    },
    isOutboundEnabled,
    effectiveConfig,
    status(config) {
      return {
        ready,
        restoredOutboundDisabled,
        outboundEnabled:
          config === undefined ? systemOutboundEnabled() : isOutboundEnabled(config),
      };
    },
  };
}
