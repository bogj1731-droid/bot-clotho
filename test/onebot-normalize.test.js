import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeOneBotEvent,
  normalizeOneBotFriendRequest,
} from "../src/adapters/onebot-normalize.js";

const NOW = 1_760_000_000_123;
const OPTIONS = { receivedAt: NOW };

function privateMessage(overrides = {}) {
  return {
    post_type: "message",
    message_type: "private",
    self_id: 10001,
    user_id: 20002,
    message_id: 30003,
    time: 1_700_000_000,
    message: [{ type: "text", data: { text: "你好" } }],
    raw_message: "你好",
    sender: { user_id: 20002, nickname: "someone" },
    ...overrides,
  };
}

function groupMessage(overrides = {}) {
  return {
    post_type: "message",
    message_type: "group",
    self_id: 10001,
    group_id: 777,
    user_id: 20002,
    message_id: 40004,
    time: 1_700_000_010,
    message: [{ type: "text", data: { text: "群消息" } }],
    raw_message: "群消息",
    sender: { user_id: 20002 },
    ...overrides,
  };
}

test("private message maps the frozen route, id and time fields", () => {
  const event = normalizeOneBotEvent(privateMessage(), {
    receivedAt: NOW,
    namespace: "test-ns",
    epoch: "run-1",
    sequence: 9,
  });

  assert.ok(event);
  assert.deepEqual(event.route, {
    platform: "onebot",
    namespace: "test-ns",
    botAccountId: "10001",
    conversationType: "private",
    conversationId: "20002",
  });
  assert.equal(event.platformEventId, "30003");
  assert.equal(event.kind, "message");
  assert.equal(event.direction, "in");
  assert.equal(event.senderId, "20002");
  assert.equal(event.text, "你好");
  assert.deepEqual(event.segments, [{ type: "text", data: { text: "你好" } }]);
  assert.equal(event.occurredAt, 1_700_000_000_000);
  assert.equal(event.receivedAt, NOW);
  assert.equal(event.originalTimestamp, 1_700_000_000);
  assert.equal(event.replyToKey, null);
  assert.equal(event.epoch, "run-1");
  assert.equal(event.sequence, 9);
  assert.deepEqual(event.metadata, { mentionedSelf: false, selfMessage: false });
  assert.deepEqual(Object.keys(event), [
    "route",
    "platformEventId",
    "kind",
    "direction",
    "senderId",
    "text",
    "segments",
    "occurredAt",
    "receivedAt",
    "originalTimestamp",
    "replyToKey",
    "epoch",
    "sequence",
    "metadata",
  ]);
  assert.equal("eventId" in event, false);
});

test("reply reference and minimal safe segments are preserved", () => {
  const event = normalizeOneBotEvent(
    privateMessage({
      message: [
        { type: "reply", data: { id: 12345 } },
        { type: "text", data: { text: "看图" } },
        { type: "at", data: { qq: 10001, name: "Alice" } },
        { type: "face", data: { id: "14", raw: { faceIndex: 5 } } },
        {
          type: "image",
          data: {
            file: "photo.jpg",
            url: "https://example.test/photo.jpg?rkey=SECRET",
            token: "IMAGE_TOKEN",
          },
        },
      ],
      raw_message: "[CQ:reply,id=12345]看图",
    }),
    OPTIONS,
  );

  assert.equal(event.replyToKey, "12345");
  assert.equal(event.metadata.mentionedSelf, true);
  assert.equal(event.text, "看图[face:14]");
  assert.deepEqual(event.segments, [
    { type: "reply", data: { id: "12345" } },
    { type: "text", data: { text: "看图" } },
    { type: "at", data: { qq: "10001" } },
    { type: "face", data: { id: "14" } },
    { type: "image", data: { file: "photo.jpg" } },
  ]);

  const stringReply = normalizeOneBotEvent(
    privateMessage({ message: "[CQ:reply,id=777]你好", raw_message: "" }),
    OPTIONS,
  );
  assert.equal(stringReply.replyToKey, "777");
  assert.equal(stringReply.text, "你好");
  assert.deepEqual(stringReply.segments, [
    { type: "reply", data: { id: "777" } },
    { type: "text", data: { text: "你好" } },
  ]);
});

