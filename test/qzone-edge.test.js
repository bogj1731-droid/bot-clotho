import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { QzoneEdgeError, createQzoneEdge } from "../src/edges/qzone.js";
import { QzoneCommentsManager } from "../src/qzone-comments.js";
import { QzonePublisher } from "../src/qzone.js";

function jsonp(payload) {
  return `_preloadCallback(${JSON.stringify(payload)});`;
}

function textResponse(text, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function recordingOnebot(handler = async () => ({ data: { tid: "tid-1" } })) {
  const calls = [];
  return {
    calls,
    status: () => ({ connected: true, ready: true }),
    async call(action, params) {
      calls.push({ action, params });
      return handler(action, params, calls);
    },
  };
}

function publishConfig({ demo = false, qzone = {}, policy = {} } = {}) {
  return {
    demo,
    qzone: {
      enabled: true,
      autoPublish: true,
      headless: false,
      ugc_right: 4,
      target_uins: [],
      ...qzone,
    },
    policy: {
      autoActions: true,
      paused: false,
      maxActionsPerHour: 6,
      ...policy,
    },
  };
}

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), "alice-qzone-edge-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("Edge 逐操作声明能力：网页读评可用、feed/帖子like/video诚实不可用", async () => {
  const onebot = recordingOnebot(async () => {
    throw new Error("能力探测不应调用 transport");
  });
  const edge = createQzoneEdge({ onebot });
  const capabilities = edge.capabilities();

  assert.equal(capabilities.userPosts.available, true);
  assert.equal(capabilities.userPosts.transport, "web");
  assert.equal(capabilities.commentTree.transport, "web");
  assert.equal(capabilities.comment.transport, "web");
  assert.equal(capabilities.textPublish.transport, "native-onebot");
  assert.equal(capabilities.imagePublish.transport, "native-onebot");
  assert.equal(capabilities.visibility.transport, "native-onebot");
  assert.deepEqual([...capabilities.visibility.ugcRights], [1, 4, 16, 64, 128]);
  assert.deepEqual([...capabilities.visibility.targetUinsFor], [16, 128]);

  assert.equal(capabilities.feed.available, false);
  assert.equal(capabilities.feed.reason, "no_verified_feed_protocol");
  assert.equal(capabilities.postLike.available, false);
  assert.equal(
    capabilities.postLike.reason,
    "send_like_is_account_like_not_post_like",
  );
  assert.equal(capabilities.video.available, false);
  assert.equal(capabilities.video.reason, "no_verified_qzone_video_protocol");

  assert.equal(edge.resolveTransport("comment"), "web");
  assert.equal(edge.resolveTransport("textPublish"), "native-onebot");
  assert.equal(edge.resolveTransport("feed"), null);
  assert.equal(edge.resolveTransport("postLike"), null);
  assert.equal(edge.resolveTransport("video"), null);

  await assert.rejects(
    edge.likePost(),
    (error) =>
      error instanceof QzoneEdgeError &&
      error.code === "QZONE_POSTLIKE_UNAVAILABLE",
  );
  await assert.rejects(
    edge.fetchFeed(),
    (error) => error.code === "QZONE_FEED_UNAVAILABLE",
  );
  await assert.rejects(
    edge.publishVideo(),
    (error) => error.code === "QZONE_VIDEO_UNAVAILABLE",
  );
  assert.equal(onebot.calls.length, 0);
  assert.equal(onebot.calls.some((call) => call.action === "send_like"), false);
});

test("Edge 发布只走 send_qzone_msg，非空 tid 才确认成功", async () => {
  const onebot = recordingOnebot(async () => ({ data: { tid: "  post-1  " } }));
  const edge = createQzoneEdge({ onebot });
  const result = await edge.publish({
    content: "今天风很轻",
    images: ["https://img.example/a.png"],
    ugc_right: 4,
    target_uins: [],
  });

  assert.equal(result.ok, true);
  assert.equal(result.transport, "native-onebot");
  assert.equal(result.providerId, "post-1");
  assert.equal(result.evidence, "tid");
  assert.deepEqual(
    onebot.calls.map((call) => call.action),
    ["send_qzone_msg"],
  );
  assert.deepEqual(onebot.calls[0].params, {
    content: "今天风很轻",
    images: ["https://img.example/a.png"],
    ugc_right: 4,
    target_uins: [],
  });

  const missing = createQzoneEdge({ onebot: recordingOnebot(async () => ({})) });
  await assert.rejects(
    missing.publish({ content: "无回执", ugc_right: 4, target_uins: [] }),
    (error) => error.code === "missing_tid" && error.dispatched === true,
  );
});

