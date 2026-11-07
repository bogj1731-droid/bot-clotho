import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { dedupeKey, identityKey, routeKey } from "../src/core/keys.js";
import { IngressService } from "../src/hub/ingress.js";
import {
  LedgerConflictError,
  LedgerRepository,
} from "../src/modules/ledger/repository.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const taskDir = path.join(
  here,
  "..",
  ".harness",
  "runs",
  "20261107-services",
  "T01",
);
await mkdir(taskDir, { recursive: true });

function makeRoute(overrides = {}) {
  return {
    platform: "qq",
    namespace: "onebot",
    botAccountId: "bot-a",
    conversationType: "private",
    conversationId: "contact-1",
    ...overrides,
  };
}

function makeEvent(overrides = {}) {
  const occurredAt = overrides.occurredAt ?? Date.UTC(2026, 0, 1, 0, 0, 0);
  return {
    route: makeRoute(),
    platformEventId: "platform-msg-1",
    kind: "message",
    direction: "in",
    senderId: "sender-1",
    text: "hello ledger",
    segments: [{ type: "text", data: { text: "hello ledger" } }],
    occurredAt,
    receivedAt: occurredAt + 1000,
    originalTimestamp: String(occurredAt),
    replyToKey: null,
    epoch: "epoch-1",
    sequence: 1,
    metadata: { source: "synthetic" },
    ...overrides,
  };
}

function envelope(event) {
  return JSON.stringify({
    text: event.text,
    segments: event.segments,
    originalTimestamp: event.originalTimestamp,
    metadata: event.metadata,
    epoch: event.epoch,
    sequence: event.sequence,
  });
}

