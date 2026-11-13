import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ChatExitState } from "../src/chat-exit.js";
import { defaultConfig } from "../src/config.js";
import {
  FollowUpScheduler,
  deferFollowUpAt,
} from "../src/follow-up.js";
import { ScenarioScheduler } from "../src/hub/scenarios/scenario-scheduler.js";
import { Store } from "../src/store.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { routeKey } from "../src/core/keys.js";

const logger = { debug() {}, info() {}, warn() {}, error() {} };

const route = {
  platform: "onebot",
  namespace: "follow-up-window",
  botAccountId: "fixture-bot",
  conversationType: "private",
  conversationId: "10001",
};

function event(overrides = {}) {
  return {
    id: `window-${Math.random()}`,
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "10001",
    text: "晚安",
    timestamp: Date.now(),
    fact: { route },
    ...overrides,
  };
}

function configured(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "window-test-key";
  config.demo = false;
  config.policy.allowedUsers = [];
  config.policy.paused = false;
  return {
    ...config,
    ...overrides,
    ai: { ...config.ai, ...(overrides.ai ?? {}) },
    policy: { ...config.policy, ...(overrides.policy ?? {}) },
    followUp: {
      ...config.followUp,
      ...(overrides.followUp ?? {}),
      quietHours: {
        ...config.followUp.quietHours,
        ...(overrides.followUp?.quietHours ?? {}),
      },
    },
  };
}

async function setup(t) {
  const root = await mkdtemp(path.join(tmpdir(), "xiaoyu-follow-up-window-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = await new ChatExitState({ root, logger }).init();
  const store = await new Store(root).init();
  t.after(() => store.close());
  return { root, state, store };
}

async function sentUnitFixture(store, text) {
  const delivery = new DeliveryRepository(store.storage);
  const registered = await delivery.ensureRoute(route);
  assert.equal(registered.ok, true, registered.message);
  const created = await delivery.createPlan({
    routeId: routeKey(route),
    units: [{ kind: "text", payload: { text } }],
  });
  assert.equal(created.ok, true, created.message);
  const unitId = created.value.unitIds[0];
  assert.equal((await delivery.begin(unitId)).ok, true);
  assert.equal(
    (
      await delivery.recordSent(unitId, {
        platformMessageId: `window-out-${Math.random()}`,
      })
    ).ok,
    true,
  );
  return unitId;
}

async function schedule(state, { at, dueAt, expiresAt, provenance = null, overrides = {} }) {
  const target = event(overrides);
  await state.markTerminated(target, {
    at,
    followUpAt: dueAt,
    expiresAt,
    followUpMinutes: 30,
    followupReason: "等消息",
    followupShouldFollowUp: true,
    followUpStatus: "scheduled",
    ...(provenance ? { provenance } : {}),
  });
  return target;
}

test("creation-time quiet deferral is one-shot and the window never slides", () => {
  const quiet = { start: 23, end: 8 };
  const deferred = deferFollowUpAt(
    Date.parse("2026-10-19T15:30:00.000Z"), // 23:30 Asia/Shanghai
    { quietHours: quiet, timezone: "Asia/Shanghai" },
  );
  assert.equal(deferred.toISOString(), "2026-10-20T00:00:00.000Z"); // 08:00 local
  const daytime = deferFollowUpAt(
    Date.parse("2026-10-19T04:00:00.000Z"),
    { quietHours: quiet, timezone: "Asia/Shanghai" },
  );
  assert.equal(daytime.toISOString(), "2026-10-19T04:00:00.000Z");
});

test("expired fixed window is skipped locally without calling the model", async (t) => {
  const { state, store } = await setup(t);
  const target = await schedule(state, {
    at: "2026-10-19T03:00:00.000Z",
    dueAt: "2026-10-19T04:00:00.000Z",
    expiresAt: "2026-10-19T04:30:00.000Z",
  });
  let chatCalls = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => configured(),
    state,
    store,
    chat: async () => {
      chatCalls += 1;
      return { content: "在吗？" };
    },
    deliver: async () => ({ status: "sent" }),
    now: () => new Date("2026-10-19T05:00:00.000Z"),
    readGate: {
      access: async () => ({ route }),
      captureSnapshot: async () => ({ sources: [], keys: [] }),
      snapshotIsCurrent: async () => true,
    },
    activity: { noteBot: async () => {} },
    logger,
  });
  const result = await scheduler.tick();
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "expired");
  assert.equal(chatCalls, 0);
  assert.equal((await state.getEntry(target)).followUpStatus, "expired");
});

