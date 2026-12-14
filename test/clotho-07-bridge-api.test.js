import test from "node:test";
import assert from "node:assert/strict";

import * as contractV1 from "../src/bridges/contract-v1/index.js";
import * as standardEvents from "../src/bridges/standard-events.js";
import * as standardOperations from "../src/bridges/standard-operations.js";
import { bridgeApiV1 } from "../src/bridges/contract.js";
import { napcatProfile } from "../src/bridges/napcat.js";
import { createStandardOneBot11Profile } from "../src/bridges/onebot11.js";
import { dedupeKey } from "../src/core/keys.js";
import { assertEvent } from "../src/core/contracts.js";
import {
  BridgeContractError,
  assertOpaqueReference,
} from "../src/bridges/contract-v1/util.js";
import {
  BRIDGE_API_VERSION,
  CAPABILITY_NAMES,
  EVENT_KINDS,
  MAX_FORWARD_MESSAGES,
  MAX_SEGMENTS,
  MAX_TEXT_LENGTH,
} from "../src/bridges/contract-v1/constants.js";
import {
  assertOutboundSegments,
  capabilityNamesForSegments,
  legacySegmentsToStandardSegments,
  normalizeStandardSegments,
  standardSegmentKindList,
  standardSegmentsToLegacySegments,
  standardSegmentsToLegacyText,
} from "../src/bridges/contract-v1/segments.js";
import {
  applyCapabilityAvailability,
  capabilityFromSet,
  capabilitiesFromLegacyProfile,
  combineCapabilities,
  createCapability,
  createCapabilitySet,
  evaluateCapability,
  supportedStandardCapability,
  unknownStandardCapability,
  unsupportedStandardCapability,
} from "../src/bridges/contract-v1/capabilities.js";
import {
  admitStandardEvent,
  createStandardEvent,
  isCrossConversationReply,
  legacyEventToStandardEvent,
  replyReferenceResolution,
  standardEventDedupeKey,
  standardEventToLegacyEvent,
} from "../src/bridges/contract-v1/events.js";
import {
  checkOperationCapabilities,
  createOperationRequest,
  createOperationResult,
  gatewayDispositionForResult,
  mergeOperationResults,
  requiredCapabilitiesForOperation,
  resultIdempotencyKey,
} from "../src/bridges/contract-v1/operations.js";

function expectContractError(fn, code) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(
    thrown instanceof BridgeContractError,
    `expected BridgeContractError(${code}), got: ${thrown}`,
  );
  assert.equal(thrown.code, code);
  return thrown;
}

function capability(name, options = {}) {
  const available = options.available ?? "available";
  const entry = {
    name,
    declared: "supported",
    implementation: options.implementation ?? "test-bridge",
    available,
  };
  if (available !== "available") {
    entry.reason = options.reason ?? "test_unavailable";
  }
  if (options.scopes) entry.scopes = options.scopes;
  if (options.accountIds) entry.accountIds = options.accountIds;
  return entry;
}

function standardEventInput(overrides = {}) {
  return {
    kind: "message.received",
    bridgeId: "bridge-1",
    instanceId: "inst-1",
    instanceEpoch: 4,
    platform: "qq",
    namespace: "qq-native",
    accountId: "acct-b1",
    platformAccountId: "8001",
    eventId: "evt-1",
    platformEventId: "evt31",
    occurredAt: 1700000000000,
    receivedAt: 1700000001000,
    senderId: "u100",
    conversation: { type: "group", id: "G1" },
    messageId: "m31",
    segments: [
      { kind: "text", text: "周日行吗" },
      { kind: "mention", userId: "u200" },
    ],
    replyTo: null,
    rawReference: null,
    ...overrides,
  };
}

function legacyBase(overrides = {}) {
  return {
    route: {
      platform: "qq",
      namespace: "qq-native",
      botAccountId: "8001",
      conversationType: "group",
      conversationId: "G1",
    },
    platformEventId: "evt-1",
    kind: "message",
    direction: "in",
    senderId: "u100",
    text: "",
    segments: [],
    occurredAt: 1700000000000,
    receivedAt: 1700000001000,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "4",
    sequence: 1,
    metadata: {},
    ...overrides,
  };
}

const legacyContext = Object.freeze({
  bridgeId: "bridge-1",
  instanceId: "inst-1",
  instanceEpoch: 4,
  accountId: "acct-b1",
});

const legacyMessage = legacyBase({
  platformEventId: "evt31",
  kind: "message",
  direction: "in",
  senderId: "u100",
  text: "周日行吗",
  segments: [
    { type: "text", data: { text: "周日行吗" } },
    { type: "at", data: { qq: "u200" } },
  ],
  epoch: "4",
  sequence: 7,
  metadata: { mentionedSelf: false, selfMessage: false },
});

const operationBase = {
  requestId: "req-1",
  attemptId: "att-1",
  unitId: "unit-1",
  accountId: "acct-b1",
  routeId: "route-1",
  instanceEpoch: 4,
  target: { type: "group", id: "G1" },
};

test("标准契约入口由 contract.js、index.js 与 standard-* 稳定导出", () => {
  assert.equal(BRIDGE_API_VERSION, 1);
  assert.equal(contractV1.BRIDGE_API_VERSION, 1);
  assert.equal(bridgeApiV1.BRIDGE_API_VERSION, 1);
  assert.equal(typeof bridgeApiV1.createStandardEvent, "function");
  assert.equal(bridgeApiV1.createStandardEvent, createStandardEvent);
  assert.equal(typeof standardEvents.createStandardEvent, "function");
  assert.equal(typeof standardEvents.legacyEventToStandardEvent, "function");
  assert.equal(
    typeof standardOperations.createOperationRequest,
    "function",
  );
  assert.equal(
    typeof standardOperations.gatewayDispositionForResult,
    "function",
  );
  assert.equal(EVENT_KINDS.length, 9);
  assert.equal(CAPABILITY_NAMES.length, 24);
  assert.ok(CAPABILITY_NAMES.includes("message.send"));
  assert.ok(CAPABILITY_NAMES.includes("media.image.receive"));
  assert.ok(CAPABILITY_NAMES.includes("media.image.send"));
  assert.ok(!CAPABILITY_NAMES.includes("qzone.publish"));
});

test("受限不透明引用拒绝 URL、data: 与数值平台 ID", () => {
  assert.equal(assertOpaqueReference("media-ref-1", "reference"), "media-ref-1");
  assert.throws(
    () => assertOpaqueReference("https://cdn.example/a.png", "reference"),
    /受限的不透明引用/,
  );
  assert.throws(
    () => assertOpaqueReference("data:image/png;base64,AAAA", "reference"),
    /受限的不透明引用/,
  );
  assert.throws(() => assertOpaqueReference(42, "reference"), /字符串/);
});

