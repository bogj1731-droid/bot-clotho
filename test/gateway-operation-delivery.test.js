import test from "node:test";
import assert from "node:assert/strict";

import {
  buildGatewayOperationRequest,
  gatewayInteractionOperation,
  resolveOperationIdentity,
  sendGatewayReply,
  setGatewayTyping,
} from "../src/gateway/operations.js";
import {
  DELIVERY_RESULT_VERSION,
  buildDeliveryResult,
} from "../src/gateway/result.js";

function privateEvent(overrides = {}) {
  return {
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "10001",
    ...overrides,
  };
}

function groupEvent(overrides = {}) {
  return {
    channel: "onebot",
    scope: "group",
    groupId: "20002",
    conversationId: "20002",
    ...overrides,
  };
}

test("DeliveryResult 汇总 sent/failed/unknown 且消息类缺平台 ID 转 unknown", () => {
  const result = buildDeliveryResult({
    planId: "plan-1",
    routeId: "route-1",
    units: [
      {
        unitId: "u1",
        ordinal: 0,
        kind: "text",
        status: "sent",
        platformMessageId: "platform-1",
        text: "第一段",
        operation: { requestId: "req-1", attemptId: "attempt-1" },
      },
      {
        unitId: "u2",
        ordinal: 1,
        kind: "text",
        status: "sent",
        platformMessageId: null,
        text: "没有回执",
      },
      {
        unitId: "u3",
        ordinal: 2,
        kind: "text",
        status: "failed",
        error: { code: "SEND_DENIED", category: "permission" },
      },
      {
        unitId: "u4",
        ordinal: 3,
        kind: "poke",
        status: "sent",
        platformMessageId: null,
      },
    ],
  });

  assert.equal(result.version, DELIVERY_RESULT_VERSION);
  assert.equal(result.planId, "plan-1");
  assert.equal(result.routeId, "route-1");
  assert.equal(result.status, "unknown");
  assert.deepEqual(result.sentUnitIds, ["u1", "u4"]);
  assert.deepEqual(result.failedUnitIds, ["u3"]);
  assert.deepEqual(result.unknownUnitIds, ["u2"]);
  assert.equal(result.retryPolicy, "trusted_receipt_or_query_only");
  assert.equal(result.units[1].status, "unknown");
  assert.equal(result.units[1].error.code, "PLATFORM_MESSAGE_ID_MISSING");
  assert.equal(result.units[1].text, null);
  assert.equal(result.units[3].status, "sent");
  assert.equal(result.units[3].platformMessageId, null);
  assert.deepEqual(result.units[0].operation, {
    requestId: "req-1",
    attemptId: "attempt-1",
  });

  const allSent = buildDeliveryResult({
    units: [
      { unitId: "a", kind: "text", status: "sent", platformMessageId: "100" },
      { unitId: "b", kind: "reaction", status: "sent", platformMessageId: null },
    ],
  });
  assert.equal(allSent.status, "sent");
  assert.equal(allSent.retryPolicy, "none");
  assert.equal(allSent.error, null);

  const partial = buildDeliveryResult({
    units: [
      { unitId: "a", kind: "text", status: "sent", platformMessageId: "100" },
      { unitId: "b", kind: "text", status: "failed", error: { code: "X" } },
    ],
  });
  assert.equal(partial.status, "partial");
  assert.deepEqual(partial.sentUnitIds, ["a"]);
  assert.deepEqual(partial.failedUnitIds, ["b"]);
  assert.equal(buildDeliveryResult({ units: [] }).status, "suppressed");
});