test("unmentioned group message is still normalized but flagged", () => {
  const event = normalizeOneBotEvent(groupMessage(), OPTIONS);

  assert.ok(event);
  assert.deepEqual(event.route, {
    platform: "onebot",
    namespace: "default",
    botAccountId: "10001",
    conversationType: "group",
    conversationId: "777",
  });
  assert.equal(event.direction, "in");
  assert.equal(event.metadata.mentionedSelf, false);
  assert.equal(event.metadata.selfMessage, false);
});

test("explicit at bot differs from at everyone", () => {
  const atBot = normalizeOneBotEvent(
    groupMessage({
      message: [
        { type: "at", data: { qq: "10001" } },
        { type: "text", data: { text: "在吗" } },
      ],
      raw_message: "[CQ:at,qq=10001] 在吗",
    }),
    OPTIONS,
  );
  assert.equal(atBot.metadata.mentionedSelf, true);

  const atAll = normalizeOneBotEvent(
    groupMessage({
      message: [
        { type: "at", data: { qq: "all" } },
        { type: "text", data: { text: "大家好" } },
      ],
      raw_message: "[CQ:at,qq=all] 大家好",
    }),
    OPTIONS,
  );
  assert.equal(atAll.metadata.mentionedSelf, false);

  const stringAt = normalizeOneBotEvent(
    groupMessage({ message: "[CQ:at,qq=10001] 在吗", raw_message: "" }),
    OPTIONS,
  );
  assert.equal(stringAt.metadata.mentionedSelf, true);
  assert.equal(stringAt.text, "在吗");
});

test("self messages and two bot accounts stay distinguishable", () => {
  const own = normalizeOneBotEvent(
    privateMessage({
      user_id: 10001,
      sender: { user_id: 10001, is_bot: true },
    }),
    OPTIONS,
  );
  assert.equal(own.direction, "out");
  assert.deepEqual(own.metadata, { mentionedSelf: false, selfMessage: true });

  const firstBot = normalizeOneBotEvent(
    groupMessage({
      message_id: 555,
      message: [{ type: "text", data: { text: "same" } }],
    }),
    OPTIONS,
  );
  const secondBot = normalizeOneBotEvent(
    groupMessage({
      self_id: 10002,
      message_id: 555,
      message: [{ type: "text", data: { text: "same" } }],
    }),
    OPTIONS,
  );
  assert.notEqual(firstBot.route.botAccountId, secondBot.route.botAccountId);
  assert.notDeepEqual(firstBot.route, secondBot.route);
  assert.equal(firstBot.platformEventId, secondBot.platformEventId);
});

test("friend and group recalls normalize as recall facts", () => {
  const friend = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "friend_recall",
      self_id: 10001,
      user_id: 20002,
      message_id: 60001,
      time: 1_700_000_020,
    },
    OPTIONS,
  );
  assert.ok(friend);
  assert.equal(friend.kind, "recall");
  assert.equal(friend.platformEventId, "60001");
  assert.equal(friend.direction, "in");
  assert.equal(friend.text, "");
  assert.deepEqual(friend.segments, []);
  assert.deepEqual(friend.route, {
    platform: "onebot",
    namespace: "default",
    botAccountId: "10001",
    conversationType: "private",
    conversationId: "20002",
  });
  assert.deepEqual(friend.metadata, {
    noticeType: "friend_recall",
    operatorId: "20002",
    targetMessageId: "60001",
  });

  const group = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_recall",
      self_id: 10001,
      group_id: 777,
      user_id: 20002,
      operator_id: 10001,
      message_id: 60002,
      time: 1_700_000_021,
    },
    OPTIONS,
  );
  assert.ok(group);
  assert.equal(group.kind, "recall");
  assert.equal(group.platformEventId, "60002");
  assert.deepEqual(group.route, {
    platform: "onebot",
    namespace: "default",
    botAccountId: "10001",
    conversationType: "group",
    conversationId: "777",
  });
  assert.deepEqual(group.metadata, {
    noticeType: "group_recall",
    operatorId: "10001",
    targetMessageId: "60002",
  });
});

