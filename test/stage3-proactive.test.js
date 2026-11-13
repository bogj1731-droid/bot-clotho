import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Autonomy } from "../src/autonomy.js";
import { ChatExitState } from "../src/chat-exit.js";
import { defaultConfig } from "../src/config.js";
import { FollowUpScheduler } from "../src/follow-up.js";
import { QzonePublisher } from "../src/qzone.js";
import {
  ConversationDeliveryQueue,
  conversationDeliveryKey,
  deliverExpressionPlan,
  deliveryCapabilities,
} from "../src/gateway/delivery.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { Store } from "../src/store.js";
import { routeKey } from "../src/core/keys.js";

const noopLogger = { debug() {}, info() {}, warn() {}, error() {} };

const route = {
  platform: "onebot",
  namespace: "stage3-proactive",
  botAccountId: "fixture-bot",
  conversationType: "private",
  conversationId: "10001",
};

const qzoneRoute = {
  platform: "qzone",
  namespace: "stage3-proactive",
  botAccountId: "fixture-bot",
  conversationType: "qzone_thread",
  conversationId: "feed",
};

const START = new Date("2026-10-19T04:00:00.000Z");

function makeStage3({ config, chat, rhythm, activity, hooks = {}, parent = null, runError = null } = {}) {
  const works = [];
  let current = parent;
  return {
    works,
    rhythm,
    activity,
    currentWork: () => current,
    setCurrent(value) {
      current = value;
    },
    captureWork: () => ({ id: "fixture-origin" }),
    async canLearn() {
      return false;
    },
    async runWork(options, execute) {
      works.push(options);
      if (runError) throw runError;
      const scope = {
        origin: parent?.origin ?? { mode: "normal" },
        config,
        signal: undefined,
        context: {},
        debugToken: null,
        support: {
          level: "none",
          mode: "normal",
          allowHistory: true,
          allowTools: true,
          style: null,
          fallbackText: null,
        },
        async chat(request) {
          if (!chat) throw new Error("unexpected scope.chat");
          return chat(request);
        },
        webSearch: {
          async search() {
            return { results: [] };
          },
          async fetch() {
            return { text: "" };
          },
        },
        beforeSend: hooks.beforeSend ?? (async () => {}),
        beforeSideEffect: hooks.beforeSideEffect ?? (async () => {}),
        beforeCommit: async () => {},
        async canLearn() {
          return false;
        },
      };
      return execute(scope);
    },
  };
}

