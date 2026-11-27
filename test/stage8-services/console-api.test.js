import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { identityKey, routeKey } from "../../src/core/keys.js";
import { LedgerRepository } from "../../src/modules/ledger/repository.js";
import { ReadGate } from "../../src/security/read-gate.js";
import { SqliteStorage } from "../../src/storage/sqlite.js";
import { api, createFixture } from "./fixture.js";

function consoleStorage() {
  return {
    main: {
      prepare(sql) {
        if (sql.includes("FROM identities")) {
          return {
            all: () => [{ id: "identity-1", status: "active", version: 3 }],
          };
        }
        if (sql.includes("FROM platform_links")) {
          return {
            all: () => [
              { platform: "qq", namespace: "onebot", external_id: "user-1" },
            ],
          };
        }
        if (sql.includes("kind = 'group'")) {
          return {
            all: () => [
              {
                id: "group-route-1",
                platform: "qq",
                namespace: "onebot",
                bot_account_id: "10001",
                external_id: "30001",
                enabled: 1,
              },
            ],
          };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    },
  };
}

test("runtime 视图只暴露真实服务状态与缺省原因", async (t) => {
  const app = await createFixture(t, {
    rhythm: { async current() { return { ok: true, value: { state: "active", day: "2026-11-16" } }; } },
    budget: { async summary() { return { ok: true, value: { remainingMicros: 100, requests: 2 } }; } },
    actions: { async status() { return { ok: true, value: { active: 0, counts: { total: 1 } } }; } },
    debugSessions: {
      async start() {},
      async status() { return { ok: true, value: { active: false, closing: false, session: null } }; },
    },
    backupManager: {
      async status() { return { enabled: true, offsite: { configured: false, status: "not_configured" } }; },
    },
  });
  const response = await api(app.base, app.token, "GET", "/api/runtime");
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.available, true);
  assert.equal(payload.rhythm.state, "active");
  assert.equal(payload.budget.requests, 2);
  assert.equal(payload.actions.counts.total, 1);
  assert.equal(payload.debug.session, null);
  assert.equal(payload.backup.enabled, true);
  assert.equal(payload.capabilities.rhythm.available, true);
  assert.equal(payload.capabilities.rhythm.reason, null);
  assert.equal(payload.capabilities.offsite.available, false);

  const missing = await createFixture(t);
  const emptyPayload = await (await api(missing.base, missing.token, "GET", "/api/runtime")).json();
  assert.equal(emptyPayload.rhythm, null);
  assert.equal(emptyPayload.capabilities.rhythm.available, false);
  assert.match(emptyPayload.capabilities.rhythm.reason, /未装配/);
});

test("console 九视图数据来自真实表且有界，扩展状态脱敏", async (t) => {
  const app = await createFixture(t, {
    storage: consoleStorage(),
    qzone: {
      async status() {
        return { connected: true, token: "must-not-leak" };
      },
    },
    stickers: {
      detail: { count: 2 },
    },
  });
  const response = await api(app.base, app.token, "GET", "/api/console");
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.sections.identities.items, [
    {
      id: "identity-1",
      status: "active",
      version: 3,
      links: [{ platform: "qq", namespace: "onebot", externalId: "user-1" }],
    },
  ]);
  assert.equal(payload.sections.identities.detail.limit, 50);
  assert.equal(payload.sections.groups.items[0].conversationId, "30001");
  assert.equal(payload.sections.groups.items[0].enabled, true);
  assert.equal(payload.sections.persona.available, true);
  assert.equal(payload.sections.persona.detail.name, "汐");
  assert.equal(payload.sections.extensions.items.length, 2);
  const raw = JSON.stringify(payload);
  assert.equal(raw.includes("must-not-leak"), false);
  assert.equal(raw.includes("[redacted]"), true);
});

test("未装配身份/群/扩展时显式 unavailable 而不是空壳成功", async (t) => {
  const app = await createFixture(t);
  const payload = await (await api(app.base, app.token, "GET", "/api/console")).json();
  assert.equal(payload.sections.identities.available, false);
  assert.match(payload.sections.identities.reason, /未装配/);
  assert.equal(payload.sections.identities.items.length, 0);
  assert.equal(payload.sections.persona.available, true);
  assert.equal(payload.sections.persona.detail.name, "汐");
  assert.equal(payload.sections.extensions.available, false);
  assert.equal(payload.sections.extensions.reason, "扩展状态未装配");
});

