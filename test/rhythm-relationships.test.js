import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ActivityService } from "../src/hub/activity.js";
import { RhythmService } from "../src/hub/rhythm.js";
import { RelationshipService } from "../src/memory/relationships.js";
import {
  mainSql as rhythmRelationshipsSql,
  yearSql as rhythmRelationshipsYearSql,
} from "../src/storage/migrations/007-rhythm-relationships.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TEST_FILE = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.dirname(path.dirname(TEST_FILE));
const TASK_DIR = path.join(PROJECT_ROOT, ".harness/runs/20261109-stage3-foundation/T02");
const WORK_ROOT = path.join(TASK_DIR, "tmp");
mkdirSync(WORK_ROOT, { recursive: true });

const NOW = Date.UTC(2026, 10, 9, 12, 0, 0);

function makeClock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    set(value) {
      current = value;
    },
    advance(ms) {
      current += ms;
    },
  };
}

function valueOf(result) {
  assert.equal(result.ok, true, `expected ok, got ${result.code}: ${result.message}`);
  return result.value;
}

async function openStorage(t) {
  const dir = mkdtempSync(path.join(WORK_ROOT, "db-"));
  const storage = new SqliteStorage(dir, { dataDir: path.join(dir, "data") });
  await storage.init();
  storage.main.exec(rhythmRelationshipsSql);
  storage.main.exec(rhythmRelationshipsYearSql);
  t.after(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return storage;
}

test("relationships: source idempotency, daily cap, known subject", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  const service = new RelationshipService(storage, { now: clock.now });

  const initial = valueOf(await service.get({ type: "user", id: "u1" }));
  assert.equal(initial.closeness, 50);
  assert.equal(initial.heat, 0);
  assert.equal(initial.known, false);
  assert.equal(initial.impressionState, "pending");

  const first = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "source-1",
      reason: "substantive_chat",
      delta: 3,
      heatDelta: 2,
    }),
  );
  assert.equal(first.closeness, 53);
  assert.equal(first.heat, 2);

  const replay = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "source-1",
      reason: "substantive_chat",
      delta: 3,
      heatDelta: 2,
    }),
  );
  assert.equal(replay.closeness, 53);
  assert.equal(replay.version, first.version);

  const conflict = await service.apply({
    subject: { type: "user", id: "u1" },
    sourceKey: "source-1",
    reason: "substantive_chat",
    delta: 4,
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "SOURCE_CONFLICT");

  // 当日正向上限 5：3 + 2，第三个来源不再增加。
  const second = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "source-2",
      reason: "substantive_chat",
      delta: 5,
    }),
  );
  assert.equal(second.closeness, 55);
  const third = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "source-3",
      reason: "substantive_chat",
      delta: 5,
    }),
  );
  assert.equal(third.closeness, 55);

  const known = valueOf(await service.get({ type: "user", id: "u1" }, { known: true }));
  assert.equal(known.known, true);
  assert.equal(known.impressionState, "closed");
  assert.equal(known.impression.closeReason, "known_subject");
  assert.equal(known.closeness, 55);

  const group = valueOf(await service.get({ type: "group", id: "g1" }));
  assert.equal(group.closeness, 50);
  assert.equal(group.impressionState, "pending");
});

