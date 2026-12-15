import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigVersionConflictError } from "../src/config.js";
import { ActionService } from "../src/hub/actions.js";
import { DebugController } from "../src/hub/debug-controller.js";
import { routeKey } from "../src/core/keys.js";
import { createWebServer, listenLocal } from "../src/server.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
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

function registerRoute(storage, value) {
  storage.main
    .prepare(
      "INSERT OR IGNORE INTO routes (id, platform, namespace, bot_account_id, kind, external_id) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(
      routeKey(value),
      value.platform,
      value.namespace,
      value.botAccountId,
      value.conversationType,
      value.conversationId,
    );
}

async function createHarness(t) {
  const root = mkdtempSync(path.join(TMP_ROOT, "debug-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  registerRoute(storage, route("20001"));
  registerRoute(storage, route("20002"));
  const journal = new DeliveryRepository(storage);
  const invalidations = [];
  let actions = null;
  const debug = new DebugController({
    now: () => BASE_MS,
    onInvalidate: async (info) => {
      invalidations.push(info);
      if (actions) await actions.cancelForDebug(info);
      await journal.cancelPendingForScope(info.scope);
    },
  });
  actions = new ActionService({
    storage,
    now: () => BASE_MS,
    getConfig: () => ({ generation: { maxConcurrent: 2 } }),
    debug,
    logger: { warn() {} },
  });
  t.after(async () => {
    actions.close();
    await debug.close();
    await storage.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, journal, debug, actions, invalidations };
}

test("debug 撤销原子失效 token，并按 scope 取消候选与 pending 投递", async (t) => {
  const { storage, journal, debug, actions, invalidations } = await createHarness(t);
  const scopeRoute = route("20001");
  const otherRoute = route("20002");
  const routeId = routeKey(scopeRoute);
  const otherRouteId = routeKey(otherRoute);

  const started = await debug.start({
    scope: { type: "route", routeIds: [routeId] },
    durationMinutes: 30,
  });
  assert.equal(started.ok, true, started.message);
  const token = debug.capture(scopeRoute);
  assert.equal(token.sessionId, started.value.sessionId);
  assert.equal(debug.isCurrent(token), true);

  const candidate = await actions.offer({
    route: scopeRoute,
    kind: "support",
    dedupeKey: "debug-candidate",
    debugToken: token,
    input: { text: "support" },
  });
  assert.equal(candidate.ok, true, candidate.message);
  const otherCandidate = await actions.offer({
    route: otherRoute,
    kind: "direct",
    dedupeKey: "other-candidate",
    input: { text: "other" },
  });
  assert.equal(otherCandidate.ok, true, otherCandidate.message);

  const plan = await journal.createPlan({
    routeId,
    units: [{ kind: "text", payload: { text: "pending" } }],
  });
  assert.equal(plan.ok, true, plan.message);
  const sentPlan = await journal.createPlan({
    routeId,
    units: [{ kind: "text", payload: { text: "already sending" } }],
  });
  const sentUnit = sentPlan.value.unitIds[0];
  await journal.begin(sentUnit);
  await journal.recordSent(sentUnit, { platformMessageId: "mid-1" });

  const stopped = await debug.stop(started.value.sessionId, { reason: "manual" });
  assert.equal(stopped.ok, true, stopped.message);
  assert.equal(stopped.value.stopped, true);
  assert.equal(invalidations.length, 1);
  assert.equal(invalidations[0].scope.type, "route");
  assert.equal(debug.isCurrent(token), false);
  assert.equal(debug.capture(scopeRoute), null);

  assert.equal((await actions.get(candidate.value.candidate.candidateId)).value.status, "cancelled");
  assert.equal(
    (await actions.get(otherCandidate.value.candidate.candidateId)).value.status,
    "pending",
  );
  const units = storage.main
    .prepare("SELECT status FROM delivery_units ORDER BY id")
    .all()
    .map((row) => row.status);
  assert.ok(units.includes("cancelled"));
  assert.ok(units.includes("sent"));
  assert.equal(units.includes("pending"), false);

  const idempotent = await debug.stop(started.value.sessionId);
  assert.equal(idempotent.ok, true);
  assert.equal(idempotent.value.stopped, false);
});

test("debug HTTP API 必须鉴权；normal config 只读但暂停可用", async (t) => {
  const root = mkdtempSync(path.join(TMP_ROOT, "debug-api-"));
  let config = {
    version: 1,
    policy: { paused: false },
    ai: { model: "deepseek-flash" },
    generation: { maxConcurrent: 2, maxOutputTokens: 1024 },
    budget: { currency: null },
  };
  let saves = 0;
  const debug = new DebugController({ onInvalidate: async () => {} });
  const server = createWebServer({
    root,
    stateRoot: root,
    token: "test-token-0123456789",
    getConfig: () => config,
    saveConfig: async (_stateRoot, patch, { expectedVersion } = {}) => {
      if (expectedVersion !== undefined && expectedVersion !== config.version) {
        throw new ConfigVersionConflictError(expectedVersion, config.version);
      }
      saves += 1;
      config = {
        ...config,
        ...patch,
        version: config.version + 1,
        ai: { ...config.ai, ...(patch.ai ?? {}) },
        policy: { ...config.policy, ...(patch.policy ?? {}) },
      };
      return config;
    },
    store: {},
    engine: { handle: async () => ({}) },
    governance: null,
    debugSessions: debug,
    logger: { error: (...args) => console.error(...args), warn() {} },
  });
  const address = await listenLocal(server, 0);
  const base = `http://127.0.0.1:${address.port}`;
  t.after(async () => {
    await debug.close();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const request = (method, pathname, { body, token = "test-token-0123456789" } = {}) =>
    fetch(`${base}${pathname}`, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  assert.equal((await request("GET", "/api/debug/status", { token: null })).status, 401);
  assert.equal((await request("GET", "/api/debug/status", { token: "wrong-token" })).status, 401);

  const started = await request("POST", "/api/debug/start", {
    body: { route: route("30001"), durationMinutes: 30, ignoreCost: false, confirmed: true },
  });
  if (started.status !== 201) {
    console.error("debug start failed", started.status, await started.text());
    assert.fail("debug start failed");
  }
  const session = await started.json();
  assert.equal(session.ok, true);
  assert.equal(session.scope.type, "route");
  const id = session.sessionId;
  const oldToken = debug.capture(route("30001"));
  assert.equal(debug.isCurrent(oldToken), true);

  const second = await request("POST", "/api/debug/start", {
    body: { route: route("30002"), confirmed: true },
  });
  assert.equal(second.status, 409);

  const status = await (await request("GET", "/api/debug/status")).json();
  assert.equal(status.active, true);
  const overall = await request("GET", "/api/status");
  assert.equal(overall.status, 200);
  assert.equal((await overall.json()).debug.active, true);

  const unconfirmed = await request("POST", "/api/debug/start", {
    body: { route: route("30001"), durationMinutes: 5 },
  });
  assert.equal(unconfirmed.status, 400);
  assert.equal((await unconfirmed.json()).code, "CONFIRMATION_REQUIRED");

  const blockedConfig = await request("PATCH", "/api/settings", {
    body: { expectedVersion: 1, patch: { ai: { temperature: 0.5 } } },
  });
  assert.equal(blockedConfig.status, 409);
  assert.equal((await blockedConfig.json()).code, "DEBUG_CONFIG_LOCKED");
  assert.equal(saves, 0);

  const paused = await request("POST", "/api/pause", {
    body: { paused: true, expectedVersion: 1 },
  });
  assert.equal(paused.status, 200);
  assert.equal((await paused.json()).paused, true);
  assert.equal(saves, 1);

  const missingVersion = await request("PATCH", `/api/debug/${encodeURIComponent(id)}`, {
    body: { ignoreCost: true },
  });
  assert.equal(missingVersion.status, 400);
  assert.equal((await missingVersion.json()).code, "VALIDATION_ERROR");

  const staleVersion = await request("PATCH", `/api/debug/${encodeURIComponent(id)}`, {
    body: { expectedVersion: session.version + 5, ignoreCost: true },
  });
  assert.equal(staleVersion.status, 409);
  assert.equal((await staleVersion.json()).code, "VERSION_CONFLICT");

  const patched = await request("PATCH", `/api/debug/${encodeURIComponent(id)}`, {
    body: { expectedVersion: session.version, ignoreCost: true },
  });
  assert.equal(patched.status, 200);
  const updated = await patched.json();
  assert.equal(updated.ignoreCost, true);
  assert.equal(updated.sessionId, id);
  assert.ok(updated.version > session.version);
  assert.equal(debug.isCurrent(oldToken), false);
  assert.equal(debug.capture(route("30001")).version, updated.version);

  const stopped = await request("POST", `/api/debug/${encodeURIComponent(id)}/stop`, {
    body: { reason: "operator" },
  });
  assert.equal(stopped.status, 200);

  const allowedConfig = await request("PATCH", "/api/settings", {
    body: { expectedVersion: 2, patch: { ai: { temperature: 0.5 } } },
  });
  assert.equal(allowedConfig.status, 200);
  assert.equal(saves, 2);
});