// ---------------------------------------------------------------------------
// 控制台任务根新增查询接口：使用真实临时 SQLite + ReadGate，只造最小合成数据。
// ---------------------------------------------------------------------------

const PERSON_A = {
  platform: "qq",
  namespace: "onebot",
  botAccountId: "10001",
  conversationType: "private",
  conversationId: "user-1",
};
const PERSON_A_SECOND_BOT = { ...PERSON_A, botAccountId: "10002" };
const PERSON_B = { ...PERSON_A, conversationId: "user-2" };
const PERSON_C = { ...PERSON_A, conversationId: "user-3" };
const GROUP_A = {
  ...PERSON_A,
  conversationType: "group",
  conversationId: "group-1",
};

async function jsonRequest(app, pathname) {
  const response = await api(app.base, app.token, "GET", pathname);
  return { status: response.status, body: await response.json() };
}

function seedRoute(storage, route) {
  storage.main
    .prepare(
      `INSERT INTO routes (
         id, platform, namespace, bot_account_id, kind, external_id, enabled
       ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      routeKey(route),
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );
}

function seedPerson(storage, route, externalId) {
  const id = identityKey({
    platform: route.platform,
    namespace: route.namespace,
    externalId,
  });
  const now = Date.now();
  storage.main
    .prepare(
      "INSERT INTO identities (id, created_at, status, version) VALUES (?, ?, 'active', 1)",
    )
    .run(id, now);
  storage.main
    .prepare(
      `INSERT INTO platform_links (
         id, platform, namespace, external_id, identity_id, version, status
       ) VALUES (?, ?, ?, ?, ?, 1, 'active')`,
    )
    .run(id, route.platform, route.namespace, externalId, id);
  return id;
}

function setSourceStatus(storage, route, eventId, status) {
  const routeId = routeKey(route);
  storage.main
    .prepare(
      `INSERT INTO source_status (
         source_key, route_id, event_id, platform_message_id, version, status,
         audience_json, created_at, updated_at, last_operation_id
       ) VALUES (?, ?, ?, NULL, 1, ?, ?, ?, ?, NULL)`,
    )
    .run(
      `source-${eventId}`,
      routeId,
      eventId,
      status,
      JSON.stringify({ kind: "private", routeIds: [routeId] }),
      Date.now(),
      Date.now(),
    );
}

let fixtureEventSequence = 0;

async function addLedgerEvent(ledger, route, { text, occurredAt, senderId, direction = "in" }) {
  fixtureEventSequence += 1;
  const result = await ledger.register({
    route,
    platformEventId: `platform-event-${fixtureEventSequence}`,
    kind: "message",
    direction,
    senderId,
    text,
    segments: [{ type: "text", text }],
    occurredAt,
    receivedAt: occurredAt,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "console-task-fixture",
    sequence: fixtureEventSequence,
    metadata: { source: "fixture" },
  });
  assert.equal(
    result.ok,
    true,
    `合成账本事件写入失败：${result.ok ? "" : `${result.code} ${result.message}`}`,
  );
  return result.value.eventId;
}

async function createTaskFixture(t, { blockedRouteIds = [] } = {}) {
  // 任务规定临时数据库只能落在自己的任务目录；显式给 TMPDIR 时也优先使用。
  const taskTmp =
    process.env.TMPDIR ??
    path.join(
      import.meta.dirname,
      "..",
      "..",
      ".harness",
      "console-task-implementation",
      "T03",
      "tmp",
    );
  await mkdir(taskTmp, { recursive: true });
  const root = await mkdtemp(path.join(taskTmp, "console-task-"));
  const storage = new SqliteStorage(root);
  await storage.init();
  const ledger = new LedgerRepository(storage);
  await ledger.init();
  let gateOpen = true;
  const calls = { get: 0, query: 0 };
  const ledgerSpy = new Proxy(ledger, {
    get(target, property) {
      if (property === "get") {
        return (...args) => {
          calls.get += 1;
          return target.get(...args);
        };
      }
      if (property === "query") {
        return (...args) => {
          calls.query += 1;
          return target.query(...args);
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const readGate = new ReadGate({
    hub: {
      async trustedAccess() {
        return { ok: false, code: "ACCESS_DENIED" };
      },
      isRouteBlocked(routeId) {
        return blockedRouteIds.includes(routeId);
      },
    },
    storage,
  });
  const app = await createFixture(t, {
    root,
    storage,
    readGate,
    store: { ledger: ledgerSpy },
    governance: {
      hub: {},
      identity: {},
      lists: {},
      gate: { isBusinessReadEnabled: () => gateOpen },
    },
  });
  return {
    app,
    storage,
    ledger,
    calls,
    setGate(value) {
      gateOpen = value;
    },
  };
}

async function seedTaskRoutes(storage, routes) {
  for (const route of routes) seedRoute(storage, route);
}

test("对象目录真实游标分页并按授权筛选，上下文要求显式对象 scope", async (t) => {
  const fixture = await createTaskFixture(t, {
    blockedRouteIds: [routeKey(PERSON_C)],
  });
  const { app, storage, ledger } = fixture;
  await seedTaskRoutes(storage, [
    PERSON_A,
    PERSON_A_SECOND_BOT,
    PERSON_B,
    PERSON_C,
    GROUP_A,
  ]);
  const idA = seedPerson(storage, PERSON_A, "user-1");
  const idB = seedPerson(storage, PERSON_B, "user-2");
  const idC = seedPerson(storage, PERSON_C, "user-3");
  const now = Date.now() - 60_000;
  await addLedgerEvent(ledger, PERSON_A, {
    text: "a-first",
    occurredAt: now,
    senderId: "user-1",
  });
  await addLedgerEvent(ledger, PERSON_A_SECOND_BOT, {
    text: "a-second-bot",
    occurredAt: now + 1,
    senderId: "user-1",
  });
  await addLedgerEvent(ledger, PERSON_B, {
    text: "b-first",
    occurredAt: now + 2,
    senderId: "user-2",
  });

  const firstPage = await jsonRequest(
    app,
    "/api/console/objects?kind=person&limit=1",
  );
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.ok, true);
  assert.equal(Array.isArray(firstPage.body.items), true);
  assert.equal(firstPage.body.items.length, 1);
  assert.equal(typeof firstPage.body.nextCursor, "string");
  assert.equal(Object.hasOwn(firstPage.body, "total"), false);
  assert.deepEqual(Object.keys(firstPage.body.items[0]).sort(), [
    "displayLabel",
    "kind",
    "objectId",
    "status",
  ]);

  const seen = [];
  let cursor = null;
  for (let page = 0; page < 6; page += 1) {
    const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const response = await jsonRequest(
      app,
      `/api/console/objects?kind=person&limit=1${suffix}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    assert.ok(response.body.items.length <= 1);
    seen.push(...response.body.items.map((item) => item.objectId));
    cursor = response.body.nextCursor;
    if (cursor === null) break;
    assert.equal(typeof cursor, "string");
  }
  assert.equal(cursor, null);
  assert.deepEqual(new Set(seen), new Set([idA, idB]));
  assert.equal(seen.includes(idC), false, "被阻断路由不应出现在对象目录");

  const personCursor = firstPage.body.nextCursor;
  const wrongKindCursor = await jsonRequest(
    app,
    `/api/console/objects?kind=group&limit=1&cursor=${encodeURIComponent(personCursor)}`,
  );
  assert.equal(wrongKindCursor.status, 400);
  assert.equal(wrongKindCursor.body.ok, false);

  const badKind = await jsonRequest(app, "/api/console/objects?kind=robot");
  assert.equal(badKind.status, 400);
  const badLimit = await jsonRequest(app, "/api/console/objects?kind=person&limit=0");
  assert.equal(badLimit.status, 400);
  const badCursor = await jsonRequest(
    app,
    "/api/console/objects?kind=person&cursor=not-a-cursor",
  );
  assert.equal(badCursor.status, 400);

  const contexts = [];
  let contextCursor = null;
  for (let page = 0; page < 4; page += 1) {
    const suffix =
      contextCursor === null ? "" : `&cursor=${encodeURIComponent(contextCursor)}`;
    const response = await jsonRequest(
      app,
      `/api/console/objects/${encodeURIComponent(idA)}/contexts?kind=person&limit=1${suffix}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    contexts.push(...response.body.items);
    contextCursor = response.body.nextCursor;
    if (contextCursor === null) break;
  }
  assert.equal(contextCursor, null);
  assert.deepEqual(
    new Set(contexts.map((item) => item.routeId)),
    new Set([routeKey(PERSON_A), routeKey(PERSON_A_SECOND_BOT)]),
  );
  for (const item of contexts) {
    assert.equal(item.kind, "private");
    assert.equal(item.platform, "qq");
    assert.equal(item.namespace, "onebot");
    assert.equal(item.userId, "user-1");
    assert.equal(typeof item.contextId, "string");
    assert.ok(Object.hasOwn(item, "scopeKey"));
    assert.ok(item.scopeKey === null || typeof item.scopeKey === "string");
  }
  assert.equal(
    contexts.some((item) => item.routeId === routeKey(PERSON_B)),
    false,
    "上下文不能串到其他对象的路由",
  );

  const groups = await jsonRequest(app, "/api/console/objects?kind=group&limit=20");
  assert.equal(groups.status, 200);
  assert.equal(
    groups.body.items.some((item) => item.objectId === routeKey(GROUP_A)),
    true,
  );
  const groupContexts = await jsonRequest(
    app,
    `/api/console/objects/${encodeURIComponent(routeKey(GROUP_A))}/contexts?kind=group&limit=20`,
  );
  assert.equal(groupContexts.status, 200);
  assert.equal(groupContexts.body.ok, true);
  assert.equal(groupContexts.body.items.length, 1);
  assert.equal(groupContexts.body.items[0].routeId, routeKey(GROUP_A));
  assert.equal(groupContexts.body.items[0].kind, "group");
});

test("账本分页沿用真实游标与授权，墓碑隐藏正文，恢复门关闭时显式 503", async (t) => {
  const fixture = await createTaskFixture(t);
  const { app, storage, ledger } = fixture;
  await seedTaskRoutes(storage, [PERSON_A, PERSON_A_SECOND_BOT, PERSON_B]);
  const now = Date.now() - 60_000;
  const personAEventIds = [];
  for (let index = 0; index < 5; index += 1) {
    personAEventIds.push(
      await addLedgerEvent(ledger, PERSON_A, {
        text: `a-${index}`,
        occurredAt: now + index * 1_000,
        senderId: "user-1",
      }),
    );
  }
  const recalledId = personAEventIds[0];
  const deletedId = personAEventIds[1];
  setSourceStatus(storage, PERSON_A, recalledId, "recalled");
  setSourceStatus(storage, PERSON_A, deletedId, "deleted");
  const secondBotEventId = await addLedgerEvent(ledger, PERSON_A_SECOND_BOT, {
    text: "a-second-bot",
    occurredAt: now + 10_000,
    senderId: "user-1",
  });
  const personBEventId = await addLedgerEvent(ledger, PERSON_B, {
    text: "b-0",
    occurredAt: now + 20_000,
    senderId: "user-2",
  });

  const items = [];
  let cursor = null;
  for (let page = 0; page < 6; page += 1) {
    const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
    const response = await jsonRequest(
      app,
      `/api/ledger?routeId=${encodeURIComponent(routeKey(PERSON_A))}&limit=2${suffix}`,
    );
    assert.equal(response.status, 200);
    assert.equal(response.body.ok, true);
    items.push(...response.body.items);
    cursor = response.body.nextCursor;
    if (cursor === null) break;
  }
  assert.equal(cursor, null);
  assert.equal(items.length, 4, "5 条中 1 删除不可见、1 撤回以墓碑可见");
  assert.deepEqual(
    new Set(items.map((item) => item.id)),
    new Set([
      recalledId,
      personAEventIds[2],
      personAEventIds[3],
      personAEventIds[4],
    ]),
  );
  assert.equal(
    items.some((item) => item.id === deletedId),
    false,
  );
  assert.equal(
    items.some((item) => item.id === secondBotEventId || item.id === personBEventId),
    false,
  );
  const tombstone = items.find((item) => item.id === recalledId);
  assert.equal(tombstone.body, null);
  assert.equal(tombstone.retracted, true);
  for (const item of items) {
    assert.equal(item.routeId, routeKey(PERSON_A));
  }

  const onlyPersonB = await jsonRequest(
    app,
    `/api/ledger?routeId=${encodeURIComponent(routeKey(PERSON_B))}&userId=user-2&limit=20`,
  );
  assert.equal(onlyPersonB.status, 200);
  assert.equal(onlyPersonB.body.items.length, 1);
  assert.equal(onlyPersonB.body.items[0].routeId, routeKey(PERSON_B));
  assert.equal(onlyPersonB.body.items[0].id, personBEventId);

  const scopedPersonA = await jsonRequest(
    app,
    `/api/ledger?routeId=${encodeURIComponent(routeKey(PERSON_A))}&userId=user-1&limit=20`,
  );
  assert.equal(scopedPersonA.status, 200);
  for (const item of scopedPersonA.body.items) {
    assert.equal(item.routeId, routeKey(PERSON_A));
  }
  assert.equal(
    scopedPersonA.body.items.some((item) => item.id === secondBotEventId),
    false,
    "同一身份的另一个 bot 路由不能在未显式选择时串入",
  );

  fixture.setGate(false);
  const closed = await jsonRequest(
    app,
    `/api/ledger?routeId=${encodeURIComponent(routeKey(PERSON_A))}&limit=1`,
  );
  assert.equal(closed.status, 503);
  assert.equal(closed.body.ok, false);
  assert.equal(closed.body.code, "RECOVERY_GATE_CLOSED");
  fixture.setGate(true);
  const reopened = await jsonRequest(
    app,
    `/api/ledger?routeId=${encodeURIComponent(routeKey(PERSON_A))}&limit=1`,
  );
  assert.equal(reopened.status, 200);
});

test("活动详情先授权后读正文，墓碑/删除/拒绝与恢复门行为可区分", async (t) => {
  const fixture = await createTaskFixture(t, {
    blockedRouteIds: [routeKey(PERSON_C)],
  });
  const { app, storage, ledger, calls } = fixture;
  await seedTaskRoutes(storage, [PERSON_A, PERSON_B, PERSON_C]);
  const now = Date.now() - 60_000;

  const visibleId = await addLedgerEvent(ledger, PERSON_A, {
    text: "visible-body-1",
    occurredAt: now,
    senderId: "user-1",
  });
  const recalledId = await addLedgerEvent(ledger, PERSON_A, {
    text: "recalled-secret-body",
    occurredAt: now + 1,
    senderId: "user-1",
  });
  const deletedId = await addLedgerEvent(ledger, PERSON_A, {
    text: "deleted-secret-body",
    occurredAt: now + 2,
    senderId: "user-1",
  });
  const deniedId = await addLedgerEvent(ledger, PERSON_C, {
    text: "denied-secret-body",
    occurredAt: now + 3,
    senderId: "user-3",
  });
  setSourceStatus(storage, PERSON_A, recalledId, "recalled");
  setSourceStatus(storage, PERSON_A, deletedId, "deleted");

  const beforeDenied = calls.get;
  const denied = await jsonRequest(
    app,
    `/api/console/activity/${encodeURIComponent(deniedId)}`,
  );
  assert.equal(denied.status, 404);
  assert.equal(denied.body.ok, false);
  assert.equal(JSON.stringify(denied.body).includes("denied-secret-body"), false);
  assert.equal(calls.get, beforeDenied, "授权前不得调用账本正文读取");

  const deleted = await jsonRequest(
    app,
    `/api/console/activity/${encodeURIComponent(deletedId)}`,
  );
  assert.equal(deleted.status, 404);
  assert.equal(deleted.body.ok, false);
  assert.equal(JSON.stringify(deleted.body).includes("deleted-secret-body"), false);
  assert.equal(denied.body.code, deleted.body.code, "拒绝与删除必须统一 404 语义");
  assert.equal(calls.get, beforeDenied, "墓碑/删除不得读正文");

  const unknown = await jsonRequest(
    app,
    "/api/console/activity/00000000-0000-4000-8000-000000000000",
  );
  assert.equal(unknown.status, 404);
  assert.equal(calls.get, beforeDenied);

  const recalled = await jsonRequest(
    app,
    `/api/console/activity/${encodeURIComponent(recalledId)}`,
  );
  assert.equal(recalled.status, 200);
  assert.equal(recalled.body.ok, true);
  assert.equal(recalled.body.item.body, null);
  assert.equal(recalled.body.item.retracted, true);
  assert.equal(recalled.body.item.sourceStatus, "recalled");
  assert.equal(
    JSON.stringify(recalled.body).includes("recalled-secret-body"),
    false,
  );
  assert.equal(calls.get, beforeDenied, "墓碑也不得先读正文再抹除");

  const visible = await jsonRequest(
    app,
    `/api/console/activity/${encodeURIComponent(visibleId)}`,
  );
  assert.equal(visible.status, 200);
  assert.equal(visible.body.ok, true);
  assert.equal(visible.body.item.recordId, visibleId);
  assert.equal(visible.body.item.routeId, routeKey(PERSON_A));
  assert.equal(visible.body.item.userId, "user-1");
  assert.equal(visible.body.item.body, "visible-body-1");
  assert.equal(visible.body.item.retracted, false);
  assert.equal(visible.body.item.role, "user");
  assert.equal(typeof visible.body.item.occurredAt, "number");
  assert.equal(Array.isArray(visible.body.item.deliveries), true);
  const serialized = JSON.stringify(visible.body);
  for (const forbidden of [
    "payload_json",
    "segments_json",
    "systemPrompt",
    "authorization",
    "token",
    "/home/",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `详情不得泄露 ${forbidden}`);
  }
  assert.equal(calls.get, beforeDenied + 1);

  fixture.setGate(false);
  const closed = await jsonRequest(
    app,
    `/api/console/activity/${encodeURIComponent(visibleId)}`,
  );
  assert.equal(closed.status, 503);
  assert.equal(closed.body.ok, false);
  assert.equal(calls.get, beforeDenied + 1, "恢复门关闭时不得继续读正文");
  fixture.setGate(true);
});

test("人格生效快照返回相对包路径且不泄露系统提示词原文", async (t) => {
  const app = await createFixture(t);
  const response = await jsonRequest(app, "/api/console/persona/effective");
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.available, true);
  assert.equal(typeof response.body.name, "string");
  assert.notEqual(response.body.name.trim(), "");
  assert.equal(typeof response.body.source, "string");
  assert.equal(Array.isArray(response.body.warnings), true);
  assert.equal(typeof response.body.promptSummary, "string");
  assert.equal(Object.hasOwn(response.body, "systemPrompt"), false);
  assert.equal(
    response.body.package === null || typeof response.body.package === "string",
    true,
  );
  if (typeof response.body.package === "string") {
    assert.equal(path.isAbsolute(response.body.package), false);
  }
  if (Object.hasOwn(response.body, "configVersion")) {
    assert.equal(Number.isInteger(response.body.configVersion), true);
  }
  const serialized = JSON.stringify(response.body);
  assert.equal(serialized.includes(process.cwd()), false);
  assert.equal(serialized.includes("/home/"), false);
});

test("未装配存储与读门时新增查询显式 503，而不是空列表", async (t) => {
  const app = await createFixture(t);
  const objects = await jsonRequest(app, "/api/console/objects?kind=person");
  assert.equal(objects.status, 503);
  assert.equal(objects.body.ok, false);
  assert.equal(Array.isArray(objects.body.items), false);
  assert.equal(typeof objects.body.code, "string");

  const contexts = await jsonRequest(
    app,
    "/api/console/objects/identity-x/contexts?kind=person",
  );
  assert.equal(contexts.status, 503);
  assert.equal(contexts.body.ok, false);

  const activity = await jsonRequest(
    app,
    "/api/console/activity/00000000-0000-4000-8000-000000000000",
  );
  assert.equal(activity.status, 503);
  assert.equal(activity.body.ok, false);
});