test("标准消息段保持原顺序、丢弃平台原始字段与 URL 并保持可序列化", () => {
  const parsed = normalizeStandardSegments([
    { kind: "text", text: "看这个" },
    { kind: "mention", userId: "u200" },
    {
      kind: "reply",
      messageId: "m0",
      conversation: { type: "group", id: "G1" },
    },
    {
      kind: "image",
      reference: "media-ref-1",
      name: "cat.png",
      mimeType: "image/png",
      sizeBytes: 2048,
      url: "https://cdn.example/cat.png",
      raw: { file: "https://cdn.example/cat.png" },
    },
    { kind: "audio", reference: "media-ref-2", durationMs: 1500 },
    { kind: "video", reference: "media-ref-3", width: 1280, height: 720 },
    {
      kind: "file",
      reference: "media-ref-4",
      name: "report.pdf",
      mimeType: "application/pdf",
    },
    { kind: "emoji", emojiId: "128", summary: "好笑" },
    {
      kind: "forward",
      messages: [
        {
          senderId: "u300",
          senderName: "甲",
          segments: [{ kind: "text", text: "原话" }],
        },
      ],
    },
    { kind: "custom-kind!", label: "ignored" },
  ]);

  assert.deepEqual(
    parsed.map((segment) => segment.kind),
    [
      "text",
      "mention",
      "reply",
      "image",
      "audio",
      "video",
      "file",
      "emoji",
      "forward",
      "unknown",
    ],
  );
  assert.deepEqual(parsed[3], {
    kind: "image",
    reference: "media-ref-1",
    name: "cat.png",
    mimeType: "image/png",
    sizeBytes: 2048,
    durationMs: null,
    width: null,
    height: null,
  });
  assert.equal("url" in parsed[3], false);
  assert.equal("raw" in parsed[3], false);
  assert.deepEqual(parsed[9], { kind: "unknown", label: null });
  assert.deepEqual(parsed[8], {
    kind: "forward",
    messages: [
      {
        senderId: "u300",
        senderName: "甲",
        segments: [{ kind: "text", text: "原话" }],
      },
    ],
  });
  assert.ok(Object.isFrozen(parsed));
  assert.ok(Object.isFrozen(parsed[3]));
  assert.ok(Object.isFrozen(parsed[8].messages[0].segments));
  assert.deepEqual(JSON.parse(JSON.stringify(parsed)), parsed);
  assert.deepEqual(standardSegmentKindList(), [
    "text",
    "mention",
    "reply",
    "image",
    "audio",
    "video",
    "file",
    "emoji",
    "forward",
    "unknown",
  ]);
});

test("标准消息段约束：发件段上限、正文长度、转发嵌套/数量与媒体引用", () => {
  const many = Array.from({ length: MAX_SEGMENTS + 1 }, (_, index) => ({
    kind: "text",
    text: String(index),
  }));
  assert.throws(() => normalizeStandardSegments(many), /超过上限/);
  assert.throws(
    () =>
      normalizeStandardSegments([
        { kind: "text", text: "x".repeat(MAX_TEXT_LENGTH + 1) },
      ]),
    /超过 8000 字符/,
  );
  const nestedForward = (depth) =>
    depth === 0
      ? {
          kind: "forward",
          messages: [
            { senderId: "u1", segments: [{ kind: "text", text: "leaf" }] },
          ],
        }
      : {
          kind: "forward",
          messages: [{ senderId: "u1", segments: [nestedForward(depth - 1)] }],
        };
  assert.doesNotThrow(() => normalizeStandardSegments([nestedForward(1)]));
  assert.throws(
    () => normalizeStandardSegments([nestedForward(2)]),
    /转发嵌套超过上限/,
  );
  assert.throws(
    () =>
      normalizeStandardSegments([
        {
          kind: "forward",
          messages: Array.from({ length: MAX_FORWARD_MESSAGES + 1 }, () => ({
            senderId: "u1",
            segments: [],
          })),
        },
      ]),
    /超过上限/,
  );
  assert.throws(
    () =>
      normalizeStandardSegments([
        { kind: "image", reference: "https://cdn.example/a.png" },
      ]),
    /受限的不透明引用/,
  );
  assert.throws(
    () =>
      normalizeStandardSegments([
        { kind: "image", name: "../secret.png", reference: "media-ref-1" },
      ]),
    /普通文件名/,
  );
  assert.throws(
    () => normalizeStandardSegments([{ kind: "emoji", summary: "" }]),
    /emoji|至少/,
  );
});

test("能力映射与可发送消息段校验拒绝转发/未知/缺引用媒体", () => {
  assert.deepEqual(
    capabilityNamesForSegments(
      normalizeStandardSegments([
        { kind: "text", text: "hi" },
        { kind: "mention", userId: "u200" },
        { kind: "emoji", emojiId: "128" },
      ]),
    ),
    ["message.send"],
  );
  const mixed = normalizeStandardSegments([
    { kind: "text", text: "hi" },
    { kind: "image", reference: "media-ref-1" },
    { kind: "reply", messageId: "m0" },
    { kind: "image", reference: "media-ref-2" },
  ]);
  assert.deepEqual(capabilityNamesForSegments(mixed), [
    "message.send",
    "media.image.send",
    "message.reply",
  ]);
  assert.doesNotThrow(() => assertOutboundSegments(mixed));
  assert.throws(() => assertOutboundSegments([]), /不能为空/);
  assert.throws(
    () => assertOutboundSegments([{ kind: "forward", messages: [] }]),
    /不允许外发/,
  );
  assert.throws(
    () => assertOutboundSegments([{ kind: "unknown", label: null }]),
    /不允许外发/,
  );
  assert.throws(
    () => assertOutboundSegments([{ kind: "image", reference: null }]),
    /受限引用/,
  );
});

