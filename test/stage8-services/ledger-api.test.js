import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { routeKey } from "../../src/core/keys.js";
import { GovernanceHub } from "../../src/hub/governance.js";
import { IdentityService } from "../../src/identity/service.js";
import { loadRuntimeGate } from "../../src/hub/runtime-policy.js";
import { ListService } from "../../src/security/lists.js";
import { ReadGate } from "../../src/security/read-gate.js";
import { sourceKey } from "../../src/sources/keys.js";
import { SourceService } from "../../src/sources/service.js";
import { SqliteStorage } from "../../src/storage/sqlite.js";
import { Store } from "../../src/store.js";

import { api, createFixture } from "./fixture.js";

const NOW = Date.now() - 60 * 60 * 1000;
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
});
const ROUTE_ID = routeKey(ROUTE);
const OTHER_ROUTE = Object.freeze({ ...ROUTE, conversationId: "user-2" });
const OTHER_ROUTE_ID = routeKey(OTHER_ROUTE);

let eventSeq = 0;

function makeEvent(route, text, occurredAt) {
  eventSeq += 1;
  const id = `stage8-ledger-event-${eventSeq}`;
  return {
    route,
    platformEventId: `${id}-platform`,
    kind: "message",
    direction: "in",
    senderId: route.conversationId,
    text,
    segments: [],
    occurredAt,
    receivedAt: occurredAt,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage8-services",
    sequence: eventSeq,
    metadata: { source: "observed" },
    ledgerEventId: id,
  };
}

async function observe(c, fact) {
  const registered = await c.store.ledger.register(fact);
  assert.equal(registered.ok, true, registered.message);
  const eventId = registered.value.eventId;
  fact.ledgerEventId = eventId;
  const observed = await c.hub.observeInbound({ fact, eventId });
  assert.equal(observed.ok, true, observed.message);
  return {
    eventId,
    key: sourceKey({
      routeId: routeKey(fact.route),
      platformMessageId: fact.platformEventId,
    }),
  };
}

// 只有真实 SQLite 来源/身份/列表 + GovernanceHub + ReadGate 才能证明
// 管理时间线不是"看到 routes 就放行"；ledger.query 只是被记录，不替换实现。
async function createRun(t, { ready = true } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "alice-stage8-ledger-"));
  await mkdir(path.join(dir, "data"), { recursive: true });
  const storage = new SqliteStorage(dir);
  await storage.init();
  const store = await new Store(dir, { storage }).init();
  const identity = new IdentityService(storage);
  const sources = new SourceService(storage, {
    journalPath: path.join(dir, "revocations.jsonl"),
    now: () => NOW,
  });
  await sources.init();
  const lists = new ListService(storage, { now: () => NOW });
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    logger: { warn() {}, error() {} },
    now: () => NOW,
  });
  await hub.init();
  const readGate = new ReadGate({ hub, storage });
  const gate = await loadRuntimeGate(dir);
  gate.setReady(ready);
  const calls = [];
  const originalQuery = store.ledger.query.bind(store.ledger);
  store.ledger.query = async (access, options = {}) => {
    calls.push({ access, options });
    return originalQuery(access, options);
  };
  const app = await createFixture(t, {
    store,
    storage,
    readGate,
    governance: { hub, identity, lists, sources, gate },
  });
  t.after(async () => {
    await store.close().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, storage, store, identity, sources, lists, hub, readGate, gate, app, calls };
}

async function revoke(c, key, kind, operationId) {
  const result = await c.sources.invalidate({
    operationId,
    kind,
    sourceKeys: [key],
    metadata: {},
  });
  assert.equal(result.ok, true, result.message);
}

test("恢复治理未完成时在正文查询前拒绝，未登记 route 不读账本", async (t) => {
  const c = await createRun(t, { ready: false });
  const closed = await api(
    c.app.base,
    c.app.token,
    "GET",
    `/api/ledger?routeId=${encodeURIComponent(ROUTE_ID)}`,
  );
  assert.equal(closed.status, 503);
  assert.equal((await closed.json()).code, "RECOVERY_GATE_CLOSED");
  assert.equal(c.calls.length, 0);

  const exported = await api(c.app.base, c.app.token, "GET", "/api/ledger/export");
  assert.equal(exported.status, 503);
  assert.equal((await exported.json()).code, "RECOVERY_GATE_CLOSED");
  assert.equal(c.calls.length, 0);

  c.gate.setReady(true);
  const unknown = await api(
    c.app.base,
    c.app.token,
    "GET",
    `/api/ledger?routeId=${encodeURIComponent(
      routeKey({
        platform: "onebot",
        namespace: "default",
        botAccountId: "bot-1",
        conversationType: "private",
        conversationId: "missing",
      }),
    )}`,
  );
  assert.equal(unknown.status, 400);
  assert.equal((await unknown.json()).code, "INVALID_QUERY");
  assert.equal(c.calls.length, 0);

  const unavailable = await createFixture(t, { store: {} });
  const missing = await api(unavailable.base, unavailable.token, "GET", "/api/ledger");
  assert.equal(missing.status, 503);
  assert.equal((await missing.json()).code, "LEDGER_UNAVAILABLE");
});