test("relationships: impression window closes on turns or time, capped at five", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  const service = new RelationshipService(storage, { now: clock.now });

  const first = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "imp-1",
      reason: "warmth",
      impressionDelta: 3,
      validTurn: true,
    }),
  );
  assert.equal(first.impressionState, "collecting");
  assert.equal(first.impression.adjustment, 3);
  assert.equal(first.impression.validTurns, 1);

  const second = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "imp-2",
      reason: "warmth",
      impressionDelta: 2,
      validTurn: true,
    }),
  );
  assert.equal(second.impression.adjustment, 5);
  assert.equal(second.impression.validTurns, 2);

  const third = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "imp-3",
      reason: "warmth",
      impressionDelta: 1,
      validTurn: true,
    }),
  );
  assert.equal(third.impressionState, "closed");
  assert.equal(third.impression.closeReason, "turn_limit");
  assert.equal(third.impression.adjustment, 5);
  assert.equal(third.impression.validTurns, 3);

  const closed = valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "imp-4",
      reason: "warmth",
      impressionDelta: -5,
      validTurn: true,
    }),
  );
  assert.equal(closed.impressionState, "closed");
  assert.equal(closed.impression.adjustment, 5);
  assert.equal(closed.impression.validTurns, 3);

  // 时间窗口：首次 apply 开始计时，过期后关闭且不再接受印象。
  const shortService = new RelationshipService(storage, {
    now: clock.now,
    getPolicy: () => ({ impressionHours: 0.001 }),
  });
  const opened = valueOf(
    await shortService.apply({
      subject: { type: "user", id: "u2" },
      sourceKey: "short-1",
      reason: "warmth",
      impressionDelta: 4,
      validTurn: true,
    }),
  );
  assert.equal(opened.impressionState, "collecting");
  clock.advance(10_000);
  const expiredView = valueOf(await shortService.get({ type: "user", id: "u2" }));
  assert.equal(expiredView.impressionState, "closed");
  assert.equal(expiredView.impression.closeReason, "time_elapsed");
  const expired = valueOf(
    await shortService.apply({
      subject: { type: "user", id: "u2" },
      sourceKey: "short-2",
      reason: "warmth",
      impressionDelta: 4,
      validTurn: true,
    }),
  );
  assert.equal(expired.impressionState, "closed");
  assert.equal(expired.impression.closeReason, "time_elapsed");
  assert.equal(expired.impression.adjustment, 4);
  assert.equal(expired.impression.validTurns, 1);
});

test("relationships: invalidating sources recomputes closeness, heat and preference", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  const service = new RelationshipService(storage, {
    now: clock.now,
    getPolicy: () => ({ maxDailyGain: 10 }),
  });

  valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "source-1",
      reason: "chat",
      delta: 5,
      heatDelta: 2,
      impressionDelta: 2,
      validTurn: true,
      contactPreference: "quiet",
    }),
  );
  valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "source-2",
      reason: "chat",
      delta: 4,
      heatDelta: 1,
      impressionDelta: 1,
      validTurn: true,
    }),
  );

  const before = valueOf(await service.get({ type: "user", id: "u1" }));
  assert.equal(before.closeness, 59);
  assert.equal(before.heat, 3);
  assert.equal(before.contactPreference, "quiet");
  assert.equal(before.impression.adjustment, 3);
  assert.equal(before.impression.validTurns, 2);

  const invalidated = valueOf(await service.invalidateSourceKeys(["source-1"]));
  assert.equal(invalidated.invalidated, 1);
  assert.equal(invalidated.subjects.length, 1);
  const after = invalidated.subjects[0];
  assert.equal(after.closeness, 54);
  assert.equal(after.heat, 1);
  assert.equal(after.contactPreference, null);
  assert.equal(after.impression.adjustment, 1);
  assert.equal(after.impression.validTurns, 1);
  assert.equal(after.impressionState, "collecting");

  const row = storage.main
    .prepare("SELECT applied, invalidated_at FROM relationship_changes WHERE source_key = 'source-1'")
    .get();
  assert.equal(row.applied, 0);
  assert.equal(typeof row.invalidated_at, "number");

  const replay = valueOf(await service.invalidateSourceKeys(["source-1"]));
  assert.equal(replay.invalidated, 0);
  assert.equal(replay.subjects.length, 0);
});