test("标准段与旧消息段互转保留顺序与语义，不携带平台原始 URL", () => {
  const legacyFromStandard = standardSegmentsToLegacySegments([
    { kind: "text", text: "hi" },
    { kind: "mention", userId: "200" },
    { kind: "reply", messageId: "100" },
    { kind: "image", name: "cat.png", reference: "media-ref-1" },
    { kind: "audio", name: "voice.wav", reference: "media-ref-2" },
    { kind: "emoji", emojiId: "128", summary: null },
    { kind: "emoji", emojiId: null, summary: "笑" },
    { kind: "forward", messages: [] },
  ]);
  assert.deepEqual(legacyFromStandard, [
    { type: "text", data: { text: "hi" } },
    { type: "at", data: { qq: "200" } },
    { type: "reply", data: { id: "100" } },
    { type: "image", data: { file: "cat.png" } },
    { type: "record", data: { file: "voice.wav" } },
    { type: "face", data: { id: "128" } },
    { type: "mface", data: { summary: "笑" } },
    { type: "forward", data: {} },
  ]);
  assert.equal(
    standardSegmentsToLegacyText([
      { kind: "text", text: "hi" },
      { kind: "emoji", emojiId: "128" },
      { kind: "emoji", emojiId: null, summary: "笑" },
    ]),
    "hi[face:128][表情包:笑]",
  );

  const standard = legacySegmentsToStandardSegments([
    { type: "text", data: { text: "hi" } },
    { type: "at", data: { qq: "200" } },
    { type: "reply", data: { id: "100" } },
    { type: "image", data: { file: "cat.png", url: "https://raw.example/x" } },
    { type: "record", data: { file: "voice.wav" } },
    { type: "face", data: { id: "128" } },
    { type: "mface", data: { summary: "笑" } },
    { type: "forward", data: { id: "f1" } },
    { type: "markdown", data: { content: "raw" } },
  ]);
  assert.deepEqual(
    standard.map((segment) => segment.kind),
    [
      "text",
      "mention",
      "reply",
      "image",
      "audio",
      "emoji",
      "emoji",
      "forward",
      "unknown",
    ],
  );
  assert.equal("url" in standard[3], false);
  assert.equal(standard[3].reference, null);
  assert.equal(standard[2].conversation, null);
  assert.equal(standard[8].label, "markdown");
});

test("标准事件规范化：事件 ID 为字符串、丢弃平台原始包、可 JSON 往返", () => {
  const event = createStandardEvent(
    standardEventInput({
      raw: { post_type: "message", raw_message: "secret" },
      rawPayload: { a: 1 },
    }),
  );
  assert.equal(event.apiVersion, 1);
  assert.equal(event.kind, "message.received");
  assert.equal(event.eventId, "evt-1");
  assert.equal(event.platformEventId, "evt31");
  assert.equal(event.accountId, "acct-b1");
  assert.equal(event.platformAccountId, "8001");
  assert.equal(event.eventId.length > 0, true);
  assert.equal(Object.hasOwn(event, "raw"), false);
  assert.equal(Object.hasOwn(event, "rawPayload"), false);
  assert.deepEqual(JSON.parse(JSON.stringify(event)), event);
  assert.ok(Object.isFrozen(event));
  assert.ok(Object.isFrozen(event.segments));

  assert.throws(
    () => createStandardEvent(standardEventInput({ platformEventId: 31 })),
    /字符串 ID/,
  );
  assert.throws(
    () => createStandardEvent(standardEventInput({ apiVersion: 2 })),
    /apiVersion/,
  );
  assert.throws(
    () => createStandardEvent(standardEventInput({ kind: "message.weird" })),
    /kind/,
  );
  assert.throws(
    () =>
      createStandardEvent(
        standardEventInput({ rawReference: "https://example.invalid/raw" }),
      ),
    /受限的不透明引用/,
  );
});

test("事件类型约束：群成员/撤回/输入/戳一戳/表情回应", () => {
  const joined = createStandardEvent(
    standardEventInput({
      kind: "group.member",
      platformEventId: null,
      eventId: null,
      messageId: undefined,
      segments: undefined,
      senderId: undefined,
      target: { type: "member", groupId: "G1", userId: "u300" },
      change: "joined",
    }),
  );
  assert.equal(joined.kind, "group.member");
  assert.deepEqual(joined.target, {
    type: "member",
    groupId: "G1",
    userId: "u300",
  });
  assert.equal(joined.senderId, "u300");
  assert.equal(joined.change, "joined");
  assert.throws(
    () =>
      createStandardEvent(
        standardEventInput({
          kind: "group.member",
          platformEventId: null,
          messageId: undefined,
          segments: undefined,
          change: "bogus",
        }),
      ),
  );

  const recalled = createStandardEvent(
    standardEventInput({
      kind: "message.recalled",
      eventId: null,
      platformEventId: "recall-1",
      messageId: undefined,
      segments: undefined,
      senderId: "u100",
      actorId: "u100",
      target: {
        type: "message",
        messageId: "m31",
        conversation: { type: "group", id: "G1" },
      },
    }),
  );
  assert.equal(recalled.kind, "message.recalled");
  assert.equal(recalled.messageId, "m31");
  assert.equal(recalled.target.messageId, "m31");
  assert.throws(
    () =>
      createStandardEvent(
        standardEventInput({
          kind: "message.recalled",
          platformEventId: "recall-2",
          messageId: undefined,
          senderId: "u100",
          actorId: "u100",
          segments: [{ kind: "text", text: "不应出现" }],
          target: {
            type: "message",
            messageId: "m31",
            conversation: { type: "group", id: "G1" },
          },
        }),
      ),
  );

  const typing = createStandardEvent(
    standardEventInput({
      kind: "presence.typing",
      platformEventId: null,
      eventId: null,
      messageId: undefined,
      segments: undefined,
      senderId: "u100",
      state: "typing",
    }),
  );
  assert.equal(typing.kind, "presence.typing");
  assert.equal(typing.state, "typing");
  assert.equal(typing.actorId, "u100");
  assert.equal(typing.platformEventId, null);

  const poke = createStandardEvent(
    standardEventInput({
      kind: "poke",
      platformEventId: "evt-poke",
      messageId: undefined,
      segments: undefined,
      senderId: "u100",
      target: { type: "user", userId: "u200" },
    }),
  );
  assert.equal(poke.kind, "poke");
  assert.equal(poke.target.userId, "u200");
  assert.equal(poke.actorId, "u100");

  const reaction = createStandardEvent(
    standardEventInput({
      kind: "reaction",
      platformEventId: "evt-react",
      messageId: undefined,
      segments: undefined,
      senderId: "u100",
      actorId: "u100",
      emojiId: "128",
      target: {
        type: "message",
        messageId: "m31",
        conversation: { type: "group", id: "G1" },
      },
    }),
  );
  assert.equal(reaction.kind, "reaction");
  assert.equal(reaction.emojiId, "128");
  assert.equal(reaction.messageId, "m31");
});