async function temporaryRoot(t, prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function setupFollowUp(t) {
  const root = await temporaryRoot(t, "stage3-proactive-followup-");
  const state = await new ChatExitState({ root, logger: noopLogger }).init();
  const store = await new Store(root).init();
  const target = {
    id: `stage3-followup-${Date.now()}-${Math.random()}`,
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "10001",
    text: "晚安",
    timestamp: Date.now(),
    fact: { route },
  };
  await state.markTerminated(target, {
    at: "2026-10-19T12:00:00.000Z",
    followUpAt: "2026-10-19T13:30:00.000Z",
    followUpMinutes: 90,
    followupReason: "等考试结果",
    followupShouldFollowUp: true,
  });
  const registered = await store.ledger.register({
    route,
    platformEventId: `stage3-fixture-${Date.now()}-${Math.random()}`,
    kind: "message",
    direction: "in",
    senderId: "10001",
    text: "晚安",
    segments: [],
    occurredAt: Date.now(),
    receivedAt: Date.now(),
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage3-fixture",
    sequence: 1,
    metadata: {},
  });
  assert.equal(registered.ok, true, registered.message);
  await store.append(routeKey(route), [
    { role: "user", sourceEventIds: [registered.value.eventId] },
  ]);
  return {
    root,
    state,
    store,
    target,
    sourceEventId: registered.value.eventId,
  };
}

function configured() {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "stage3-test-key";
  config.demo = false;
  config.policy.allowedUsers = [];
  return config;
}

function makeAutonomyConfig(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.demo = false;
  config.ai.apiKey = "stage3-test-key";
  config.qzone.enabled = true;
  config.qzone.autoPublish = true;
  config.policy.autoActions = true;
  config.policy.paused = false;
  config.autonomy.enabled = true;
  config.autonomy.intervalMinutes = 60;
  config.autonomy.timezone = "Asia/Shanghai";
  config.autonomy.quietHours = { start: 23, end: 8 };
  return {
    ...config,
    ...overrides,
    ai: { ...config.ai, ...(overrides.ai ?? {}) },
    qzone: { ...config.qzone, ...(overrides.qzone ?? {}) },
    policy: { ...config.policy, ...(overrides.policy ?? {}) },
    autonomy: { ...config.autonomy, ...(overrides.autonomy ?? {}) },
  };
}

async function writeSchedule(root) {
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(
    path.join(root, "data", "autonomy.json"),
    `${JSON.stringify({
      version: 1,
      intervalMinutes: 60,
      nextAt: new Date(START.getTime() + 60 * 60_000).toISOString(),
      quietDeferred: false,
      lastRunAt: null,
      lastAttemptAt: null,
      lastStatus: "scheduled",
      lastError: null,
      lastResult: null,
    }, null, 2)}\n`,
  );
}

async function dueAutonomy(t, { stage3, route: trustedRoute = null, config = makeAutonomyConfig(), hooks = {} } = {}) {
  const root = await temporaryRoot(t, "stage3-proactive-autonomy-");
  await writeSchedule(root);
  let clock = new Date(START);
  const chatCalls = [];
  const publishCalls = [];
  const autonomy = new Autonomy({
    root,
    getConfig: () => config,
    qzone: {
      async publish(text, options) {
        publishCalls.push({ text, options });
        return { status: "sent", providerId: "tid-stage3" };
      },
    },
    chat: async () => {
      throw new Error("legacy chat must not run when stage3 is injected");
    },
    weather: async () => ({
      description: "多云",
      temperature: 20,
      apparentTemperature: 19,
      humidity: 60,
      windSpeed: 5,
    }),
    stage3,
    route: trustedRoute,
    now: () => new Date(clock),
    logger: noopLogger,
  });
  await autonomy.init();
  await autonomy.start();
  await autonomy.tick();
  t.after(() => autonomy.stop());
  return {
    root,
    autonomy,
    config,
    chatCalls,
    publishCalls,
    advanceToDue() {
      clock = new Date(START.getTime() + 60 * 60_000);
    },
  };
}

test("follow-up send uses one scope.chat, submits a candidate, and claims care once before deliver", async (t) => {
  const { state, store, target, sourceEventId } = await setupFollowUp(t);
  const config = configured();
  const chatCalls = [];
  const order = [];
  const claims = [];
  const stage3 = makeStage3({
    config,
    rhythm: {
      async current() {
        return { ok: true, value: { state: "normal", nextChangeAt: null } };
      },
    },
    activity: {
      async get() {
        return {
          ok: true,
          value: { mode: "normal", care: { state: "unresolved", sources: [sourceEventId] } },
        };
      },
      async claimCare(routeId, options) {
        claims.push({ routeId, options });
        order.push("claim");
        return { ok: true, value: { claimed: true, care: { state: "claimed" } } };
      },
    },
    hooks: {
      async beforeSend() {
        order.push("beforeSend");
      },
    },
    chat: async (request) => {
      chatCalls.push(request);
      return {
        content:
          request.maxTokens === 80
            ? '{"should_send_now":true,"reason":"对方要等考试结果"}'
            : "考试结果出来了吗？",
        reasoningContent: "",
        toolCalls: [],
        rawMessage: { role: "assistant", content: "" },
      };
    },
  });
  const delivered = [];
  const sentTexts = [];
  const scheduler = new FollowUpScheduler({
    getConfig: async () => config,
    state,
    store,
    stage3,
    now: () => new Date("2026-10-19T13:31:00.000Z"),
    random: () => 0,
    logger: noopLogger,
    readGate: {
      access: async () => ({ route }),
      captureSnapshot: async () => ({ sources: [], keys: [] }),
      snapshotIsCurrent: async () => true,
    },
    activity: { noteBot: async () => {} },
    chat: async () => {
      throw new Error("legacy follow-up chat must not run with stage3");
    },
    deliver: async (deliveryEvent, reply, options) => {
      order.push("deliver");
      delivered.push({ deliveryEvent, reply, options });
      return deliverExpressionPlan({
        queue: new ConversationDeliveryQueue(),
        key: conversationDeliveryKey(deliveryEvent),
        event: deliveryEvent,
        reply,
        plan: options.plan,
        capabilities: deliveryCapabilities(deliveryEvent.channel),
        send: async (target, unitReply) => {
          sentTexts.push(unitReply.text);
          return { message_id: "followup-platform-1" };
        },
        journal: new DeliveryRepository(store.storage),
        routeId: routeKey(route),
        sourceEventIds: [sourceEventId],
        inputVersion: options.inputVersion,
        accessVersion: options.accessVersion,
      });
    },
  });

  const first = await scheduler.tick();
  assert.equal(first.processed, 1);
  assert.equal(chatCalls.length, 1);
  assert.equal(chatCalls[0].maxTokens, 120);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].reply.text, "考试结果出来了吗？");
  assert.ok(delivered[0].options?.plan, "FollowUp 必须交给 gateway 显式计划");
  assert.equal(delivered[0].options.plan.units.length, 1);
  assert.equal(delivered[0].options.plan.units[0].kind, "text");
  assert.equal(delivered[0].options.plan.routeId, routeKey(route));
  assert.deepEqual(delivered[0].options.sourceEventIds, [sourceEventId]);
  assert.equal(stage3.works.length, 1);
  assert.equal(stage3.works[0].type, "followup");
  assert.deepEqual(stage3.works[0].route, route);
  assert.deepEqual(stage3.works[0].sourceEventIds, [sourceEventId]);
  assert.equal(stage3.works[0].joinExisting, false);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].routeId, routeKey(route));
  assert.deepEqual(claims[0].options.validSourceKeys, [sourceEventId]);
  assert.deepEqual(order, ["beforeSend", "claim", "deliver"]);
  const entry = await state.getEntry(target);
  assert.equal(entry.followUpStatus, "sent");
  const history = await store.history(routeKey(route));
  assert.equal(history.at(-1).role, "assistant");
  assert.equal(history.at(-1).content, "考试结果出来了吗？");
  assert.deepEqual(sentTexts, ["考试结果出来了吗？"]);
  const sentRow = store.storage.main
    .prepare("SELECT unit_id FROM store_history ORDER BY id DESC LIMIT 1")
    .get();
  assert.equal(typeof sentRow.unit_id, "string");
  assert.equal(
    store.storage.main
      .prepare("SELECT status FROM delivery_units WHERE id = ?")
      .get(sentRow.unit_id).status,
    "sent",
  );
});

