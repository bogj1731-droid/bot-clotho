/**
 * 采集/互动策略与运行时外发门。
 *
 * 本模块只做纯判断与启动门计算：不读写真实配置、不登记账本、不启动服务。
 * 采集授权与互动资格分开：collection 只授予事实采集，不扩大回复资格。
 * 恢复 marker 由启动接线在 ledger/delivery 就绪后通过 setReady 放行；本模块
 * 只消费调用方传入的 stateRoot，不读取项目根的真实 data/config.json。
 */
import { routeKey } from "../core/keys.js";
import { firstContactSubject, selfNoticeSubject } from "../core/notices.js";
import { readRestoreMarker, restoreGateFacts } from "./restore-state.js";

const CONVERSATION_TYPES = new Set(["private", "group", "qzone_thread"]);
const ROUTE_FIELDS = Object.freeze([
  "platform",
  "namespace",
  "botAccountId",
  "conversationType",
  "conversationId",
]);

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
export function isSelfFact(fact) {
  if (fact.direction === "out") return true;
  if (fact.metadata?.selfMessage === true) return true;
  const senderId = factSenderId(fact);
  return senderId !== null && senderId === fact.route.botAccountId;
}

/** 原适配器的 bot 防循环：OneBot 额外 bot 账号名单。 */
export function isBotSender(config, fact, senderId) {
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
 * 真实入站 poke：只能由 adapter 采集的 fact 表达，且必须明确拍向本 bot。
 * 不把普通消息伪装成 poke，也不允许出站/自身 poke 进入轻互动。
 */
function isInboundPokeAtBot(fact) {
  if (fact.kind !== "poke" || fact.direction !== "in") return false;
  const targetId = fact.metadata?.targetId;
  if (targetId === undefined || targetId === null || targetId === "") return false;
  return String(targetId) === String(fact.route.botAccountId);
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
 *   仍不采，旧空名单不等于全群采集授权。真实 poke 只在明确拍向本 bot 时
 *   与 message 同口径采集/互动，不获得 @ 或正文语义。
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

  if (fact.kind === "message") {
    if (fact.direction !== "in") return false;
  } else if (!isInboundPokeAtBot(fact)) {
    return false;
  }
  if (isSelfFact(fact)) return false;
  const senderId = factSenderId(fact);
  if (senderId === null) return false;
  if (isBotSender(config, fact, senderId)) return false;

  const policy = policyOf(config);
  const allowedUsers = stringList(policy.allowedUsers);
  if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) return false;

  if (fact.route.conversationType === "group") {
    // poke 没有 @ 语义；只要求群在允许名单内，是否拍回由互动层再复核。
    if (fact.kind === "message" && !isGroupMentionSatisfied(fact)) return false;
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
 * 可信通知采集门：只放行真实好友建立、bot 自身入群与自涉禁言/离群。
 *
 * 该门独立于 canCollectEvent，避免把普通 notice 或成员变动扩大成群采集；
 * 也不受 policy.paused/名单影响：暂停或未放行时仍要登记最小生命周期，
 * 否则重启后的重放可能被当成全新建立而补发欢迎。
 *
 * @param {object} config 已校验配置（或合成配置）
 * @param {object} event fact，或携带 .fact 的旧回调 event
 * @returns {boolean}
 */
export function canCollectTrustedNotice(config, event) {
  if (!isPlainObject(config)) return false;
  const fact = resolveFact(event);
  if (!fact) return false;
  if (firstContactSubject(fact) !== null) return true;
  return selfNoticeSubject(fact) !== null;
}

/**
 * 初见互动门：只回答“这条真实通知现在能否形成独立欢迎”。
 *
 * 除形状可信外还要求功能显式开启、未暂停、私聊好友在 allowedUsers 内
 * （空名单不额外限制）、群在 allowedGroups 内且显式开启群欢迎。它不授予
 * 普通消息互动、历史、工具或关系回合资格；模板/通知本身不加关系分。
 *
 * @param {object} config 已校验配置（或合成配置）
 * @param {object} event fact，或携带 .fact 的旧回调 event
 * @returns {boolean}
 */
export function canFirstContactEvent(config, event) {
  if (!isPlainObject(config)) return false;
  const fact = resolveFact(event);
  if (!fact) return false;
  const subject = firstContactSubject(fact);
  if (subject === null) return false;

  const policy = policyOf(config);
  if (policy.paused === true) return false;
  const settings = isPlainObject(config.firstContact) ? config.firstContact : {};
  if (settings.enabled !== true) return false;

  const allowedUsers = stringList(policy.allowedUsers);
  if (allowedUsers.length > 0 && !allowedUsers.includes(fact.senderId)) {
    return false;
  }
  if (fact.kind === "friend_add") {
    return !isBotSender(config, fact, fact.senderId);
  }

  if (settings.groupGreeting !== true) return false;
  const allowedGroups = stringList(policy.allowedGroups);
  if (
    allowedGroups.length > 0 &&
    !allowedGroups.includes(fact.route.conversationId)
  ) {
    return false;
  }
  return true;
}

/**
 * 合法采集是否覆盖该 route。
 *
 * 只回答“当前 collection 是否允许采集这条群消息”，不授予互动、历史
 * 或主动场景资格；群参与场景用它确认候选来源仍在采集范围内。
 *
 * @param {object} config 已校验配置（或合成配置）
 * @param {object} route 五元组
 * @returns {boolean}
 */
export function collectionAllowsRoute(config, route) {
  if (!isPlainObject(config)) return false;
  if (!validRoute(route)) return false;
  const collection = readCollection(config);
  if (collection === null || collection.enabled !== true) return false;
  if (collection.routeKeys.size === 0) return false;
  return collection.routeKeys.has(safeRouteKey(route));
}

/**
 * 群参与场景资格：只信任由内部场景入口构造的 synthetic fact。
 *
 * 未 @ 的群主动候选必须同时满足：显式 groupParticipation 开关、对应
 * interest/bubble 子开关、collection 覆盖该 route、未暂停，且事件带内部
 * 标记、fact 方向为 out、发送者是当前 bot 自身、带 selfMessage 元数据。
 * 用户载荷无法伪造 mentionedSelf 或本标记；collection 本身仍不授予互动。
 *
 * @param {object} config 已校验配置（或合成配置）
 * @param {object} event synthetic event（.fact 为内部构造）
 * @returns {boolean}
 */
export function canGroupParticipationEvent(config, event) {
  if (!isPlainObject(config)) return false;
  if (!isPlainObject(event)) return false;
  const fact = resolveFact(event);
  if (!fact || !validRoute(fact.route)) return false;
  if (fact.route.conversationType !== "group") return false;
  if (fact.kind !== "message" || fact.direction !== "out") return false;
  if (fact.metadata?.selfMessage !== true) return false;
  if (fact.senderId !== fact.route.botAccountId) return false;

  const marker = event.groupParticipation;
  if (!isPlainObject(marker)) return false;
  if (marker.source !== "group_participation") return false;
  if (marker.kind !== "interest" && marker.kind !== "bubble") return false;
  if (event.interactionEligible === true) return false;

  if (policyOf(config).paused === true) return false;
  const settings = isPlainObject(config.groupParticipation)
    ? config.groupParticipation
    : {};
  if (settings.enabled !== true) return false;
  if (marker.kind === "interest" && settings.interestReply !== true) return false;
  if (marker.kind === "bubble" && settings.bubble !== true) return false;
  return collectionAllowsRoute(config, fact.route);
}

/**
 * 互动门：原 policy（含 paused）与 @ 规则；collection 不授予互动资格。
 * 只有真实入站 message 或明确拍向本 bot 的真实 poke 才可能互动；
 * recall/self/bot/未@群等事实不互动，poke 不伪造 message 语义。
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
  if (fact.kind === "message") {
    if (fact.direction !== "in") return false;
  } else if (!isInboundPokeAtBot(fact)) {
    return false;
  }
  if (isSelfFact(fact)) return false;
  const senderId = factSenderId(fact);
  if (senderId === null) return false;
  if (isBotSender(config, fact, senderId)) return false;

  const allowedUsers = stringList(policy.allowedUsers);
  if (allowedUsers.length > 0 && !allowedUsers.includes(senderId)) return false;

  if (fact.route.conversationType === "group") {
    // poke 没有 @ 语义；只要求群在允许名单内。
    if (fact.kind === "message" && !isGroupMentionSatisfied(fact)) return false;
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
 * 受限危险本地支持的来源例外：事实已按采集门合法登记，互动被名单/@ 范围
 * 拒绝，但消息本身仍是真实入站、非 self/bot、群内已 @ 的来源。该函数只
 * 证明“这是被名单挡住的合法采集消息”，不授予普通互动、历史、工具或学习
 * 资格；危险分类由调用方另行判定。
 *
 * @param {object} config
 * @param {object} event fact 或携带 .fact 的回调 event
 * @returns {boolean}
 */
export function listRestrictedSupportSource(config, event) {
  if (!isPlainObject(config)) return false;
  const fact = resolveFact(event);
  if (!fact || !validRoute(fact.route)) return false;
  if (fact.kind !== "message" || fact.direction !== "in") return false;
  if (isSelfFact(fact)) return false;
  const senderId = factSenderId(fact);
  if (senderId === null) return false;
  if (isBotSender(config, fact, senderId)) return false;
  if (!isGroupMentionSatisfied(fact)) return false;
  if (policyOf(config).paused === true) return false;
  if (!canCollectEvent(config, event)) return false;
  // 仅“已采集但互动名单未放行”的来源；其它互动原因（paused/self/bot/@）
  // 已在上面排除，避免把更宽的拒绝误当成本地支持例外。
  return canInteractEvent(config, event) === false;
}

/**
 * 读取 stateRoot/data/restore-state.json 并返回启动外发门。
 *
 * marker 不存在表示非恢复；存在且 outboundDisabled=true 时即使 setReady(true)
 * 也继续禁发。初始 ready=false，最终接线在 ledger.init/repair 与
 * delivery.recover 成功后调用 setReady(true)。普通取消 policy.paused 不能
 * 绕过恢复门；管理员手动把 marker.outboundDisabled 改为 false 并重启才解除。
 * 阶段2 起 v1 marker 或 v2 governance 未完成时，普通业务读与外发都关闭；
 * 只有 v2 governance complete 且 outboundDisabled=false 才解除恢复门。
 *
 * @param {string} stateRoot 状态根目录（不是项目根配置路径）
 * @returns {Promise<{
 *   setReady: (ready: boolean) => void,
 *   isOutboundEnabled: (config?: object) => boolean,
 *   isBusinessReadEnabled: () => boolean,
 *   restoreState: () => {restored: boolean, markerVersion: number|null, governanceComplete: boolean},
 *   effectiveConfig: (config: object) => object,
 *   status: (config?: object) => {ready: boolean, restoredOutboundDisabled: boolean, outboundEnabled: boolean},
 * }>}
 */
export async function loadRuntimeGate(stateRoot) {
  const marker = await readRestoreMarker(stateRoot);
  const facts = restoreGateFacts(marker);
  const restoredOutboundDisabled = facts.restoredOutboundDisabled;
  const governanceComplete = facts.governanceComplete;
  let ready = false;

  function systemOutboundEnabled() {
    return ready && !restoredOutboundDisabled && governanceComplete;
  }

  function isOutboundEnabled(config) {
    if (!systemOutboundEnabled()) return false;
    if (config === undefined) return true;
    if (!isPlainObject(config)) return false;
    return config.policy?.paused !== true;
  }

  function isBusinessReadEnabled() {
    return ready && governanceComplete;
  }

  function effectiveConfig(config) {
    if (!isPlainObject(config)) throw new TypeError("config 必须是对象");
    const next = structuredClone(config);
    if (!isPlainObject(next.policy)) next.policy = {};
    next.policy.paused =
      next.policy.paused === true ||
      !ready ||
      restoredOutboundDisabled ||
      !governanceComplete;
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
    isBusinessReadEnabled,
    restoreState() {
      return {
        restored: facts.restored,
        markerVersion: marker?.version ?? null,
        governanceComplete,
      };
    },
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