test("admission 校验来源、实例代、账号绑定、事件 ID 与接收时间", () => {
  const registration = {
    bridgeId: "bridge-1",
    instanceId: "inst-1",
    instanceEpoch: 4,
    platform: "qq",
    namespace: "qq-native",
    accounts: { 8001: "acct-b1" },
    accountIds: ["acct-b1"],
  };
  const raw = createStandardEvent(standardEventInput({ eventId: null }));
  const admitted = admitStandardEvent(raw, registration, {
    eventId: "evt-int-1",
  });
  assert.equal(admitted.eventId, "evt-int-1");
  assert.equal(admitted.accountId, "acct-b1");
  assert.equal(admitted.receivedAt, 1700000001000);

  const sourceConflict = createStandardEvent(
    standardEventInput({ instanceId: "inst-2", eventId: null }),
  );
  expectContractError(
    () => admitStandardEvent(sourceConflict, registration, { eventId: "evt-int-2" }),
    "BRIDGE_SOURCE_CONFLICT",
  );
  const staleEpoch = createStandardEvent(
    standardEventInput({ instanceEpoch: 3, eventId: null }),
  );
  expectContractError(
    () => admitStandardEvent(staleEpoch, registration, { eventId: "evt-int-3" }),
    "BRIDGE_EPOCH_STALE",
  );
  const idMissing = createStandardEvent(standardEventInput({ eventId: null }));
  expectContractError(
    () => admitStandardEvent(idMissing, registration, {}),
    "BRIDGE_EVENT_ID_MISSING",
  );
  const idConflict = createStandardEvent(
    standardEventInput({ eventId: "evt-int-x" }),
  );
  expectContractError(
    () => admitStandardEvent(idConflict, registration, { eventId: "evt-int-y" }),
    "BRIDGE_EVENT_ID_CONFLICT",
  );
  const accountUnresolved = createStandardEvent(
    standardEventInput({
      eventId: null,
      accountId: null,
      platformAccountId: "9999",
    }),
  );
  expectContractError(
    () => admitStandardEvent(accountUnresolved, registration, { eventId: "evt-int-4" }),
    "BRIDGE_ACCOUNT_UNRESOLVED",
  );
  const accountConflict = createStandardEvent(
    standardEventInput({ eventId: null, accountId: "acct-b2" }),
  );
  expectContractError(
    () => admitStandardEvent(accountConflict, registration, { eventId: "evt-int-5" }),
    "BRIDGE_ACCOUNT_CONFLICT",
  );
  const noReceivedAt = createStandardEvent(
    standardEventInput({ eventId: null, receivedAt: null }),
  );
  expectContractError(
    () => admitStandardEvent(noReceivedAt, registration, { eventId: "evt-int-6" }),
    "BRIDGE_RECEIVED_AT_MISSING",
  );
});

test("旧消息事件与标准事件往返、去重键一致且原生账号域分开", () => {
  const standard = legacyEventToStandardEvent(legacyMessage, legacyContext);
  assert.equal(standard.kind, "message.received");
  assert.equal(standard.platformEventId, "evt31");
  assert.equal(standard.accountId, "acct-b1");
  assert.equal(standard.platformAccountId, "8001");
  assert.equal(standard.eventId, null);
  assert.deepEqual(
    standard.segments.map((segment) => segment.kind),
    ["text", "mention"],
  );

  const back = standardEventToLegacyEvent(standard, {
    epoch: legacyMessage.epoch,
    sequence: legacyMessage.sequence,
  });
  assert.deepEqual(back, legacyMessage);
  assertEvent(back);
  assert.equal(dedupeKey(back), dedupeKey(legacyMessage));

  const otherAccount = legacyEventToStandardEvent(
    {
      ...legacyMessage,
      route: { ...legacyMessage.route, botAccountId: "8002" },
    },
    { ...legacyContext, accountId: "acct-b2" },
  );
  const otherBack = standardEventToLegacyEvent(otherAccount, {
    epoch: legacyMessage.epoch,
    sequence: legacyMessage.sequence,
  });
  assert.equal(otherBack.route.botAccountId, "8002");
  assert.notEqual(otherBack.route.botAccountId, back.route.botAccountId);
  assert.notEqual(dedupeKey(otherBack), dedupeKey(back));

  const sent = createStandardEvent(
    standardEventInput({
      kind: "message.sent",
      eventId: null,
      platformEventId: "evt-sent-1",
      messageId: "m32",
      segments: [{ kind: "text", text: "周日见。" }],
    }),
  );
  const sentLegacy = standardEventToLegacyEvent(sent);
  assert.equal(sentLegacy.kind, "message");
  assert.equal(sentLegacy.direction, "out");
  assert.equal(sentLegacy.metadata.selfMessage, true);
});

test("没有原生 ID 的入站事件必须携带原入站 epoch/sequence 才可按弱键去重", () => {
  const legacyTyping = legacyBase({
    platformEventId: null,
    kind: "typing",
    direction: "in",
    senderId: "u100",
    metadata: { state: "typing" },
    epoch: "4",
    sequence: 7,
  });
  const typingStd = legacyEventToStandardEvent(legacyTyping, legacyContext);
  assert.equal(typingStd.kind, "presence.typing");
  assert.equal(typingStd.platformEventId, null);
  assert.equal(typingStd.eventId, null);
  assert.throws(
    () => standardEventToLegacyEvent(typingStd),
    /epoch|sequence/,
  );

  const typedLegacy = standardEventToLegacyEvent(typingStd, {
    epoch: "4",
    sequence: 7,
  });
  assert.equal(typedLegacy.kind, "typing");
  assert.equal(typedLegacy.platformEventId, null);
  assertEvent(typedLegacy);
  assert.equal(dedupeKey(typedLegacy), dedupeKey(legacyTyping));
  assert.equal(
    standardEventDedupeKey(typingStd, { epoch: "4", sequence: 7 }),
    dedupeKey(legacyTyping),
  );
  assert.notEqual(
    standardEventDedupeKey(typingStd, { epoch: "5", sequence: 7 }),
    dedupeKey(legacyTyping),
  );
});