test("legacy needs_time and sending states recover locally, never by paying again", async (t) => {
  const { root, state, store } = await setup(t);
  const legacy = event({ conversationId: "10002", userId: "10002" });
  await state.markTerminated(legacy, {
    at: "2026-10-19T03:00:00.000Z",
    followUpStatus: "needs_time",
    lastError: "invalid_followup_minutes",
  });
  let chatCalls = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => configured(),
    state,
    store,
    chat: async () => {
      chatCalls += 1;
      return { content: "在吗？" };
    },
    deliver: async () => ({ status: "sent" }),
    now: () => new Date("2026-10-19T04:00:00.000Z"),
    logger,
  });
  await scheduler.tick();
  assert.equal(chatCalls, 0);
  assert.equal((await state.getEntry(legacy)).followUpStatus, "expired");

  // 旧版本把 sending 写进状态文件；重启后只能变 unknown，不能重发或续命。
  const raw = JSON.parse(
    await readFile(path.join(root, "data", "chat-state.json"), "utf8"),
  );
  const key = JSON.stringify(["onebot", "private", "10003"]);
  const terminatedAt = "2026-10-19T03:30:00.000Z";
  raw.conversations[key] = {
    terminatedAt,
    conversationKey: JSON.stringify(["onebot", "private", "10003", "10003"]),
    route,
    routeId: routeKey(route),
    channel: "onebot",
    scope: "private",
    userId: "10003",
    conversationId: "10003",
    followUpAt: "2026-10-19T04:00:00.000Z",
    followUpMinutes: 30,
    followUpStatus: "sending",
    followupReason: "等消息",
    followupShouldFollowUp: true,
    followUpAttempts: 1,
    lastAttemptAt: "2026-10-19T03:59:00.000Z",
    nextAttemptAt: null,
    sentAt: null,
    lastError: null,
  };
  await writeFile(
    path.join(root, "data", "chat-state.json"),
    JSON.stringify(raw),
  );
  const reloaded = await new ChatExitState({ root, logger }).init();
  const recovered = await reloaded.getEntryByKey(key);
  assert.equal(recovered.followUpStatus, "unknown");
  const due = await reloaded.dueFollowUps(new Date("2026-10-19T04:00:00.000Z"));
  assert.equal(due.length, 0);
});

test("sent follow-up writes one assistant-only unit and records bot activity", async (t) => {
  const { state, store } = await setup(t);
  const target = await schedule(state, {
    at: "2026-10-19T03:00:00.000Z",
    dueAt: "2026-10-19T04:00:00.000Z",
    expiresAt: "2026-10-19T04:30:00.000Z",
  });
  const text = "刚刚说到一半，后来还顺利吗？";
  const unitId = await sentUnitFixture(store, text);
  const noteBot = [];
  let chatCalls = 0;
  let claimedAtModelTime = null;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => configured(),
    state,
    store,
    conversationState: null,
    chat: async () => {
      chatCalls += 1;
      const key = JSON.stringify([
        route.platform,
        route.conversationType,
        route.conversationId,
        route.botAccountId,
      ]);
      claimedAtModelTime = (await state.getEntryByKey(key))?.followUpStatus ?? null;
      return { content: text };
    },
    deliver: async () => ({
      status: "sent",
      sentUnits: [{ kind: "text", unitId, text }],
    }),
    isReady: () => true,
    requireRoute: true,
    now: () => new Date("2026-10-19T04:00:05.000Z"),
    readGate: {
      access: async () => ({ route }),
      captureSnapshot: async () => ({ sources: [], keys: [] }),
      snapshotIsCurrent: async () => true,
    },
    activity: {
      noteBot: async (value) => {
        noteBot.push(value);
      },
    },
    logger,
  });
  const result = await scheduler.tick();
  assert.equal(result.processed, 1);
  assert.equal(result.results[0].status, "sent");
  assert.equal(claimedAtModelTime, "sending");
  assert.equal(chatCalls, 1);
  assert.equal(noteBot.length, 1);
  assert.deepEqual(noteBot[0], { routeId: routeKey(route), unitId });
  const entry = await state.getEntry(target);
  assert.equal(entry.followUpStatus, "sent");
  const history = await store.history(entry.conversationKey);
  const assistants = history.filter((item) => item.role === "assistant");
  assert.equal(assistants.length, 1);
  assert.equal(assistants[0].content, text);
  assert.equal(history.filter((item) => item.role === "user").length, 0);
});

