import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { chat as aiChat } from "../src/ai.js";
import { createCapabilityHost } from "../src/extensions/host.js";
import { ActionService } from "../src/hub/actions.js";
import { BudgetService } from "../src/hub/budget.js";
import {
  createBudgetedChat,
  createBudgetedWebSearch,
} from "../src/hub/budgeted-calls.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { WebSearchClient } from "../src/web-search.js";
import { fetchNanjingWeather } from "../src/weather.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage4-implementation/S4D-HOST/tmp/host-", import.meta.url),
);
mkdirSync(TMP_ROOT, { recursive: true });
const BASE_MS = Date.parse("2026-06-01T12:00:00+08:00");
const ROUTE = {
  platform: "qq",
  namespace: "onebot",
  botAccountId: "10001",
  conversationType: "private",
  conversationId: "20002",
};
const SILENT = { warn() {}, info() {}, error() {} };

function makeConfig() {
  return {
    demo: false,
    ai: {
      apiKey: "provider-key",
      model: "deepseek-flash",
      baseUrl: "https://api.deepseek.com",
    },
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
    generation: { maxConcurrent: 4, maxOutputTokens: 1024 },
    webSearch: {
      enabled: true,
      searchEnabled: true,
      fetchEnabled: true,
      apiKey: "",
      baseUrl: "https://api.deepseek.com",
      maxResults: 5,
      maxContentChars: 6000,
    },
    conversationState: {},
    userUnderstanding: {},
    stickers: {},
    memory: {},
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
}

function rows(storage) {
  return storage.main
    .prepare("SELECT * FROM budget_requests ORDER BY created_at, request_id")
    .all();
}

async function harness(t, { chat = null } = {}) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const config = makeConfig();
  const clock = { now: BASE_MS };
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
  const calls = [];
  const fakeChat =
    chat ??
    (async (options) => {
      calls.push({ capability: "chat", options });
      return {
        content: "草稿",
        toolCalls: [],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      };
    });
  const fakeSearch = async (options) => {
    calls.push({ capability: "search", options });
    return {
      ok: true,
      found: true,
      query: options.query,
      results: [{ title: "结果", url: "https://example.test/a", summary: "摘要" }],
    };
  };
  const fakeFetch = async (options) => {
    calls.push({ capability: "fetch", options });
    return {
      ok: true,
      found: true,
      url: options.url,
      title: "页面",
      content: "正文",
      truncated: false,
      originalChars: 2,
    };
  };
  const host = createCapabilityHost({
    chat: fakeChat,
    search: fakeSearch,
    fetch: fakeFetch,
    weather: async () => ({ city: "南京", description: "多云", temperature: 20 }),
  });
  const budgetedChat = createBudgetedChat({
    chat: host.chat,
    budget,
    getConfig: () => config,
  });
  const budgetedWebSearch = createBudgetedWebSearch({
    client: host.webSearch,
    budget,
    getConfig: () => config,
  });
  const hub = new Stage3Hub({
    actions,
    budgetedChat,
    budgetedWebSearch,
    budget,
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now,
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
  return { root, storage, config, budget, actions, hub, host, budgetedChat, budgetedWebSearch, calls };
}

test("Stage3Hub+host：一次 chat/search 各记一次预算，结果与 usage 原样", async (t) => {
  const h = await harness(t);
  const value = await h.hub.runWork(
    { type: "memory", route: ROUTE, sourceEventIds: [] },
    async (scope) => {
      const reply = await scope.chat({
        config: h.config.ai,
        messages: [{ role: "user", content: "你好" }],
        timeoutMs: 1234,
      });
      const found = await scope.webSearch.search({ query: "南京天气", count: 1 });
      return { reply, found };
    },
  );

  assert.equal(value.reply.content, "草稿");
  assert.equal(value.reply.usage.total_tokens, 15);
  assert.equal(value.found.results[0].url, "https://example.test/a");
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[0].options.timeoutMs, 1234);

  const list = rows(h.storage);
  assert.equal(list.length, 2);
  const chatRow = list.find((row) => row.actual_tokens === 15);
  const searchRow = list.find((row) => row.actual_micros === 700);
  assert.ok(chatRow, "应有一条 chat 结算记录");
  assert.ok(searchRow, "应有一条 search 结算记录");
  assert.equal(chatRow.status, "settled");
  assert.equal(chatRow.actual_micros, 20);
  assert.equal(chatRow.reserved_micros, null);
  assert.equal(searchRow.status, "settled");
  assert.equal(searchRow.reserved_micros, null);
  assert.equal(searchRow.actual_tokens, 0);
});

test("取消/超时到达 transport，未结算预算保持 uncertain 预占", async (t) => {
  const controller = new AbortController();
  let seenSignal = null;
  const cancelChat = async (options) => {
    seenSignal = options.signal;
    controller.abort();
    const error = new Error("供应商已中断");
    error.name = "AbortError";
    error.code = "CANCELLED";
    throw error;
  };
  const cancelled = await harness(t, { chat: cancelChat });
  await assert.rejects(
    cancelled.budgetedChat({
      config: cancelled.config.ai,
      messages: [{ role: "user", content: "hi" }],
      signal: controller.signal,
    }),
    (error) => error.code === "CANCELLED",
  );
  assert.equal(seenSignal.aborted, true, "取消信号必须到真实 transport");
  const [cancelRow] = rows(cancelled.storage);
  assert.equal(cancelRow.status, "uncertain");
  assert.ok(cancelRow.reserved_micros > 0, "未 settle 的预占必须保留");
  assert.equal(cancelRow.actual_tokens, null);

  let seenTimeout = null;
  const timeoutChat = async (options) => {
    seenTimeout = options.timeoutMs;
    const error = new Error("供应商超时");
    error.name = "TimeoutError";
    error.code = "TIMEOUT";
    throw error;
  };
  const timedOut = await harness(t, { chat: timeoutChat });
  const envelope = await timedOut.host.invoke("chat", { timeoutMs: 25 });
  assert.equal(envelope.errorClass, "timeout");
  assert.equal(envelope.timeoutMs, 25);
  assert.equal(seenTimeout, 25);
  await assert.rejects(
    timedOut.budgetedChat({
      config: timedOut.config.ai,
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 25,
    }),
    (error) => error.code === "TIMEOUT",
  );
  const timeoutRows = rows(timedOut.storage);
  assert.equal(timeoutRows.length, 1, "host.invoke 不经过预算，只有 budgeted 调用记账");
  assert.equal(timeoutRows[0].status, "uncertain");
  assert.ok(timeoutRows[0].reserved_micros > 0);
  assert.equal(timeoutRows[0].actual_tokens, null);
});

test("weather usage=N/A、真实天气失败信息兼容，search/fetch 结果与计价兼容", async (t) => {
  const h = await harness(t);
  const weatherEnvelope = await h.host.invoke("weather", { timeoutMs: 5_000 });
  assert.equal(weatherEnvelope.ok, true);
  assert.equal(weatherEnvelope.value.city, "南京");
  assert.equal(weatherEnvelope.usage.kind, "not_applicable");
  assert.equal(weatherEnvelope.usage.tokens, null);

  const weatherHost = createCapabilityHost({ weather: fetchNanjingWeather });
  const failedWeather = await weatherHost.invoke("weather", {
    fetchImpl: async () => ({ ok: false, status: 503 }),
    timeoutMs: 1_000,
  });
  assert.equal(failedWeather.ok, false);
  assert.match(failedWeather.error.message, /weather HTTP 503/);

  const found = await h.budgetedWebSearch.search({ query: "南京", count: 1 });
  assert.equal(found.found, true);
  assert.equal(found.results[0].url, "https://example.test/a");
  const page = await h.budgetedWebSearch.fetch({ url: "https://example.test/a" });
  assert.equal(page.content, "正文");
  const list = rows(h.storage);
  assert.equal(list.length, 2);
  assert.deepEqual(
    list.map((row) => row.actual_micros).sort((a, b) => a - b),
    [700, 900],
  );
  assert.ok(list.every((row) => row.status === "settled"));

  const bare = createCapabilityHost({});
  const unavailable = await bare.invoke("chat", { timeoutMs: 25 });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.errorClass, "unavailable");
  assert.equal(unavailable.errorCode, "CAPABILITY_UNAVAILABLE");
});