test("旧撤回/群成员事件转换回旧路由并保持原通知语义", () => {
  const legacyRecall = legacyBase({
    platformEventId: "recall-evt-1",
    kind: "recall",
    direction: "in",
    senderId: "u100",
    metadata: { operatorId: "u100" },
  });
  const recallStd = legacyEventToStandardEvent(legacyRecall, legacyContext);
  assert.equal(recallStd.kind, "message.recalled");
  assert.equal(recallStd.messageId, "recall-evt-1");
  const recallBack = standardEventToLegacyEvent(recallStd);
  assert.equal(recallBack.kind, "recall");
  assert.equal(recallBack.metadata.noticeType, "group_recall");
  assert.equal(recallBack.metadata.targetMessageId, "recall-evt-1");
  assert.equal(dedupeKey(recallBack), dedupeKey(legacyRecall));

  const legacyMember = legacyBase({
    platformEventId: "evt-gm-1",
    kind: "group_ban",
    direction: "in",
    senderId: "u100",
    metadata: { targetId: "u300", subType: "lift_ban", operatorId: "u100" },
  });
  const memberStd = legacyEventToStandardEvent(legacyMember, legacyContext);
  assert.equal(memberStd.kind, "group.member");
  assert.equal(memberStd.change, "unbanned");
  assert.equal(memberStd.target.userId, "u300");
  const memberBack = standardEventToLegacyEvent(memberStd);
  assert.equal(memberBack.kind, "group_ban");
  assert.equal(memberBack.metadata.subType, "lift_ban");
  assert.equal(dedupeKey(memberBack), dedupeKey(legacyMember));

  const joinedStd = createStandardEvent(
    standardEventInput({
      kind: "group.member",
      platformEventId: null,
      eventId: null,
      messageId: undefined,
      segments: undefined,
      senderId: undefined,
      target: { type: "member", groupId: "G1", userId: "u300" },
      change: "joined",
    }),
  );
  assert.throws(
    () => standardEventToLegacyEvent(joinedStd),
    /epoch|sequence/,
  );
  const joinedLegacy = standardEventToLegacyEvent(joinedStd, {
    epoch: "4",
    sequence: 9,
  });
  assert.equal(joinedLegacy.kind, "group_increase");
  assert.equal(joinedLegacy.metadata.subType, "approve");
  assertEvent(joinedLegacy);

  expectContractError(
    () =>
      legacyEventToStandardEvent(
        legacyBase({ kind: "weird-notice" }),
        legacyContext,
      ),
    "BRIDGE_LEGACY_KIND_UNSUPPORTED",
  );
});

test("回复引用只有同会话才允许不额外核验读取正文", () => {
  const conversation = { type: "group", id: "G1" };
  assert.equal(replyReferenceResolution(null, conversation), "none");
  assert.equal(
    replyReferenceResolution(
      { messageId: "m0", conversation: { type: "group", id: "G1" } },
      conversation,
    ),
    "same-conversation",
  );
  assert.equal(
    replyReferenceResolution(
      { messageId: "m0", conversation: null },
      conversation,
    ),
    "verification-required",
  );
  assert.equal(
    replyReferenceResolution(
      { messageId: "m0", conversation: { type: "group", id: "G2" } },
      conversation,
    ),
    "cross-conversation",
  );
  assert.equal(
    isCrossConversationReply(
      { messageId: "m0", conversation: { type: "group", id: "G2" } },
      conversation,
    ),
    true,
  );
  assert.equal(
    isCrossConversationReply(
      { messageId: "m0", conversation: { type: "group", id: "G1" } },
      conversation,
    ),
    false,
  );
});

test("能力声明：支持能力实现可核验，不支持/缺失不得伪装 available", () => {
  const unsupported = unsupportedStandardCapability(
    "media.image.send",
    "media_not_supported",
  );
  assert.equal(unsupported.declared, "unsupported");
  assert.equal(unsupported.available, "unavailable");
  assert.equal(unsupported.reason, "media_not_supported");
  assert.equal(unsupported.implementation, null);

  const unknown = unknownStandardCapability("poke.send", "adapter_unknown");
  assert.equal(unknown.declared, "unknown");
  assert.equal(unknown.available, "unknown");
  assert.equal(unknown.reason, "adapter_unknown");

  const supported = supportedStandardCapability("typing.set", {
    implementation: "set_input_status",
    reason: "instance_availability_not_reported",
  });
  assert.equal(supported.declared, "supported");
  assert.equal(supported.available, "unknown");
  assert.equal(supported.reason, "instance_availability_not_reported");
  assert.equal(supported.implementation, "set_input_status");

  assert.throws(() =>
    createCapability({ name: "typing.set", declared: "supported", available: "available" }),
  );
  assert.throws(() =>
    createCapability({
      name: "typing.set",
      declared: "unsupported",
      implementation: "x",
      reason: "no",
      available: "unavailable",
    }),
  );
  assert.throws(() =>
    createCapability({
      name: "typing.set",
      declared: "supported",
      implementation: "x",
      available: "available",
      reason: "should_not_have_reason",
    }),
  );
  assert.throws(() =>
    createCapability({
      name: "typing.set",
      declared: "unsupported",
      implementation: "x",
      reason: "no",
      available: "available",
    }),
  );
  assert.throws(() =>
    createCapability({
      name: "not.a.capability",
      declared: "unknown",
      reason: "x",
      available: "unknown",
    }),
  );

  const set = createCapabilitySet([capability("message.send")]);
  assert.equal(capabilityFromSet(set, "message.send").available, "available");
  const missing = capabilityFromSet(set, "space.publish");
  assert.equal(missing.declared, "unknown");
  assert.equal(missing.available, "unknown");
  assert.equal(missing.reason, "space.publish_not_declared");
  assert.equal(evaluateCapability(missing, { scope: "space" }).status, "unknown");
});

