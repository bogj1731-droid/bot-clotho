import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BudgetError, BudgetService } from "../src/hub/budget.js";
import {
  BudgetGuardError,
  createBudgetedChat,
  createBudgetedWebSearch,
} from "../src/hub/budgeted-calls.js";
import { createRuntimeContext, runWithRuntimeContext } from "../src/hub/runtime-context.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage3-runtime/RUNTIME/tmp", import.meta.url),
);
mkdirSync(TMP_ROOT, { recursive: true });
const BASE_MS = Date.parse("2026-01-05T04:00:00.000Z");

const ROUTE = {
  platform: "qq",
  namespace: "onebot",
  botAccountId: "10001",
  conversationType: "private",
  conversationId: "20002",
};

function configWith(overrides = {}) {
  const base = {
    ai: { model: "deepseek-flash" },
    generation: { maxOutputTokens: 1024 },
    budget: {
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
    },
  };
  return {
    ...base,
    ...overrides,
    ai: { ...base.ai, ...(overrides.ai ?? {}) },
    generation: { ...base.generation, ...(overrides.generation ?? {}) },
    budget: {
      ...base.budget,
      ...(overrides.budget ?? {}),
      prices: {
        ...base.budget.prices,
        ...(overrides.budget?.prices ?? {}),
      },
    },
  };
}

