import test from "node:test";
import assert from "node:assert/strict";
import { createConversationCoordinator } from "../src/conversation/coordinator.js";
import { reviewDraft } from "../src/chat/review.js";

function makeEvent(id, text = "hello") {
  return {
    id,
    channel: "onebot",
    scope: "private",
    conversationId: "user-1",
    userId: "user-1",
    text,
    sourceEventIds: [id],
    fact: {
      route: {
        platform: "onebot",
        namespace: "default",
        botAccountId: "bot-1",
        conversationType: "private",
        conversationId: "user-1",
      },
    },
  };
}

function cancelledError() {
  const error = new Error("本轮已取消");
  error.name = "BatchCancelledError";
  error.code = "CANCELLED";
  return error;
}

function makeHarness(overrides = {}) {
  const log = {
    prepare: 0,
    generate: 0,
    plan: 0,
    deliver: 0,
    commit: [],
    apply: 0,
    actions: 0,
    order: [],
  };
  const preparedPlanInput = {
    access: { purpose: "chat" },
    sourceEventIds: ["e1"],
    inputVersion: 1,
    accessVersion: 1,
    maxUnits: 1,
    route: {
      platform: "onebot",
      namespace: "default",
      botAccountId: "bot-1",
      conversationType: "private",
      conversationId: "user-1",
    },
  };
  const sendResult = {
    status: "sent",
    sentUnits: [{ kind: "text", unitId: "u1", ordinal: 0, text: "hi" }],
  };
  const coordinator = createConversationCoordinator({
    getConfig: () => ({
      gateway: {},
      chat: { qualityMode: "cost" },
      policy: {},
    }),
    prepare: async (request, ctx) => {
      log.prepare += 1;
      log.order.push("prepare");
      if (overrides.prepare) return overrides.prepare(request, ctx);
      return {
        context: { messages: [], expiresAt: null },
        planInput: { ...preparedPlanInput, sourceEventIds: [request.event.id] },
      };
    },
    engine: {
      generate: async (request) => {
        log.generate += 1;
        log.order.push("generate");
        if (overrides.generate) return overrides.generate(request, log);
        return { kind: "reply", reply: { text: "hi" } };
      },
    },
    review: overrides.review ?? null,
    planner: (args) => {
      log.plan += 1;
      log.order.push("plan");
      if (overrides.planner) return overrides.planner(args, log);
      return {
        planId: "plan-1",
        units: [
          { unitId: "u1", ordinal: 0, kind: "text", payload: { text: args.text } },
        ],
        expiresAt: Date.now() + 60000,
      };
    },
    deliver: async (payload) => {
      log.deliver += 1;
      log.order.push("deliver");
      if (overrides.deliver) return overrides.deliver(payload, log);
      payload.onBeforeSend();
      return sendResult;
    },
    commit: async (payload) => {
      log.commit.push(payload);
      log.order.push("commit");
      if (overrides.commit) return overrides.commit(payload, log);
      return true;
    },
    applyCandidates:
      overrides.applyCandidates ??
      (async () => {
        log.apply += 1;
        log.order.push("apply");
        return true;
      }),
    executeActions:
      overrides.executeActions ??
      (async () => {
        log.actions += 1;
        log.order.push("actions");
        return true;
      }),
    logger: { warn() {}, error() {} },
  });
  return { coordinator, log };
}

test("normal reply runs one chain and commits only the real sent unit", async () => {
  const { coordinator, log } = makeHarness();
  const result = await coordinator.submit({ event: makeEvent("e1", "hello") });
  assert.equal(result.status, "sent");
  assert.equal(result.turnState, "committed");
  assert.equal(log.prepare, 1);
  assert.equal(log.generate, 1);
  assert.equal(log.plan, 1);
  assert.equal(log.deliver, 1);
  assert.equal(log.commit.length, 2);
  const unitCommit = log.commit[0];
  assert.equal(unitCommit.delivery.requiresCommit, true);
  assert.equal(unitCommit.commitEachUnit, true);
  assert.equal(unitCommit.delivery.sentUnits[0].unitId, "u1");
  assert.equal(log.commit[1].final, true);
  assert.ok(
    log.order.indexOf("generate") < log.order.indexOf("plan") &&
      log.order.indexOf("plan") < log.order.indexOf("deliver") &&
      log.order.indexOf("deliver") < log.order.indexOf("commit"),
  );
});

