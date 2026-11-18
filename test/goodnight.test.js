// S6D：真实 Rhythm 周期 + Stage3Hub 父槽 + 原预算/唯一 gateway 的主动晚安。
//
// 平台发送器是假实现（不触网、不连 QQ）；OneBot 归一化、Ingress、GovernanceHub、
// ReadGate、Stage3Hub、ActionService、RelationshipService、ActivityService、
// ExpressionPlan、deliverPreparedPlan、SQLite 账本与 Store 都是真实实现。
// 时钟可推进，但发送计划仍受真实墙钟过期约束，所以窗口贴着测试进程时间之后。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { normalizeOneBotEvent } from "../src/adapters/onebot-normalize.js";
import { defaultConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { ConversationDeliveryQueue } from "../src/compat/delivery.js";
import { ActionService } from "../src/hub/actions.js";
import { ActivityService } from "../src/hub/activity.js";
import { GovernanceHub } from "../src/hub/governance.js";
import { GoodnightPreferenceCommand } from "../src/hub/goodnight-preference.js";
import { IngressService } from "../src/hub/ingress.js";
import { RhythmService } from "../src/hub/rhythm.js";
import { canCollectEvent } from "../src/hub/runtime-policy.js";
import { GoodnightCoordinator } from "../src/hub/scenarios/goodnight.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { IdentityService } from "../src/identity/service.js";
import { createReplyFlow } from "../src/index.js";
import { RelationshipService } from "../src/memory/relationships.js";
import { ListService } from "../src/security/lists.js";
import { ReadGate } from "../src/security/read-gate.js";
import { SourceService } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { normalizeContactPreference } from "../src/memory/relationships.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { Store } from "../src/store.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const TMP_ROOT = path.resolve(
  testDir,
  "../.harness/stage6-implementation/S6D/tmp/goodnight-",
);
mkdirSync(TMP_ROOT, { recursive: true });

const BOT_ID = "bot-s6d-onebot";
const BOT_QQ = "bot-s6d-qq";
const PERSONA_TEMPLATES = ["该睡啦，晚安。", "明天见，晚安呀。"];
const SILENT = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function createClock(start) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += ms;
    },
  };
}

async function waitFor(predicate, label) {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`等待超时：${label}`);
}

// 可控延迟：让真实 delivery queue 停在 sleep 阶段，便于在“已排队、未开始
// transport”的窗口内触发取消；resolve 后再继续进入发送边界。
function controllableDelay() {
  const waits = [];
  const sleep = (_ms, signal) =>
    new Promise((resolve, reject) => {
      const entry = { resolve, reject };
      waits.push(entry);
      const onAbort = () => {
        const error = new Error("delivery aborted");
        error.name = "AbortError";
        reject(error);
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
    });
  return { waits, sleep };
}

function shanghaiParts(ms) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") parts[part.type] = part.value;
  }
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

// 上海固定 UTC+8（无夏令时）；选 21:00 作为起点，推进 1h50m 即 22:50，
// 正处于 23:00 睡眠前的 preparing_sleep 最后窗口。
function shanghaiEpoch(year, month, day, hour, minute) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0);
}

function windowBaseMs() {
  const real = Date.now();
  const parts = shanghaiParts(real);
  let base = shanghaiEpoch(parts.year, parts.month, parts.day, 21, 0);
  if (base <= real) {
    base = shanghaiEpoch(parts.year, parts.month, parts.day + 1, 21, 0);
  }
  return base;
}

function testConfig() {
  const config = structuredClone(defaultConfig);
  config.demo = true;
  config.policy.paused = false;
  config.policy.allowedUsers = [];
  config.policy.allowedGroups = [];
  config.replyDelay = { ...config.replyDelay, enabled: false };
  config.rhythm = { wakeHour: 8, sleepStartHour: 23 };
  config.goodnight = {
    enabled: true,
    windowMinutes: 15,
    recentExchangeHours: 24,
    minCloseness: 70,
    maxIdentitiesPerCycle: 3,
    maxCandidates: 8,
  };
  return config;
}

function onebotRoute(userId) {
  return {
    platform: "onebot",
    namespace: "default",
    botAccountId: BOT_ID,
    conversationType: "private",
    conversationId: userId,
  };
}