test("组合能力取交集：unsupported > unknown > unavailable，并受 scope/account 约束", () => {
  const set = createCapabilitySet([
    capability("message.send"),
    capability("typing.set", { scopes: ["private"] }),
    unsupportedStandardCapability("media.image.send", "media_not_supported"),
    unknownStandardCapability("poke.send", "adapter_unknown"),
  ]);
  const ok = combineCapabilities(set, ["message.send", "message.send"], {
    scope: "group",
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.status, "available");
  assert.equal(ok.reason, null);
  assert.deepEqual(ok.missing, []);
  assert.equal(ok.results.length, 1);
  assert.ok(Object.isFrozen(ok));
  assert.ok(Object.isFrozen(ok.results));

  const scoped = combineCapabilities(set, ["typing.set"], { scope: "group" });
  assert.equal(scoped.ok, false);
  assert.equal(scoped.status, "unavailable");
  assert.equal(scoped.reason, "scope_group_not_declared");
  assert.deepEqual(scoped.missing, ["typing.set"]);
  assert.equal(
    evaluateCapability(capabilityFromSet(set, "typing.set"), { scope: "group" })
      .status,
    "unavailable",
  );
  assert.equal(
    combineCapabilities(set, ["typing.set"], { scope: "private" }).ok,
    true,
  );

  const unknownOnly = combineCapabilities(set, ["message.send", "poke.send"], {
    scope: "group",
  });
  assert.equal(unknownOnly.status, "unknown");
  assert.equal(unknownOnly.reason, "adapter_unknown");
  assert.deepEqual(unknownOnly.missing, ["poke.send"]);

  const failure = combineCapabilities(
    set,
    ["message.send", "media.image.send", "poke.send"],
    { scope: "group" },
  );
  assert.equal(failure.status, "unsupported");
  assert.equal(failure.reason, "media_not_supported");
  assert.deepEqual(failure.missing, ["media.image.send", "poke.send"]);

  const notDeclared = combineCapabilities(set, ["space.publish"], {
    scope: "space",
  });
  assert.equal(notDeclared.status, "unknown");
  assert.equal(notDeclared.reason, "space.publish_not_declared");

  const restricted = createCapabilitySet([
    capability("message.send", { accountIds: ["acct-other"] }),
  ]);
  const denied = combineCapabilities(restricted, ["message.send"], {
    scope: "group",
    accountId: "acct-b1",
  });
  assert.equal(denied.status, "unavailable");
  assert.equal(denied.reason, "account_not_allowed");
});

test("旧 profile 能力投影不把未验证能力伪装为支持，且禁止升级声明", () => {
  const availability = {
    "message.send": "available",
    "media.image.send": "available",
    "typing.set": "available",
    "message.recall": "available",
    "poke.send": "available",
    "reaction.send": "available",
    "message.history": { available: "unavailable", reason: "history_offline" },
    "friend.respond": "available",
  };
  const napcatV1 = capabilitiesFromLegacyProfile(napcatProfile, { availability });
  assert.equal(
    combineCapabilities(napcatV1, ["message.send", "typing.set"], {
      scope: "private",
    }).ok,
    true,
  );
  const groupTyping = combineCapabilities(napcatV1, ["typing.set"], {
    scope: "group",
  });
  assert.equal(groupTyping.ok, false);
  assert.equal(groupTyping.status, "unavailable");
  assert.equal(groupTyping.reason, "scope_group_not_declared");
  const history = combineCapabilities(napcatV1, ["message.history"], {
    scope: "group",
  });
  assert.equal(history.status, "unavailable");
  assert.equal(history.reason, "history_offline");
  assert.equal(
    capabilityFromSet(napcatV1, "message.recall").declared,
    "supported",
  );
  assert.equal(
    capabilityFromSet(napcatV1, "message.recall").implementation,
    "napcat",
  );

  const noAvailability = capabilitiesFromLegacyProfile(napcatProfile);
  const unreported = combineCapabilities(noAvailability, ["message.send"], {
    scope: "group",
  });
  assert.equal(unreported.ok, false);
  assert.equal(unreported.status, "unknown");
  assert.equal(unreported.reason, "instance_availability_not_reported");

  const reconnected = applyCapabilityAvailability(napcatV1, {});
  const afterReconnect = combineCapabilities(reconnected, ["message.send"], {
    scope: "group",
  });
  assert.equal(afterReconnect.status, "unknown");
  assert.equal(afterReconnect.reason, "instance_availability_not_reported");

  const onebot = createStandardOneBot11Profile({
    moduleId: "lagrange",
    label: "Lagrange（测试）",
    source: "test-fixture",
  });
  const onebotV1 = capabilitiesFromLegacyProfile(onebot);
  assert.equal(
    capabilityFromSet(onebotV1, "typing.set").declared,
    "unsupported",
  );
  assert.equal(
    capabilityFromSet(onebotV1, "message.recall").declared,
    "unknown",
  );
  const onebotSend = combineCapabilities(onebotV1, ["message.send"], {
    scope: "group",
  });
  assert.equal(onebotSend.status, "unknown");
  assert.equal(onebotSend.reason, "instance_availability_not_reported");
  expectContractError(
    () =>
      capabilitiesFromLegacyProfile(onebot, {
        extra: {
          "message.recall": {
            declared: "supported",
            implementation: "forged",
            available: "available",
          },
        },
      }),
    "BRIDGE_CAPABILITY_UPGRADE_FORBIDDEN",
  );
});

test("标准操作请求：外发段/回复引用/媒体引用/query 参数与非法字段", () => {
  const sendRequest = createOperationRequest({
    ...operationBase,
    op: "message.send",
    segments: [{ kind: "text", text: "好，周日。" }],
  });
  assert.equal(sendRequest.apiVersion, 1);
  assert.equal(sendRequest.op, "message.send");
  assert.equal(sendRequest.target.id, "G1");
  assert.ok(Object.isFrozen(sendRequest));
  assert.ok(Object.isFrozen(sendRequest.segments[0]));

  assert.throws(
    () =>
      createOperationRequest({
        ...operationBase,
        op: "message.send",
        segments: [],
      }),
    /不能为空/,
  );
  assert.throws(
    () =>
      createOperationRequest({
        ...operationBase,
        op: "message.send",
        target: { type: "group", id: 123 },
        segments: [{ kind: "text", text: "x" }],
      }),
    /字符串 ID/,
  );
  assert.throws(
    () =>
      createOperationRequest({
        ...operationBase,
        op: "message.send",
        segments: [{ kind: "text", text: "x" }],
        text: "不允许",
      }),
  );
  assert.throws(() =>
    createOperationRequest({
      ...operationBase,
      op: "message.reply",
      segments: [{ kind: "text", text: "x" }],
    }),
  );
  const replyRequest = createOperationRequest({
    ...operationBase,
    op: "message.reply",
    segments: [{ kind: "text", text: "收到" }],
    replyTo: { messageId: "m0", conversation: { type: "group", id: "G1" } },
  });
  assert.equal(replyRequest.replyTo.messageId, "m0");
  assert.throws(
    () =>
      createOperationRequest({
        ...operationBase,
        op: "message.reply",
        segments: [{ kind: "text", text: "x" }],
        replyTo: { messageId: "m0", conversation: { type: "group", id: "G2" } },
      }),
    /不一致/,
  );

  assert.throws(() =>
    createOperationRequest({
      ...operationBase,
      op: "media.image.send",
      media: { name: "cat.png" },
    }),
  );
  assert.throws(() =>
    createOperationRequest({
      ...operationBase,
      op: "media.image.send",
      media: { reference: "https://cdn.example/a.png" },
    }),
  );
  const mediaRequest = createOperationRequest({
    ...operationBase,
    op: "media.image.send",
    media: {
      reference: "media-ref-1",
      name: "cat.png",
      mimeType: "image/png",
      sizeBytes: 100,
    },
  });
  assert.equal(mediaRequest.media.name, "cat.png");
  assert.deepEqual(requiredCapabilitiesForOperation(mediaRequest), [
    "media.image.send",
    "message.send",
  ]);

  const historyRequest = createOperationRequest({
    ...operationBase,
    op: "message.history",
    limit: 20,
    before: { messageId: "m0", conversation: { type: "group", id: "G1" } },
  });
  assert.equal(historyRequest.limit, 20);
  assert.throws(() =>
    createOperationRequest({
      ...operationBase,
      op: "message.history",
      limit: 101,
    }),
  );
  assert.throws(() =>
    createOperationRequest({
      ...operationBase,
      op: "message.history",
      before: { messageId: "m0", conversation: { type: "group", id: "G2" } },
    }),
  );

  const feedRequest = createOperationRequest({
    ...operationBase,
    op: "space.feed",
    target: { type: "space", id: "space-1" },
    cursor: "cursor-1",
    limit: 10,
  });
  assert.equal(feedRequest.cursor, "cursor-1");
  assert.throws(() =>
    createOperationRequest({
      ...operationBase,
      op: "space.feed",
      target: { type: "space", id: "space-1" },
      cursor: "https://evil.example",
    }),
  );

  const friendRequest = createOperationRequest({
    ...operationBase,
    op: "friend.respond",
    target: { type: "user", id: "u100" },
    decision: "approve",
    requestRef: "friend-ref-1",
  });
  assert.equal(friendRequest.decision, "approve");
  assert.throws(
    () =>
      createOperationRequest({
        ...operationBase,
        op: "friend.respond",
        target: { type: "user", id: "u100" },
        decision: "approve",
      }),
    /requestRef/,
  );

  const reactionRequest = createOperationRequest({
    ...operationBase,
    op: "reaction.send",
    target: {
      type: "message",
      id: "m0",
      conversation: { type: "group", id: "G1" },
    },
    emojiId: "128",
  });
  assert.equal(reactionRequest.target.type, "message");
  assert.throws(
    () =>
      createOperationRequest({
        ...operationBase,
        op: "reaction.send",
        target: {
          type: "message",
          id: "m0",
          conversation: { type: "group", id: "G1" },
        },
      }),
    /emojiId/,
  );

  const historyCapNames = requiredCapabilitiesForOperation(historyRequest);
  assert.deepEqual(historyCapNames, ["message.history"]);
});

test("操作所需能力与组合校验：交集、作用域与未知不冒充", () => {
  const requestWithReply = createOperationRequest({
    ...operationBase,
    op: "message.send",
    segments: [
      { kind: "text", text: "hi" },
      { kind: "image", reference: "media-ref-1" },
      { kind: "reply", messageId: "m0" },
    ],
    replyTo: { messageId: "m0", conversation: { type: "group", id: "G1" } },
  });
  assert.deepEqual(requiredCapabilitiesForOperation(requestWithReply), [
    "message.send",
    "media.image.send",
    "message.reply",
  ]);
  const partialSet = createCapabilitySet([
    capability("message.send"),
    capability("message.reply"),
    unsupportedStandardCapability("media.image.send", "media_not_supported"),
  ]);
  const check = checkOperationCapabilities(requestWithReply, partialSet);
  assert.equal(check.ok, false);
  assert.equal(check.status, "unsupported");
  assert.equal(check.reason, "media_not_supported");
  assert.deepEqual(check.missing, ["media.image.send"]);

  const typingRequest = createOperationRequest({
    ...operationBase,
    op: "typing.set",
  });
  const typingCheck = checkOperationCapabilities(
    typingRequest,
    createCapabilitySet([capability("typing.set", { scopes: ["private"] })]),
  );
  assert.equal(typingCheck.ok, false);
  assert.equal(typingCheck.status, "unavailable");
  assert.equal(typingCheck.reason, "scope_group_not_declared");
  assert.deepEqual(typingCheck.missing, ["typing.set"]);
});

test("发送回执：sent 需真实平台 ID，unknown 必须 reason 且不能当成功", () => {
  const sendRequest = createOperationRequest({
    ...operationBase,
    op: "message.send",
    segments: [{ kind: "text", text: "好，周日。" }],
  });
  const sent = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "sent",
      platformId: "9001",
      occurredAt: 1700000002000,
      actual: { targetMessageId: "9001" },
    },
    { request: sendRequest },
  );
  assert.deepEqual(sent, {
    requestId: "req-1",
    attemptId: "att-1",
    status: "sent",
    platformId: "9001",
    occurredAt: 1700000002000,
    actual: { targetMessageId: "9001" },
    reason: null,
    receiptRef: null,
  });
  assert.ok(Object.isFrozen(sent));
  assert.ok(Object.isFrozen(sent.actual));

  assert.throws(() =>
    createOperationResult(
      { requestId: "req-1", attemptId: "att-1", status: "sent" },
      { request: sendRequest },
    ),
  );
  assert.throws(
    () =>
      createOperationResult(
        {
          requestId: "req-1",
          attemptId: "att-1",
          status: "sent",
          platformId: 9001,
        },
        { request: sendRequest },
      ),
    /字符串 ID/,
  );
  assert.throws(() =>
    createOperationResult(
      {
        requestId: "req-1",
        attemptId: "att-1",
        status: "unknown",
        reason: "timeout_before_receipt",
        actual: { accepted: true },
      },
      { request: sendRequest },
    ),
  );
  assert.throws(
    () =>
      createOperationResult(
        {
          requestId: "req-1",
          attemptId: "att-1",
          status: "sent",
          platformId: "9001",
          actual: { raw: { post_type: "message" } },
        },
        { request: sendRequest },
      ),
    /原始负载/,
  );
  expectContractError(
    () =>
      createOperationResult(
        {
          requestId: "req-9",
          attemptId: "att-1",
          status: "unknown",
          reason: "x",
        },
        { request: sendRequest },
      ),
    "BRIDGE_RESULT_REQUEST_MISMATCH",
  );

  const typingRequest = createOperationRequest({
    ...operationBase,
    op: "typing.set",
  });
  const typingSent = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "sent",
      actual: { accepted: true },
    },
    { request: typingRequest },
  );
  assert.equal(typingSent.platformId, null);
});

