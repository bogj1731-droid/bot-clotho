import { QzoneWebClient, QzoneWebError } from "../qzone-web.js";

const NATIVE_ACTION = "send_qzone_msg";
const NATIVE_SOURCE = "napcat-onebot";
const WEB_SOURCE = "qzone-web-compat";
const AMBIGUOUS_TRANSPORT_CODES = new Set([
  "ONEBOT_API_TIMEOUT",
  "ONEBOT_DISCONNECTED",
  "ONEBOT_SEND_FAILED",
  "ECONNRESET",
  "EPIPE",
]);

export const QZONE_UGC_RIGHTS = Object.freeze([1, 4, 16, 64, 128]);
const UGC_RIGHTS = new Set(QZONE_UGC_RIGHTS);

export class QzoneEdgeError extends Error {
  constructor(code, message, { dispatched = false, operation = null, reason = null } = {}) {
    super(message);
    this.name = "QzoneEdgeError";
    this.code = code;
    this.dispatched = dispatched;
    this.operation = operation;
    this.reason = reason;
  }
}

/**
 * 一次空间操作只对应一个 transport。只有“已经发出但结果不明”才返回
 * unknown；确定未发出（参数/门禁失败）返回 dispatched:false 供上层记 failed。
 */
export function isAmbiguousDispatchFailure(error) {
  if (error?.dispatched === true) return true;
  if (error?.dispatched === false) return false;
  if (!error?.code) return true;
  return AMBIGUOUS_TRANSPORT_CODES.has(String(error.code));
}

function capability(entry) {
  return Object.freeze({
    available: entry.available === true,
    transport: entry.transport ?? null,
    protocol: entry.available === true ? "implemented" : "unavailable",
    installedVerified: false,
    configuredBy: entry.configuredBy ?? null,
    source: entry.source ?? null,
    reason: entry.reason ?? null,
    ...(entry.action ? { action: entry.action } : {}),
    ...(entry.ugcRights ? { ugcRights: Object.freeze([...entry.ugcRights]) } : {}),
    ...(entry.targetUinsFor ? { targetUinsFor: Object.freeze([...entry.targetUinsFor]) } : {}),
  });
}

const CAPABILITIES = Object.freeze({
  feed: capability({
    available: false,
    transport: null,
    reason: "no_verified_feed_protocol",
    configuredBy: "qzoneComments.enabled",
  }),
  userPosts: capability({
    available: true,
    transport: "web",
    source: WEB_SOURCE,
    configuredBy: "qzoneComments.enabled",
  }),
  commentTree: capability({
    available: true,
    transport: "web",
    source: WEB_SOURCE,
    configuredBy: "qzoneComments.enabled",
  }),
  postLike: capability({
    available: false,
    transport: null,
    reason: "send_like_is_account_like_not_post_like",
    configuredBy: null,
  }),
  comment: capability({
    available: true,
    transport: "web",
    source: WEB_SOURCE,
    configuredBy: "qzoneComments.enabled",
  }),
  textPublish: capability({
    available: true,
    transport: "native-onebot",
    action: NATIVE_ACTION,
    source: NATIVE_SOURCE,
    configuredBy: "qzone.enabled/qzone.autoPublish",
  }),
  imagePublish: capability({
    available: true,
    transport: "native-onebot",
    action: NATIVE_ACTION,
    source: NATIVE_SOURCE,
    configuredBy: "qzone.enabled/qzone.autoPublish",
  }),
  visibility: capability({
    available: true,
    transport: "native-onebot",
    action: NATIVE_ACTION,
    source: NATIVE_SOURCE,
    configuredBy: "qzone.ugc_right",
    ugcRights: QZONE_UGC_RIGHTS,
    targetUinsFor: [16, 128],
  }),
  video: capability({
    available: false,
    transport: null,
    reason: "no_verified_qzone_video_protocol",
    configuredBy: null,
  }),
});

const OPERATION_TRANSPORTS = Object.freeze(
  Object.fromEntries(
    Object.entries(CAPABILITIES).map(([operation, item]) => [
      operation,
      item.available ? item.transport : null,
    ]),
  ),
);

/**
 * QQ空间平台协议统一 Edge。
 *
 * - 发布只走既有 NapCat send_qzone_msg；非空 tid 才算 sent。
 * - 网页读帖/读评论/评论/楼中楼只走既有 QzoneWebClient 兼容实现。
 * - 动态流、帖子点赞、空间视频没有已核实协议，保持 unavailable；
 *   绝不把 QQ 账号 send_like 冒充帖子点赞。
 * - Cookie 只留在内部 QzoneWebClient 的内存会话里；对外只暴露 uin/gtk
 *   状态描述，不透出 cookie/skey/p_skey。
 */
export class QzoneEdge {
  constructor({
    onebot = null,
    fetchImpl = globalThis.fetch,
    logger = console,
    timeoutMs = undefined,
    now = Date.now,
    webClient = null,
  } = {}) {
    if (
      webClient === null &&
      (!onebot || typeof onebot.call !== "function")
    ) {
      throw new TypeError("QzoneEdge 需要带 call(action, params) 的 onebot 适配器");
    }
    if (webClient !== null && typeof webClient !== "object") {
      throw new TypeError("QzoneEdge 的 webClient 必须是对象或 null");
    }
    this.onebot = onebot;
    this.logger = logger;
    this.web =
      webClient ??
      new QzoneWebClient({
        onebot,
        fetchImpl,
        logger,
        now,
        ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
      });
  }

  capabilities() {
    return CAPABILITIES;
  }