function qqRoute(userId) {
  return {
    platform: "qq",
    namespace: "default",
    botAccountId: BOT_QQ,
    conversationType: "private",
    conversationId: userId,
  };
}

function messagePayload(route, text, clock, sequence) {
  return {
    post_type: "message",
    message_type: "private",
    self_id: route.botAccountId,
    user_id: route.conversationId,
    message_id: `pm-${sequence}`,
    raw_message: text,
    message: text,
    time: Math.floor(clock.now() / 1000),
  };
}

let factSequence = 0;

function manualFact(route, text, clock) {
  factSequence += 1;
  const now = clock.now();
  return {
    route: { ...route },
    platformEventId: `pm-${route.platform}-${factSequence}`,
    kind: "message",
    direction: "in",
    senderId: route.conversationId,
    text,
    segments: [{ type: "text", text }],
    occurredAt: now,
    receivedAt: now,
    originalTimestamp: new Date(now).toISOString(),
    replyToKey: null,
    epoch: "s6d-goodnight-test",
    sequence: factSequence,
    metadata: { mentionedSelf: false, selfMessage: false },
  };
}

async function createHarness(t, { sendFails = false, sleep = async () => {} } = {}) {
  const root = mkdtempSync(TMP_ROOT);
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  const store = await new Store(root, { storage }).init();
  const clock = createClock(windowBaseMs());
  const config = testConfig();
  const stats = {
    attempts: 0,
    sent: [],
    chatCalls: 0,
    engineCalls: 0,
  };

  const identity = new IdentityService(storage);
  const sources = new SourceService(storage, {
    journalPath: path.join(root, "revocations.jsonl"),
    now: () => clock.now(),
  });
  await sources.init();
  const lists = new ListService(storage, { now: () => clock.now() });
  const hub = new GovernanceHub({
    storage,
    identity,
    sources,
    lists,
    logger: SILENT,
    now: () => clock.now(),
  });
  await hub.init();
  const readGate = new ReadGate({ hub, storage });
  const runtimeGate = {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
  };
  const activity = new ActivityService(storage, { now: () => clock.now() });
  const relationships = new RelationshipService(storage, {
    getPolicy: () => ({}),
  });
  const rhythm = new RhythmService(storage, {
    now: () => clock.now(),
    random: () => 0.5,
  });
  const actions = new ActionService({
    storage,
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now(),
  });
  const stage3 = new Stage3Hub({
    actions,
    budgetedChat: async () => {
      stats.chatCalls += 1;
      throw new Error("晚安不应调用模型");
    },
    budgetedWebSearch: async () => {
      throw new Error("晚安不应联网");
    },
    getConfig: () => config,
    logger: SILENT,
    now: () => clock.now(),
    readGate,
    relationships,
    activity,
    rhythm,
    isPlatformReady: () => true,
    isRestoreReady: () => true,
    isRouteBlocked: () => false,
  });
  const adapter = {
    async send(_event, reply) {
      stats.attempts += 1;
      if (sendFails) throw new Error("fake platform offline");
      stats.sent.push({ text: reply.text });
      return { message_id: `platform-${stats.attempts}` };
    },
    async setInputStatus() {},
  };
  const engine = {
    async handle() {
      stats.engineCalls += 1;
      throw new Error("晚安不应走 Engine");
    },
    async beforeDelivery() {},
  };
  const delivery = new DeliveryRepository(storage);
  const queue = new ConversationDeliveryQueue({ sleep });
  const replyFlow = createReplyFlow({
    getConfig: () => config,
    engine,
    delivery: queue,
    typing: { start: () => () => {} },
    activity,
    journal: delivery,
    governance: { hub, gate: runtimeGate },
    readGate,
    logger: SILENT,
    isTakeover: async () => false,
  });
  const deliver = (args) =>
    replyFlow.deliverPreparedPlan(adapter, args.event, args.reply, {
      plan: args.plan,
      access: args.access,
      sourceEventIds: args.sourceEventIds,
      inputVersion: args.inputVersion,
      accessVersion: args.accessVersion,
      signal: args.signal,
      beforeSend: args.beforeSend,
      onStatus: args.onStatus,
    });
  const ingress = new IngressService({
    ledger: store.ledger,
    canCollect: (event) => canCollectEvent(config, event),
  });
  const persona = {
    id: "alice",
    name: "Alice",
    goodnightTemplates: [...PERSONA_TEMPLATES],
  };
  const coordinator = new GoodnightCoordinator({
    storage,
    getConfig: () => config,
    getPersona: () => persona,
    stage3,
    readGate,
    identity,
    relationships,
    activity,
    store,
    deliver,
    chatExit: null,
    logger: SILENT,
    now: () => clock.now(),
    timeZone: "Asia/Shanghai",
  });
  await coordinator.init();

  const harness = {
    root,
    storage,
    store,
    clock,
    config,
    persona,
    identity,
    sources,
    lists,
    hub,
    readGate,
    runtimeGate,
    activity,
    relationships,
    rhythm,
    actions,
    stage3,
    adapter,
    replyFlow,
    delivery,
    ingress,
    coordinator,
    stats,
    async acceptFact(fact) {
      const accepted = await ingress.accept(fact);
      assert.equal(accepted.ok, true, accepted.message);
      assert.equal(accepted.value.status, "accepted");
      const observed = await hub.observeInbound({
        fact,
        eventId: accepted.value.eventId,
      });
      assert.equal(observed.ok, true, observed.message);
      return { fact, eventId: accepted.value.eventId, sourceKey: observed.value.key };
    },
    async seedExchange(route, text = "晚上好") {
      let fact;
      if (route.platform === "onebot") {
        factSequence += 1;
        fact = normalizeOneBotEvent(
          messagePayload(route, text, clock, factSequence),
          {
            namespace: route.namespace,
            epoch: "s6d-goodnight-test",
            sequence: factSequence,
            receivedAt: clock.now(),
          },
        );
        assert.ok(fact, "真实 OneBot 归一化应成功");
      } else {
        fact = manualFact(route, text, clock);
      }
      const accepted = await this.acceptFact(fact);
      const resolved = await identity.resolve({
        platform: route.platform,
        namespace: route.namespace,
        externalId: route.conversationId,
      });
      assert.equal(resolved.ok, true, resolved.message);
      await store.append(routeKey(route), [
        { role: "user", sourceEventIds: [accepted.eventId] },
      ]);
      const created = await delivery.createPlan({
        routeId: routeKey(route),
        units: [{ kind: "text", payload: { text: "之前聊过一句。" } }],
      });
      assert.equal(created.ok, true, created.message);
      const unitId = created.value.unitIds[0];
      assert.equal((await delivery.begin(unitId)).ok, true);
      assert.equal(
        (
          await delivery.recordSent(unitId, {
            platformMessageId: `pm-out-${unitId}`,
          })
        ).ok,
        true,
      );
      // recordSent 用真实墙钟；把固定装置时间对齐到可推进时钟，避免
      // 24h 近期交流窗口在“未来时钟”下把测试装置排除。
      storage.main
        .prepare("UPDATE delivery_units SET updated_at = ? WHERE id = ?")
        .run(clock.now(), unitId);
      await store.append(routeKey(route), [{ role: "assistant", unitId }]);
      return {
        eventId: accepted.eventId,
        sourceKey: accepted.sourceKey,
        unitId,
        identityId: resolved.value.identityId,
        linkId: resolved.value.linkId,
      };
    },
    async seedRelationship(identityId, { closeness = 75, preference = "welcome" } = {}) {
      const subjectKey = JSON.stringify(["user", identityId]);
      const view = await relationships.get(
        { type: "user", id: identityId },
        { known: true },
      );
      assert.equal(view.ok, true, view.message);
      storage.main
        .prepare(
          "UPDATE relationships SET closeness = ?, base_closeness = ? WHERE subject_key = ?",
        )
        .run(closeness, closeness, subjectKey);
      const written = await relationships.setContactPreference({
        subject: { type: "user", id: identityId },
        preference,
        sourceKey: `seed-pref:${identityId}:${preference}:${clock.now()}`,
      });
      assert.equal(written.ok, true, written.message);
      assert.equal(
        normalizeContactPreference(
          (await relationships.get({ type: "user", id: identityId })).value
            .contactPreference,
        ),
        preference,
      );
    },
    claims(sleepCycleId) {
      if (typeof sleepCycleId === "string") {
        return storage.main
          .prepare(
            "SELECT * FROM goodnight_claims WHERE sleep_cycle_id = ? ORDER BY created_at, id",
          )
          .all(sleepCycleId);
      }
      return storage.main
        .prepare("SELECT * FROM goodnight_claims ORDER BY created_at, id")
        .all();
    },
    sendAttempts() {
      return storage.main
        .prepare("SELECT COUNT(*) AS total FROM delivery_units")
        .get().total;
    },
    async cleanup() {
      await coordinator.close().catch(() => {});
      await coordinator.drain().catch(() => {});
      await stage3.close().catch(() => {});
      try {
        actions.close();
      } catch {
        // 已关闭时忽略。
      }
      await store.close().catch(() => {});
      await storage.close().catch(() => {});
      rmSync(root, { recursive: true, force: true });
    },
  };
  t.after(() => harness.cleanup());
  return harness;
}