test("follow-up unknown delivery settles unknown without retrying or writing history", async (t) => {
  const { state, store, target } = await setupFollowUp(t);
  const config = configured();
  const stage3 = makeStage3({
    config,
    chat: async (request) => ({
      content:
        request.maxTokens === 80
          ? '{"should_send_now":true,"reason":"适合回访"}'
          : "在忙吗？",
      reasoningContent: "",
      toolCalls: [],
      rawMessage: { role: "assistant", content: "" },
    }),
  });
  let delivered = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => config,
    state,
    store,
    stage3,
    now: () => new Date("2026-10-19T13:31:00.000Z"),
    random: () => 0,
    logger: noopLogger,
    readGate: {
      access: async () => ({ route }),
      captureSnapshot: async () => ({ sources: [], keys: [] }),
      snapshotIsCurrent: async () => true,
    },
    activity: { noteBot: async () => {} },
    chat: async () => {
      throw new Error("legacy chat must not run");
    },
    deliver: async () => {
      delivered += 1;
      return { status: "unknown" };
    },
  });

  const first = await scheduler.tick();
  assert.equal(first.processed, 1);
  assert.equal(first.results[0].status, "unknown");
  assert.equal(first.results[0].reason, "send_unknown");
  assert.equal(delivered, 1);
  assert.equal(stage3.works.length, 1);
  const entry = await state.getEntry(target);
  assert.equal(entry.followUpStatus, "unknown");
  assert.equal(entry.nextAttemptAt, null);
  const history = await store.history(routeKey(route));
  assert.equal(history.filter((row) => row.role === "assistant").length, 0);
  const second = await scheduler.tick();
  assert.equal(second.processed, 0);
  assert.equal(delivered, 1);
});