  resolveTransport(operation) {
    return OPERATION_TRANSPORTS[operation] ?? null;
  }

  isAmbiguousFailure(error) {
    return isAmbiguousDispatchFailure(error);
  }

  hasSession() {
    return Boolean(this.web.session);
  }

  async ensureSession(options) {
    const session = await this.web.ensureSession(options);
    return Object.freeze({
      uin: session.uin,
      gtk: session.gtk,
      fetchedAt: session.fetchedAt,
    });
  }

  invalidateSession() {
    this.web.invalidateSession();
  }

  async getFriendIds({ force = false } = {}) {
    return this.web.getFriendIds({ force });
  }

  async fetchMoods(owner, num = 10) {
    this.#require("userPosts");
    return this.web.fetchMoods(owner, num);
  }

  async fetchPost(owner, tid) {
    this.#require("userPosts");
    return this.web.fetchPost(owner, tid);
  }

  async fetchCommentTree(owner, tid) {
    this.#require("commentTree");
    const post = await this.web.fetchPost(owner, tid);
    return Array.isArray(post?.commentlist)
      ? post.commentlist
      : Array.isArray(post?.commentList)
        ? post.commentList
        : [];
  }

  async addComment(args) {
    this.#require("comment");
    return this.web.addComment(args);
  }

  async replyComment(args) {
    this.#require("comment");
    return this.web.replyComment(args);
  }

  async fetchFeed() {
    throw this.#unavailable("feed");
  }

  async likePost() {
    throw this.#unavailable("postLike");
  }

  async publishVideo() {
    throw this.#unavailable("video");
  }

  /**
   * 唯一发布 transport：NapCat send_qzone_msg。返回非空 tid 才视为 sent；
   * 请求已发出但回执缺失时抛 dispatched:true，由上层记 unknown 且不重发。
   */
  async publish({ content, images = [], ugc_right, target_uins = [], target = null } = {}) {
    this.#require("textPublish");
    if (typeof content !== "string" || !content.trim()) {
      throw new QzoneEdgeError("invalid_publish_input", "QQ空间正文必须是非空字符串");
    }
    if (!Array.isArray(images)) {
      throw new QzoneEdgeError("invalid_publish_input", "QQ空间图片参数必须是 HTTPS URL 数组");
    }
    const normalizedImages = images.map((value, index) => {
      if (typeof value !== "string") {
        throw new QzoneEdgeError("invalid_publish_input", `第 ${index + 1} 张图片不是 URL`);
      }
      let url;
      try {
        url = new URL(value);
      } catch {
        throw new QzoneEdgeError("invalid_publish_input", `第 ${index + 1} 张图片不是有效 URL`);
      }
      if (url.protocol !== "https:") {
        throw new QzoneEdgeError(
          "invalid_publish_input",
          "QQ空间图片只允许 HTTPS URL；本项目不读取本地文件",
        );
      }
      return url.toString();
    });
    const right = Number(ugc_right);
    if (!UGC_RIGHTS.has(right)) {
      throw new QzoneEdgeError(
        "invalid_ugc_right",
        "QQ空间可见范围必须是 1、4、16、64 或 128。",
      );
    }
    if (!Array.isArray(target_uins)) {
      throw new QzoneEdgeError("invalid_target_uins", "target_uins 必须是 QQ 号数组");
    }
    const targets = target_uins.map((value) => String(value ?? "").trim());
    if (targets.some((value) => !/^\d{5,20}$/.test(value))) {
      throw new QzoneEdgeError(
        "invalid_target_uins",
        "target_uins 必须是 5–20 位 QQ 号数组。",
      );
    }
    if ((right === 16 || right === 128) && targets.length === 0) {
      throw new QzoneEdgeError(
        "target_uins_required",
        "可见范围为 16 或 128 时必须提供 target_uins。",
      );
    }
    if (typeof this.onebot?.call !== "function") {
      throw new QzoneEdgeError(
        "native_transport_unavailable",
        "NapCat OneBot transport 不可用，空间发布未调用。",
      );
    }
    if (typeof this.onebot.target === "function" && !target) {
      throw new QzoneEdgeError(
        "missing_target",
        "空间发布缺少创建时捕获的可信目标，已拒绝调用 OneBot。",
      );
    }

    const response = await this.onebot.call(
      NATIVE_ACTION,
      {
        content,
        images: normalizedImages,
        ugc_right: right,
        target_uins: targets,
      },
      { target },
    );
    const data = response?.data ?? response;
    const tid = data?.tid;
    if (typeof tid !== "string" || !tid.trim()) {
      throw new QzoneEdgeError(
        "missing_tid",
        "send_qzone_msg 没有返回 tid，无法确认发布成功。",
        { dispatched: true },
      );
    }
    return {
      ok: true,
      transport: "native-onebot",
      action: NATIVE_ACTION,
      providerId: tid.trim(),
      evidence: "tid",
    };
  }

  #require(operation) {
    const item = CAPABILITIES[operation];
    if (!item?.available) throw this.#unavailable(operation);
    return item;
  }

  #unavailable(operation) {
    const item = CAPABILITIES[operation];
    const code = `QZONE_${String(operation).toUpperCase()}_UNAVAILABLE`;
    const reason = item?.reason ?? "capability_missing";
    return new QzoneEdgeError(
      code,
      `QQ空间操作 ${operation} 当前不可用：${reason}。`,
      { operation, reason },
    );
  }
}

export function createQzoneEdge(options = {}) {
  return new QzoneEdge(options);
}

export { QzoneWebError };