test("recalls without target or route ids are dropped", () => {
  const base = { post_type: "notice", self_id: 10001 };
  assert.equal(
    normalizeOneBotEvent(
      {
        ...base,
        notice_type: "friend_recall",
        user_id: 20002,
      },
      OPTIONS,
    ),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(
      {
        ...base,
        notice_type: "group_recall",
        group_id: 777,
        user_id: 20002,
      },
      OPTIONS,
    ),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(
      {
        ...base,
        notice_type: "group_recall",
        user_id: 20002,
        message_id: 1,
      },
      OPTIONS,
    ),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(
      {
        ...base,
        notice_type: "friend_recall",
        message_id: 1,
      },
      OPTIONS,
    ),
    null,
  );
});

test("friend_add and self group lifecycle notices normalize without sensitive payload", () => {
  const receivedAt = 1_700_000_500_000;
  const options = {
    namespace: "default",
    epoch: "e1",
    sequence: 1,
    receivedAt,
  };
  const friend = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "friend_add",
      self_id: 10001,
      user_id: 20002,
      time: 1_700_000_100,
      flag: "secret-flag",
      request_id: "req-1",
      remark: "private-note",
      notice_id: "n-friend",
    },
    options,
  );
  assert.ok(friend);
  assert.equal(friend.kind, "friend_add");
  assert.equal(friend.direction, "in");
  assert.equal(friend.platformEventId, "n-friend");
  assert.equal(friend.route.conversationType, "private");
  assert.equal(friend.route.conversationId, "20002");
  assert.equal(friend.senderId, "20002");
  assert.deepEqual(friend.metadata, { noticeType: "friend_add" });
  assert.ok(!JSON.stringify(friend).includes("secret-flag"));
  assert.ok(!JSON.stringify(friend).includes("private-note"));

  const selfJoin = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_increase",
      sub_type: "invite",
      self_id: 10001,
      group_id: 777,
      user_id: 10001,
      operator_id: 30003,
      notice_id: "n-join",
      time: 1_700_000_101,
    },
    options,
  );
  assert.ok(selfJoin);
  assert.equal(selfJoin.kind, "group_increase");
  assert.equal(selfJoin.route.conversationType, "group");
  assert.equal(selfJoin.route.conversationId, "777");
  assert.equal(selfJoin.senderId, "10001");
  assert.equal(selfJoin.platformEventId, "n-join");
  assert.deepEqual(selfJoin.metadata, {
    noticeType: "group_increase",
    subType: "invite",
    operatorId: "30003",
    groupId: "777",
    selfJoined: true,
  });

  const ordinaryMember = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_increase",
      self_id: 10001,
      group_id: 777,
      user_id: 20002,
    },
    options,
  );
  assert.equal(ordinaryMember, null, "普通成员入群不进入初见契约");

  const selfBan = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_ban",
      sub_type: "ban",
      self_id: 10001,
      group_id: 777,
      user_id: 10001,
      operator_id: 20002,
    },
    options,
  );
  assert.ok(selfBan);
  assert.equal(selfBan.kind, "group_ban");
  assert.equal(selfBan.metadata.selfAffected, true);
  assert.equal(selfBan.metadata.targetId, "10001");

  const otherLeave = normalizeOneBotEvent(
    {
      post_type: "notice",
      notice_type: "group_decrease",
      sub_type: "leave",
      self_id: 10001,
      group_id: 777,
      user_id: 20002,
      operator_id: 10001,
    },
    options,
  );
  assert.ok(otherLeave);
  assert.equal(otherLeave.kind, "group_decrease");
  assert.equal(otherLeave.metadata.selfAffected, false);

  assert.equal(
    normalizeOneBotEvent(
      { post_type: "notice", notice_type: "group_increase", group_id: 777 },
      options,
    ),
    null,
  );
});