test("管理审计逐事件走真实 ReadGate：撤回只占位，删除不出现", async (t) => {
  const c = await createRun(t);
  const active = await observe(c, makeEvent(ROUTE, "你好", NOW + 10));
  const recalled = await observe(c, makeEvent(ROUTE, "这条已经撤回", NOW + 20));
  const deleted = await observe(c, makeEvent(ROUTE, "删除的正文", NOW + 30));
  await revoke(c, recalled.key, "recall", "op-recall-1");
  await revoke(c, deleted.key, "delete", "op-delete-1");
  const outsider = await observe(c, makeEvent(ROUTE, "另一个来源的正文", NOW + 40));
  c.storage.main
    .prepare("UPDATE source_status SET audience_json = ? WHERE event_id = ?")
    .run(
      JSON.stringify({ kind: "source_post", postKey: "post-other" }),
      outsider.eventId,
    );

  const response = await api(
    c.app.base,
    c.app.token,
    "GET",
    `/api/ledger?routeId=${encodeURIComponent(ROUTE_ID)}`,
  );
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.ok, true);
  assert.equal(page.items.length, 2);
  assert.equal(page.items[0].id, active.eventId);
  assert.equal(page.items[0].body, "你好");
  assert.equal(page.items[1].id, recalled.eventId);
  assert.equal(page.items[1].retracted, true);
  assert.equal(page.items[1].body, null);
  const raw = JSON.stringify(page);
  assert.equal(raw.includes("这条已经撤回"), false);
  assert.equal(raw.includes("删除的正文"), false);
  assert.equal(raw.includes(deleted.eventId), false);
  assert.equal(raw.includes("另一个来源的正文"), false);
  assert.equal(raw.includes(outsider.eventId), false);

  assert.equal(c.calls.length, 1);
  assert.deepEqual(c.calls[0].access.routeIds, [ROUTE_ID]);
  const authorize = c.calls[0].options.authorize;
  assert.equal(typeof authorize, "function");
  assert.equal(authorize({ routeId: ROUTE_ID, eventId: active.eventId }), true);
  assert.equal(authorize({ routeId: ROUTE_ID, eventId: recalled.eventId }), "tombstone");
  assert.equal(authorize({ routeId: ROUTE_ID, eventId: deleted.eventId }), false);
  assert.equal(authorize({ routeId: ROUTE_ID, eventId: outsider.eventId }), false);
});

test("真实游标分页与安全导出复用同一读门，只返回当前页", async (t) => {
  const c = await createRun(t);
  const first = await observe(c, makeEvent(ROUTE, "第一页正文", NOW + 10));
  const recalled = await observe(c, makeEvent(ROUTE, "第二页撤回", NOW + 20));
  await revoke(c, recalled.key, "recall", "op-recall-2");

  const pageOne = await api(c.app.base, c.app.token, "GET", "/api/ledger?limit=1");
  assert.equal(pageOne.status, 200);
  const firstPage = await pageOne.json();
  assert.equal(firstPage.items.length, 1);
  assert.equal(firstPage.items[0].id, first.eventId);
  assert.equal(typeof firstPage.nextCursor, "string");

  const pageTwo = await api(
    c.app.base,
    c.app.token,
    "GET",
    `/api/ledger?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
  );
  assert.equal(pageTwo.status, 200);
  const secondPage = await pageTwo.json();
  assert.equal(secondPage.items.length, 1);
  assert.equal(secondPage.items[0].id, recalled.eventId);
  assert.equal(secondPage.items[0].retracted, true);
  assert.equal(secondPage.items[0].body, null);
  assert.equal(c.calls.length, 2);
  assert.equal(c.calls[1].options.cursor, firstPage.nextCursor);

  const exported = await api(
    c.app.base,
    c.app.token,
    "GET",
    `/api/ledger/export?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor)}`,
  );
  assert.equal(exported.status, 200);
  const exportPage = await exported.json();
  assert.equal(exportPage.items.length, 1);
  assert.equal(exportPage.items[0].body, null);
  const raw = JSON.stringify(exportPage);
  assert.equal(raw.includes("第二页撤回"), false);
  assert.equal(raw.includes("segments"), false);

  const badCursor = await api(c.app.base, c.app.token, "GET", "/api/ledger?cursor=bad-cursor");
  assert.equal(badCursor.status, 400);
  assert.equal((await badCursor.json()).code, "INVALID_CURSOR");
});

test("被阻断 route 不进入管理审计 access，也不出现在分页", async (t) => {
  const c = await createRun(t);
  const allowed = await observe(c, makeEvent(ROUTE, "允许读取", NOW + 10));
  await observe(c, makeEvent(OTHER_ROUTE, "阻断读取", NOW + 20));
  c.hub.markRouteBlocked(OTHER_ROUTE_ID);

  const response = await api(c.app.base, c.app.token, "GET", "/api/ledger?limit=50");
  assert.equal(response.status, 200);
  const page = await response.json();
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].id, allowed.eventId);
  assert.deepEqual(c.calls[0].access.routeIds, [ROUTE_ID]);
  assert.equal(JSON.stringify(page).includes("阻断读取"), false);
});
