// 阶段 2 读链定向测试：真实 SQLite 来源/记忆/历史 + Hub 可信 access + 读闸门。
// 只使用合成目录与合成事件；不启动应用、不连接 QQ/OneBot、不读取真实 data/。
import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { defaultConfig } from "../src/config.js";
import { ConversationState } from "../src/conversation-state.js";
import { routeKey } from "../src/core/keys.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { IdentityService } from "../src/identity/service.js";
import { ListService } from "../src/security/lists.js";
import { Perception } from "../src/security/perception.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";
import { UserUnderstanding } from "../src/user-understanding.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage2-reads/READS/tmp/read-chain-tests",
);
await mkdir(outputRoot, { recursive: true });

const NOW = Date.parse("2026-11-08T03:00:00Z");

const PRIVATE_ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
});
const OTHER_PRIVATE_ROUTE = Object.freeze({
  ...PRIVATE_ROUTE,
  conversationId: "user-2",
});
const GROUP_ROUTE = Object.freeze({
  ...PRIVATE_ROUTE,
  conversationType: "group",
  conversationId: "group-1",
});
const PRIVATE_ROUTE_ID = routeKey(PRIVATE_ROUTE);
const GROUP_ROUTE_ID = routeKey(GROUP_ROUTE);

let caseSeq = 0;
let eventSeq = 0;

function nextEventId() {
  eventSeq += 1;
  return `event-${eventSeq}`;
}

function makeEvent(route, text, { platformEventId = null } = {}) {
  const id = nextEventId();
  eventSeq += 1;
  return {
    route,
    platformEventId: platformEventId ?? `${id}-platform`,
    kind: "message",
    direction: "in",
    senderId: route.conversationType === "private" ? route.conversationId : "user-1",
    text,
    segments: [],
    occurredAt: NOW,
    receivedAt: NOW,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "stage2-reads",
    sequence: eventSeq,
    metadata: {},
    ledgerEventId: id,
  };
}

function botEvent(fact, text) {
  return {
    id: fact.ledgerEventId,
    channel: "onebot",
    userId: fact.senderId,
    scope: fact.route.conversationType === "group" ? "group" : "private",
    groupId:
      fact.route.conversationType === "group"
        ? fact.route.conversationId
        : undefined,
    conversationId: fact.route.conversationId,
    text,
    attachments: [],
    timestamp: NOW,
    fact,
    ledgerEventId: fact.ledgerEventId,
    sourceEventIds: [fact.ledgerEventId],
  };
}