test("sendGatewayReply 映射发送操作、保留计划元数据并校验平台消息 ID", async () => {
  const calls = [];
  const adapter = {
    async send(event, reply) {
      calls.push({ event, reply });
      return { message_id: `platform-${calls.length}` };
    },
  };
  const event = privateEvent();
  const identity = resolveOperationIdentity({
    unitId: "unit-1",
    attemptId: "attempt-1",
  });
  const reply = {
    text: "你好",
    faces: ["14"],
    images: ["data:image/png;base64,AA=="],
    audios: [],
    expressionUnit: { planId: "plan-1", ordinal: 0, kind: "text" },
  };

  const receipt = await sendGatewayReply({
    adapter,
    event,
    reply,
    identity,
  });
  assert.equal(receipt.message_id, "platform-1");
  assert.equal(receipt.operation.unitId, "unit-1");
  assert.equal(receipt.operation.attemptId, "attempt-1");
  assert.equal(receipt.operation.requestId, identity.requestId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].reply.text, "你好");
  assert.deepEqual(calls[0].reply.faces, ["14"]);
  assert.deepEqual(calls[0].reply.images, ["data:image/png;base64,AA=="]);
  assert.deepEqual(calls[0].reply.expressionUnit, {
    planId: "plan-1",
    ordinal: 0,
    kind: "text",
  });

  // 同一 unit/attempt 的请求标识稳定，重试不会换 requestId 冒充新操作。
  const same = resolveOperationIdentity({
    unitId: "unit-1",
    attemptId: "attempt-1",
  });
  assert.equal(same.requestId, identity.requestId);
  const requestA = buildGatewayOperationRequest({
    op: "message.send",
    event,
    payload: { segments: [{ kind: "text", text: "hi" }] },
    identity,
  });
  const requestB = buildGatewayOperationRequest({
    op: "message.send",
    event,
    payload: { segments: [{ kind: "text", text: "hi" }] },
    identity,
  });
  assert.equal(requestA.requestId, requestB.requestId);
  assert.equal(requestA.accountId, "onebot");
  assert.deepEqual(requestA.target, { type: "private", id: "10001" });

  const noIdAdapter = {
    async send() {
      return { status: "sent" };
    },
  };
  await assert.rejects(
    () => sendGatewayReply({ adapter: noIdAdapter, event, reply: { text: "x" } }),
    (error) =>
      error.code === "ONEBOT_PLATFORM_MESSAGE_ID_MISSING" &&
      error.confirmedNotExecuted === false,
  );

  const unknownAdapter = {
    async send() {
      throw new Error("timeout");
    },
  };
  await assert.rejects(
    () => sendGatewayReply({ adapter: unknownAdapter, event, reply: { text: "x" } }),
    (error) =>
      error.code === "timeout" && error.confirmedNotExecuted === false,
  );

  const deniedAdapter = {
    async send() {
      throw Object.assign(new Error("denied"), {
        code: "SEND_DENIED",
        category: "permission",
      });
    },
  };
  await assert.rejects(
    () => sendGatewayReply({ adapter: deniedAdapter, event, reply: { text: "x" } }),
    (error) =>
      error.code === "SEND_DENIED" && error.confirmedNotExecuted === true,
  );
});

test("互动/撤回/typing 统一操作不产生平台消息 ID 也不写历史", async () => {
  const calls = [];
  const adapter = {
    async poke(event, userId) {
      calls.push(["poke", userId]);
    },
    async react(event, messageId, emojiId) {
      calls.push(["react", messageId, emojiId]);
    },
    async recall(event, messageId) {
      calls.push(["recall", messageId]);
    },
    async setInputStatus(event) {
      calls.push(["typing", event.userId]);
      return { status: "ok" };
    },
  };
  const event = groupEvent();
  const identity = resolveOperationIdentity({ unitId: "interaction-1", attemptId: "attempt-1" });

  const poke = await gatewayInteractionOperation({
    adapter,
    event,
    op: "poke.send",
    payload: { userId: "10001" },
    identity,
  });
  const react = await gatewayInteractionOperation({
    adapter,
    event,
    op: "reaction.send",
    payload: { messageId: "message-9", emojiId: "128077" },
    identity,
  });
  const recall = await gatewayInteractionOperation({
    adapter,
    event,
    op: "message.recall",
    payload: { messageId: "message-9" },
    identity,
  });
  const typing = await setGatewayTyping({ adapter, event: privateEvent(), identity });

  for (const execution of [poke, react, recall, typing]) {
    assert.equal(execution.result.status, "sent");
    assert.equal(execution.result.platformId, null);
    assert.equal(execution.result.platformMessageId ?? null, null);
  }
  assert.deepEqual(calls, [
    ["poke", "10001"],
    ["react", "message-9", "128077"],
    ["recall", "message-9"],
    ["typing", "10001"],
  ]);

  const result = buildDeliveryResult({
    units: [
      { unitId: "interaction-1", kind: "poke", status: poke.result.status },
      { unitId: "interaction-2", kind: "reaction", status: react.result.status },
      { unitId: "interaction-3", kind: "recall", status: recall.result.status },
      { unitId: "interaction-4", kind: "typing", status: typing.result.status },
    ],
  });
  assert.equal(result.status, "sent");
  assert.deepEqual(result.sentUnitIds, [
    "interaction-1",
    "interaction-2",
    "interaction-3",
    "interaction-4",
  ]);
  assert.deepEqual(result.unknownUnitIds, []);

  const unsupported = await gatewayInteractionOperation({
    adapter: {},
    event,
    op: "poke.send",
    payload: { userId: "10001" },
  });
  assert.equal(unsupported.result.status, "unsupported");
  assert.equal(unsupported.result.platformId, null);
});