test("follow-up rhythm sleep skips locally before submitting any candidate", async (t) => {
  const { state, store, target } = await setupFollowUp(t);
  const config = configured();
  const stage3 = makeStage3({
    config,
    rhythm: {
      async current() {
        return { ok: true, value: { state: "sleep", nextChangeAt: "2026-10-20T00:00:00.000Z" } };
      },
    },
    chat: async () => {
      throw new Error("sleep must not generate");
    },
  });
  let delivered = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => config,
    state,
    store,
    stage3,
    now: () => new Date("2026-10-19T13:31:00.000Z"),
    random: () => 0,
    logger: noopLogger,
    chat: async () => {
      throw new Error("legacy chat must not run");
    },
    deliver: async () => {
      delivered += 1;
      return { status: "sent" };
    },
  });

  const result = await scheduler.tick();
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "skipped");
  assert.equal(result.results[0].reason, "rhythm_sleep");
  assert.equal(stage3.works.length, 0);
  assert.equal(delivered, 0);
  const entry = await state.getEntry(target);
  assert.equal(entry.followUpStatus, "skipped");
  assert.equal(entry.nextAttemptAt, null);
  assert.equal(entry.lastError, "rhythm_sleep");
  // 睡眠跳过不移动已固定窗口、也不产生新的重试时间。
  assert.equal(entry.followUpAt, "2026-10-19T13:30:00.000Z");
});

test("follow-up legacy needs_time expires locally with zero model calls", async (t) => {
  const { state, store, target } = await setupFollowUp(t);
  await state.markTerminated(target, {
    at: "2026-10-19T12:00:00.000Z",
    followUpStatus: "needs_time",
  });
  const [entry] = await state.needsTimeFollowUps();
  const key = entry.key;
  const config = configured();
  const calls = [];
  const stage3 = makeStage3({
    config,
    chat: async (request) => {
      calls.push(request);
      throw new Error("legacy needs_time 不应调用模型");
    },
  });
  const scheduler = new FollowUpScheduler({
    getConfig: async () => config,
    state,
    store,
    stage3,
    now: () => new Date("2026-10-19T12:01:00.000Z"),
    logger: noopLogger,
    chat: async () => {
      throw new Error("legacy time-resolution chat must not run");
    },
    deliver: async () => {
      throw new Error("time resolution must not deliver");
    },
  });

  const result = await scheduler.resolvePendingTimes();
  assert.deepEqual(result, { expired: 1 });
  assert.equal(calls.length, 0);
  assert.equal(stage3.works.length, 0);
  const after = await state.getEntryByKey(key);
  assert.equal(after.followUpStatus, "expired");
  assert.equal(after.nextAttemptAt, null);
  assert.equal(after.followUpAt, null);
  assert.equal(after.lastError, "legacy_needs_time_no_local_time");
});