test("unknown delivery stays unknown and is never silently resent", async (t) => {
  const { state, store } = await setup(t);
  const target = await schedule(state, {
    at: "2026-10-19T03:00:00.000Z",
    dueAt: "2026-10-19T04:00:00.000Z",
    expiresAt: "2026-10-19T04:30:00.000Z",
    overrides: { conversationId: "10004", userId: "10004" },
  });
  let chatCalls = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => configured(),
    state,
    store,
    chat: async () => {
      chatCalls += 1;
      return { content: "在吗？" };
    },
    deliver: async () => ({ status: "unknown" }),
    isReady: () => true,
    requireRoute: true,
    now: () => new Date("2026-10-19T04:00:05.000Z"),
    readGate: {
      access: async () => ({ route }),
      captureSnapshot: async () => ({ sources: [], keys: [] }),
      snapshotIsCurrent: async () => true,
    },
    activity: { noteBot: async () => assert.fail("unknown 不能记 bot 活动") },
    logger,
  });
  const first = await scheduler.tick();
  assert.equal(
    first.results[0].status,
    "unknown",
    JSON.stringify(first.results[0]),
  );
  assert.equal((await state.getEntry(target)).followUpStatus, "unknown");
  const second = await scheduler.tick();
  assert.equal(second.processed, 0);
  assert.equal(chatCalls, 1);
});

test("source withdrawal cancels a pending follow-up before its window", async (t) => {
  const { state, store } = await setup(t);
  const target = await schedule(state, {
    at: "2026-10-19T03:00:00.000Z",
    dueAt: "2026-10-19T04:00:00.000Z",
    expiresAt: "2026-10-19T04:30:00.000Z",
    provenance: {
      eventId: "ledger-evt-1",
      sourceEventIds: ["ledger-evt-1"],
      sourceKeys: ["source:fixture-1"],
    },
  });
  let chatCalls = 0;
  const scheduler = new FollowUpScheduler({
    getConfig: async () => configured(),
    state,
    store,
    chat: async () => {
      chatCalls += 1;
      return { content: "在吗？" };
    },
    deliver: async () => ({ status: "sent" }),
    now: () => new Date("2026-10-19T04:00:05.000Z"),
    logger,
  });
  const entry = await state.getEntry(target);
  const cancelled = await scheduler.cancelForSource({
    routeId: entry.routeId,
    eventIds: ["ledger-evt-1"],
    reason: "source_withdrawn",
  });
  assert.equal(cancelled, 1);
  assert.equal((await state.getEntry(target)).followUpStatus, "cancelled");
  const result = await scheduler.tick();
  assert.equal(result.processed, 0);
  assert.equal(chatCalls, 0);
});

test("scenario scheduler is the single tick owner and isolates producer failures", async (t) => {
  let timerCallback = null;
  const cleared = [];
  const calls = [];
  const scheduler = new ScenarioScheduler({
    logger,
    tickMs: 60_000,
    setIntervalImpl: (fn) => {
      timerCallback = fn;
      return { unref() {}, id: "timer-1" };
    },
    clearIntervalImpl: (timer) => {
      cleared.push(timer);
    },
  });
  scheduler.register("follow-up", {
    tick: async () => {
      calls.push("follow-up");
    },
  });
  scheduler.register("idle", {
    tick: async () => {
      calls.push("idle");
      throw new Error("boom");
    },
  });
  await scheduler.start();
  assert.deepEqual(calls.sort(), ["follow-up", "idle"]);
  assert.equal(typeof timerCallback, "function");
  await timerCallback();
  assert.equal(calls.length, 4);
  await scheduler.stop();
  assert.equal(cleared.length, 1);
  assert.equal(scheduler.inspect().length, 2); // 注册保留，可再次 start
});
