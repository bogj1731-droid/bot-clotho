import { createHash } from "node:crypto";

/**
 * 02-Learning：本地注意筛选与有限旁听窗口。
 *
 * 只做本地判断与内存窗口，不调用模型、不读写来源正文库。
 * 默认关闭；窗口按 [personaId, routeId, topicRef] 分桶，保留发言者与
 * 有序来源引用。静默 idle、条数上限或总窗口任一先到即冻结，冻结后的
 * 有序来源列表交给学习提交服务领取与复核。
 */

export const LISTEN_DEFAULTS = Object.freeze({
  enabled: false,
  idleSeconds: 45,
  maxEvents: 8,
  windowSeconds: 180,
});

const POSITIVE_WORDS = new Set([
  "行",
  "好",
  "好的",
  "好滴",
  "好哒",
  "可以",
  "没问题",
  "去",
  "去的",
  "参加",
  "参加的去",
  "ok",
  "okay",
  "收到",
  "同意",
  "确认",
  "确认参加",
  "来",
  "来的",
  "走起",
  "算我一个",
  "必须去",
  "去定了",
  "我来",
  "我要去",
  "报名",
  "加一",
]);

const AFFIRMATIVE_TAIL = /[啊呀吧啦呢哦哈嘛]+$/u;

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clampInteger(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  const rounded = Math.round(number);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/**
 * 解析并夹取旁听配置。支持传整份 config 或 memory 对象或 listen 对象。
 * 默认关闭；idle 5–300，maxEvents 2–32，windowSeconds 不小于 idle、最多 900。
 */
export function resolveListenConfig(input = {}) {
  let source = {};
  if (isRecord(input)) {
    if (isRecord(input.memory)) {
      source = isRecord(input.memory.listen) ? input.memory.listen : {};
    } else if (isRecord(input.listen)) {
      source = input.listen;
    } else {
      source = input;
    }
  }
  const enabled = source.enabled === true;
  const idleSeconds = clampInteger(
    source.idleSeconds,
    LISTEN_DEFAULTS.idleSeconds,
    5,
    300,
  );
  const maxEvents = clampInteger(source.maxEvents, LISTEN_DEFAULTS.maxEvents, 2, 32);
  const windowSeconds = clampInteger(
    source.windowSeconds,
    LISTEN_DEFAULTS.windowSeconds,
    idleSeconds,
    900,
  );
  return Object.freeze({ enabled, idleSeconds, maxEvents, windowSeconds });
}

export function hasTimeExpression(text) {
  return /(?:今天|明天|后天|大后天|今晚|明晚|下周[一二三四五六日天]?|这周|本周|周末|周[一二三四五六日天]|星期[一二三四五六日天]|礼拜[一二三四五六日天]|下个?月|这个?月|[0-9]{1,2}月[0-9]{1,2}[日号]|[一二三四五六七八九十]{1,3}月[一二三四五六七八九十]{1,3}[日号]|[0-9]{1,2}[点时]|[一二三四五六七八九十]{1,3}[点时]|上午|下午|中午|早上|晚上|凌晨)/u.test(
    String(text ?? ""),
  );
}

export function hasPlaceExpression(text) {
  return /(?:在|到|去|集合|地点|定位|碰头|见面)[\s:：]?[\p{L}\p{N}]{2,}/u.test(
    String(text ?? ""),
  );
}

export function hasInvitationIntent(text) {
  return /(?:一起|约|邀请|要不要|来吗|去吗|行吗|好吗|可以吗|有人|谁|集合|计划|安排|[?？]|吗\s*$)/u.test(
    String(text ?? ""),
  );
}

/** 时间地点邀约：单个日期或闲着热度不够，必须同时有时间与地点线索。 */
export function isInvitationText(text, attention = null) {
  if (attention?.invitation === true) return true;
  return (
    hasTimeExpression(text) &&
    hasPlaceExpression(text) &&
    hasInvitationIntent(text)
  );
}

export function isAffirmativeText(text) {
  const raw = String(text ?? "")
    .replace(/[\s\p{P}\p{S}]/gu, "")
    .toLowerCase();
  if (!raw) return false;
  const stripped = raw.replace(AFFIRMATIVE_TAIL, "");
  if (POSITIVE_WORDS.has(stripped)) return true;
  return /^嗯+$/u.test(stripped);
}

export function isRescheduleOrCancelText(text) {
  return /(?:改期|改时间|改到|改成|改天|改日|推迟|延期|取消|不去了|去不了|换个时间|换时间|推到|挪到)/u.test(
    String(text ?? ""),
  );
}

function bucketKeyOf(personaId, routeId, topicRef) {
  return JSON.stringify([personaId, routeId, topicRef]);
}

/** 稳定的学习分桶键；同时用作 epoch 与水位的 scopeKey。 */
export function passiveScopeKey({ personaId, routeId, topicRef } = {}) {
  if (typeof personaId !== "string" || !personaId.trim()) {
    throw new TypeError("personaId 必须是非空字符串");
  }
  if (typeof routeId !== "string" || !routeId.trim()) {
    throw new TypeError("routeId 必须是非空字符串");
  }
  if (typeof topicRef !== "string" || !topicRef.trim()) {
    throw new TypeError("topicRef 必须是非空字符串");
  }
  return bucketKeyOf(personaId, routeId, topicRef);
}

function normalizeEntry(entry) {
  if (!isRecord(entry)) throw new TypeError("旁听条目必须是普通对象");
  const personaId = entry.personaId;
  const routeId = entry.routeId;
  const eventId = entry.eventId;
  const sourceKey = entry.sourceKey;
  const speakerId = entry.speakerId ?? null;
  const text = typeof entry.text === "string" ? entry.text.trim() : "";
  if (typeof personaId !== "string" || !personaId.trim()) {
    throw new TypeError("旁听条目缺少 personaId");
  }
  if (typeof routeId !== "string" || !routeId.trim()) {
    throw new TypeError("旁听条目缺少 routeId");
  }
  if (typeof eventId !== "string" || !eventId.trim()) {
    throw new TypeError("旁听条目缺少 eventId");
  }
  if (typeof sourceKey !== "string" || !sourceKey.trim()) {
    throw new TypeError("旁听条目缺少 sourceKey");
  }
  if (!text) throw new TypeError("旁听条目缺少正文");
  return {
    personaId,
    routeId,
    eventId,
    sourceKey,
    sourceVersion:
      Number.isSafeInteger(entry.sourceVersion) && entry.sourceVersion >= 1
        ? entry.sourceVersion
        : 1,
    speakerId,
    speakerLinkId: entry.speakerLinkId ?? speakerId,
    platformMessageId: entry.platformMessageId ?? null,
    text,
    replyToKey: entry.replyToKey ?? null,
    topicRef: entry.topicRef ?? null,
    attention: isRecord(entry.attention) ? entry.attention : {},
    metadata: isRecord(entry.metadata) ? entry.metadata : {},
    sourceSnapshot: isRecord(entry.sourceSnapshot) ? entry.sourceSnapshot : null,
    delivered: entry.delivered === true,
    deliveryId: typeof entry.deliveryId === "string" ? entry.deliveryId : null,
    sentText: typeof entry.sentText === "string" ? entry.sentText : null,
    importance: Number.isFinite(entry.importance) ? entry.importance : null,
    receivedAt: Number.isSafeInteger(entry.receivedAt) ? entry.receivedAt : null,
    sequence: Number.isSafeInteger(entry.sequence) ? entry.sequence : 0,
    observedAt: Number.isSafeInteger(entry.observedAt) ? entry.observedAt : null,
  };
}

function messageFingerprint(entry) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        entry.personaId,
        entry.routeId,
        entry.sourceKey,
        entry.sourceVersion,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
}