async function harness(t, { config = configWith() } = {}) {
  const root = mkdtempSync(path.join(TMP_ROOT, "budget-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const clock = { now: BASE_MS };
  const service = new BudgetService(storage, {
    now: () => clock.now,
    timeZone: "Asia/Shanghai",
    getPolicy: () => {
      const policy = config.budget;
      return {
        currency: policy.currency,
        dailyLimitMicros: policy.dailyLimitMicros,
        supportReserveMicros: policy.supportReserveMicros,
        maxRequestsPerDay: policy.maxRequestsPerDay,
        maxTokensPerDay: policy.maxTokensPerDay,
      };
    },
  });
  t.after(async () => {
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { storage, service, clock, config };
}

function rows(storage) {
  return storage.main
    .prepare("SELECT * FROM budget_requests ORDER BY created_at, request_id")
    .all();
}

test("chat 预占先于网络，usage 结算为实际微货币", async (t) => {
  const { storage, service, config } = await harness(t);
  let observed = null;
  const chat = async () => ({
    content: "hi",
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  const budgeted = createBudgetedChat({
    chat(options) {
      observed = {
        rows: rows(storage).length,
        status: rows(storage)[0]?.status,
        reservedMicros: rows(storage)[0]?.reserved_micros,
        actualMicros: rows(storage)[0]?.actual_micros,
        maxTokens: options.maxTokens,
      };
      return chat(options);
    },
    budget: service,
    getConfig: () => config,
  });

  const result = await budgeted({ messages: [{ role: "user", content: "hello" }] });
  assert.equal(result.content, "hi");
  assert.equal(observed.rows, 1);
  assert.equal(observed.status, "submitted");
  assert.ok(observed.reservedMicros > 0);
  assert.equal(observed.actualMicros, null);
  assert.equal(observed.maxTokens, 1024);

  const [row] = rows(storage);
  assert.equal(row.status, "settled");
  assert.equal(row.actual_micros, 20);
  assert.equal(row.actual_tokens, 15);
  assert.equal(row.request_id.startsWith("req_"), true);
});

test("余额不足时不发起网络，并发/重试各自独立 requestId", async (t) => {
  const { storage, service, config } = await harness(t, {
    config: configWith({ budget: { dailyLimitMicros: 5 } }),
  });
  let calls = 0;
  const budgeted = createBudgetedChat({
    chat: async () => {
      calls += 1;
      return { content: "x", usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    budget: service,
    getConfig: () => config,
  });
  await assert.rejects(
    () => budgeted({ messages: [{ role: "user", content: "hello" }] }),
    (error) => error instanceof BudgetError && error.code === "BUDGET_EXCEEDED",
  );
  assert.equal(calls, 0);
  assert.equal(rows(storage).length, 0);

  const healthy = configWith();
  const service2 = new BudgetService(storage, {
    now: () => BASE_MS,
    timeZone: "Asia/Shanghai",
    getPolicy: () => ({
      currency: "CNY",
      dailyLimitMicros: healthy.budget.dailyLimitMicros,
    }),
  });
  const ids = [];
  const budgeted2 = createBudgetedChat({
    chat: async () => {
      ids.push(rows(storage).find((row) => row.status === "submitted")?.request_id);
      return { content: "x", usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    budget: service2,
    getConfig: () => healthy,
  });
  await budgeted2({ messages: [{ role: "user", content: "one" }] });
  await budgeted2({ messages: [{ role: "user", content: "two" }] });
  assert.equal(ids.length, 2);
  assert.equal(new Set(ids).size, 2);
});

test("价格缺失不是 0：占额 null 且结算只能是 uncertain", async (t) => {
  const { storage, service, config } = await harness(t, {
    config: configWith({
      budget: {
        currency: "CNY",
        dailyLimitMicros: null,
        prices: {
          chat: {
            inputMicrosPerMillionTokens: null,
            outputMicrosPerMillionTokens: null,
            imageMicrosPerCall: null,
            imageTokensPerCall: null,
          },
        },
      },
    }),
  });
  const budgeted = createBudgetedChat({
    chat: async () => ({
      content: "ok",
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    }),
    budget: service,
    getConfig: () => config,
  });
  const result = await budgeted({ messages: [{ role: "user", content: "hello" }] });
  assert.equal(result.content, "ok");
  const [row] = rows(storage);
  assert.equal(row.reserved_micros, null);
  assert.equal(row.actual_micros, null);
  assert.equal(row.status, "uncertain");
});

test("已受理后失败保留占额，预占前失败释放", async (t) => {
  const { storage, service, config } = await harness(t);
  const budgeted = createBudgetedChat({
    chat: async () => {
      const error = new Error("provider down");
      error.code = "HTTP_ERROR";
      throw error;
    },
    budget: service,
    getConfig: () => config,
  });
  await assert.rejects(
    () => budgeted({ messages: [{ role: "user", content: "hello" }] }),
    (error) => error.code === "HTTP_ERROR",
  );
  let [row] = rows(storage);
  assert.equal(row.status, "uncertain");
  assert.ok(row.reserved_micros > 0);

  const rejectedBeforeAccepted = createBudgetedChat({
    chat: async () => {
      const error = new Error("no api key");
      error.code = "NO_API_KEY";
      throw error;
    },
    budget: service,
    getConfig: () => config,
  });
  await assert.rejects(
    () => rejectedBeforeAccepted({ messages: [{ role: "user", content: "hello" }] }),
    (error) => error.code === "NO_API_KEY",
  );
  assert.ok(rows(storage).some((row) => row.status === "released"));
});

test("输出上限与调用方 config 兼容", async (t) => {
  const { service, config } = await harness(t);
  const seen = [];
  const budgeted = createBudgetedChat({
    chat: async (options) => {
      seen.push(options);
      return { content: "x", usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    budget: service,
    getConfig: () => config,
  });
  await budgeted({ messages: [{ role: "user", content: "hi" }], maxTokens: 3000 });
  assert.equal(seen[0].maxTokens, 1024);
  await budgeted({ messages: [{ role: "user", content: "hi" }], maxTokens: 256 });
  assert.equal(seen[1].maxTokens, 256);
  await budgeted({
    messages: [{ role: "user", content: "hi" }],
    maxTokens: 3000,
    config: { model: "deepseek-flash", reasoningEffort: "high", maxOutputTokens: 512 },
  });
  assert.equal(seen[2].maxTokens, 512);
  assert.equal(seen[2].config.reasoningEffort, "high");
});

test("联网 search/fetch 每次独立预占，余额不足零调用", async (t) => {
  const { storage, service, config } = await harness(t);
  let network = 0;
  const client = {
    async search(args) {
      network += 1;
      const row = rows(storage).find((item) => item.status === "submitted");
      assert.equal(row.status, "submitted");
      assert.equal(row.reserved_micros, 700);
      return { ok: true, found: true, query: args.query, results: [] };
    },
    async fetch() {
      network += 1;
      const row = rows(storage).find((item) => item.status === "submitted");
      assert.equal(row.status, "submitted");
      assert.equal(row.reserved_micros, 900);
      return { ok: true, found: true };
    },
  };
  const wrapped = createBudgetedWebSearch({ client, budget: service, getConfig: () => config });
  await wrapped.search({ query: "q" });
  await wrapped.fetch({ url: "https://example.com" });
  assert.equal(network, 2);
  const settled = rows(storage);
  assert.equal(settled.length, 2);
  assert.equal(new Set(settled.map((row) => row.request_id)).size, 2);
  assert.deepEqual(settled.map((row) => row.actual_micros).sort((a, b) => a - b), [700, 900]);

  const tight = await harness(t, {
    config: configWith({ budget: { dailyLimitMicros: 100 } }),
  });
  let tightCalls = 0;
  const tightClient = {
    async search() {
      tightCalls += 1;
      return { ok: true };
    },
    async fetch() {
      tightCalls += 1;
      return { ok: true };
    },
  };
  const blocked = createBudgetedWebSearch({
    client: tightClient,
    budget: tight.service,
    getConfig: () => tight.config,
  });
  await assert.rejects(
    () => blocked.search({ query: "q" }),
    (error) => error instanceof BudgetError && error.code === "BUDGET_EXCEEDED",
  );
  assert.equal(tightCalls, 0);
});

test("debug 豁免仍记账；失效 token 零网络", async (t) => {
  const { storage, service, config } = await harness(t, {
    config: configWith({ budget: { dailyLimitMicros: 1 } }),
  });
  const debug = {
    current: true,
    isCurrent() {
      return this.current;
    },
    ignoreCostFor() {
      return true;
    },
    effectiveConfig(value) {
      return value;
    },
  };
  let calls = 0;
  const budgeted = createBudgetedChat({
    chat: async () => {
      calls += 1;
      return { content: "x", usage: { prompt_tokens: 1, completion_tokens: 1 } };
    },
    budget: service,
    getConfig: () => config,
    debug,
  });
  const context = createRuntimeContext({
    route: ROUTE,
    routeId: JSON.stringify([
      ROUTE.platform,
      ROUTE.namespace,
      ROUTE.botAccountId,
      ROUTE.conversationType,
      ROUTE.conversationId,
    ]),
    bucket: "support",
    source: "action",
    debugToken: { sessionId: "dbg_1", version: 3, routeId: "route" },
  });
  await runWithRuntimeContext(context, () =>
    budgeted({ messages: [{ role: "user", content: "hello" }] }),
  );
  assert.equal(calls, 1);
  const [row] = rows(storage);
  assert.equal(row.debug_session_id, "dbg_1");
  assert.equal(row.ignore_cost, 1);
  assert.equal(row.status, "settled");

  debug.current = false;
  calls = 0;
  await assert.rejects(
    () =>
      runWithRuntimeContext(context, () =>
        budgeted({ messages: [{ role: "user", content: "hello" }] }),
      ),
    (error) => error instanceof BudgetGuardError && error.code === "DEBUG_SESSION_INVALID",
  );
  assert.equal(calls, 0);
  assert.equal(rows(storage).length, 1);
});
