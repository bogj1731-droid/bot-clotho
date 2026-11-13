import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../src/config.js";
import { createCapabilityHost } from "../src/extensions/host.js";
import { ActionService } from "../src/hub/actions.js";
import { BudgetService } from "../src/hub/budget.js";
import { createBudgetedChat } from "../src/hub/budgeted-calls.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { LearningRepository } from "../src/learning/repository.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import {
  USER_UNDERSTANDING_DEFAULTS,
  UserUnderstanding,
} from "../src/user-understanding.js";

const TMP_ROOT = fileURLToPath(
  new URL(
    "../.harness/stage4-implementation/FINAL-FIXES/tmp/ff-",
    import.meta.url,
  ),
);
mkdirSync(TMP_ROOT, { recursive: true });
const ROUTE = {
  platform: "qq",
  namespace: "onebot",
  botAccountId: "10001",
  conversationType: "private",
  conversationId: "private-10001",
};
const ACCESS = {
  route: ROUTE,
  routeId: "route-private-10001",
  actor: { identityId: "identity-1", linkId: null, refs: [] },
  purpose: "chat",
  identityVersion: 1,
  permissionVersion: 1,
  sharedRouteIds: [],
};
const SILENT = { warn() {}, info() {}, error() {} };
const BASE_MS = Date.parse("2026-01-01T10:00:00+08:00");

function makeConfig() {
  const base = structuredClone(defaultConfig);
  base.demo = false;
  base.policy = { ...(base.policy ?? {}), paused: false };
  base.ai = {
    ...(base.ai ?? {}),
    apiKey: "final-fixes-key",
    model: "fake-model",
    baseUrl: "https://ai.invalid",
  };
  base.userUnderstanding = {
    ...USER_UNDERSTANDING_DEFAULTS,
    ...(base.userUnderstanding ?? {}),
    enabled: true,
    hour: 0,
    minute: 10,
    timezone: "Asia/Shanghai",
    judgeTimeoutMs: 1000,
  };
  base.identityLinks = base.identityLinks ?? {};
  base.budget = {
    currency: "CNY",
    dailyLimitMicros: 1_000_000,
    supportReserveMicros: 0,
    maxRequestsPerDay: null,
    maxTokensPerDay: null,
    prices: {
      chat: {
        inputMicrosPerMillionTokens: 1_000_000,
        outputMicrosPerMillionTokens: 2_000_000,
        imageMicrosPerCall: null,
        imageTokensPerCall: null,
      },
      webSearch: { searchMicrosPerCall: 700, fetchMicrosPerCall: 900 },
      models: {},
    },
  };
  return base;
}

function understandingEvent(id, overrides = {}) {
  return {
    id,
    ledgerEventId: id,
    channel: "onebot",
    scope: "private",
    userId: "10001",
    conversationId: "private-10001",
    fact: { route: ROUTE },
    ...overrides,
  };
}

function snapshotFor(id) {
  return { sources: [{ key: `source:${id}`, version: 1 }] };
}

function taskOf(options) {
  const raw = options?.messages?.[1]?.content;
  if (typeof raw !== "string") return "daily";
  try {
    return JSON.parse(raw)?.task === "weekly_communication_profile"
      ? "weekly"
      : "daily";
  } catch {
    return "daily";
  }
}

function profileReply(summary) {
  return {
    content: JSON.stringify({
      summary,
      traits: [
        { dimension: "communication", value: "direct", confidence: 0.8 },
      ],
    }),
    toolCalls: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
}

function provider(counters, hooks = {}) {
  return async (options) => {
    const task = taskOf(options);
    counters[task] += 1;
    if (task === "weekly" && hooks.onWeekly) {
      await hooks.onWeekly();
    }
    if (task === "weekly" && hooks.failWeekly) {
      throw new Error("weekly provider unavailable");
    }
    const summary =
      task === "weekly"
        ? `周汇总第${counters.weekly}次`
        : `日汇总第${counters.daily}次`;
    return profileReply(summary);
  };
}

function makeSources() {
  const state = { revoked: new Set(), derived: [] };
  return {
    state,
    async isCurrent({ sources }) {
      const current = sources.every(
        (source) => !state.revoked.has(source.key),
      );
      return { ok: true, value: { current } };
    },
    async updateDerived({ artifactId, kind, sourceKeys }) {
      state.derived.push({ artifactId, kind, sourceKeys });
      return { ok: true, value: { status: "active" } };
    },
  };
}

async function harness(t, counters, hooks = {}) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const config = makeConfig();
  const clock = { now: BASE_MS };
  const learning = new LearningRepository(storage, { now: () => clock.now });
  const sources = makeSources();
  const budget = new BudgetService(storage, {
    now: () => clock.now,
    timeZone: "Asia/Shanghai",
    getPolicy: () => ({
      currency: config.budget.currency,
      dailyLimitMicros: config.budget.dailyLimitMicros,
      supportReserveMicros: config.budget.supportReserveMicros,
      maxRequestsPerDay: config.budget.maxRequestsPerDay,
      maxTokensPerDay: config.budget.maxTokensPerDay,
    }),
  });
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now,
  });
  const host = createCapabilityHost({
    chat: provider(counters, hooks),
    search: async () => ({ ok: true, found: false, results: [] }),
    fetch: async () => ({ ok: true, found: false }),
    weather: async () => ({}),
  });
  const budgetedChat = createBudgetedChat({
    chat: host.chat,
    budget,
    getConfig: () => config,
  });
  const hub = new Stage3Hub({
    actions,
    budgetedChat,
    budget,
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now,
    readGate: {
      async access({ event }) {
        return hooks.gateAccess?.(event) ?? ACCESS;
      },
      async isCurrentForEventIds() {
        return true;
      },
      async snapshotIsCurrent() {
        return true;
      },
      async sourceKeysForEventIds(ids) {
        return ids.map((id) => `source:${id}`);
      },
    },
  });
  const make = () =>
    new UserUnderstanding({
      root,
      getConfig: () => config,
      chat: async () => {
        throw new Error("stage3 scope chat expected");
      },
      logger: SILENT,
      sources,
      now: () => clock.now,
      stage3: hub,
      learning,
    });
  t.after(async () => {
    await hub.close().catch(() => {});
    try {
      actions.close();
    } catch {
      // 已关闭时忽略。
    }
    await storage.close().catch(() => {});
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, config, clock, learning, sources, hub, make };
}