test("查询回执：ok 需对象 actual，failed/unknown 需 reason 且不得带成功载荷", () => {
  const feedRequest = createOperationRequest({
    ...operationBase,
    op: "space.feed",
    target: { type: "space", id: "space-1" },
  });
  const feedOk = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "ok",
      actual: { items: [{ postId: "p1", summary: "hi" }] },
    },
    { request: feedRequest },
  );
  assert.equal(feedOk.status, "ok");
  assert.equal(feedOk.platformId, null);

  assert.throws(() =>
    createOperationResult(
      { requestId: "req-1", attemptId: "att-1", status: "ok" },
      { request: feedRequest },
    ),
  );
  const feedUnknown = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "unknown",
      reason: "feed_unavailable",
    },
    { request: feedRequest },
  );
  assert.equal(feedUnknown.actual, null);
  assert.equal(feedUnknown.reason, "feed_unavailable");
  assert.throws(() =>
    createOperationResult(
      {
        requestId: "req-1",
        attemptId: "att-1",
        status: "failed",
        actual: { items: [] },
      },
      { request: feedRequest },
    ),
  );
  assert.throws(() =>
    createOperationResult(
      {
        requestId: "req-1",
        attemptId: "att-1",
        status: "unknown",
        reason: "x",
        platformId: "9001",
      },
      { request: feedRequest },
    ),
  );
  assert.throws(() =>
    createOperationResult(
      {
        requestId: "req-1",
        attemptId: "att-1",
        status: "ok",
        actual: { items: [] },
        platformId: "9001",
      },
      { request: feedRequest },
    ),
  );
});