test("protocol traffic and non-object payloads never become chat events", () => {
  const samples = [
    { status: "ok", retcode: 0, echo: "action-1", data: { message_id: 1 } },
    {
      post_type: "meta_event",
      meta_event_type: "heartbeat",
      self_id: 10001,
      time: 1_700_000_000,
      status: { online: true },
    },
    {
      post_type: "notice",
      notice_type: "group_increase",
      group_id: 777,
      user_id: 20002,
    },
    { post_type: "request", request_type: "friend", user_id: 20002 },
    {
      post_type: "message",
      message_type: "guild",
      self_id: 10001,
      user_id: 20002,
      message_id: 1,
    },
    // message_sent 现在是安全的关联事实（不是聊天事件），由专门用例覆盖；
    // 缺少可证明目标/账号的 message_sent 仍必须被丢弃。
    {
      post_type: "message_sent",
      message_type: "private",
      self_id: 10001,
      user_id: 10001,
      message_id: 1,
    },
    null,
    [],
    "not-an-object",
  ];
  for (const sample of samples) {
    assert.equal(normalizeOneBotEvent(sample, OPTIONS), null);
  }
});

test("messages missing required route ids are dropped", () => {
  assert.equal(
    normalizeOneBotEvent(privateMessage({ self_id: undefined }), OPTIONS),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(
      privateMessage({ user_id: undefined, sender: {} }),
      OPTIONS,
    ),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(groupMessage({ group_id: undefined }), OPTIONS),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(groupMessage({ user_id: undefined, sender: {} }), OPTIONS),
    null,
  );
  assert.equal(
    normalizeOneBotEvent(groupMessage({ self_id: { id: 1 } }), OPTIONS),
    null,
  );

  const fromSender = normalizeOneBotEvent(
    privateMessage({ user_id: undefined, sender: { user_id: 20002 } }),
    OPTIONS,
  );
  assert.equal(fromSender.senderId, "20002");
});

test("epoch seconds convert to UTC milliseconds with fallback for invalid time", () => {
  const fromNumber = normalizeOneBotEvent(
    privateMessage({ time: 1_700_000_000 }),
    OPTIONS,
  );
  assert.equal(fromNumber.occurredAt, 1_700_000_000_000);
  assert.equal(fromNumber.originalTimestamp, 1_700_000_000);

  const fromString = normalizeOneBotEvent(
    privateMessage({ time: "1700000000" }),
    OPTIONS,
  );
  assert.equal(fromString.occurredAt, 1_700_000_000_000);
  assert.equal(fromString.originalTimestamp, "1700000000");

  for (const time of [
    undefined,
    null,
    "not-a-time",
    0,
    -1,
    Number.NaN,
    1_700_000_000_000,
  ]) {
    const event = normalizeOneBotEvent(privateMessage({ time }), OPTIONS);
    assert.equal(event.occurredAt, NOW, `fallback for ${String(time)}`);
  }

  assert.equal(
    normalizeOneBotEvent(privateMessage({ time: "not-a-time" }), OPTIONS)
      .originalTimestamp,
    "not-a-time",
  );
  assert.equal(
    normalizeOneBotEvent(privateMessage({ time: undefined }), OPTIONS)
      .originalTimestamp,
    null,
  );
  assert.equal(
    normalizeOneBotEvent(privateMessage({ time: Number.NaN }), OPTIONS)
      .originalTimestamp,
    null,
  );
});

test("missing or unsafe platform ids stay null and keep weak key inputs", () => {
  const missing = normalizeOneBotEvent(
    privateMessage({ message_id: undefined, time: 1_700_000_000 }),
    { receivedAt: NOW, epoch: "boot-7", sequence: 42 },
  );
  assert.ok(missing);
  assert.equal(missing.platformEventId, null);
  assert.equal(missing.epoch, "boot-7");
  assert.equal(missing.sequence, 42);
  assert.equal(missing.occurredAt, 1_700_000_000_000);

  const unsafe = normalizeOneBotEvent(
    privateMessage({ message_id: Number.MAX_SAFE_INTEGER + 2 }),
    OPTIONS,
  );
  assert.equal(unsafe.platformEventId, null);
  assert.equal(JSON.stringify(unsafe).includes("9007199254740992"), false);

  const stringId = normalizeOneBotEvent(
    privateMessage({ message_id: "9007199254740993" }),
    OPTIONS,
  );
  assert.equal(stringId.platformEventId, "9007199254740993");
});