test("follow-up skips a resolved care source before spending AI", async (t) => {
  const { state, store, target } = await setupFollowUp(t);
  const config = configured();
  let chatCalls = 0;
  let claimCalls = 0;
  const stage3 = makeStage3({
    config,
    activity: {
      async get() {
        return {
          ok: true,
          value: { mode: "normal", care: { state: "resolved", sources: [] } },
        };
      },
      async claimCare() {
        claimCalls += 1;
        return { ok: true, value: { claimed: true } };
      },
    },
    chat: async () => {
      chatCalls += 1;
      return { content: "不该生成" };
    },
  });
  const scheduler = new FollowUpScheduler({
    getConfig: async () => config,
    state,
    store,
    stage3,
    now: () => new Date("2026-10-19T13:31:00.000Z"),
    logger: noopLogger,
    chat: async () => {
      throw new Error("legacy chat must not run");
    },
    deliver: async () => {
      throw new Error("resolved care must not deliver");
    },
  });

  const result = await scheduler.tick();
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "skipped");
  assert.equal(result.results[0].reason, "care_resolved");
  assert.equal(chatCalls, 0);
  assert.equal(claimCalls, 0);
  assert.equal(stage3.works.length, 0);
});

test("follow-up stage3 rejection skips and never falls back to legacy chat", async (t) => {
  const { state, store, target } = await setupFollowUp(t);
  const config = configured();
  const rejected = Object.assign(new Error("blocked by action gate"), {
    code: "STAGE3_BLOCKED",
  });
  const stage3 = makeStage3({ config, runError: rejected });
  let delivered = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => config,
    state,
    store,
    stage3,
    now: () => new Date("2026-10-19T13:31:00.000Z"),
    random: () => 0,
    logger: noopLogger,
    chat: async () => {
      throw new Error("legacy chat must not run");
    },
    deliver: async () => {
      delivered += 1;
      return { status: "sent" };
    },
  });

  const result = await scheduler.tick();
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "skipped");
  assert.equal(result.results[0].reason, "stage3_blocked");
  assert.equal(delivered, 0);
  const entry = await state.getEntry(target);
  assert.equal(entry.followUpStatus, "skipped");
});

test("autonomy blocks before AI when stage3 is injected without a trusted route", async (t) => {
  const stage3 = makeStage3({ config: makeAutonomyConfig() });
  const fixture = await dueAutonomy(t, { stage3, route: null });
  fixture.advanceToDue();
  const result = await fixture.autonomy.tick();
  assert.equal(result.blocked, true);
  assert.equal(result.reason, "STAGE3_NO_ROUTE");
  assert.equal(stage3.works.length, 0);
  assert.equal(fixture.publishCalls.length, 0);
  const saved = JSON.parse(
    await (await import("node:fs/promises")).readFile(
      path.join(fixture.root, "data", "autonomy.json"),
      "utf8",
    ),
  );
  assert.equal(saved.lastStatus, "blocked");
  assert.match(saved.lastError, /STAGE3_NO_ROUTE/);
});

test("autonomy rhythm sleep defers before runWork and before generation", async (t) => {
  const config = makeAutonomyConfig();
  const stage3 = makeStage3({
    config,
    rhythm: {
      async current() {
        return { ok: true, value: { state: "sleep", nextChangeAt: null } };
      },
    },
  });
  const fixture = await dueAutonomy(t, { stage3, route, config });
  fixture.advanceToDue();
  const result = await fixture.autonomy.tick();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "rhythm_sleep");
  assert.equal(stage3.works.length, 0);
  assert.equal(fixture.publishCalls.length, 0);
  const saved = JSON.parse(
    await (await import("node:fs/promises")).readFile(
      path.join(fixture.root, "data", "autonomy.json"),
      "utf8",
    ),
  );
  assert.equal(saved.lastStatus, "rhythm_sleep");
});

