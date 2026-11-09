import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ActionService } from "../src/hub/actions.js";
import { BudgetService } from "../src/hub/budget.js";
import {
  BudgetGuardError,
  createBudgetedChat,
} from "../src/hub/budgeted-calls.js";
import { DebugController } from "../src/hub/debug-controller.js";
import { routeKey } from "../src/core/keys.js";
import { currentRuntimeContext } from "../src/hub/runtime-context.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TMP_ROOT = fileURLToPath(
  new URL("../.harness/stage3-runtime/RUNTIME/tmp", import.meta.url),
);
mkdirSync(TMP_ROOT, { recursive: true });
const BASE_MS = Date.parse("2026-01-05T04:00:00.000Z");

function route(conversationId) {
  return {
    platform: "qq",
    namespace: "onebot",
    botAccountId: "10001",
    conversationType: "private",
    conversationId,
  };
}

function config() {
  return {
    ai: { model: "deepseek-flash", reasoningEffort: "high" },
    generation: { maxConcurrent: 2, maxOutputTokens: 1024 },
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
        webSearch: { searchMicrosPerCall: null, fetchMicrosPerCall: null },
        models: {},
      },
    },
  };
}

async function createHarness(t) {
  const root = mkdtempSync(path.join(TMP_ROOT, "context-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const rows = () =>
    storage.main
      .prepare(
        "SELECT request_id, action_id, route_id, bucket, status, debug_session_id, ignore_cost FROM budget_requests ORDER BY created_at, request_id",
      )
      .all();
  const seen = [];
  const chat = async (options) => {
    seen.push({
      runtime: currentRuntimeContext(),
      requestId: null,
      options,
    });
    const submitted = rows().filter((row) => row.status === "submitted");
    const row = submitted[submitted.length - 1];
    if (row) seen[seen.length - 1].requestId = row.request_id;
    return {
      content: "ok",
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    };
  };
  const debug = new DebugController({ now: () => BASE_MS, onInvalidate: async () => {} });
  const budget = new BudgetService(storage, {
    now: () => BASE_MS,
    timeZone: "Asia/Shanghai",
    getPolicy: () => ({ ...config().budget }),
  });
  const budgetedChat = createBudgetedChat({ chat, budget, getConfig: config, debug });
  const actions = new ActionService({
    storage,
    now: () => BASE_MS,
    getConfig: config,
    debug,
    logger: { warn() {} },
  });
  t.after(async () => {
    await actions.close();
    await debug.close();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { storage, rows, seen, budget, budgetedChat, actions, debug };
}

test("动作执行器上下文贯穿子调用，独立子调用与外部后台各自预占", async (t) => {
  const { rows, seen, budgetedChat, actions } = await createHarness(t);
  const value = route("40001");
  const offered = await actions.offer({
    route: value,
    kind: "direct",
    dedupeKey: "context-direct",
    input: { text: "hello" },
  });
  assert.equal(offered.ok, true, offered.message);
  const candidateId = offered.value.candidate.candidateId;

  const result = await actions.run(candidateId, async (context) => {
    assert.equal(context.actionId, candidateId);
    assert.equal(context.routeId, routeKey(value));
    assert.equal(currentRuntimeContext().actionId, candidateId);
    const first = await budgetedChat({ messages: [{ role: "user", content: "a" }] });
    const second = await budgetedChat({ messages: [{ role: "user", content: "b" }] });
    return { ok: true, value: { first, second } };
  });
  assert.equal(result.ok, true, result.message);
  assert.equal(result.value.outcome.status, "completed");

  const actionRows = rows().filter((row) => row.action_id === candidateId);
  assert.equal(actionRows.length, 2);
  assert.equal(new Set(actionRows.map((row) => row.request_id)).size, 2);
  for (const row of actionRows) {
    assert.equal(row.route_id, routeKey(value));
    assert.equal(row.bucket, "passive");
    assert.equal(row.debug_session_id, null);
    assert.equal(row.ignore_cost, 0);
    assert.equal(row.status, "settled");
  }
  assert.equal(seen.length, 2);
  for (const entry of seen) {
    assert.equal(entry.runtime.actionId, candidateId);
    assert.equal(entry.runtime.bucket, "passive");
    assert.equal(entry.runtime.source, "action");
  }

  // 动作之外的新后台调用不会继承上一动作的 token/route，也不会因动作占槽而死锁。
  await budgetedChat({ messages: [{ role: "user", content: "background" }] });
  const background = rows().find((row) => row.request_id === seen[2].requestId);
  assert.equal(background.action_id, null);
  assert.equal(background.route_id, null);
  assert.equal(background.status, "settled");
  assert.equal(seen[2].runtime, null);
});

test("父 debug token 失效后，执行器内子调用拒绝发起且候选收敛为 cancelled", async (t) => {
  const { rows, budgetedChat, actions, debug } = await createHarness(t);
  const value = route("40002");
  const started = await debug.start({
    scope: { type: "route", routeIds: [routeKey(value)] },
    durationMinutes: 30,
    ignoreCost: false,
  });
  assert.equal(started.ok, true, started.message);
  const token = debug.capture(value);
  assert.equal(debug.isCurrent(token), true);

  const offered = await actions.offer({
    route: value,
    kind: "direct",
    dedupeKey: "context-debug",
    debugToken: token,
    input: { text: "debug child" },
  });
  assert.equal(offered.ok, true, offered.message);
  const candidateId = offered.value.candidate.candidateId;

  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const running = actions.run(candidateId, async () => {
    await gate;
    await budgetedChat({ messages: [{ role: "user", content: "child" }] });
    return { ok: true };
  });

  for (let attempt = 0; attempt < 50; attempt += 1) {
    const view = await actions.get(candidateId);
    if (view.value?.status === "running") break;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const stopped = await debug.stop(started.value.sessionId, { reason: "operator" });
  assert.equal(stopped.ok, true, stopped.message);
  release();

  const outcome = await running;
  assert.equal(outcome.ok, true, outcome.message);
  assert.equal(outcome.value.outcome.status, "cancelled");
  assert.equal(rows().filter((row) => row.action_id === candidateId).length, 0);
  assert.equal((await actions.get(candidateId)).value.status, "cancelled");
});

test("预算守卫错误类型可直接识别 debug 失效", async () => {
  const error = new BudgetGuardError("DEBUG_SESSION_INVALID", "stale");
  assert.equal(error.name, "BudgetGuardError");
  assert.equal(error.code, "DEBUG_SESSION_INVALID");
  assert.ok(error instanceof Error);
});