function count(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

async function makeStorage(t, prefix = "tmp-ledger-") {
  const root = await mkdtemp(path.join(taskDir, prefix));
  const storage = new SqliteStorage(root);
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  return storage;
}

test("同bot重放只落一条事实，受限 get 可读回", async (t) => {
  const storage = await makeStorage(t);
  const ledger = await new LedgerRepository(storage).init();
  const event = makeEvent();

  const first = await ledger.register(event);
  assert.equal(first.ok, true);
  assert.equal(first.value.status, "accepted");

  const replay = await ledger.register(event);
  assert.equal(replay.ok, true);
  assert.equal(replay.value.status, "duplicate");
  assert.equal(replay.value.eventId, first.value.eventId);

  assert.equal(count(storage.main, "event_locator"), 1);
  assert.equal(count(storage.year(2026), "events"), 1);
  assert.deepEqual(storage.listYears(), [2026]);

  const access = { routeIds: [routeKey(event.route)] };
  const visible = await ledger.get(first.value.eventId, access);
  assert.equal(visible.ok, true);
  assert.equal(visible.value.text, "hello ledger");
  assert.equal(visible.value.eventId, first.value.eventId);
  assert.equal(visible.value.routeId, routeKey(event.route));
  assert.deepEqual(visible.value.route, event.route);
  assert.equal(
    visible.value.senderLinkId,
    identityKey({
      platform: event.route.platform,
      namespace: event.route.namespace,
      externalId: event.senderId,
    }),
  );
  assert.equal(visible.value.processState, "pending");

  const handled = await ledger.markProcessed(first.value.eventId, "handled");
  assert.equal(handled.ok, true);
  const after = await ledger.get(first.value.eventId, access);
  assert.equal(after.value.processState, "handled");
  assert.equal(
    (await ledger.markProcessed(first.value.eventId, "bogus")).code,
    "INVALID_STATE",
  );
  assert.equal(
    (await ledger.get("missing", access)).value,
    null,
  );
});

test("同一平台消息ID不同bot不合并", async (t) => {
  const storage = await makeStorage(t);
  const ledger = await new LedgerRepository(storage).init();
  const routeA = makeRoute();
  const routeB = makeRoute({ botAccountId: "bot-b" });

  const a = await ledger.register(makeEvent({ route: routeA }));
  const b = await ledger.register(makeEvent({ route: routeB }));
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  assert.notEqual(a.value.eventId, b.value.eventId);
  assert.equal(count(storage.year(2026), "events"), 2);

  const onlyA = await ledger.query(
    { routeIds: [routeKey(routeA)] },
    { from: Date.UTC(2025, 0, 1), to: Date.UTC(2027, 0, 1) },
  );
  assert.equal(onlyA.ok, true);
  assert.equal(onlyA.value.items.length, 1);
  assert.equal(onlyA.value.items[0].eventId, a.value.eventId);

  const crossRead = await ledger.get(b.value.eventId, {
    routeIds: [routeKey(routeA)],
  });
  assert.equal(crossRead.value, null);
});

test("跨年时间修正仍只保留一条原始事实", async (t) => {
  const storage = await makeStorage(t);
  const ledger = await new LedgerRepository(storage).init();
  const original = makeEvent({ occurredAt: Date.UTC(2026, 5, 1, 12) });
  const first = await ledger.register(original);
  assert.equal(first.value.status, "accepted");

  const corrected = makeEvent({
    occurredAt: Date.UTC(2025, 5, 1, 12),
    receivedAt: Date.UTC(2026, 5, 1, 12, 0, 1),
  });
  const replay = await ledger.register(corrected);
  assert.equal(replay.ok, true);
  assert.equal(replay.value.status, "duplicate");
  assert.equal(replay.value.eventId, first.value.eventId);
  assert.deepEqual(storage.listYears(), [2026]);
  assert.equal(count(storage.year(2026), "events"), 1);
  assert.equal(count(storage.main, "event_locator"), 1);
});

test("repair 补齐已提交年库事实到 locator 后可查询", async (t) => {
  const storage = await makeStorage(t);
  await storage.init();
  const route = makeRoute({ conversationId: "repaired-contact" });
  const routeId = routeKey(route);
  const event = makeEvent({
    route,
    platformEventId: "repaired-msg",
    occurredAt: Date.UTC(2024, 2, 3, 4, 5, 6),
  });
  storage
    .year(2024)
    .prepare(
      `INSERT INTO events (
         id, dedupe_key, route_id, sender_link_id, kind, direction,
         platform_message_id, occurred_at, received_at, segments_json,
         reply_to_key, audience_json
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      "synthetic-event-id",
      dedupeKey(event),
      routeId,
      event.kind,
      event.direction,
      event.platformEventId,
      event.occurredAt,
      event.receivedAt,
      envelope(event),
      JSON.stringify({ routeId, conversationType: "private" }),
    );

  const ledger = new LedgerRepository(storage);
  const repaired = await ledger.repair();
  assert.equal(repaired, 1);
  assert.equal(await ledger.repair(), 0);
  assert.equal(await ledger.init(), ledger);
  assert.equal(count(storage.main, "event_locator"), 1);

  const routeRow = storage.main
    .prepare("SELECT enabled FROM routes WHERE id = ?")
    .get(routeId);
  assert.equal(routeRow.enabled, 1);

  const result = await ledger.query(
    { routeIds: [routeId] },
    { from: Date.UTC(2023, 0, 1), to: Date.UTC(2025, 0, 1) },
  );
  assert.equal(result.ok, true);
  assert.equal(result.value.items.length, 1);
  assert.equal(result.value.items[0].eventId, "synthetic-event-id");
  assert.equal(result.value.items[0].text, "hello ledger");

  const second = makeEvent({
    route,
    platformEventId: "repaired-msg-2",
    occurredAt: Date.UTC(2024, 3, 4),
  });
  storage
    .year(2024)
    .prepare(
      `INSERT INTO events (
         id, dedupe_key, route_id, sender_link_id, kind, direction,
         platform_message_id, occurred_at, received_at, segments_json,
         reply_to_key, audience_json
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      "synthetic-event-id-2",
      dedupeKey(second),
      routeId,
      second.kind,
      second.direction,
      second.platformEventId,
      second.occurredAt,
      second.receivedAt,
      envelope(second),
      JSON.stringify({ routeId, conversationType: "private" }),
    );

  const restarted = new LedgerRepository(storage);
  assert.equal(await restarted.init(), restarted);
  assert.equal(count(storage.main, "event_locator"), 2);
  const accepted = await restarted.register(
    makeEvent({
      route,
      platformEventId: "after-repair",
      occurredAt: Date.UTC(2024, 4, 5),
    }),
  );
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.status, "accepted");
  assert.equal(count(storage.main, "event_locator"), 3);
  const after = await restarted.query(
    { routeIds: [routeId] },
    { from: Date.UTC(2023, 0, 1), to: Date.UTC(2025, 0, 1) },
  );
  assert.deepEqual(
    after.value.items.map((item) => item.eventId),
    ["synthetic-event-id", "synthetic-event-id-2", accepted.value.eventId],
  );
});

test("repair 遇跨年重复事实报告冲突并阻止后续登记", async (t) => {
  const storage = await makeStorage(t);
  await storage.init();
  const route = makeRoute({ conversationId: "conflict-contact" });
  const routeId = routeKey(route);
  const event = makeEvent({
    route,
    platformEventId: "shared-dedupe",
    occurredAt: Date.UTC(2025, 7, 1),
  });
  const dedupe = dedupeKey(event);
  const audience = JSON.stringify({
    routeId,
    conversationType: "private",
  });

  storage.main
    .prepare(
      `INSERT INTO routes (
         id, platform, namespace, bot_account_id, kind, external_id, enabled
       ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      routeId,
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );

  storage
    .year(2025)
    .prepare(
      `INSERT INTO events (
         id, dedupe_key, route_id, sender_link_id, kind, direction,
         platform_message_id, occurred_at, received_at, segments_json,
         reply_to_key, audience_json
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      "conflict-2025",
      dedupe,
      routeId,
      event.kind,
      event.direction,
      event.platformEventId,
      event.occurredAt,
      event.receivedAt,
      envelope(event),
      audience,
    );
  storage.main
    .prepare(
      `INSERT INTO event_locator (
         event_id, dedupe_key, year, local_seq, route_id, sender_link_id,
         occurred_at, process_state
       ) VALUES (?, ?, 2025, 1, ?, NULL, ?, 'pending')`,
    )
    .run("conflict-2025", dedupe, routeId, event.occurredAt);

  storage
    .year(2026)
    .prepare(
      `INSERT INTO events (
         id, dedupe_key, route_id, sender_link_id, kind, direction,
         platform_message_id, occurred_at, received_at, segments_json,
         reply_to_key, audience_json
       ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, NULL, ?)`,
    )
    .run(
      "conflict-2026",
      dedupe,
      routeId,
      event.kind,
      event.direction,
      event.platformEventId,
      Date.UTC(2026, 0, 1),
      Date.UTC(2026, 0, 1, 0, 0, 1),
      envelope({ ...event, occurredAt: Date.UTC(2026, 0, 1) }),
      audience,
    );

  const ledger = new LedgerRepository(storage);
  await assert.rejects(
    () => ledger.repair(),
    (error) => error instanceof LedgerConflictError,
  );

  const blocked = await ledger.register(
    makeEvent({ route, platformEventId: "another-msg" }),
  );
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "LEDGER_BLOCKED");
});

test("query 仅见显式授权路由，分页与会话快照稳定", async (t) => {
  const storage = await makeStorage(t);
  const ledger = await new LedgerRepository(storage).init();
  const routeA = makeRoute({ conversationId: "query-a" });
  const routeB = makeRoute({ conversationId: "query-b" });
  const a1 = makeEvent({
    route: routeA,
    platformEventId: "a1",
    occurredAt: Date.UTC(2025, 0, 1),
  });
  const a2 = makeEvent({
    route: routeA,
    platformEventId: "a2",
    occurredAt: Date.UTC(2025, 5, 1),
  });
  const a3 = makeEvent({
    route: routeA,
    platformEventId: "a3",
    occurredAt: Date.UTC(2026, 0, 1),
  });
  const b1 = makeEvent({
    route: routeB,
    platformEventId: "b1",
    occurredAt: Date.UTC(2025, 2, 1),
  });
  const ids = {};
  for (const event of [a1, a2, a3, b1]) {
    const registered = await ledger.register(event);
    assert.equal(registered.ok, true);
    ids[event.platformEventId] = registered.value.eventId;
  }

  assert.equal((await ledger.query({}, {})).code, "ACCESS_DENIED");
  assert.equal(
    (await ledger.query({ routeIds: [] }, {})).code,
    "ACCESS_DENIED",
  );

  const all = await ledger.query(
    { routeIds: [routeKey(routeA)] },
    { from: Date.UTC(2024, 0, 1), to: Date.UTC(2027, 0, 1) },
  );
  assert.equal(all.ok, true);
  assert.deepEqual(
    all.value.items.map((item) => item.eventId),
    [ids.a1, ids.a2, ids.a3],
  );
  assert.equal(all.value.nextCursor, null);

  const narrowed = await ledger.query(
    { routeIds: [routeKey(routeA)] },
    {
      routeKey: routeKey(routeB),
      from: Date.UTC(2024, 0, 1),
      to: Date.UTC(2027, 0, 1),
    },
  );
  assert.equal(narrowed.value.items.length, 0);

  const page1 = await ledger.query(
    { routeIds: [routeKey(routeA)] },
    {
      from: Date.UTC(2024, 0, 1),
      to: Date.UTC(2027, 0, 1),
      limit: 2,
    },
  );
  assert.equal(page1.value.items.length, 2);
  assert.notEqual(page1.value.nextCursor, null);

  const late = await ledger.register(
    makeEvent({
      route: routeA,
      platformEventId: "late",
      occurredAt: Date.UTC(2026, 5, 1),
    }),
  );
  assert.equal(late.ok, true);

  const page2 = await ledger.query(
    { routeIds: [routeKey(routeA)] },
    {
      from: Date.UTC(2024, 0, 1),
      to: Date.UTC(2027, 0, 1),
      limit: 2,
      cursor: page1.value.nextCursor,
    },
  );
  assert.deepEqual(
    page2.value.items.map((item) => item.eventId),
    [ids.a3],
  );
  assert.equal(page2.value.nextCursor, null);
  assert.equal(
    (await ledger.query({ routeIds: [routeKey(routeA)] }, { cursor: "bad" }))
      .code,
    "INVALID_CURSOR",
  );
});

test("query 默认窗口为最近90天", async (t) => {
  const storage = await makeStorage(t);
  const ledger = await new LedgerRepository(storage).init();
  const route = makeRoute({ conversationId: "window" });
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  await ledger.register(
    makeEvent({
      route,
      platformEventId: "old",
      occurredAt: now - 100 * day,
    }),
  );
  await ledger.register(
    makeEvent({
      route,
      platformEventId: "recent",
      occurredAt: now - day,
    }),
  );

  const recent = await ledger.query({ routeIds: [routeKey(route)] });
  assert.equal(recent.ok, true);
  assert.deepEqual(
    recent.value.items.map((item) => item.platformEventId),
    ["recent"],
  );

  const explicit = await ledger.query(
    { routeIds: [routeKey(route)] },
    { from: 0, to: now },
  );
  assert.equal(explicit.value.items.length, 2);
});

test("IngressService 先授权后登记，拒绝时零落盘", async (t) => {
  const storage = await makeStorage(t);
  const ledger = await new LedgerRepository(storage).init();
  const event = makeEvent({ route: makeRoute({ conversationId: "ingress" }) });

  assert.throws(
    () => new IngressService({ ledger }),
    /canCollect/,
  );

  const denied = new IngressService({ ledger, canCollect: async () => false });
  const rejected = await denied.accept(event);
  assert.equal(rejected.ok, true);
  assert.deepEqual(rejected.value, {
    eventId: null,
    status: "not_collected",
  });
  assert.deepEqual(storage.listYears(), []);
  assert.equal(count(storage.main, "event_locator"), 0);

  const allowed = new IngressService({ ledger, canCollect: () => true });
  const accepted = await allowed.accept(event);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.status, "accepted");
  const duplicate = await allowed.accept(event);
  assert.equal(duplicate.value.status, "duplicate");
  assert.equal(duplicate.value.eventId, accepted.value.eventId);
  assert.equal(count(storage.year(2026), "events"), 1);
});