test("relationships: merge keeps one base and split transfers named sources", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  const service = new RelationshipService(storage, {
    now: clock.now,
    getPolicy: () => ({ maxDailyGain: 20 }),
  });

  valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "s1",
      reason: "chat",
      delta: 3,
    }),
  );
  valueOf(
    await service.apply({
      subject: { type: "user", id: "u1" },
      sourceKey: "s2",
      reason: "chat",
      delta: 2,
    }),
  );
  valueOf(
    await service.apply({
      subject: { type: "user", id: "u2" },
      sourceKey: "s2",
      reason: "chat",
      delta: 4,
    }),
  );
  valueOf(
    await service.apply({
      subject: { type: "user", id: "u2" },
      sourceKey: "s3",
      reason: "chat",
      delta: 5,
    }),
  );

  const merged = valueOf(
    await service.mergeUsers({ operationId: "merge-1", fromIds: ["u1"], toId: "u2" }),
  );
  assert.deepEqual(merged.mergedFromIds, ["u1"]);
  assert.equal(merged.relationship.closeness, 62);
  const duplicate = storage.main
    .prepare(
      `SELECT applied, invalidate_reason FROM relationship_changes
        WHERE source_key = 's2' AND invalidate_reason = 'identity_merge_duplicate'`,
    )
    .get();
  assert.equal(duplicate.applied, 0);

  const mergedReplay = valueOf(
    await service.mergeUsers({ operationId: "merge-1", fromIds: ["u1"], toId: "u2" }),
  );
  assert.deepEqual(mergedReplay, merged);

  const alias = valueOf(await service.get({ type: "user", id: "u1" }));
  assert.equal(alias.subjectId, "u2");
  assert.equal(alias.closeness, 62);

  const conflict = await service.mergeUsers({
    operationId: "merge-1",
    fromIds: ["u1"],
    toId: "u1",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "OP_CONFLICT");

  const split = valueOf(
    await service.splitUser({
      operationId: "split-1",
      fromId: "u2",
      toId: "u1",
      sourceKeys: ["s1"],
    }),
  );
  assert.equal(split.transferred, 1);
  assert.equal(split.from.closeness, 59);
  assert.equal(split.to.closeness, 53);
  assert.equal(split.to.subjectId, "u1");

  const splitReplay = valueOf(
    await service.splitUser({
      operationId: "split-1",
      fromId: "u2",
      toId: "u1",
      sourceKeys: ["s1"],
    }),
  );
  assert.deepEqual(splitReplay, split);

  const missing = await service.splitUser({
    operationId: "split-2",
    fromId: "u2",
    toId: "u3",
    sourceKeys: ["does-not-exist"],
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, "SOURCE_NOT_FOUND");

  const restored = valueOf(await service.get({ type: "user", id: "u1" }));
  assert.equal(restored.closeness, 53);
});

test("rhythm: one persisted plan per local day, restart-safe, DST-aware", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock(Date.UTC(2026, 10, 9, 0, 30)); // 2026-11-09 08:30 Asia/Shanghai
  let calls = 0;
  const service = new RhythmService(storage, {
    now: clock.now,
    random: () => {
      calls += 1;
      return 0.5;
    },
  });

  const day = valueOf(await service.ensureDay());
  assert.equal(day.personaId, "alice");
  assert.equal(day.localDate, "2026-11-09");
  assert.equal(day.timeZone, "Asia/Shanghai");
  assert.equal(calls, 1);
  assert.deepEqual(
    day.intervals.map((item) => item.state),
    ["sleep", "active", "normal", "low", "preparing_sleep", "sleep"],
  );
  assert.equal(day.intervals[0].startAt, Date.UTC(2026, 10, 8, 16));
  assert.equal(day.intervals.at(-1).endAt, Date.UTC(2026, 10, 9, 16));
  for (let index = 1; index < day.intervals.length; index += 1) {
    assert.equal(day.intervals[index - 1].endAt, day.intervals[index].startAt);
  }

  const midday = valueOf(await service.current());
  assert.equal(midday.day.localDate, "2026-11-09");
  assert.equal(midday.state, "active");
  assert.equal(midday.nextChangeAt, Date.UTC(2026, 10, 9, 2));

  clock.set(Date.UTC(2026, 10, 9, 15, 30)); // 23:30 local
  const late = valueOf(await service.current());
  assert.equal(late.state, "sleep");
  assert.equal(late.nextChangeAt, Date.UTC(2026, 10, 9, 16));

  // 同日改配置不重抽，重启也不重抽。
  const sameDay = valueOf(
    await service.ensureDay({ config: { sleepStartHour: 22, wakeHour: 7 } }),
  );
  assert.deepEqual(sameDay.intervals, day.intervals);
  assert.equal(calls, 1);
  let restartedCalls = 0;
  const restarted = new RhythmService(storage, {
    now: clock.now,
    random: () => {
      restartedCalls += 1;
      return 0.9;
    },
  });
  const restartedDay = valueOf(await restarted.ensureDay());
  assert.deepEqual(restartedDay.intervals, day.intervals);
  assert.equal(restartedCalls, 0);

  // 跨午夜进入下一本地日，只有新日期才重新抽一次。
  clock.set(Date.UTC(2026, 10, 9, 16, 30)); // 2026-11-10 00:30 local
  const noDay = valueOf(await service.current());
  assert.equal(noDay.day, null);
  assert.equal(noDay.state, null);
  assert.equal(noDay.nextChangeAt, null);
  const nextDay = valueOf(await service.ensureDay());
  assert.equal(nextDay.localDate, "2026-11-10");
  assert.equal(calls, 2);
  assert.equal(nextDay.intervals[0].startAt, Date.UTC(2026, 10, 9, 16));

  // DST：纽约 2026-03-08 08:00 EDT 是 12:00Z。
  const nyClock = makeClock(Date.UTC(2026, 2, 8, 12));
  const nyService = new RhythmService(storage, { now: nyClock.now, random: () => 0 });
  const nyDay = valueOf(
    await nyService.ensureDay({ personaId: "alice-ny", timeZone: "America/New_York" }),
  );
  assert.equal(nyDay.localDate, "2026-03-08");
  const active = nyDay.intervals.find((item) => item.state === "active");
  assert.equal(active.startAt, Date.UTC(2026, 2, 8, 12));
  assert.equal(active.endAt, Date.UTC(2026, 2, 8, 14));
  assert.equal(nyDay.intervals.at(-1).endAt, Date.UTC(2026, 2, 9, 4));
});