test("①同一内部身份跨两个平台同一睡眠周期至多一条；unknown/restart 不补投", async (t) => {
  const harness = await createHarness(t);
  const routeA = onebotRoute("u-shared");
  const routeB = qqRoute("u-shared");
  const first = await harness.seedExchange(routeA, "晚上好");
  const second = await harness.seedExchange(routeB, "还没睡");

  const merged = await harness.identity.merge(
    [first.linkId, second.linkId],
    { operationId: "merge-s6d-goodnight", reason: "explicit" },
  );
  assert.equal(merged.ok, true, merged.message);
  const identityId = merged.value.identityId;
  await harness.seedRelationship(identityId);

  harness.clock.advance(110 * 60_000); // 22:50，preparing_sleep 窗口内
  const window = await harness.coordinator.inspectWindow();
  assert.equal(window.ready, true, window.reason ?? "window");

  const outcome = await harness.coordinator.tick();
  assert.equal(outcome.status, "sent", JSON.stringify(outcome));
  assert.equal(harness.stats.sent.length, 1);
  assert.equal(harness.stats.chatCalls, 0);
  assert.equal(harness.stats.engineCalls, 0);

  // 第二次 tick 同周期：同身份已有 sent 占位，不得从另一平台补投。
  const again = await harness.coordinator.tick();
  assert.notEqual(again.status, "sent");
  assert.equal(harness.stats.sent.length, 1);
  const claims = harness.claims(outcome.sleepCycleId);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].state, "sent");
  assert.ok(claims[0].unit_id);
  assert.equal(harness.stats.attempts, 1);

  // 在途结果未知 → 保留 claim；重启恢复为 unknown；均不得补投。
  const failed = await createHarness(t, { sendFails: true });
  const failedSeed = await failed.seedExchange(onebotRoute("u-unknown"), "在吗");
  await failed.seedRelationship(failedSeed.identityId);
  failed.clock.advance(110 * 60_000);
  const unknown = await failed.coordinator.tick();
  assert.equal(unknown.status, "unknown", JSON.stringify(unknown));
  assert.equal(failed.stats.sent.length, 0);
  const unknownClaim = failed.claims(unknown.sleepCycleId)[0];
  assert.equal(unknownClaim.state, "unknown");
  assert.equal((await failed.coordinator.tick()).status, "none");
  assert.equal(failed.stats.attempts, 1);

  failed.storage.main
    .prepare("UPDATE goodnight_claims SET state = 'sending' WHERE id = ?")
    .run(unknownClaim.id);
  await failed.coordinator.init();
  const recovered = failed.claims(unknown.sleepCycleId)[0];
  assert.equal(recovered.state, "unknown");
  assert.equal(recovered.reason, "restart_inflight");
  assert.equal((await failed.coordinator.tick()).status, "none");
  assert.equal(failed.stats.attempts, 1);
});