test("autonomy generates through scope.chat and submits one shared candidate", async (t) => {
  const config = makeAutonomyConfig();
  const chatCalls = [];
  const stage3 = makeStage3({
    config,
    rhythm: {
      async current() {
        return { ok: true, value: { state: "normal", nextChangeAt: null } };
      },
    },
    activity: {
      async get() {
        return { ok: true, value: { mode: "normal", care: null } };
      },
    },
    chat: async (request) => {
      chatCalls.push(request);
      return { content: "今天风很轻，记得喝水。" };
    },
  });
  const fixture = await dueAutonomy(t, { stage3, route, config });
  fixture.advanceToDue();
  const result = await fixture.autonomy.tick();
  assert.equal(result.attempted, true);
  assert.equal(chatCalls.length, 1);
  assert.equal(stage3.works.length, 1);
  assert.deepEqual(stage3.works[0], {
    type: "autonomy",
    route,
    sourceEventIds: [],
    dedupeKey: `autonomy:${routeKey(route)}:${new Date(START.getTime() + 60 * 60_000).toISOString()}`,
    joinExisting: false,
  });
  assert.equal(fixture.publishCalls.length, 1);
  assert.equal(fixture.publishCalls[0].text, "今天风很轻，记得喝水。");
  assert.equal(fixture.publishCalls[0].options.route, route);
  assert.equal(result.result.status, "sent");
});

test("autonomy takeover and beforeSend rejection stop publishing after generation", async (t) => {
  const config = makeAutonomyConfig();
  const stage3 = makeStage3({
    config,
    rhythm: {
      async current() {
        return { ok: true, value: { state: "normal", nextChangeAt: null } };
      },
    },
    activity: {
      async get() {
        return { ok: true, value: { mode: "takeover", care: null } };
      },
    },
    chat: async () => ({ content: "被接管时不应发布。" }),
  });
  const fixture = await dueAutonomy(t, { stage3, route, config });
  fixture.advanceToDue();
  const result = await fixture.autonomy.tick();
  assert.equal(result.skipped, true);
  assert.equal(result.reason, "takeover");
  assert.equal(fixture.publishCalls.length, 0);
  const saved = JSON.parse(
    await (await import("node:fs/promises")).readFile(
      path.join(fixture.root, "data", "autonomy.json"),
      "utf8",
    ),
  );
  assert.equal(saved.lastStatus, "cancelled");

  const gateStage3 = makeStage3({
    config,
    rhythm: {
      async current() {
        return { ok: true, value: { state: "normal", nextChangeAt: null } };
      },
    },
    activity: {
      async get() {
        return { ok: true, value: { mode: "normal", care: null } };
      },
    },
    hooks: {
      async beforeSend() {
        throw Object.assign(new Error("source changed"), { code: "STAGE3_STALE" });
      },
    },
    chat: async () => ({ content: "发送前应被拒绝。" }),
  });
  const gated = await dueAutonomy(t, { stage3: gateStage3, route, config });
  gated.advanceToDue();
  const gatedResult = await gated.autonomy.tick();
  assert.equal(gatedResult.skipped, true);
  assert.equal(gatedResult.reason, "stage3_stale");
  assert.equal(gated.publishCalls.length, 0);
});

test("qzone publish runs through one stage3 scope and keeps the outbox route", async (t) => {
  const root = await temporaryRoot(t, "stage3-proactive-qzone-");
  const onebot = {
    calls: [],
    async call(action, params) {
      this.calls.push({ action, params });
      return { data: { tid: "tid-stage3" } };
    },
  };
  const stage3 = makeStage3({ config: {} });
  const publisher = new QzonePublisher({
    root,
    getConfig: () => ({
      qzone: { enabled: true, autoPublish: true, ugc_right: 1 },
      policy: { autoActions: true, paused: false, maxActionsPerHour: 6 },
    }),
    onebot,
    stage3,
    route: qzoneRoute,
  });

  const result = await publisher.publish("统一工作门发布", {
    sourceKeys: ["source:one"],
    sourceEventIds: ["event:one"],
  });
  assert.equal(result.status, "sent");
  assert.equal(onebot.calls.length, 1);
  assert.equal(stage3.works.length, 1);
  assert.equal(stage3.works[0].type, "qzone_publish");
  assert.deepEqual(stage3.works[0].route, qzoneRoute);
  assert.deepEqual(stage3.works[0].sourceKeys, ["source:one"]);
  assert.deepEqual(stage3.works[0].sourceEventIds, ["event:one"]);
  assert.equal(stage3.works[0].joinExisting, false);
  const stored = JSON.parse(
    await (await import("node:fs/promises")).readFile(
      path.join(root, "data", "qzone-outbox.json"),
      "utf8",
    ),
  );
  assert.equal(stored.items[0].state, "sent");
  assert.equal(stored.items[0].routeId, routeKey(qzoneRoute));
});