test("gateway 处置：仅 sent 才记录与追加；unknown 不重发，只等可信回执或查询", () => {
  const sendRequest = createOperationRequest({
    ...operationBase,
    op: "message.send",
    segments: [{ kind: "text", text: "好，周日。" }],
  });
  const sent = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "sent",
      platformId: "9001",
    },
    { request: sendRequest },
  );
  assert.deepEqual(gatewayDispositionForResult(sent, { request: sendRequest }), {
    op: "message.send",
    query: false,
    status: "sent",
    outcome: "sent",
    executed: true,
    recordExecuted: true,
    terminal: true,
    resend: false,
    retryPolicy: "none",
    requiresTrustedReceipt: false,
    appendAssistantText: true,
    mergeSelfMessage: true,
  });

  const failed = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "failed",
      reason: "platform_rejected",
    },
    { request: sendRequest },
  );
  const failedDisposition = gatewayDispositionForResult(failed, {
    request: sendRequest,
  });
  assert.equal(failedDisposition.outcome, "failed");
  assert.equal(failedDisposition.executed, false);
  assert.equal(failedDisposition.recordExecuted, false);
  assert.equal(failedDisposition.terminal, true);
  assert.equal(failedDisposition.resend, false);
  assert.equal(failedDisposition.retryPolicy, "gateway_original_policy");
  assert.equal(failedDisposition.appendAssistantText, false);
  assert.equal(failedDisposition.mergeSelfMessage, false);

  const unknown = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "unknown",
      reason: "timeout_before_receipt",
    },
    { request: sendRequest },
  );
  assert.deepEqual(gatewayDispositionForResult(unknown, { request: sendRequest }), {
    op: "message.send",
    query: false,
    status: "unknown",
    outcome: "unknown",
    executed: null,
    recordExecuted: false,
    terminal: false,
    resend: false,
    retryPolicy: "trusted_receipt_or_query_only",
    requiresTrustedReceipt: true,
    appendAssistantText: false,
    mergeSelfMessage: false,
  });

  const unsupported = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "unsupported",
      reason: "adapter_unsupported",
    },
    { request: sendRequest },
  );
  const unsupportedDisposition = gatewayDispositionForResult(unsupported, {
    request: sendRequest,
  });
  assert.equal(unsupportedDisposition.outcome, "not_executed");
  assert.equal(unsupportedDisposition.executed, false);
  assert.equal(unsupportedDisposition.recordExecuted, false);
  assert.equal(unsupportedDisposition.terminal, true);
  assert.equal(unsupportedDisposition.resend, false);
  assert.equal(unsupportedDisposition.retryPolicy, "none");

  const typingRequest = createOperationRequest({
    ...operationBase,
    op: "typing.set",
  });
  const typingSent = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "sent",
      actual: { accepted: true },
    },
    { request: typingRequest },
  );
  const typingDisposition = gatewayDispositionForResult(typingSent, {
    request: typingRequest,
  });
  assert.equal(typingDisposition.executed, true);
  assert.equal(typingDisposition.recordExecuted, true);
  assert.equal(typingDisposition.terminal, true);
  assert.equal(typingDisposition.appendAssistantText, false);
  assert.equal(typingDisposition.mergeSelfMessage, false);

  const feedRequest = createOperationRequest({
    ...operationBase,
    op: "space.feed",
    target: { type: "space", id: "space-1" },
  });
  const feedOk = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "ok",
      actual: { items: [] },
    },
    { request: feedRequest },
  );
  assert.deepEqual(gatewayDispositionForResult(feedOk, { request: feedRequest }), {
    op: "space.feed",
    query: true,
    status: "ok",
    outcome: "ok",
    executed: false,
    recordExecuted: false,
    terminal: true,
    resend: false,
    retryPolicy: "none",
    requiresTrustedReceipt: false,
    appendAssistantText: false,
    mergeSelfMessage: false,
  });
  const feedUnknown = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "unknown",
      reason: "feed_unavailable",
    },
    { request: feedRequest },
  );
  const feedUnknownDisposition = gatewayDispositionForResult(feedUnknown, {
    request: feedRequest,
  });
  assert.equal(feedUnknownDisposition.outcome, "unknown");
  assert.equal(feedUnknownDisposition.executed, false);
  assert.equal(feedUnknownDisposition.terminal, false);
  assert.equal(feedUnknownDisposition.resend, false);
  assert.equal(feedUnknownDisposition.retryPolicy, "trusted_receipt_or_query_only");
  assert.equal(feedUnknownDisposition.requiresTrustedReceipt, true);
});

test("回执幂等：相同回执重复接受，冲突不覆盖，未知结果保真不重发", () => {
  const sendRequest = createOperationRequest({
    ...operationBase,
    op: "message.send",
    segments: [{ kind: "text", text: "好，周日。" }],
  });
  const unknownInput = {
    requestId: "req-1",
    attemptId: "att-1",
    status: "unknown",
    reason: "timeout_before_receipt",
  };
  const first = mergeOperationResults(null, unknownInput, {
    request: sendRequest,
  });
  assert.equal(first.accepted, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.changed, true);
  assert.equal(first.result.status, "unknown");

  const duplicate = mergeOperationResults(first.result, unknownInput, {
    request: sendRequest,
  });
  assert.equal(duplicate.accepted, true);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.changed, false);
  assert.deepEqual(duplicate.result, first.result);

  const canonicalUnknown = createOperationResult(unknownInput, {
    request: sendRequest,
  });
  assert.equal(
    resultIdempotencyKey(first.result),
    resultIdempotencyKey(canonicalUnknown),
  );
  const sent = createOperationResult(
    {
      requestId: "req-1",
      attemptId: "att-1",
      status: "sent",
      platformId: "9001",
    },
    { request: sendRequest },
  );
  expectContractError(
    () =>
      mergeOperationResults(first.result, sent, {
        request: sendRequest,
      }),
    "BRIDGE_RESULT_CONFLICT",
  );
  const sentDuplicate = mergeOperationResults(sent, sent, {
    request: sendRequest,
  });
  assert.equal(sentDuplicate.duplicate, true);
  assert.equal(sentDuplicate.changed, false);
  assert.equal(sentDuplicate.result.platformId, "9001");
});