test("②睡眠周期跨重复 ensureDay、普通重启与午夜稳定；新周期正常恢复", async (t) => {
  const harness = await createHarness(t);
  const route = onebotRoute("u-cycle");
  const seeded = await harness.seedExchange(route, "晚上好");
  await harness.seedRelationship(seeded.identityId);

  const view1 = await harness.coordinator.inspectWindow();
  const ensured = await harness.rhythm.ensureDay({
    personaId: "alice",
    timeZone: "Asia/Shanghai",
    config: { wakeHour: 8, sleepStartHour: 23 },
  });
  assert.equal(ensured.ok, true, ensured.message);
  const repeated = await harness.rhythm.current({
    personaId: "alice",
    timeZone: "Asia/Shanghai",
  });
  assert.equal(repeated.value.sleepCycleId, view1.sleepCycleId);

  // “普通重启”：新的 RhythmService 实例读同一持久计划，周期不重新生成。
  const restartedRhythm = new RhythmService(harness.storage, {
    now: () => harness.clock.now(),
    random: () => 0.5,
  });
  const restartedDay = await restartedRhythm.ensureDay({
    personaId: "alice",
    timeZone: "Asia/Shanghai",
    config: { wakeHour: 8, sleepStartHour: 23 },
  });
  assert.equal(restartedDay.ok, true, restartedDay.message);
  const restarted = await restartedRhythm.current({
    personaId: "alice",
    timeZone: "Asia/Shanghai",
  });
  assert.equal(restarted.value.sleepCycleId, view1.sleepCycleId);

  harness.clock.advance(110 * 60_000);
  const sent = await harness.coordinator.tick();
  assert.equal(sent.status, "sent", JSON.stringify(sent));
  assert.equal(sent.sleepCycleId, view1.sleepCycleId);

  // 过午夜：新的一天有新的计划与新的周期身份，旧 claim 不被改写。
  harness.clock.advance(160 * 60_000); // 次日 01:30
  const afterMidnight = await harness.coordinator.inspectWindow();
  assert.equal(afterMidnight.available, true);
  assert.notEqual(afterMidnight.sleepCycleId, view1.sleepCycleId);
  assert.equal(afterMidnight.state, "sleep");
  assert.equal((await harness.coordinator.tick()).status, "sleeping");

  // 次日 22:50：新周期正常恢复，可再发一次（上一夜的事实不重放）。
  harness.clock.advance(21 * 3_600_000 + 20 * 60_000);
  const restoredWindow = await harness.coordinator.inspectWindow();
  assert.equal(restoredWindow.ready, true, restoredWindow.reason ?? "window");
  assert.notEqual(restoredWindow.sleepCycleId, view1.sleepCycleId);
  const nextSeed = await harness.seedExchange(route, "明天也聊");
  assert.equal(nextSeed.identityId, seeded.identityId);
  const nextSent = await harness.coordinator.tick();
  assert.equal(nextSent.status, "sent", JSON.stringify(nextSent));
  assert.equal(nextSent.sleepCycleId, restoredWindow.sleepCycleId);
  assert.equal(harness.claims().length, 2);
  assert.deepEqual(
    harness
      .claims()
      .map((claim) => claim.sleep_cycle_id)
      .sort(),
    [view1.sleepCycleId, restoredWindow.sleepCycleId].sort(),
  );
});