test("new non-explicit input cancels an unsent generating turn without commit", async () => {
  let firstStarted;
  const started = new Promise((resolve) => {
    firstStarted = resolve;
  });
  let generationCalls = 0;
  const { coordinator, log } = makeHarness({
    generate: (request) => {
      generationCalls += 1;
      if (generationCalls === 1) {
        firstStarted();
        return new Promise((resolve, reject) => {
          request.signal.addEventListener(
            "abort",
            () => reject(cancelledError()),
            { once: true },
          );
        });
      }
      return { kind: "reply", reply: { text: "second" } };
    },
  });
  const firstPromise = coordinator.submit({ event: makeEvent("e1", "first") });
  await started;
  const secondPromise = coordinator.submit({ event: makeEvent("e2", "second") });
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.status, "cancelled");
  assert.equal(first.sentUnits.length, 0);
  assert.equal(second.status, "sent");
  assert.equal(log.deliver, 1);
  assert.equal(log.commit.length, 2);
  assert.equal(
    log.commit.some((call) => call.request.event.id === "e1"),
    false,
    "cancelled unsent turn must not commit user or assistant facts",
  );
  assert.equal(
    log.order.filter((item) => item === "deliver").length,
    1,
  );
});

test("generation timeout and expired plan do not send or regenerate", async () => {
  const timeoutHarness = makeHarness({
    generate: async () => ({
      kind: "failed",
      failure: { code: "generation_timeout", message: "timeout" },
    }),
  });
  const timeout = await timeoutHarness.coordinator.submit({
    event: makeEvent("timeout-1"),
  });
  assert.equal(timeout.status, "expired");
  assert.equal(timeout.reason, "generation_timeout");
  assert.equal(timeoutHarness.log.generate, 1);
  assert.equal(timeoutHarness.log.deliver, 0);
  assert.equal(timeoutHarness.log.commit.length, 1);
  assert.equal(timeoutHarness.log.commit[0].assistantText, null);

  const planHarness = makeHarness({
    planner: () => ({
      planId: "expired-plan",
      units: [{ unitId: "u1", ordinal: 0, kind: "text", payload: { text: "hi" } }],
      expiresAt: 1,
    }),
  });
  const expired = await planHarness.coordinator.submit({
    event: makeEvent("expired-1"),
  });
  assert.equal(expired.status, "expired");
  assert.equal(expired.reason, "plan_expired");
  assert.equal(planHarness.log.generate, 1);
  assert.equal(planHarness.log.deliver, 0);
  assert.equal(planHarness.log.commit.length, 1);
});

test("duplicate event submission does not generate, send, or commit twice", async () => {
  const { coordinator, log } = makeHarness();
  const event = makeEvent("dup-1");
  const first = await coordinator.submit({ event });
  const second = await coordinator.submit({ event });
  const third = await coordinator.submit({ event: makeEvent("dup-1") });
  assert.equal(first.status, "sent");
  assert.equal(second.duplicate, true);
  assert.equal(second.status, "duplicate");
  assert.equal(third.duplicate, true);
  assert.equal(log.prepare, 1);
  assert.equal(log.generate, 1);
  assert.equal(log.deliver, 1);
  assert.equal(log.commit.length, 2);
});

test("unknown delivery commits only real sent units and is never retried as success", async () => {
  const { coordinator, log } = makeHarness({
    deliver: async (payload) => {
      payload.onBeforeSend();
      return {
        status: "unknown",
        reason: "transport_unknown",
        sentUnits: [{ kind: "text", unitId: "u1", ordinal: 0, text: "part" }],
      };
    },
  });
  const event = makeEvent("unknown-1");
  const result = await coordinator.submit({ event });
  assert.equal(result.status, "unknown");
  assert.equal(result.turnState, "unknown");
  assert.equal(result.retryable, false);
  assert.equal(log.deliver, 1);
  assert.equal(log.commit.length, 2);
  assert.equal(log.commit[0].delivery.sentUnits[0].unitId, "u1");
  const again = await coordinator.submit({ event });
  assert.equal(again.duplicate, true);
  assert.equal(log.deliver, 1);
  assert.equal(log.commit.length, 2);

  const failedHarness = makeHarness({
    deliver: async () => ({
      status: "failed",
      reason: "send_failed",
      sentUnits: [],
    }),
  });
  const failed = await failedHarness.coordinator.submit({
    event: makeEvent("failed-1"),
  });
  assert.equal(failed.status, "failed");
  assert.equal(failedHarness.log.commit.length, 1);
  assert.equal(failedHarness.log.commit[0].assistantText, null);
  assert.equal(failedHarness.log.commit[0].final, true);
});