test("Edge 拒绝无效受众与图片，且不扩大可见范围、不调用 transport", async () => {
  const onebot = recordingOnebot();
  const edge = createQzoneEdge({ onebot });

  await assert.rejects(
    edge.publish({ content: "x", ugc_right: 999, target_uins: [] }),
    (error) => error.code === "invalid_ugc_right" && error.dispatched === false,
  );
  await assert.rejects(
    edge.publish({ content: "x", ugc_right: 16, target_uins: [] }),
    (error) => error.code === "target_uins_required",
  );
  await assert.rejects(
    edge.publish({ content: "x", ugc_right: 16, target_uins: ["not-a-qq"] }),
    (error) => error.code === "invalid_target_uins",
  );
  await assert.rejects(
    edge.publish({
      content: "x",
      images: ["http://img.example/a.png"],
      ugc_right: 4,
      target_uins: [],
    }),
    (error) => error.code === "invalid_publish_input",
  );
  await assert.rejects(
    edge.publish({ content: "x", images: "https://img.example/a.png", ugc_right: 4 }),
    (error) => error.code === "invalid_publish_input",
  );
  assert.equal(onebot.calls.length, 0);
});

test("Edge 网页读评保留父节点，Cookie 只在内部会话", async () => {
  const requests = [];
  const onebot = recordingOnebot(async (action) => {
    assert.equal(action, "get_cookies");
    return { cookies: "uin=o0123456; skey=skey; p_skey=pskey" };
  });
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).includes("emotion_cgi_addcomment_ugc")) {
      return textResponse('{"code":0,"commentid":"comment-1"}');
    }
    if (String(url).includes("emotion_cgi_re_feeds")) {
      return textResponse(jsonp({ code: 0, commentid: "direct-1" }));
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const edge = createQzoneEdge({ onebot, fetchImpl });

  const comment = await edge.addComment({
    owner: "123456",
    tid: "post-1",
    content: "你好",
  });
  assert.equal(comment.ok, true);
  assert.equal(comment.commentId, "comment-1");
  const addBody = new URLSearchParams(requests[0].options.body);
  assert.equal(addBody.get("topicId"), "123456_post-1");
  assert.equal(addBody.get("commentUin"), "123456");

  const reply = await edge.replyComment({
    owner: "123456",
    tid: "post-1",
    commentId: "11",
    commentUin: "222",
    nick: "好友",
    content: "好呀",
    direct: true,
    threadId: "1102",
  });
  assert.equal(reply.ok, true);
  assert.equal(reply.mode, "re_feeds_direct_pc");
  const replyRequest = requests.find((item) =>
    item.url.includes("emotion_cgi_re_feeds"),
  );
  const replyBody = new URLSearchParams(replyRequest.options.body);
  assert.equal(replyBody.get("topicId"), "123456_post-1__1");
  assert.equal(replyBody.get("commentId"), "1102");
  assert.equal(replyBody.get("t2_tid"), "11");
  assert.equal(replyBody.get("t2_uin"), "222");
  assert.match(replyBody.get("content"), /@\{uin:222,nick:好友,auto:1\}/u);

  assert.equal(edge.hasSession(), true);
  const session = await edge.ensureSession();
  assert.deepEqual(Object.keys(session).sort(), ["fetchedAt", "gtk", "uin"]);
  assert.equal("cookie" in session, false);
  assert.equal("skey" in session, false);
  assert.equal("pSkey" in session, false);
});