test("③avoid、无真实交流、真实睡眠时均零候选零发送", async (t) => {
  const avoidHarness = await createHarness(t);
  const avoided = await avoidHarness.seedExchange(onebotRoute("u-avoid"), "晚上好");
  await avoidHarness.seedRelationship(avoided.identityId, { preference: "avoid" });
  avoidHarness.clock.advance(110 * 60_000);
  assert.equal((await avoidHarness.coordinator.tick()).status, "none");
  assert.equal(avoidHarness.stats.attempts, 0);
  assert.equal(avoidHarness.claims().length, 0);

  const emptyHarness = await createHarness(t);
  const emptySeed = await emptyHarness.seedExchange(
    onebotRoute("u-empty"),
    "点个头",
  );
  // 删掉“真实交流”证据，但保留关系欢迎偏好与私聊 route。
  emptyHarness.storage.main
    .prepare("DELETE FROM store_history WHERE route_id = ?")
    .run(routeKey(onebotRoute("u-empty")));
  await emptyHarness.seedRelationship(emptySeed.identityId);
  emptyHarness.clock.advance(110 * 60_000);
  assert.equal((await emptyHarness.coordinator.tick()).status, "none");
  assert.equal(emptyHarness.stats.attempts, 0);
  assert.equal(emptyHarness.claims().length, 0);

  const sleepHarness = await createHarness(t);
  const slept = await sleepHarness.seedExchange(onebotRoute("u-sleep"), "晚安");
  await sleepHarness.seedRelationship(slept.identityId);
  sleepHarness.clock.advance(150 * 60_000); // 23:30，真实睡眠
  const sleepingWindow = await sleepHarness.coordinator.inspectWindow();
  assert.equal(sleepingWindow.state, "sleep");
  assert.equal((await sleepHarness.coordinator.tick()).status, "sleeping");
  assert.equal(sleepHarness.stats.attempts, 0);
  assert.equal(sleepHarness.claims().length, 0);
});