test("activity: notes, takeover, support and recover", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  const service = new ActivityService(storage, { now: clock.now, random: () => 0.5 });
  const routeId = "route-a";

  const initial = valueOf(await service.get(routeId));
  assert.equal(initial.version, 1);
  assert.equal(initial.mode, "normal");
  assert.equal(initial.lastUserAt, null);
  assert.equal(initial.lastBotAt, null);
  assert.equal(initial.care, null);

  const afterUser = valueOf(
    await service.noteUser({ routeId, eventId: "e1", sourceKey: "s1", text: "hello" }),
  );
  assert.equal(afterUser.lastUserAt, NOW);
  assert.equal(afterUser.version, 2);
  const duplicateUser = valueOf(
    await service.noteUser({ routeId, eventId: "e1", sourceKey: "s1", text: "different" }),
  );
  assert.equal(duplicateUser.version, 2);
  assert.equal(duplicateUser.lastUserAt, NOW);

  const afterBot = valueOf(await service.noteBot({ routeId, unitId: "b1" }));
  assert.equal(afterBot.lastBotAt, NOW);
  assert.equal(afterBot.version, 3);
  const duplicateBot = valueOf(await service.noteBot({ routeId, unitId: "b1" }));
  assert.equal(duplicateBot.version, 3);

  const takeover = valueOf(
    await service.setTakeover(routeId, { until: NOW + 60_000, operationId: "takeover-1" }),
  );
  assert.equal(takeover.mode, "takeover");
  assert.equal(takeover.takeoverUntil, NOW + 60_000);
  const takeoverReplay = valueOf(
    await service.setTakeover(routeId, { until: NOW + 60_000, operationId: "takeover-1" }),
  );
  assert.deepEqual(takeoverReplay, takeover);
  const takeoverConflict = await service.setTakeover(routeId, {
    until: NOW + 120_000,
    operationId: "takeover-1",
  });
  assert.equal(takeoverConflict.ok, false);
  assert.equal(takeoverConflict.code, "OP_CONFLICT");

  const support = valueOf(
    await service.setSupport(routeId, { state: "crisis", expiresAt: NOW + 30_000 }),
  );
  assert.equal(support.mode, "takeover");
  assert.equal(support.supportState, "crisis");

  clock.advance(70_000);
  const recovered = valueOf(await service.recover());
  assert.equal(recovered.takeovers, 1);
  assert.equal(recovered.supports, 1);
  const cleared = valueOf(await service.get(routeId));
  assert.equal(cleared.mode, "normal");
  assert.equal(cleared.takeoverUntil, null);
  assert.equal(cleared.supportState, null);

  const firstBatch = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n1",
      sourceKey: "s1",
      text: "a",
      closeness: 20,
      sleeping: true,
      options: { windowMs: 1_000 },
    }),
  );
  assert.equal(firstBatch.batch.open, true);
  clock.advance(2_000);
  const recoveredBatches = valueOf(await service.recover());
  assert.equal(recoveredBatches.batches, 1);
  const secondBatch = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n2",
      sourceKey: "s1",
      text: "b",
      closeness: 20,
      sleeping: true,
      options: { windowMs: 1_000 },
    }),
  );
  assert.ok(secondBatch.batch.id > firstBatch.batch.id);
  assert.equal(secondBatch.batch.open, true);
});