test("合成平台 Cookie 不进入四能力请求，供应商 Bearer 鉴权保持", async () => {
  const sentinel = "PLATFORM_COOKIE_SENTINEL";
  let chatRequest = null;
  const chatHost = createCapabilityHost({ chat: aiChat });
  const reply = await chatHost.chat({
    config: {
      apiKey: "provider-key",
      model: "deepseek-flash",
      baseUrl: "https://api.deepseek.com",
      cookie: sentinel,
      platformCookie: sentinel,
    },
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: async (url, init) => {
      chatRequest = { url, init };
      return {
        ok: true,
        json: async () => ({ choices: [{ message: { content: "ok" } }] }),
      };
    },
    timeoutMs: 1_000,
  });
  assert.equal(reply.content, "ok");
  assert.equal(chatRequest.init.headers.authorization, "Bearer provider-key");
  assert.equal(JSON.stringify(chatRequest).includes(sentinel), false);

  let searchRequest = null;
  const client = new WebSearchClient({
    getConfig: () => ({
      ai: { apiKey: "provider-key" },
      webSearch: {
        apiKey: "search-key",
        baseUrl: "https://api.deepseek.com",
        cookie: sentinel,
      },
    }),
    fetchImpl: async (url, init) => {
      searchRequest = { url, init };
      return {
        ok: true,
        json: async () => ({
          results: [{ title: "T", url: "https://example.test/a", summary: "S" }],
        }),
      };
    },
    logger: SILENT,
  });
  const searchHost = createCapabilityHost({ search: (options) => client.search(options) });
  const found = await searchHost.search({
    query: "公开信息",
    count: 1,
    timeoutMs: 1_000,
    cookie: sentinel,
  });
  assert.equal(found.found, true);
  assert.equal(searchRequest.init.headers.authorization, "Bearer search-key");
  assert.equal(JSON.stringify(searchRequest).includes(sentinel), false);

  let weatherRequest = null;
  const weatherHost = createCapabilityHost({ weather: fetchNanjingWeather });
  const weatherEnvelope = await weatherHost.invoke("weather", {
    cookie: sentinel,
    fetchImpl: async (url, init) => {
      weatherRequest = { url, init };
      return {
        ok: true,
        json: async () => ({
          current: {
            temperature_2m: 20,
            apparent_temperature: 19,
            relative_humidity_2m: 60,
            weather_code: 3,
            wind_speed_10m: 5,
            time: "2026-06-01T12:00",
          },
        }),
      };
    },
    timeoutMs: 1_000,
  });
  assert.equal(weatherEnvelope.ok, true);
  assert.ok(weatherRequest, "真实天气 transport 应已调用");
  assert.equal(JSON.stringify(weatherRequest).includes(sentinel), false);
  assert.equal(JSON.stringify(weatherEnvelope).includes(sentinel), false);
});