test("④合法窗口内本地模板真实发送；普通工作不被夜间门豁免；零 AI", async (t) => {
  const harness = await createHarness(t);
  const route = onebotRoute("u-window");
  const seeded = await harness.seedExchange(route, "今天有点累");
  await harness.seedRelationship(seeded.identityId);

  harness.clock.advance(110 * 60_000);
  const window = await harness.coordinator.inspectWindow();
  assert.equal(window.ready, true, window.reason ?? "window");
  assert.ok(window.sleepAt - window.now <= 15 * 60_000);
  assert.ok(window.now < window.sleepAt);

  const outcome = await harness.coordinator.tick();
  assert.equal(outcome.status, "sent", JSON.stringify(outcome));
  assert.equal(harness.stats.sent.length, 1);
  assert.ok(PERSONA_TEMPLATES.includes(harness.stats.sent[0].text));
  assert.equal(harness.stats.chatCalls, 0);
  assert.equal(harness.stats.engineCalls, 0);

  const claim = harness.claims(window.sleepCycleId)[0];
  assert.equal(claim.state, "sent");
  assert.ok(claim.unit_id);
  assert.ok(claim.sent_at);
  assert.equal(outcome.sleepCycleId, window.sleepCycleId);

  const meta = await harness.store.repository.historyMeta(routeKey(route));
  const assistantRows = meta.filter((row) => row.role === "assistant");
  const last = assistantRows.at(-1);
  assert.equal(last.kind, "delivery");
  assert.equal(last.unit_id, claim.unit_id);
  const noted = harness.storage.main
    .prepare(
      "SELECT COUNT(*) AS total FROM activity_bot_units WHERE route_id = ? AND unit_id = ?",
    )
    .get(routeKey(route), claim.unit_id);
  assert.equal(noted.total, 1);

  // 同一时刻普通 passive 仍被作息门拒绝：goodnight 的窗口不是普遍豁免。
  await assert.rejects(
    harness.stage3.runWork(
      {
        type: "passive",
        route,
        dedupeKey: "passive-night-test",
        sourceEventIds: [],
      },
      async () => ({ status: "sent" }),
    ),
    (error) => error?.code === "STAGE3_SLEEP",
  );
});

test("⑤私聊 /晚安偏好 是真实可信写入口，未知默认 neutral，群聊不生效", async (t) => {
  const harness = await createHarness(t);
  const route = onebotRoute("u-pref");
  const seeded = await harness.seedExchange(route, "你好");
  const replies = [];
  const command = new GoodnightPreferenceCommand({
    identity: harness.identity,
    relationships: harness.relationships,
    getConfig: () => harness.config,
    gate: harness.runtimeGate,
    canDeliver: async () => ({ allowed: true }),
    send: async (_adapter, _event, text) => {
      replies.push(text);
      return { handled: true };
    },
    logger: SILENT,
    now: () => harness.clock.now(),
  });
  const adapter = { async send() {} };
  const makeEvent = (text) => {
    factSequence += 1;
    const fact = normalizeOneBotEvent(
      {
        ...messagePayload(route, text, harness.clock, factSequence),
        message_id: `pref-${factSequence}`,
      },
      {
        namespace: route.namespace,
        epoch: "s6d-goodnight-test",
        sequence: factSequence,
        receivedAt: harness.clock.now(),
      },
    );
    assert.ok(fact);
    return {
      id: fact.platformEventId,
      channel: "onebot",
      userId: fact.senderId,
      scope: "private",
      conversationId: route.conversationId,
      text,
      fact,
    };
  };

  const event = makeEvent("/晚安偏好 欢迎");

  assert.deepEqual(command.match(event), { action: "set", preference: "welcome" });
  const handled = await command.handle(adapter, event);
  assert.equal(handled.handled, true);
  assert.match(replies.at(-1), /已设置：欢迎/u);
  const stored = await harness.relationships.get(
    { type: "user", id: seeded.identityId },
    { known: false },
  );
  assert.equal(normalizeContactPreference(stored.value.contactPreference), "welcome");

  // 重复回执不重复写。
  const duplicate = await command.handle(adapter, event);
  assert.equal(duplicate.status, "duplicate");

  const avoidEvent = makeEvent("/晚安偏好 不要");
  assert.deepEqual(command.match(avoidEvent), {
    action: "set",
    preference: "avoid",
  });
  await command.handle(adapter, avoidEvent);
  assert.match(replies.at(-1), /已设置：不要/u);
  const avoided = await harness.relationships.get(
    { type: "user", id: seeded.identityId },
    { known: false },
  );
  assert.equal(normalizeContactPreference(avoided.value.contactPreference), "avoid");

  const showEvent = makeEvent("/晚安偏好 查看");
  assert.deepEqual(command.match(showEvent), { action: "show" });
  await command.handle(adapter, showEvent);
  assert.match(replies.at(-1), /当前晚安偏好：不要/u);

  // 群聊同前缀不匹配、不写：偏好入口只对真实私聊开放。
  const groupFact = {
    ...event.fact,
    route: { ...route, conversationType: "group", conversationId: "g-1" },
    platformEventId: "pm-group-pref-1",
  };
  const groupEvent = { ...event, scope: "group", fact: groupFact, text: "/晚安偏好 欢迎" };
  assert.equal(command.match(groupEvent), null);
  assert.equal(command.isShaped(groupEvent), true);
  const groupHandled = await command.handle(adapter, groupEvent);
  assert.deepEqual(groupHandled, { handled: false });
});