test("Publisher 与 Comments 消费同一 Edge，Publisher unknown 不换路重发", async (t) => {
  const root = await temporaryRoot(t);
  let mode = "sent";
  const onebot = recordingOnebot(async () => {
    if (mode === "timeout") {
      const error = new Error("timeout");
      error.code = "ONEBOT_API_TIMEOUT";
      throw error;
    }
    return { data: { tid: "tid-1" } };
  });
  const edge = createQzoneEdge({ onebot });
  const publisher = new QzonePublisher({
    root,
    getConfig: async () => publishConfig(),
    onebot,
    edge,
    logger: { warn() {} },
  });
  assert.equal(publisher.edge, edge);

  const sent = await publisher.publish("第一条");
  assert.equal(sent.status, "sent");
  assert.equal(sent.providerId, "tid-1");
  assert.equal(
    onebot.calls.filter((call) => call.action === "send_qzone_msg").length,
    1,
  );

  mode = "timeout";
  const unknown = await publisher.publish("第二条");
  assert.equal(unknown.status, "unknown");
  assert.equal(
    onebot.calls.filter((call) => call.action === "send_qzone_msg").length,
    2,
  );
  const duplicate = await publisher.publish("第二条");
  assert.equal(duplicate.status, "duplicate");
  assert.equal(
    onebot.calls.filter((call) => call.action === "send_qzone_msg").length,
    2,
  );

  const invalid = await publisher.publish("第三条", { ugc_right: 999 });
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.reason, "invalid_ugc_right");
  assert.equal(
    onebot.calls.filter((call) => call.action === "send_qzone_msg").length,
    2,
  );

  const status = await publisher.status();
  assert.equal(status.operations.postLike.available, false);
  assert.equal(status.operations.feed.available, false);
  assert.equal(status.operations.video.available, false);
  assert.equal(status.operations.userPosts.transport, "web");
  assert.equal(status.operations.textPublish.transport, "native-onebot");
});

test("Comments 经同一 Edge 轮询，状态文件不落 Cookie", async (t) => {
  const root = await temporaryRoot(t);
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "test-key";
  config.demo = false;
  config.policy = { ...config.policy, paused: false, autoActions: true };
  config.qzone = { ...config.qzone, enabled: true, autoPublish: true };
  config.qzoneComments = {
    ...config.qzoneComments,
    enabled: true,
    dryRun: false,
    onlyFriends: false,
    aiDecide: false,
    delayMinSeconds: 0,
    delayMaxSeconds: 0,
    pollJitterPercent: 0,
  };

  const requests = [];
  const onebot = recordingOnebot(async (action) => {
    if (action === "get_cookies") {
      return { cookies: "uin=o0123456; skey=skey; p_skey=pskey" };
    }
    if (action === "get_friend_list") return { data: [] };
    throw new Error(`unexpected onebot action ${action}`);
  });
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    return textResponse(jsonp({ code: 0, msglist: [] }));
  };
  const edge = createQzoneEdge({ onebot, fetchImpl });
  let fetchMoodsCalls = 0;
  const originalFetchMoods = edge.fetchMoods.bind(edge);
  edge.fetchMoods = async (...args) => {
    fetchMoodsCalls += 1;
    return originalFetchMoods(...args);
  };
  const manager = new QzoneCommentsManager({
    root,
    getConfig: async () => config,
    onebot,
    edge,
    logger: { warn() {} },
    isReady: () => true,
    chat: async () => {
      throw new Error("本样本不应生成评论");
    },
  });
  t.after(() => manager.stop());
  assert.equal(manager.edge, edge);
  assert.equal(manager.web, edge.web);

  await manager.init();
  const result = await manager.pollNow();
  assert.equal(result.ok, true);
  assert.equal(result.baseline, true);
  assert.equal(fetchMoodsCalls, 1);
  assert.equal(manager.status().cookie, "ready");

  const stateText = await readFile(
    path.join(root, "data", "qzone-comments.json"),
    "utf8",
  );
  assert.equal(stateText.includes("skey"), false);
  assert.equal(stateText.includes("p_skey"), false);
  assert.equal(stateText.includes("uin=o0"), false);
});