test("synthetic credentials and signed attachment urls are not retained", () => {
  const payload = groupMessage({
    sender: {
      user_id: 20002,
      nickname: "someone",
      token: "SENDER_TOKEN_123",
      cookie: "SENDER_COOKIE_123",
    },
    cookie: "ROOT_COOKIE_123",
    raw: { access_token: "RAW_SECRET_123" },
    message: [
      {
        type: "image",
        data: {
          file: "pic.jpg",
          url: "https://multimedia.test/download?appid=1&rkey=SECRET_RKEY_123",
          token: "IMG_TOKEN_123",
        },
      },
      {
        type: "json",
        data: {
          data: '{"url":"https://example.test/x?access_token=JSON_SECRET_123"}',
        },
      },
      { type: "text", data: { text: "看图" } },
    ],
    raw_message: "看图",
  });

  const event = normalizeOneBotEvent(payload, OPTIONS);
  const serialized = JSON.stringify(event);
  for (const secret of [
    "SENDER_TOKEN_123",
    "SENDER_COOKIE_123",
    "ROOT_COOKIE_123",
    "RAW_SECRET_123",
    "SECRET_RKEY_123",
    "IMG_TOKEN_123",
    "JSON_SECRET_123",
    "multimedia.test",
  ]) {
    assert.equal(serialized.includes(secret), false, `leaked ${secret}`);
  }
  assert.deepEqual(event.segments, [
    { type: "image", data: { file: "pic.jpg" } },
    { type: "json", data: {} },
    { type: "text", data: { text: "看图" } },
  ]);
  assert.equal(Object.hasOwn(event, "sender"), false);
  assert.equal(Object.hasOwn(event, "raw"), false);
  assert.deepEqual(event.metadata, { mentionedSelf: false, selfMessage: false });

  const cqImage = normalizeOneBotEvent(
    privateMessage({
      message:
        "[CQ:image,file=abc.jpg,url=https://signed.test/a?rkey=CQ_SECRET_123]",
      raw_message: "",
    }),
    OPTIONS,
  );
  assert.equal(JSON.stringify(cqImage).includes("CQ_SECRET_123"), false);
  assert.deepEqual(cqImage.segments, [
    { type: "image", data: { file: "abc.jpg" } },
  ]);
});

test("friend requests keep minimal facts and never expose OneBot flag", () => {
  const fact = normalizeOneBotFriendRequest(
    {
      post_type: "request",
      request_type: "friend",
      self_id: 10001,
      user_id: 20002,
      request_id: "req-1",
      flag: "secret-flag-value",
      comment: "hello",
      sub_type: "add",
    },
    { namespace: "default", receivedAt: NOW },
  );
  assert.deepEqual(fact, {
    platform: "onebot",
    namespace: "default",
    botAccountId: "10001",
    requestId: "req-1",
    applicantId: "20002",
    requestType: "friend",
    subType: "add",
    receivedAt: NOW,
  });
  const serialized = JSON.stringify(fact);
  assert.equal(serialized.includes("secret-flag-value"), false);
  assert.equal(serialized.includes("hello"), false);
  assert.equal(Object.hasOwn(fact, "flag"), false);
});

test("group invitations and friend requests missing ids are not automatic facts", () => {
  assert.equal(
    normalizeOneBotFriendRequest(
      { post_type: "request", request_type: "group", self_id: 1, group_id: 2 },
      { namespace: "default", receivedAt: NOW },
    ),
    null,
  );
  assert.equal(
    normalizeOneBotFriendRequest(
      { post_type: "request", request_type: "friend", self_id: 1, user_id: 2 },
      { namespace: "default", receivedAt: NOW },
    ),
    null,
  );
});