test("⑥sent/unknown 后显式 merge 仍按真实 link 同周期去重，不重置全局名额", async (t) => {
  const harness = await createHarness(t);
  const earlyRoute = onebotRoute("u-merge-early");
  const lateRoute = qqRoute("u-merge-late");
  const early = await harness.seedExchange(earlyRoute, "早先聊过");
  const late = await harness.seedExchange(lateRoute, "晚点聊过");
  // 固定身份创建顺序：最早创建的 identity 是 merge 目标，后建身份承载
  // 先发生的 sent/unknown 占位（回归：旧查询只按 target id 找 claim）。
  harness.storage.main
    .prepare("UPDATE identities SET created_at = ? WHERE id = ?")
    .run(1_000, early.identityId);
  harness.storage.main
    .prepare("UPDATE identities SET created_at = ? WHERE id = ?")
    .run(2_000, late.identityId);
  await harness.seedRelationship(late.identityId);
  harness.clock.advance(110 * 60_000);
  const sent = await harness.coordinator.tick();
  assert.equal(sent.status, "sent", JSON.stringify(sent));
  assert.equal(harness.stats.sent.length, 1);
  const claimBefore = harness.claims(sent.sleepCycleId)[0];
  assert.equal(claimBefore.identity_id, late.identityId);

  const merged = await harness.identity.merge(
    [early.linkId, late.linkId],
    { operationId: "merge-after-sent", reason: "explicit" },
  );
  assert.equal(merged.ok, true, merged.message);
  assert.equal(merged.value.identityId, early.identityId);
  await harness.seedRelationship(early.identityId);

  const again = await harness.coordinator.tick();
  assert.equal(again.status, "none", JSON.stringify(again));
  assert.equal(harness.stats.sent.length, 1);
  assert.equal(harness.stats.attempts, 1);
  const claims = harness.claims(sent.sleepCycleId);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].state, "sent");
  assert.equal(claims[0].identity_id, late.identityId);

  // unknown 同样保留占位；merge 后不得借另一平台补投或重置名额。
  const failed = await createHarness(t, { sendFails: true });
  const failedEarlyRoute = onebotRoute("u-merge-unknown-early");
  const failedLateRoute = qqRoute("u-merge-unknown-late");
  const failedEarly = await failed.seedExchange(failedEarlyRoute, "早先聊过");
  const failedLate = await failed.seedExchange(failedLateRoute, "晚点聊过");
  failed.storage.main
    .prepare("UPDATE identities SET created_at = ? WHERE id = ?")
    .run(1_000, failedEarly.identityId);
  failed.storage.main
    .prepare("UPDATE identities SET created_at = ? WHERE id = ?")
    .run(2_000, failedLate.identityId);
  await failed.seedRelationship(failedLate.identityId);
  failed.clock.advance(110 * 60_000);
  const unknown = await failed.coordinator.tick();
  assert.equal(unknown.status, "unknown", JSON.stringify(unknown));
  const unknownClaim = failed.claims(unknown.sleepCycleId)[0];
  assert.equal(unknownClaim.identity_id, failedLate.identityId);
  const failedMerge = await failed.identity.merge(
    [failedEarly.linkId, failedLate.linkId],
    { operationId: "merge-after-unknown", reason: "explicit" },
  );
  assert.equal(failedMerge.ok, true, failedMerge.message);
  assert.equal(failedMerge.value.identityId, failedEarly.identityId);
  await failed.seedRelationship(failedEarly.identityId);
  const failedAgain = await failed.coordinator.tick();
  assert.equal(failedAgain.status, "none", JSON.stringify(failedAgain));
  assert.equal(failed.stats.attempts, 1);
  assert.equal(failed.stats.sent.length, 0);
  const failedClaims = failed.claims(unknown.sleepCycleId);
  assert.equal(failedClaims.length, 1);
  assert.equal(failedClaims[0].state, "unknown");
});