test("tools candidates/actions are applied only after sent delivery and never send themselves", async () => {
  const { coordinator, log } = makeHarness({
    generate: async () => ({
      kind: "reply",
      reply: { text: "done" },
      actions: [{ action: "like", params: { userId: "u1" }, status: "requested" }],
      candidates: { memory: [{ text: "remember me" }], profile: [] },
      toolTrace: [{ name: "like", ok: true }],
    }),
  });
  const result = await coordinator.submit({ event: makeEvent("tools-1") });
  assert.equal(result.status, "sent");
  assert.equal(log.deliver, 1);
  assert.equal(log.apply, 1);
  assert.equal(log.actions, 1);
  assert.ok(log.order.indexOf("deliver") < log.order.indexOf("apply"));
  assert.ok(log.order.indexOf("deliver") < log.order.indexOf("actions"));

  const failedHarness = makeHarness({
    generate: async () => ({
      kind: "reply",
      reply: { text: "done" },
      actions: [{ action: "like", params: { userId: "u1" }, status: "requested" }],
      candidates: { memory: [{ text: "remember me" }], profile: [] },
    }),
    deliver: async (payload) => {
      payload.onBeforeSend();
      return { status: "failed", reason: "send_failed", sentUnits: [] };
    },
  });
  const failed = await failedHarness.coordinator.submit({
    event: makeEvent("tools-2"),
  });
  assert.equal(failed.status, "failed");
  assert.equal(failedHarness.log.apply, 0);
  assert.equal(failedHarness.log.actions, 0);
});

test("review can rewrite or silence the draft without a second generation", async () => {
  const rewriteHarness = makeHarness({
    review: async () => ({ text: "reviewed" }),
  });
  const rewritten = await rewriteHarness.coordinator.submit({
    event: makeEvent("review-1"),
  });
  assert.equal(rewritten.status, "sent");
  assert.equal(rewriteHarness.log.generate, 1);
  assert.equal(rewriteHarness.log.plan, 1);
  assert.equal(
    rewriteHarness.log.plan,
    1,
    "review must not trigger a second generation",
  );

  const silentHarness = makeHarness({
    review: async () => ({ silent: true, reason: "review_silent" }),
  });
  const silent = await silentHarness.coordinator.submit({
    event: makeEvent("review-2"),
  });
  assert.equal(silent.status, "silent");
  assert.equal(silentHarness.log.generate, 1);
  assert.equal(silentHarness.log.plan, 0);
  assert.equal(silentHarness.log.deliver, 0);
  assert.equal(silentHarness.log.commit.length, 1);
});

test("explicit acknowledgement supplements the active turn instead of cancelling", async () => {
  let releaseGenerate;
  const gate = new Promise((resolve) => {
    releaseGenerate = resolve;
  });
  let firstStartedResolve;
  const firstStarted = new Promise((resolve) => {
    firstStartedResolve = resolve;
  });
  const { coordinator, log } = makeHarness({
    generate: async () => {
      firstStartedResolve();
      await gate;
      return { kind: "reply", reply: { text: "hi" } };
    },
  });
  const firstPromise = coordinator.submit({ event: makeEvent("ack-1", "hello") });
  await firstStarted;
  const ack = await coordinator.submit({
    event: makeEvent("ack-2", "嗯"),
    explicitAck: true,
  });
  assert.equal(ack.status, "supplemented");
  assert.equal(ack.turnState, "generating");
  releaseGenerate();
  const result = await firstPromise;
  assert.equal(result.status, "sent");
  assert.equal(log.generate, 1);
  assert.equal(log.deliver, 1);
});

test("reviewDraft skips in cost mode and falls back to the original draft on failure", async () => {
  let calls = 0;
  const throwingReviewer = async () => {
    calls += 1;
    throw new Error("review unavailable");
  };
  const event = makeEvent("review-cost");
  const costConfig = {
    chat: { qualityMode: "cost" },
    ai: { model: "test-model" },
    conversationState: { enabled: true, judgeTimeoutMs: 1000 },
  };
  const costResult = await reviewDraft({
    reviewer: throwingReviewer,
    conversationState: {},
    event,
    config: costConfig,
    draftText: "draft",
  });
  assert.equal(costResult, null);
  assert.equal(calls, 0);

  const reviewConfig = {
    ...costConfig,
    chat: { qualityMode: "review" },
  };
  const failed = await reviewDraft({
    reviewer: throwingReviewer,
    conversationState: {},
    event,
    config: reviewConfig,
    draftText: "draft",
  });
  assert.equal(failed, null);
  assert.equal(calls, 1);

  const harness = makeHarness({
    review: (outcome, { config, ...rest }) =>
      reviewDraft({
        reviewer: throwingReviewer,
        conversationState: {},
        event: rest.request.event,
        config: { ...config, chat: { qualityMode: "review" }, ai: { model: "m" } },
        draftText: outcome.reply.text,
      }),
  });
  const result = await harness.coordinator.submit({
    event: makeEvent("review-fallback"),
  });
  assert.equal(result.status, "sent");
  assert.equal(result.outcome.reply.text, "hi");
  assert.equal(harness.log.generate, 1);
  assert.equal(harness.log.plan, 1);
});