function readUsers(h) {
  return h.learning.getDocument("user-understanding", "root")?.payload?.users ?? {};
}

test("F1：重启后日作业只用持久证据重建并执行一次", async (t) => {
  const counters = { daily: 0, weekly: 0 };
  const h = await harness(t, counters);
  const first = h.make();
  assert.equal(
    await first.recordTurn({
      event: understandingEvent("evt-1"),
      messages: [{ role: "user", content: "你好" }],
      at: BASE_MS,
      access: ACCESS,
      sourceSnapshot: snapshotFor("evt-1"),
    }),
    true,
  );

  h.clock.now = Date.parse("2026-01-02T00:30:00+08:00");
  const restarted = h.make();
  await restarted.start();
  await restarted.flush();
  assert.equal(counters.daily, 1);
  assert.equal(counters.weekly, 0);

  const users = readUsers(h);
  const userKey = Object.keys(users)[0];
  assert.ok(userKey);
  assert.equal(
    users[userKey].days["2026-01-01"].daily.summary,
    "日汇总第1次",
  );
  const provenance = h.learning.getDocument(
    "profile-provenance",
    `${userKey}:2026-01-01`,
  );
  assert.equal(provenance?.payload?.event?.ledgerEventId, "evt-1");
  assert.equal(provenance?.payload?.access?.routeId, ACCESS.routeId);
  assert.deepEqual(
    provenance?.payload?.sourceKeys,
    ["source:evt-1"],
  );

  await restarted.tick();
  assert.equal(counters.daily, 1);
  restarted.stop();

  const again = h.make();
  await again.start();
  await again.flush();
  again.stop();
  assert.equal(counters.daily, 1);
});

test("F2：周作业真实执行一次，重启不重放，新材料才生成新指纹", async (t) => {
  const counters = { daily: 0, weekly: 0 };
  const h = await harness(t, counters);
  const first = h.make();
  await first.recordTurn({
    event: understandingEvent("evt-1"),
    messages: [{ role: "user", content: "你好" }],
    at: Date.parse("2025-12-01T10:00:00+08:00"),
    access: ACCESS,
    sourceSnapshot: snapshotFor("evt-1"),
  });

  h.clock.now = Date.parse("2025-12-08T00:30:00+08:00");
  const dailyOnly = h.make();
  await dailyOnly.start();
  await dailyOnly.flush();
  dailyOnly.stop();
  assert.equal(counters.daily, 1);
  assert.equal(counters.weekly, 0);

  h.clock.now = Date.parse("2026-01-02T00:30:00+08:00");
  const weeklyFirst = h.make();
  await weeklyFirst.start();
  await weeklyFirst.flush();
  weeklyFirst.stop();
  assert.equal(counters.weekly, 1);

  const restarted = h.make();
  await restarted.start();
  await restarted.flush();
  restarted.stop();
  assert.equal(counters.weekly, 1);

  const users = readUsers(h);
  const userKey = Object.keys(users)[0];
  const firstSlot = users[userKey].windows["2025-12-01"];
  assert.equal(firstSlot.profile.summary, "周汇总第1次");
  assert.match(firstSlot.materialKey, /^[a-f0-9]{64}$/);

  h.clock.now = Date.parse("2026-01-03T00:20:00+08:00");
  const newMaterial = h.make();
  assert.equal(
    await newMaterial.recordTurn({
      event: understandingEvent("evt-2"),
      messages: [{ role: "user", content: "再见" }],
      at: Date.parse("2025-12-02T10:00:00+08:00"),
      access: ACCESS,
      sourceSnapshot: snapshotFor("evt-2"),
    }),
    true,
  );

  h.clock.now = Date.parse("2026-01-03T00:30:00+08:00");
  const newMaterialTick = h.make();
  await newMaterialTick.start();
  await newMaterialTick.flush();
  assert.equal(counters.daily, 2);
  assert.equal(counters.weekly, 1);

  await newMaterialTick.tick();
  assert.equal(counters.weekly, 2);
  const afterUsers = readUsers(h);
  const afterSlot = afterUsers[userKey].windows["2025-12-01"];
  assert.equal(afterSlot.profile.summary, "周汇总第2次");
  assert.notEqual(afterSlot.materialKey, firstSlot.materialKey);

  await newMaterialTick.tick();
  assert.equal(counters.weekly, 2);
  newMaterialTick.stop();
});