export class PassiveWindowManager {
  #now;
  #getConfig;
  #fixedListen;
  #validityMs;
  #maxBuckets;
  #maxFrozen;
  #buckets = new Map();
  #frozen = new Map();
  #messageIndex = new Map();
  #seen = new Map();

  constructor({
    now = () => Date.now(),
    getConfig = null,
    listen = null,
    validityMs = null,
    maxBuckets = 256,
    maxFrozen = 200,
  } = {}) {
    if (typeof now !== "function") throw new TypeError("now 必须是函数");
    this.#now = now;
    this.#getConfig = typeof getConfig === "function" ? getConfig : null;
    this.#fixedListen = listen;
    this.#validityMs =
      Number.isSafeInteger(validityMs) && validityMs > 0 ? validityMs : null;
    this.#maxBuckets =
      Number.isSafeInteger(maxBuckets) && maxBuckets > 0 ? maxBuckets : 256;
    this.#maxFrozen =
      Number.isSafeInteger(maxFrozen) && maxFrozen > 0 ? maxFrozen : 200;
  }

  get config() {
    if (this.#getConfig) return resolveListenConfig(this.#getConfig());
    if (this.#fixedListen) return resolveListenConfig(this.#fixedListen);
    return resolveListenConfig({});
  }

  get activeCount() {
    return this.#buckets.size;
  }

  #messageKey(personaId, routeId, key) {
    return JSON.stringify([personaId, routeId, key]);
  }

  #remember(entry, bucketKey, frozen = false, message = null) {
    for (const key of [entry.eventId, entry.platformMessageId, entry.replyToKey]) {
      if (typeof key !== "string" || !key) continue;
      if (key === entry.replyToKey && key !== entry.eventId && key !== entry.platformMessageId) {
        continue;
      }
      this.#messageIndex.set(this.#messageKey(entry.personaId, entry.routeId, key), {
        bucketKey,
        frozen,
        message:
          message ?? {
            eventId: entry.eventId,
            sourceKey: entry.sourceKey,
            sourceVersion: entry.sourceVersion,
            speakerId: entry.speakerId,
            text: entry.text,
          },
      });
    }
  }

  #createBucket(entry, topicRef, nowMs) {
    if (this.#buckets.size >= this.#maxBuckets) {
      const oldest = this.#buckets.keys().next().value;
      if (oldest !== undefined) this.#dropBucket(oldest);
    }
    const key = bucketKeyOf(entry.personaId, entry.routeId, topicRef);
    const bucket = {
      key,
      personaId: entry.personaId,
      routeId: entry.routeId,
      topicRef,
      firstAt: nowMs,
      lastAt: nowMs,
      events: [],
      contextRefs: [],
      invite: false,
      inviterId: null,
      inviteEventId: null,
      affirmatives: new Set(),
      eligibleReason: null,
      arrival: 0,
    };
    this.#buckets.set(key, bucket);
    return bucket;
  }

  #dropBucket(bucketKey) {
    const bucket = this.#buckets.get(bucketKey);
    if (!bucket) return;
    this.#buckets.delete(bucketKey);
    for (const message of bucket.events) {
      this.#removeMessageIndex(bucket.personaId, bucket.routeId, message);
    }
  }

  #removeMessageIndex(personaId, routeId, message) {
    if (!message) return;
    for (const key of [message.eventId, message.platformMessageId]) {
      if (typeof key !== "string" || !key) continue;
      const indexKey = this.#messageKey(personaId, routeId, key);
      const current = this.#messageIndex.get(indexKey);
      if (current && current.message?.eventId === message.eventId) {
        this.#messageIndex.delete(indexKey);
      }
    }
  }

  #findReply(personaId, routeId, replyToKey) {
    if (typeof replyToKey !== "string" || !replyToKey) return null;
    return this.#messageIndex.get(this.#messageKey(personaId, routeId, replyToKey)) ?? null;
  }

  #recentBuckets(personaId, routeId, nowMs, windowMs) {
    const result = [];
    for (const bucket of this.#buckets.values()) {
      if (bucket.personaId !== personaId || bucket.routeId !== routeId) continue;
      if (nowMs - bucket.lastAt > windowMs) continue;
      result.push(bucket);
    }
    return result;
  }

  /**
   * 观察一条已入账、已获采集许可的消息。返回：
   * - ledger_only：不进付费提取；
   * - duplicate：同一来源版本已在本进程窗口见过；
   * - buffered：已进入合格候选片段但窗口未冻结；
   * - frozen：窗口已冻结，附带有序来源列表。
   */
  observe(input) {
    const entry = normalizeEntry(input);
    const config = this.config;
    if (!config.enabled) {
      return { status: "ledger_only", reason: "listen_disabled", slices: [] };
    }
    const nowMs = entry.observedAt ?? entry.receivedAt ?? this.#now();
    if (!Number.isSafeInteger(nowMs)) throw new TypeError("旁听时间必须是 UTC 毫秒");
    const fingerprint = messageFingerprint(entry);
    if (this.#seen.has(fingerprint)) {
      return { status: "duplicate", reason: "source_seen", slices: [] };
    }
    this.#seen.set(fingerprint, nowMs);
    if (this.#seen.size > 20000) {
      const first = this.#seen.keys().next().value;
      if (first !== undefined) this.#seen.delete(first);
    }

    const text = entry.text;
    const attention = entry.attention;
    const metadata = entry.metadata;
    const explicitTopic =
      entry.topicRef ??
      (typeof attention.topicRef === "string" && attention.topicRef
        ? attention.topicRef
        : null) ??
      (typeof metadata.topicRef === "string" && metadata.topicRef
        ? metadata.topicRef
        : null);
    const invite = isInvitationText(text, attention);
    const resched = isRescheduleOrCancelText(text);
    const affirmative = attention.accepted === true || isAffirmativeText(text);
    const replyOldAgreement = attention.replyToAgreement === true;
    const locatable = Boolean(
      entry.replyToKey ||
        explicitTopic ||
        attention.locatable === true ||
        hasTimeExpression(text) ||
        hasPlaceExpression(text),
    );
    const replyInfo = this.#findReply(
      entry.personaId,
      entry.routeId,
      entry.replyToKey,
    );

    let bucket = null;
    let contextRef = null;
    let ambiguous = false;

    if (replyInfo) {
      if (replyInfo.frozen) {
        contextRef = replyInfo.message;
      } else {
        bucket = this.#buckets.get(replyInfo.bucketKey) ?? null;
      }
    }

    if (!bucket && explicitTopic) {
      bucket = this.#buckets.get(bucketKeyOf(entry.personaId, entry.routeId, explicitTopic)) ?? null;
      if (!bucket && (invite || (resched && locatable) || replyOldAgreement)) {
        bucket = this.#createBucket(entry, explicitTopic, nowMs);
      }
    }

    if (!bucket && invite) {
      const topicRef = explicitTopic ?? `topic:${entry.eventId}`;
      bucket = this.#createBucket(entry, topicRef, nowMs);
    }

    if (!bucket && affirmative) {
      const candidates = this.#recentBuckets(
        entry.personaId,
        entry.routeId,
        nowMs,
        config.windowSeconds * 1000,
      ).filter(
        (candidate) =>
          candidate.invite &&
          candidate.inviterId &&
          candidate.inviterId !== entry.speakerId &&
          (candidate.affirmatives.size === 0 ||
            !candidate.affirmatives.has(entry.speakerId)),
      );
      if (candidates.length === 1) bucket = candidates[0];
      else if (candidates.length > 1) ambiguous = true;
    }

    if (!bucket && resched && locatable) {
      if (!entry.replyToKey && !explicitTopic) {
        const candidates = this.#recentBuckets(
          entry.personaId,
          entry.routeId,
          nowMs,
          config.windowSeconds * 1000,
        ).filter((candidate) => candidate.invite || candidate.eligibleReason);
        if (candidates.length === 1) bucket = candidates[0];
        else if (candidates.length > 1) ambiguous = true;
      }
      if (!bucket && !ambiguous) {
        bucket = this.#createBucket(
          entry,
          explicitTopic ?? `topic:${entry.eventId}`,
          nowMs,
        );
      }
    }

    if (!bucket && replyOldAgreement) {
      bucket = this.#createBucket(
        entry,
        explicitTopic ?? `reply:${entry.replyToKey ?? entry.eventId}`,
        nowMs,
      );
    }

    if (!bucket && attention.replyToAgreement !== false && entry.replyToKey && replyInfo?.frozen && (affirmative || resched)) {
      bucket = this.#createBucket(
        entry,
        explicitTopic ?? `follow:${entry.replyToKey}`,
        nowMs,
      );
      if (!contextRef) contextRef = replyInfo.message;
    }

    if (!bucket) {
      return {
        status: "ledger_only",
        reason: ambiguous ? "ambiguous_topic" : "not_candidate",
        slices: [],
      };
    }

    if (ambiguous) {
      return { status: "ledger_only", reason: "ambiguous_topic", slices: [] };
    }

    const message = {
      eventId: entry.eventId,
      sourceKey: entry.sourceKey,
      sourceVersion: entry.sourceVersion,
      platformMessageId: entry.platformMessageId,
      speakerId: entry.speakerId,
      speakerLinkId: entry.speakerLinkId,
      text: entry.text,
      replyToKey: entry.replyToKey,
      receivedAt: entry.receivedAt,
      sequence: entry.sequence,
      arrivedAt: nowMs,
      arrival: (bucket.arrival += 1),
      role: "context",
      sourceSnapshot: entry.sourceSnapshot,
      delivered: entry.delivered,
      deliveryId: entry.deliveryId,
      sentText: entry.sentText,
      importance: entry.importance,
    };
    if (invite && !bucket.invite) {
      bucket.invite = true;
      bucket.inviterId = entry.speakerId;
      bucket.inviteEventId = entry.eventId;
      message.role = "invitation";
    } else if (resched) {
      message.role = "change";
      if (locatable) bucket.eligibleReason = "reschedule_cancel";
    } else if (affirmative) {
      message.role = "response";
      if (
        bucket.invite &&
        entry.speakerId &&
        entry.speakerId !== bucket.inviterId
      ) {
        bucket.affirmatives.add(entry.speakerId);
      }
    } else if (replyOldAgreement) {
      message.role = "reply";
    }

    if (replyOldAgreement) bucket.eligibleReason = "reply_old_agreement";
    if (bucket.invite && bucket.affirmatives.size >= 1) {
      bucket.eligibleReason = "invite_affirmed";
    }
    if (contextRef) {
      const duplicateContext = bucket.contextRefs.some(
        (ref) => ref.sourceKey === contextRef.sourceKey,
      );
      if (!duplicateContext) {
        bucket.contextRefs.push({
          eventId: contextRef.eventId ?? null,
          sourceKey: contextRef.sourceKey ?? null,
          sourceVersion: contextRef.sourceVersion ?? 1,
          speakerId: contextRef.speakerId ?? null,
          text: contextRef.text ?? "",
          readOnly: true,
        });
      }
    }

    bucket.events.push(message);
    bucket.lastAt = nowMs;
    this.#remember(entry, bucket.key, false, message);

    const dueByIdle = false;
    const dueByCount = bucket.events.length >= config.maxEvents;
    const dueByWindow = nowMs - bucket.firstAt >= config.windowSeconds * 1000;
    if (dueByCount || dueByWindow || dueByIdle) {
      if (bucket.eligibleReason) {
        const slice = this.#freeze(bucket, nowMs, config);
        return {
          status: "frozen",
          reason: bucket.eligibleReason,
          bucketKey: bucket.key,
          slices: [slice],
        };
      }
      const reason = dueByCount ? "max_events" : "window_elapsed";
      this.#dropBucket(bucket.key);
      return { status: "ledger_only", reason, slices: [] };
    }

    return {
      status: bucket.eligibleReason ? "buffered" : "ledger_only",
      reason: bucket.eligibleReason ?? "pending_qualification",
      bucketKey: bucket.key,
      slice: null,
      slices: [],
      pending: Boolean(bucket.eligibleReason),
      memberCount: bucket.events.length,
    };
  }

  /**
   * 推进时间：静默 idle 或总窗口到期的片段冻结或丢弃。
   * 返回冻结片段数组（已按来源顺序排列），由调用方登记/领取。
   */
  tick(now = null) {
    const config = this.config;
    if (!config.enabled) return [];
    const nowMs = Number.isSafeInteger(now) ? now : this.#now();
    if (!Number.isSafeInteger(nowMs)) throw new TypeError("tick 时间必须是 UTC 毫秒");
    const slices = [];
    for (const bucket of [...this.#buckets.values()]) {
      const dueByIdle = nowMs - bucket.lastAt >= config.idleSeconds * 1000;
      const dueByWindow = nowMs - bucket.firstAt >= config.windowSeconds * 1000;
      const dueByCount = bucket.events.length >= config.maxEvents;
      if (!dueByIdle && !dueByWindow && !dueByCount) continue;
      if (bucket.eligibleReason) {
        slices.push(this.#freeze(bucket, nowMs, config));
      } else {
        this.#dropBucket(bucket.key);
      }
    }
    return slices;
  }

  #freeze(bucket, nowMs, config) {
    const events = [...bucket.events].sort((left, right) => {
      if (left.sequence !== right.sequence) return left.sequence - right.sequence;
      if (left.receivedAt !== right.receivedAt && left.receivedAt !== null && right.receivedAt !== null) {
        return left.receivedAt - right.receivedAt;
      }
      return left.arrival - right.arrival;
    });
    const validityMs = this.#validityMs ?? Math.max(config.windowSeconds, config.idleSeconds) * 2000;
    const sliceId = createHash("sha256")
      .update(
        JSON.stringify([
          bucket.key,
          bucket.eligibleReason,
          events.map((event) => [event.sourceKey, event.sourceVersion]),
        ]),
      )
      .digest("hex")
      .slice(0, 32);
    const slice = {
      sliceId,
      scopeKey: bucket.key,
      personaId: bucket.personaId,
      routeId: bucket.routeId,
      topicRef: bucket.topicRef,
      purpose: "passive",
      reason: bucket.eligibleReason,
      firstAt: bucket.firstAt,
      lastAt: bucket.lastAt,
      frozenAt: nowMs,
      validUntil: nowMs + validityMs,
      members: events.map((event) => ({ ...event })),
      contextRefs: bucket.contextRefs.map((ref) => ({ ...ref })),
    };
    this.#buckets.delete(bucket.key);
    for (const event of events) {
      this.#remember(
        {
          personaId: bucket.personaId,
          routeId: bucket.routeId,
          eventId: event.eventId,
          platformMessageId: event.platformMessageId,
          sourceKey: event.sourceKey,
          sourceVersion: event.sourceVersion,
          speakerId: event.speakerId,
          text: event.text,
        },
        bucket.key,
        true,
        event,
      );
    }
    this.#frozen.set(sliceId, slice);
    if (this.#frozen.size > this.#maxFrozen) {
      const oldest = this.#frozen.keys().next().value;
      if (oldest !== undefined) {
        const old = this.#frozen.get(oldest);
        this.#frozen.delete(oldest);
        if (old) {
          for (const event of old.members ?? []) {
            this.#removeMessageIndex(old.personaId, old.routeId, event);
          }
        }
      }
    }
    return slice;
  }

  getSlice(sliceId) {
    if (typeof sliceId !== "string" || !sliceId) return null;
    return this.#frozen.get(sliceId) ?? null;
  }

  /**
   * 只读快照，便于调试/测试检查当前尚未冻结的窗口；不暴露可写引用。
   */
  snapshot() {
    return [...this.#buckets.values()].map((bucket) => ({
      bucketKey: bucket.key,
      personaId: bucket.personaId,
      routeId: bucket.routeId,
      topicRef: bucket.topicRef,
      firstAt: bucket.firstAt,
      lastAt: bucket.lastAt,
      eligibleReason: bucket.eligibleReason,
      memberCount: bucket.events.length,
      invite: bucket.invite,
      affirmatives: [...bucket.affirmatives],
    }));
  }
}