test("⑦排队延迟期间取消只落 cancelled；已开始 transport 必须等真实 settle", async (t) => {
  const delay = controllableDelay();
  const queued = await createHarness(t, { sleep: delay.sleep });
  queued.config.replyDelay = {
    ...queued.config.replyDelay,
    enabled: true,
    baseMs: 3_000,
    msPerChar: 0,
    maxMs: 3_000,
    jitter: 0,
    typingIndicator: false,
  };
  const route = onebotRoute("u-queued-cancel");
  const seeded = await queued.seedExchange(route, "今晚聊得挺晚");
  await queued.seedRelationship(seeded.identityId);
  const queuedBaseline = (
    await queued.store.repository.historyMeta(routeKey(route))
  ).filter((row) => row.role === "assistant").length;
  queued.clock.advance(110 * 60_000);
  const pendingTick = queued.coordinator.tick();
  await waitFor(() => delay.waits.length === 1, "等待进入发送延迟队列");
  const queuedClaim = queued.claims().at(-1);
  assert.equal(queuedClaim.state, "pending");

  const cancelled = await queued.coordinator.cancelForInput({
    fact: { route, direction: "in" },
  });
  assert.equal(cancelled, 1);
  assert.equal(queued.claims().at(-1).state, "cancelled");
  assert.equal(queued.claims().at(-1).reason, "user_input");
  delay.waits[0].resolve();
  const outcome = await pendingTick;
  assert.equal(outcome.status, "cancelled", JSON.stringify(outcome));
  assert.equal(queued.stats.sent.length, 0);
  const history = await queued.store.repository.historyMeta(routeKey(route));
  assert.equal(
    history.filter((row) => row.role === "assistant").length,
    queuedBaseline,
  );

  // 已真正开始 transport：用户输入只能取消 pending，不能伪取消在途发送。
  const inflight = await createHarness(t);
  const inflightRoute = onebotRoute("u-inflight-real");
  const inflightSeed = await inflight.seedExchange(inflightRoute, "睡前聊两句");
  await inflight.seedRelationship(inflightSeed.identityId);
  const inflightBaseline = (
    await inflight.store.repository.historyMeta(routeKey(inflightRoute))
  ).filter((row) => row.role === "assistant").length;
  inflight.clock.advance(110 * 60_000);
  let releaseSend;
  let sendStarted = false;
  const sendGate = new Promise((resolve) => {
    releaseSend = resolve;
  });
  inflight.adapter.send = async () => {
    sendStarted = true;
    await sendGate;
    return { message_id: "inflight-real-1" };
  };
  const inflightTick = inflight.coordinator.tick();
  await waitFor(() => sendStarted, "等待真实 transport 开始");
  assert.equal(inflight.claims().at(-1).state, "sending");
  const inFlightCancel = await inflight.coordinator.cancelForInput({
    fact: { route: inflightRoute, direction: "in" },
  });
  assert.equal(inFlightCancel, 0);
  releaseSend();
  const inflightOutcome = await inflightTick;
  assert.equal(inflightOutcome.status, "sent", JSON.stringify(inflightOutcome));
  const inflightClaim = inflight.claims().at(-1);
  assert.equal(inflightClaim.state, "sent");
  assert.ok(inflightClaim.unit_id);
  const inflightHistory = await inflight.store.repository.historyMeta(
    routeKey(inflightRoute),
  );
  assert.equal(
    inflightHistory.filter((row) => row.role === "assistant").length,
    inflightBaseline + 1,
  );
});