test("qzone beforeSideEffect rejection blocks without calling OneBot", async (t) => {
  const root = await temporaryRoot(t, "stage3-proactive-qzone-gate-");
  const onebot = {
    calls: [],
    async call(action, params) {
      this.calls.push({ action, params });
      return { data: { tid: "unexpected" } };
    },
  };
  const stage3 = makeStage3({
    config: {},
    hooks: {
      async beforeSideEffect() {
        throw Object.assign(new Error("access revoked"), { code: "STAGE3_STALE" });
      },
    },
  });
  const publisher = new QzonePublisher({
    root,
    getConfig: () => ({
      qzone: { enabled: true, autoPublish: true, ugc_right: 1 },
      policy: { autoActions: true, paused: false, maxActionsPerHour: 6 },
    }),
    onebot,
    stage3,
    route: qzoneRoute,
  });

  const result = await publisher.publish("发送门拒绝");
  assert.equal(result.status, "blocked");
  assert.equal(result.reason, "stage3_stale");
  assert.equal(onebot.calls.length, 0);
  const stored = JSON.parse(
    await (await import("node:fs/promises")).readFile(
      path.join(root, "data", "qzone-outbox.json"),
      "utf8",
    ),
  );
  assert.equal(stored.items[0].state, "blocked");
});

test("qzone explicit tool side effect joins the parent scope and missing route never sends", async (t) => {
  const root = await temporaryRoot(t, "stage3-proactive-qzone-join-");
  const onebot = {
    calls: [],
    async call(action, params) {
      this.calls.push({ action, params });
      return { data: { tid: "tid-join" } };
    },
  };
  const parent = { route: qzoneRoute, origin: { mode: "debug" } };
  const stage3 = makeStage3({ config: {}, parent });
  const publisher = new QzonePublisher({
    root,
    getConfig: () => ({
      qzone: { enabled: true, autoPublish: true, ugc_right: 1 },
      policy: { autoActions: true, paused: false, maxActionsPerHour: 6 },
    }),
    onebot,
    stage3,
  });

  const joined = await publisher.publish("父工具副作用");
  assert.equal(joined.status, "sent");
  assert.equal(stage3.works[0].joinExisting, true);
  assert.deepEqual(stage3.works[0].route, qzoneRoute);
  assert.deepEqual(stage3.works[0].origin, { mode: "debug" });
  assert.equal(onebot.calls.length, 1);

  const missingRoot = await temporaryRoot(t, "stage3-proactive-qzone-missing-");
  const missingOnebot = { calls: [], async call() { this.calls.push(1); } };
  const missingStage3 = makeStage3({ config: {} });
  const missing = new QzonePublisher({
    root: missingRoot,
    getConfig: () => ({
      qzone: { enabled: true, autoPublish: true, ugc_right: 1 },
      policy: { autoActions: true, paused: false, maxActionsPerHour: 6 },
    }),
    onebot: missingOnebot,
    stage3: missingStage3,
  });
  const skipped = await missing.publish("没有可信 route");
  assert.equal(skipped.status, "blocked");
  assert.equal(skipped.reason, "stage3_no_route");
  assert.equal(missingStage3.works.length, 0);
  assert.equal(missingOnebot.calls.length, 0);
});