test("activity: night contact threshold, duplicate text and single draw", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  let calls = 0;
  const service = new ActivityService(storage, {
    now: clock.now,
    random: () => {
      calls += 1;
      return 0.4;
    },
  });
  const options = {
    minCloseness: 70,
    effectiveMessages: 3,
    windowMs: 600_000,
    probability: 0.6,
    retryMs: 10_000,
  };
  const routeId = "route-pass";

  const one = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n1",
      sourceKey: "s1",
      text: "a",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(one.allowed, false);
  assert.equal(one.reason, "below_threshold");
  assert.equal(one.batch.effectiveCount, 1);
  assert.equal(calls, 0);

  const two = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n2",
      sourceKey: "s1",
      text: "b",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(two.batch.effectiveCount, 2);

  const duplicate = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n3",
      sourceKey: "s1",
      text: "b",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(duplicate.allowed, false);
  assert.equal(duplicate.reason, "duplicate_text");
  assert.equal(duplicate.batch.effectiveCount, 2);
  assert.equal(calls, 0);

  const drawn = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n4",
      sourceKey: "s1",
      text: "c",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(drawn.allowed, true);
  assert.equal(drawn.reason, "sampled_pass");
  assert.equal(drawn.batch.drawResult, "pass");
  assert.equal(drawn.batch.closedAt, NOW);
  assert.equal(calls, 1);

  // 服务重启后重放同一事件：读取持久结果，不重新抽签或重新计批。
  const restartedService = new ActivityService(storage, {
    now: clock.now,
    random: () => {
      throw new Error("must not draw again");
    },
  });
  const replayDraw = valueOf(
    await restartedService.nightContact({
      routeId,
      eventId: "n4",
      sourceKey: "s1",
      text: "c",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(replayDraw.reason, "duplicate_event");
  assert.equal(replayDraw.batch.drawResult, "pass");
  assert.equal(calls, 1);

  const next = valueOf(
    await service.nightContact({
      routeId,
      eventId: "n5",
      sourceKey: "s1",
      text: "d",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.ok(next.batch.id > drawn.batch.id);
  assert.equal(next.batch.effectiveCount, 1);

  // 亲近度不足：达到条数也不抽样。
  const lowRoute = "route-low";
  for (const [index, text] of ["x", "y", "z"].entries()) {
    const result = valueOf(
      await service.nightContact({
        routeId: lowRoute,
        eventId: `low-${index}`,
        sourceKey: "s1",
        text,
        closeness: 50,
        sleeping: true,
        options,
      }),
    );
    assert.equal(result.allowed, false);
    if (index === 2) {
      assert.equal(result.reason, "closeness_below_threshold");
      assert.equal(result.batch.effectiveCount, 3);
    }
  }
  assert.equal(calls, 1);

  const emoji = valueOf(
    await service.nightContact({
      routeId: "route-emoji",
      eventId: "emoji-1",
      sourceKey: "s1",
      text: "😀😀",
      closeness: 90,
      sleeping: true,
      options,
    }),
  );
  assert.equal(emoji.allowed, false);
  assert.equal(emoji.reason, "ineffective_text");
  assert.equal(emoji.batch, null);

  const notSleeping = valueOf(
    await service.nightContact({
      routeId: "route-awake",
      eventId: "awake-1",
      sourceKey: "s1",
      text: "still here",
      closeness: 90,
      sleeping: false,
      options,
    }),
  );
  assert.equal(notSleeping.allowed, false);
  assert.equal(notSleeping.reason, "not_sleeping");

  // nightContact 自己处理已由 noteUser 记录的事件，不重复计时。
  const notedRoute = "route-noted";
  valueOf(
    await service.noteUser({
      routeId: notedRoute,
      eventId: "noted-1",
      sourceKey: "s1",
      text: "hello",
    }),
  );
  const noted = valueOf(
    await service.nightContact({
      routeId: notedRoute,
      eventId: "noted-1",
      sourceKey: "s1",
      text: "hello",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(noted.allowed, false);
  assert.equal(noted.batch.effectiveCount, 1);

  // noteUser 已标记无效的事件，nightContact 不得按文本重新判为有效。
  const storedIneffectiveRoute = "route-stored-ineffective";
  valueOf(
    await service.noteUser({
      routeId: storedIneffectiveRoute,
      eventId: "stored-1",
      sourceKey: "s1",
      text: "hello",
      effective: false,
    }),
  );
  const storedIneffective = valueOf(
    await service.nightContact({
      routeId: storedIneffectiveRoute,
      eventId: "stored-1",
      sourceKey: "s1",
      text: "hello",
      closeness: 75,
      sleeping: true,
      options,
    }),
  );
  assert.equal(storedIneffective.allowed, false);
  assert.equal(storedIneffective.reason, "ineffective_text");
  assert.equal(storedIneffective.batch, null);
});

test("activity: failed draw needs cooldown and a new effective contact", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  let calls = 0;
  const service = new ActivityService(storage, {
    now: clock.now,
    random: () => {
      calls += 1;
      return 0.9;
    },
  });
  const routeId = "route-fail";
  const options = {
    minCloseness: 70,
    effectiveMessages: 3,
    windowMs: 600_000,
    probability: 0.6,
    retryMs: 10_000,
  };

  let failed = null;
  for (const [index, text] of ["a", "b", "c"].entries()) {
    failed = valueOf(
      await service.nightContact({
        routeId,
        eventId: `fail-${index}`,
        sourceKey: "s1",
        text,
        closeness: 80,
        sleeping: true,
        options,
      }),
    );
    if (index < 2) assert.equal(failed.allowed, false);
  }
  assert.equal(failed.allowed, false);
  assert.equal(failed.reason, "sampled_fail");
  assert.equal(failed.batch.drawResult, "fail");
  assert.equal(failed.batch.retryAfter, NOW + 10_000);
  assert.equal(calls, 1);
  const failedBatchId = failed.batch.id;

  clock.advance(1_000);
  const duringCooldown = valueOf(
    await service.nightContact({
      routeId,
      eventId: "during-1",
      sourceKey: "s1",
      text: "d",
      closeness: 80,
      sleeping: true,
      options,
    }),
  );
  assert.equal(duringCooldown.allowed, false);
  assert.equal(duringCooldown.reason, "retry_cooldown");
  assert.equal(duringCooldown.batch.id, failedBatchId);

  valueOf(
    await service.noteUser({
      routeId,
      eventId: "during-2",
      sourceKey: "s1",
      text: "e",
    }),
  );

  clock.advance(10_000);
  const duplicate = valueOf(
    await service.nightContact({
      routeId,
      eventId: "during-1",
      sourceKey: "s1",
      text: "d",
      closeness: 80,
      sleeping: true,
      options,
    }),
  );
  assert.equal(duplicate.reason, "duplicate_event");

  const oldContact = valueOf(
    await service.nightContact({
      routeId,
      eventId: "during-2",
      sourceKey: "s1",
      text: "e",
      closeness: 80,
      sleeping: true,
      options,
    }),
  );
  assert.equal(oldContact.allowed, false);
  assert.equal(oldContact.reason, "retry_requires_new_contact");
  assert.equal(oldContact.batch.id, failedBatchId);

  const fresh = valueOf(
    await service.nightContact({
      routeId,
      eventId: "fresh-1",
      sourceKey: "s1",
      text: "fresh",
      closeness: 80,
      sleeping: true,
      options,
    }),
  );
  assert.equal(fresh.allowed, false);
  assert.equal(fresh.reason, "below_threshold");
  assert.ok(fresh.batch.id > failedBatchId);
  assert.equal(fresh.batch.effectiveCount, 1);
  assert.equal(calls, 1);
});

test("activity: care is claimed once, resolved terminal and invalidated", async (t) => {
  const storage = await openStorage(t);
  const clock = makeClock();
  const service = new ActivityService(storage, { now: clock.now, random: () => 0.5 });
  const routeId = "route-care";

  const care = valueOf(
    await service.setCare({
      routeId,
      sourceKeys: ["s1", "s2"],
      operationId: "care-1",
    }),
  );
  assert.equal(care.care.state, "unresolved");
  assert.deepEqual(care.care.sources, ["s1", "s2"]);
  const replay = valueOf(
    await service.setCare({
      routeId,
      sourceKeys: ["s1", "s2"],
      operationId: "care-1",
    }),
  );
  assert.deepEqual(replay, care);

  const conflict = await service.setCare({
    routeId,
    sourceKeys: ["s1"],
    operationId: "care-1",
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, "OP_CONFLICT");

  const disallowed = valueOf(
    await service.claimCare(routeId, { validSourceKeys: ["s1", "s2"], contactAllowed: false }),
  );
  assert.equal(disallowed.claimed, false);
  assert.equal(disallowed.reason, "contact_not_allowed");

  const claimed = valueOf(
    await service.claimCare(routeId, { validSourceKeys: ["s1"], contactAllowed: true }),
  );
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.care.state, "claimed");
  assert.deepEqual(claimed.care.sources, ["s1"]);

  const claimedAgain = valueOf(
    await service.claimCare(routeId, { validSourceKeys: ["s1"], contactAllowed: true }),
  );
  assert.equal(claimedAgain.claimed, false);
  assert.equal(claimedAgain.reason, "already_claimed");

  const invalidated = valueOf(await service.invalidateSourceKeys(["s1"]));
  assert.equal(invalidated.removed, 1);
  const afterInvalidation = valueOf(await service.get(routeId));
  assert.equal(afterInvalidation.care.state, "invalidated");
  assert.deepEqual(afterInvalidation.care.sources, []);
  const claimInvalidated = valueOf(
    await service.claimCare(routeId, { validSourceKeys: ["s1"], contactAllowed: true }),
  );
  assert.equal(claimInvalidated.claimed, false);
  assert.equal(claimInvalidated.reason, "invalidated");

  const resolvedRoute = "route-resolved";
  valueOf(
    await service.setCare({
      routeId: resolvedRoute,
      sourceKeys: ["x", "y"],
      operationId: "care-2",
    }),
  );
  const resolved = valueOf(
    await service.resolveCare(resolvedRoute, { reason: "user_confirmed" }),
  );
  assert.equal(resolved.resolved, true);
  assert.equal(resolved.care.state, "resolved");
  assert.equal(resolved.care.resolvedReason, "user_confirmed");
  const claimResolved = valueOf(
    await service.claimCare(resolvedRoute, { validSourceKeys: ["x", "y"], contactAllowed: true }),
  );
  assert.equal(claimResolved.claimed, false);
  assert.equal(claimResolved.reason, "resolved");
  valueOf(await service.invalidateSourceKeys(["x"]));
  const resolvedAfterInvalidate = valueOf(await service.get(resolvedRoute));
  assert.equal(resolvedAfterInvalidate.care.state, "resolved");
  assert.deepEqual(resolvedAfterInvalidate.care.sources, ["y"]);

  const invalidSourcesRoute = "route-invalid-sources";
  valueOf(
    await service.setCare({
      routeId: invalidSourcesRoute,
      sourceKeys: ["p"],
      operationId: "care-3",
    }),
  );
  const noSources = valueOf(
    await service.claimCare(invalidSourcesRoute, { validSourceKeys: ["q"], contactAllowed: true }),
  );
  assert.equal(noSources.claimed, false);
  assert.equal(noSources.reason, "sources_invalid");
});