test("F2：模型未知结果落库 unknown，跨重启同材料不再付费", async (t) => {
  const counters = { daily: 0, weekly: 0 };
  const h = await harness(t, counters, { failWeekly: true });
  const first = h.make();
  await first.recordTurn({
    event: understandingEvent("evt-1"),
    messages: [{ role: "user", content: "你好" }],
    at: Date.parse("2025-12-01T10:00:00+08:00"),
    access: ACCESS,
    sourceSnapshot: snapshotFor("evt-1"),
  });
  h.clock.now = Date.parse("2025-12-08T00:30:00+08:00");
  const dailyOnly = h.make();
  await dailyOnly.start();
  await dailyOnly.flush();
  dailyOnly.stop();
  assert.equal(counters.daily, 1);

  h.clock.now = Date.parse("2026-01-02T00:30:00+08:00");
  const failed = h.make();
  await failed.start();
  await failed.flush();
  failed.stop();
  assert.equal(counters.weekly, 1);
  assert.equal(h.learning.countJobs("unknown"), 1);
  const users = readUsers(h);
  const userKey = Object.keys(users)[0];
  assert.equal(users[userKey].windows["2025-12-01"]?.profile ?? null, null);
  assert.deepEqual(
    h.storage.main
      .prepare(
        "SELECT status FROM learning_jobs WHERE pipeline = 'profile-weekly'",
      )
      .all()
      .map((row) => row.status),
    ["unknown"],
  );

  const restarted = h.make();
  await restarted.start();
  await restarted.flush();
  restarted.stop();
  assert.equal(counters.weekly, 1);
  assert.equal(h.learning.countJobs("unknown"), 1);
});

test("F2：周请求在途时来源撤回，晚到结果不写回也不算新材料", async (t) => {
  const counters = { daily: 0, weekly: 0 };
  let active = null;
  const h = await harness(t, counters, {
    onWeekly: async () => {
      await active.invalidateDerived({ sourceKeys: ["source:evt-1"] });
    },
  });
  active = h.make();
  await active.recordTurn({
    event: understandingEvent("evt-1"),
    messages: [{ role: "user", content: "你好" }],
    at: Date.parse("2025-12-01T10:00:00+08:00"),
    access: ACCESS,
    sourceSnapshot: snapshotFor("evt-1"),
  });
  h.clock.now = Date.parse("2025-12-08T00:30:00+08:00");
  const dailyOnly = h.make();
  await dailyOnly.start();
  await dailyOnly.flush();
  dailyOnly.stop();
  assert.equal(counters.daily, 1);

  h.clock.now = Date.parse("2026-01-02T00:30:00+08:00");
  active = h.make();
  await active.start();
  await active.flush();
  assert.equal(counters.weekly, 1);
  assert.equal(h.learning.countJobs("unknown"), 1);
  const users = readUsers(h);
  const userKey = Object.keys(users)[0];
  assert.equal(users[userKey].days["2025-12-01"].daily, null);
  assert.equal(users[userKey].windows["2025-12-01"]?.profile ?? null, null);

  await active.tick();
  assert.equal(counters.weekly, 1);
  active.stop();
});

test("F1：同一天多份材料归属不一致时安全跳过且不调模型", async (t) => {
  const counters = { daily: 0, weekly: 0 };
  const h = await harness(t, counters, {
    gateAccess: (event) =>
      event.ledgerEventId === "evt-b"
        ? { ...ACCESS, permissionVersion: 2 }
        : ACCESS,
  });
  const writer = h.make();
  await writer.recordTurn({
    event: understandingEvent("evt-a"),
    messages: [{ role: "user", content: "你好" }],
    at: BASE_MS,
    access: ACCESS,
    sourceSnapshot: snapshotFor("evt-a"),
  });
  assert.equal(
    await writer.recordTurn({
      event: understandingEvent("evt-b"),
      messages: [{ role: "user", content: "再見" }],
      at: BASE_MS,
      access: { ...ACCESS, permissionVersion: 2 },
      sourceSnapshot: snapshotFor("evt-b"),
    }),
    true,
  );

  h.clock.now = Date.parse("2026-01-02T00:30:00+08:00");
  const restarted = h.make();
  await restarted.start();
  await restarted.flush();
  restarted.stop();
  assert.equal(counters.daily, 0);
  assert.equal(
    h.learning.countInputs({ pipeline: "profile", status: "pending" }),
    2,
  );
  const users = readUsers(h);
  const userKey = Object.keys(users)[0];
  assert.equal(users[userKey].days["2026-01-01"]?.daily ?? null, null);
});