async function createCase(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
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
  const gate = new ReadGate({ hub, storage });
  return {
    dir,
    storage,
    store,
    identity,
    sources,
    lists,
    hub,
    gate,
    async close() {
      await store.close().catch(() => {});
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function observeFact(c, fact) {
  const registered = await c.store.ledger.register(fact);
  assert.equal(registered.ok, true, registered.message);
  const eventId = registered.value.eventId;
  fact.ledgerEventId = eventId;
  const observed = await c.hub.observeInbound({ fact, eventId });
  assert.equal(observed.ok, true, observed.message);
  return eventId;
}

async function accessFor(c, fact) {
  const access = await c.gate.access({ event: botEvent(fact, fact.text ?? "") });
  assert.ok(access, "读取 access 不应为空");
  return access;
}

async function appendTurn(c, conversationKey, eventId, unitId) {
  await c.store.append(
    conversationKey,
    [{ role: "user" }, { role: "assistant" }],
    { sourceEventIds: [eventId], unitId },
  );
}

test("私聊记忆/历史不会进入群聊 access，原私聊 route 仍可读", async () => {
  const c = await createCase("private-to-group");
  try {
    const fact = makeEvent(PRIVATE_ROUTE, "我住在秘密地点");
    const eventId = await observeFact(c, fact);
    const privateAccess = await accessFor(c, fact);
    const groupAccess = await accessFor(
      c,
      makeEvent(GROUP_ROUTE, "群里聊天"),
    );

    const memoryKey = "identity-memory:test";
    const memory = await c.store.remember(memoryKey, "秘密地点在测试路 1 号", {
      type: "fact",
      importance: 9,
      status: "confirmed",
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });
    const keys = await c.gate.sourceKeysForEventIds([eventId]);
    assert.equal(keys.length, 1);
    await c.sources.attachEvidence({
      memoryKey,
      memoryId: memory.id,
      sourceKeys: keys,
    });

    const privateMemories = await c.store.memories(memoryKey, {
      access: privateAccess,
      gate: c.gate,
    });
    assert.equal(privateMemories.length, 1);
    const groupMemories = await c.store.memories(memoryKey, {
      access: groupAccess,
      gate: c.gate,
    });
    assert.equal(groupMemories.length, 0);

    const delivery = new DeliveryRepository(c.storage);
    const unit = await delivery.createPlan({
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds: [eventId],
      units: [{ kind: "text", payload: { text: "私聊回复" } }],
    });
    assert.equal(unit.ok, true, unit.message);
    assert.equal((await delivery.begin(unit.value.unitIds[0])).ok, true);
    assert.equal(
      (
        await delivery.recordSent(unit.value.unitIds[0], {
          platformMessageId: "platform-out-1",
        })
      ).ok,
      true,
    );
    await appendTurn(
      c,
      "conversation-private",
      eventId,
      unit.value.unitIds[0],
    );

    const privateHistory = await c.store.history("conversation-private", {
      access: privateAccess,
      gate: c.gate,
    });
    assert.deepEqual(
      privateHistory.map((row) => row.content),
      ["我住在秘密地点", "私聊回复"],
    );
    const groupHistory = await c.store.history("conversation-private", {
      access: groupAccess,
      gate: c.gate,
    });
    assert.equal(groupHistory.length, 0, "群 access 不能读取私聊历史");
  } finally {
    await c.close();
  }
});

test("撤回先于原文：历史与 assistant 引用一并过滤，独立有效证据保留记忆", async () => {
  const c = await createCase("recall-before-original");
  try {
    const recalledFact = makeEvent(PRIVATE_ROUTE, "撤回前的秘密正文", {
      platformEventId: "msg-recalled-1",
    });
    const recalledEventId = await observeFact(c, recalledFact);
    const aliveFact = makeEvent(PRIVATE_ROUTE, "未撤回的独立证据");
    const aliveEventId = await observeFact(c, aliveFact);

    const delivery = new DeliveryRepository(c.storage);
    const unit = await delivery.createPlan({
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds: [recalledEventId],
      units: [{ kind: "text", payload: { text: "引用秘密的回复" } }],
    });
    assert.equal(unit.ok, true, unit.message);
    assert.equal((await delivery.begin(unit.value.unitIds[0])).ok, true);
    assert.equal(
      (
        await delivery.recordSent(unit.value.unitIds[0], {
          platformMessageId: "platform-out-recalled",
        })
      ).ok,
      true,
    );
    await appendTurn(
      c,
      "conversation-recalled",
      recalledEventId,
      unit.value.unitIds[0],
    );

    const access = await accessFor(c, recalledFact);
    assert.equal(
      (await c.store.history("conversation-recalled", { access, gate: c.gate }))
        .length,
      2,
    );

    const memoryKey = "identity-memory:test";
    const recalledMemory = await c.store.remember(memoryKey, "只由撤回来源支撑", {
      type: "fact",
      importance: 8,
      status: "confirmed",
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });
    const independentMemory = await c.store.remember(
      memoryKey,
      "有独立有效证据的事实",
      {
        type: "fact",
        importance: 8,
        status: "confirmed",
        audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
      },
    );
    const recalledKeys = await c.gate.sourceKeysForEventIds([recalledEventId]);
    const aliveKeys = await c.gate.sourceKeysForEventIds([aliveEventId]);
    await c.sources.attachEvidence({
      memoryKey,
      memoryId: recalledMemory.id,
      sourceKeys: recalledKeys,
    });
    await c.sources.attachEvidence({
      memoryKey,
      memoryId: independentMemory.id,
      sourceKeys: recalledKeys,
    });
    await c.sources.attachEvidence({
      memoryKey,
      memoryId: independentMemory.id,
      sourceKeys: aliveKeys,
    });

    const recall = await c.hub.handleRecallNotice({
      ...recalledFact,
      kind: "recall",
      metadata: { noticeType: "friend_recall" },
    });
    assert.equal(recall.ok, true, recall.message);
    assert.equal(recall.value.status, "invalidated");

    const history = await c.store.history("conversation-recalled", {
      access,
      gate: c.gate,
    });
    assert.equal(history.length, 0, "撤回来源支撑的历史与 assistant 引用都应移除");

    const memories = await c.store.memories(memoryKey, {
      access,
      gate: c.gate,
    });
    assert.deepEqual(
      memories.map((memory) => memory.text),
      ["有独立有效证据的事实"],
    );
    const stated = c.storage.main
      .prepare("SELECT id, status FROM store_memories WHERE key = ?")
      .all(memoryKey);
    const byId = new Map(stated.map((row) => [row.id, row.status]));
    assert.equal(byId.get(recalledMemory.id), "retracted_pending");
    assert.equal(byId.get(independentMemory.id), "confirmed");
  } finally {
    await c.close();
  }
});

test("交付计划保存真实来源/权限版本，旧版本计划不能复用", async () => {
  const c = await createCase("delivery-versions");
  try {
    const fact = makeEvent(PRIVATE_ROUTE, "版本来源");
    await observeFact(c, fact);
    const access = await accessFor(c, fact);
    const inputVersion = await c.gate.inputVersionForEventIds([
      fact.ledgerEventId,
    ]);
    assert.equal(inputVersion, 1);
    const delivery = new DeliveryRepository(c.storage);
    const created = await delivery.createPlan({
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds: [fact.ledgerEventId],
      inputVersion,
      accessVersion: access.permissionVersion,
      units: [{ kind: "text", payload: { text: "版本回复" } }],
    });
    assert.equal(created.ok, true, created.message);
    const row = c.storage.main
      .prepare(
        "SELECT input_version, access_version FROM delivery_plans WHERE id = ?",
      )
      .get(created.value.planId);
    assert.equal(row.input_version, 1);
    assert.equal(row.access_version, access.permissionVersion);

    const stale = await delivery.createPlan({
      routeId: PRIVATE_ROUTE_ID,
      planId: created.value.planId,
      sourceEventIds: [fact.ledgerEventId],
      inputVersion: 2,
      accessVersion: access.permissionVersion,
      units: [{ kind: "text", payload: { text: "版本回复" } }],
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.code, "PLAN_VERSION_STALE");
  } finally {
    await c.close();
  }
});

test("已看到撤回不重抽；未看到只本地判断一次且 10 分钟过期", () => {
  let now = NOW;
  const randomValues = [0.1, 0.1];
  const perception = new Perception({
    now: () => now,
    random: () => randomValues.shift() ?? 0.9,
    ttlMs: 10 * 60 * 1000,
  });
  const access = { routeId: PRIVATE_ROUTE_ID };
  perception.observeHistory({
    event: { fact: { ...PRIVATE_ROUTE, platformMessageId: "pm-seen-1" } },
    access,
    sourceEventIds: ["seen-1"],
  });
  assert.equal(perception.wasSeen(PRIVATE_ROUTE_ID, "seen-1"), true);
  assert.equal(perception.wasSeen(PRIVATE_ROUTE_ID, "pm-seen-1"), true);
  assert.deepEqual(perception.onRecall({ routeIds: [PRIVATE_ROUTE_ID], eventIds: ["seen-1"] }), {
    regenerate: false,
    reason: "seen",
    key: "seen-1",
  });

  assert.equal(
    perception.onRecall({
      routeIds: [PRIVATE_ROUTE_ID],
      eventIds: ["unseen-1"],
    }).regenerate,
    true,
  );
  assert.equal(
    perception.onRecall({
      routeIds: [PRIVATE_ROUTE_ID],
      eventIds: ["unseen-1"],
    }).reason,
    "already_checked",
  );

  now = NOW + 10 * 60 * 1000 + 1;
  assert.equal(perception.wasSeen(PRIVATE_ROUTE_ID, "seen-1"), false);
  perception.clear();
});

test("记忆候选/撤回状态默认不进入普通注入，管理员审计可读", async () => {
  const c = await createCase("memory-statuses");
  try {
    const fact = makeEvent(PRIVATE_ROUTE, "候选来源");
    const eventId = await observeFact(c, fact);
    const access = await accessFor(c, fact);
    const memoryKey = "identity-memory:status";
    const candidate = await c.store.remember(memoryKey, "待确认候选", {
      status: "candidate",
      importance: 1,
      audience: { kind: "none" },
    });
    const retracted = await c.store.remember(memoryKey, "待撤回确认", {
      status: "retracted_pending",
      importance: 2,
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });
    const confirmed = await c.store.remember(memoryKey, "确认事实", {
      status: "confirmed",
      importance: 3,
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });
    assert.ok(candidate?.id && retracted?.id && confirmed?.id);

    const visible = await c.store.memories(memoryKey, {
      access,
      gate: c.gate,
    });
    assert.deepEqual(
      visible.map((memory) => memory.text),
      ["确认事实", "待确认候选"],
    );
    const auditAccess = await c.gate.access({
      event: botEvent(fact, "审计"),
      purpose: "admin_audit",
    });
    assert.ok(auditAccess);
    const audited = await c.store.memories(memoryKey, {
      access: auditAccess,
      gate: c.gate,
    });
    assert.equal(audited.length, 3);
    assert.equal(
      (await c.gate.sourceKeysForEventIds([eventId])).length,
      1,
    );
  } finally {
    await c.close();
  }
});
test("明确删除清理原文/派生但保留墓碑；派生注入按来源版本保守退出", async () => {
  const c = await createCase("delete-projection");
  try {
    const { readFile } = await import("node:fs/promises");
    const fact = makeEvent(PRIVATE_ROUTE, "会被删除的秘密正文");
    const eventId = await observeFact(c, fact);
    const access = await accessFor(c, fact);
    const event = botEvent(fact, "会被删除的秘密正文");
    const snapshot = await c.gate.captureSnapshot({ eventIds: [eventId] });
    assert.ok(snapshot.keys.length > 0);

    const delivery = new DeliveryRepository(c.storage);
    const plan = await delivery.createPlan({
      routeId: PRIVATE_ROUTE_ID,
      sourceEventIds: [eventId],
      units: [{ kind: "text", payload: { text: "派生回复正文" } }],
    });
    assert.equal(plan.ok, true, plan.message);
    const unitId = plan.value.unitIds[0];
    assert.equal((await delivery.begin(unitId)).ok, true);
    assert.equal(
      (await delivery.recordSent(unitId, { platformMessageId: "platform-out-del" })).ok,
      true,
    );
    await appendTurn(c, "conversation-delete", eventId, unitId);

    const memoryKey = "identity-memory:delete";
    const memory = await c.store.remember(memoryKey, "只来自这段秘密的记忆", {
      type: "fact",
      importance: 9,
      status: "confirmed",
      audience: { kind: "private", routeIds: [PRIVATE_ROUTE_ID] },
    });
    await c.sources.attachEvidence({
      memoryKey,
      memoryId: memory.id,
      sourceKeys: snapshot.keys,
    });

    const state = new ConversationState({ root: c.dir, sources: c.sources });
    await state.init();
    const conversationKey = "a".repeat(64);
    assert.equal(
      await state.updateTurn({
        conversationKey,
        event,
        config: {},
        review: {
          topic: "秘密话题",
          globalEmotion: {
            action: "warm",
            happiness: 0,
            energy: 0,
            interest: 0,
            calm: 0,
          },
        },
        access,
        sourceSnapshot: snapshot,
        sources: c.sources,
      }),
      true,
    );

    const config = structuredClone(defaultConfig);
    config.demo = false;
    config.userUnderstanding.enabled = true;
    config.userUnderstanding.timezone = "Asia/Shanghai";
    const understanding = new UserUnderstanding({
      root: c.dir,
      getConfig: () => config,
      chat: async () => {
        throw new Error("不应调用模型");
      },
      sources: c.sources,
      logger: { info() {}, warn() {}, error() {} },
    });
    await understanding.init();
    assert.equal(
      await understanding.recordTurn({
        event,
        messages: [{ role: "user", content: "会被删除的秘密正文" }],
        access,
        sourceSnapshot: snapshot,
      }),
      true,
    );

    // 与 index.js 相同的真实投影顺序。
    c.hub.registerProjectionHook("runtime-reads", async ({
      operation,
      affectedSourceKeys = [],
      affectedArtifactIds = [],
      affectedRouteIds = [],
    }) => {
      await state.invalidateDerived({
        artifactIds: affectedArtifactIds,
        sourceKeys: affectedSourceKeys,
        routeIds: affectedRouteIds,
      });
      await understanding.invalidateDerived({
        artifactIds: affectedArtifactIds,
        sourceKeys: affectedSourceKeys,
        routeIds: affectedRouteIds,
      });
      if (operation?.kind === "delete") {
        const { cleanupDeletedSources } = await import(
          "../src/security/derived-cleanup.js"
        );
        await cleanupDeletedSources({ storage: c.storage, affectedSourceKeys });
      }
      return { ok: true };
    });

    const invalidated = await c.hub.invalidateSources({
      kind: "delete",
      sourceKeys: snapshot.keys,
    });
    assert.equal(invalidated.ok, true, invalidated.message);

    const tombstone = c.storage.main
      .prepare("SELECT status FROM source_status WHERE source_key = ?")
      .get(snapshot.keys[0]);
    assert.equal(tombstone.status, "deleted");
    const yearResult = c.storage
      .year(2026)
      .prepare("SELECT dedupe_key, segments_json FROM events WHERE id = ?")
      .get(eventId);
    assert.ok(yearResult.dedupe_key, "去重墓碑必须保留");
    const envelope = JSON.parse(yearResult.segments_json);
    assert.equal(envelope.text, "");
    assert.deepEqual(envelope.segments, []);

    assert.equal(
      c.storage.main
        .prepare("SELECT COUNT(*) AS n FROM store_history WHERE source_event_id = ?")
        .get(eventId).n,
      0,
    );
    const redacted = c.storage.main
      .prepare("SELECT payload_json FROM delivery_units WHERE id = ?")
      .get(unitId);
    assert.equal(JSON.parse(redacted.payload_json).text, "");
    assert.equal((await c.store.memories(memoryKey)).length, 0);

    const context = await state.context(conversationKey, {}, Date.now(), { access });
    assert.equal(context.conversation, null);
    const saved = JSON.parse(
      await readFile(path.join(c.dir, "data", "user-understanding.json"), "utf8"),
    );
    const user = Object.values(saved.users)[0];
    const day = Object.values(user.days)[0];
    assert.equal(day.rawMessages.length, 0);
    assert.equal(day.dailySkipped, true);
  } finally {
    await c.close();
  }
});

test("生成前快照携带原版本，来源失效后判 stale 且基准不刷新", async () => {
  const c = await createCase("snapshot-stale");
  try {
    const fact = makeEvent(PRIVATE_ROUTE, "快照来源");
    const eventId = await observeFact(c, fact);
    const snapshot = await c.gate.captureSnapshot({ eventIds: [eventId] });
    assert.equal(snapshot.keys.length, 1);
    assert.equal(c.gate.inputVersionForSnapshot(snapshot), 1);
    assert.equal(await c.gate.snapshotIsCurrent(snapshot), true);

    const operationId = `recall:snapshot-${eventId}`;
    const invalidated = await c.sources.invalidate({
      operationId,
      kind: "recall",
      sourceKeys: snapshot.keys,
      routeIds: [PRIVATE_ROUTE_ID],
    });
    assert.equal(invalidated.ok, true, invalidated.message);
    const projected = await c.hub.projectOperation(operationId);
    assert.equal(projected.ok, true, projected.message);

    assert.equal(c.gate.inputVersionForSnapshot(snapshot), 1);
    assert.equal(snapshot.sources[0].version, 1);
    assert.equal(await c.gate.snapshotIsCurrent(snapshot), false);
    const fresh = await c.gate.captureSnapshot({ eventIds: [eventId] });
    assert.notEqual(fresh.sources[0].version, 1);
  } finally {
    await c.close();
  }
});
