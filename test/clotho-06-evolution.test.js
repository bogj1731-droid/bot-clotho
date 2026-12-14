// Clotho 06 Evolution 定向测试（T06）。
// 仅使用 T06/tmp 下的临时 SQLite 与合成文本；不触碰真实 data/、napcat/、
// 账号、凭据，不访问网络，不启动服务。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { EvolutionService } from "../src/evolution/evolution-service.js";
import {
  POLICY_DEFAULTS,
  computeWeekDelta,
  computeWindowResult,
  normalizePolicy,
  parseTraitKey,
} from "../src/evolution/policy.js";
import { SelfMemoryService } from "../src/evolution/self-memory.js";
import { weekWindowAt } from "../src/evolution/week.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T06",
  "tmp",
);
const TZ = "Asia/Shanghai";
// 2026-01-05 12:00 Asia/Shanghai（周一）。
const BASE = Date.UTC(2026, 0, 5, 4, 0, 0);
const HOUR = 3600 * 1000;
const WEEK_MS = 7 * 24 * HOUR;

function makeTempDir() {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, "clotho06-"));
}

function weekAt(index) {
  return weekWindowAt(BASE + index * WEEK_MS, TZ);
}

function valueOf(result) {
  assert.equal(
    result?.ok,
    true,
    result?.ok === false ? `${result.code}: ${result.message}` : "期望 ok 结果",
  );
  return result.value;
}

function expectFail(result, code) {
  assert.equal(result?.ok, false, `期望失败 ${code}`);
  assert.equal(result?.code, code);
  return result;
}

async function openEvolution(t, options = {}) {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const clock = { now: BASE };
  const storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const evolution = new EvolutionService(storage, {
    now: () => clock.now,
    timeZone: TZ,
    enabled: options.enabled ?? false,
    speed: options.speed ?? "slow",
  });
  const selfMemory = new SelfMemoryService(storage, { now: () => clock.now });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, dataDir, clock, storage, evolution, selfMemory };
}

async function seedWeek(evolution, { personaId, traitKey, week, prefix, p = 3, n = 0, late = false }) {
  const signs = [...Array(p).fill(1), ...Array(n).fill(-1)];
  const evidenceIds = [];
  for (let i = 0; i < signs.length; i += 1) {
    const hours = signs.length > 1 && i === signs.length - 1 ? 34 : 10;
    const value = valueOf(
      await evolution.recordEvidence({
        personaId,
        traitKey,
        episodeId: `${prefix}-ep-${i}`,
        sourceRef: `${prefix}-src-${i}`,
        sourceVersion: 1,
        identityId: "identity-a",
        accountId: "account-a",
        sign: signs[i],
        occurredAt: week.start + hours * HOUR,
        decision: "approved",
        delivered: true,
      }),
    );
    assert.equal(value.duplicate, false);
    assert.equal(value.late, late);
    assert.equal(value.counted, late ? false : true);
    evidenceIds.push(value.evidence.evidenceId);
  }
  return evidenceIds;
}

async function settle(evolution, { personaId, traitKey, week }) {
  return valueOf(
    await evolution.settleWindow({
      personaId,
      traitKey,
      now: week.start + 60 * HOUR,
    }),
  );
}

function idsOf(memories) {
  return memories.map((item) => item.memoryId).sort();
}

test("T06 policy: safe defaults, trait-key rules and deterministic formula primitives", () => {
  assert.equal(POLICY_DEFAULTS.enabled, false);
  assert.equal(POLICY_DEFAULTS.speed, "slow");
  assert.equal(POLICY_DEFAULTS.slowStep, 0.02);
  assert.equal(POLICY_DEFAULTS.normalStep, 0.04);
  assert.equal(POLICY_DEFAULTS.deadband, 0.1);
  assert.equal(POLICY_DEFAULTS.minEvidence, 3);
  assert.equal(POLICY_DEFAULTS.minDistinctDates, 2);
  assert.equal(POLICY_DEFAULTS.stabilizeWeeks, 4);
  assert.equal(POLICY_DEFAULTS.stabilizeMinOffset, 0.05);
  assert.equal(POLICY_DEFAULTS.pullFactors.interest, 0.1);
  assert.equal(POLICY_DEFAULTS.pullFactors.initiative, 0.2);
  assert.equal(POLICY_DEFAULTS.pullFactors.group_participation, 0.2);
  assert.throws(() => normalizePolicy({ speed: "fast" }), TypeError);
  assert.throws(() => normalizePolicy({ timezone: "UTC" }), TypeError);

  assert.equal(parseTraitKey("interest:music").ok, true);
  assert.equal(parseTraitKey("interest:music").key, "interest:music");
  assert.equal(parseTraitKey("interest:music").type, "interest");
  assert.equal(parseTraitKey("interest:music").requiresReview, true);
  assert.equal(parseTraitKey("small_group_participation").type, "group_participation");
  assert.equal(parseTraitKey("small_group_participation").key, "group_participation");
  assert.equal(parseTraitKey("initiative").requiresReview, false);
  assert.equal(parseTraitKey("identity").ok, false);
  assert.equal(parseTraitKey("interest:").ok, false);
  assert.equal(parseTraitKey("interest:bad topic").ok, false);
  assert.equal(parseTraitKey("mystery").ok, false);

  const policy = normalizePolicy({});
  const q = computeWeekDelta({
    p: 3,
    n: 0,
    distinctDateCount: 2,
    speed: "slow",
    policy,
  });
  assert.equal(q.qualifying, true);
  assert.equal(q.direction, 1);
  assert.equal(q.step, 0.02);
  assert.equal(q.d, 0.02);

  const twoDates = computeWeekDelta({
    p: 2,
    n: 1,
    distinctDateCount: 2,
    speed: "normal",
    policy,
  });
  assert.equal(twoDates.qualifying, true);
  assert.equal(twoDates.d, 0.013333);

  const sameDay = computeWeekDelta({
    p: 3,
    n: 0,
    distinctDateCount: 1,
    speed: "slow",
    policy,
  });
  assert.equal(sameDay.qualifying, false);
  assert.equal(sameDay.d, 0);

  const tooFew = computeWeekDelta({
    p: 2,
    n: 0,
    distinctDateCount: 2,
    speed: "slow",
    policy,
  });
  assert.equal(tooFew.qualifying, false);
  assert.equal(tooFew.d, 0);

  const noSupport = computeWindowResult({
    x: 0.85,
    stable: 0.5,
    d: 0,
    direction: 1,
    qualifying: false,
    pullFactor: 0.1,
    deadband: 0.1,
  });
  assert.equal(noSupport.y, 0.85);
  assert.equal(noSupport.sameDirectionSupport, false);
  assert.equal(noSupport.pull, 0.025);
  assert.equal(noSupport.next, 0.825);

  const supported = computeWindowResult({
    x: 0.85,
    stable: 0.5,
    d: 0,
    direction: 1,
    qualifying: true,
    pullFactor: 0.1,
    deadband: 0.1,
  });
  assert.equal(supported.sameDirectionSupport, true);
  assert.equal(supported.pull, 0);
  assert.equal(supported.next, 0.85);

  const withinDeadband = computeWindowResult({
    x: 0.57,
    stable: 0.5,
    d: 0,
    direction: 1,
    qualifying: false,
    pullFactor: 0.2,
    deadband: 0.1,
  });
  assert.equal(withinDeadband.pull, 0);
  assert.equal(withinDeadband.next, 0.57);
});

test("T06 default off: settlement skipped, trait guards, pause and explicit enable", async (t) => {
  const c = await openEvolution(t);
  const personaId = "persona-default-off";
  const traitKey = "interest:music";
  const created = valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.55,
      stable: 0.5,
      current: 0.6,
      reviewed: true,
    }),
  );
  assert.equal(created.original, 0.55);
  assert.equal(created.stable, 0.5);
  assert.equal(created.current, 0.6);
  assert.equal(created.effective, 0.6);
  assert.equal(c.evolution.getRuntimeConfig().enabled, false);

  const badKey = await c.evolution.createTrait({
    personaId,
    traitKey: "identity",
    value: 0.5,
  });
  assert.equal(badKey.ok, false);
  assert.ok(badKey.code);

  expectFail(
    await c.evolution.createTrait({
      personaId,
      traitKey: "interest:violin",
      value: 0.5,
    }),
    "INTEREST_NOT_REVIEWED",
  );
  expectFail(
    await c.evolution.createTrait({ personaId, traitKey: "initiative" }),
    "TRAIT_VALUE_REQUIRED",
  );
  expectFail(
    await c.evolution.createTrait({
      personaId,
      traitKey: "initiative",
      value: 1.2,
    }),
    "INVALID_TRAIT_VALUE",
  );
  expectFail(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      reviewed: true,
    }),
    "TRAIT_EXISTS",
  );

  const week = weekAt(0);
  await seedWeek(c.evolution, {
    personaId,
    traitKey,
    week,
    prefix: "off",
    p: 3,
  });
  const skipped = await settle(c.evolution, { personaId, traitKey, week });
  assert.equal(skipped.settled, false);
  assert.equal(skipped.skipped, true);
  assert.equal(skipped.reason, "disabled");
  assert.equal(skipped.trait.current, 0.6);
  assert.equal(valueOf(c.evolution.listWindows({ personaId })).length, 0);

  c.evolution.setEnabled(true);
  const settled = await settle(c.evolution, { personaId, traitKey, week });
  assert.equal(settled.settled, true);
  // 0.60 + 0.02 = 0.62；达标且与稳定基准同向，不触发回拉。
  assert.equal(settled.summary.y, 0.62);
  assert.equal(settled.summary.pull, 0);
  assert.equal(settled.summary.next, 0.62);
  assert.equal(settled.summary.qualifying, true);
  assert.equal(settled.trait.current, 0.62);
  assert.deepEqual(
    settled.changes.map((item) => item.kind),
    ["evidence_delta"],
  );

  // 暂停维度：跳过结算、不记录窗口、修订仅 pause/resume 两条。
  const paused = valueOf(
    await c.evolution.setTraitPaused({
      personaId,
      traitKey,
      paused: true,
      actor: "owner",
      reason: "暂停观察",
    }),
  );
  assert.equal(paused.changed, true);
  assert.equal(paused.trait.paused, true);
  const pausedWeek = weekAt(1);
  await seedWeek(c.evolution, {
    personaId,
    traitKey,
    week: pausedWeek,
    prefix: "paused",
    p: 3,
    late: true,
  });
  const skippedPaused = await settle(c.evolution, {
    personaId,
    traitKey,
    week: pausedWeek,
  });
  assert.equal(skippedPaused.skipped, true);
  assert.equal(skippedPaused.reason, "trait_paused");
  const resumed = valueOf(
    await c.evolution.setTraitPaused({
      personaId,
      traitKey,
      paused: false,
      actor: "owner",
    }),
  );
  assert.equal(resumed.changed, true);
  const afterResume = await settle(c.evolution, {
    personaId,
    traitKey,
    week: pausedWeek,
  });
  // 暂停期间写入的证据被标记 late，解冻后结算该周不重复计数；
  // 此时无达标证据支持且仍高于稳定基准，触发一次基准回拉。
  assert.equal(afterResume.summary.p, 0);
  assert.equal(afterResume.summary.qualifying, false);
  assert.equal(afterResume.summary.y, 0.62);
  assert.equal(afterResume.summary.pull, 0.002);
  assert.equal(afterResume.summary.next, 0.618);
  assert.equal(afterResume.changes.length, 1);
  assert.equal(afterResume.changes[0].kind, "baseline_pull");
  assert.equal(afterResume.window.status, "applied");
  assert.equal(afterResume.trait.current, 0.618);
  assert.equal(afterResume.trait.rev, resumed.trait.rev + 1);
});

test("T06 weekly evidence: same episode across accounts counts once; 3 samples/2 dates required; late evidence ignored", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const personaId = "persona-weekly";
  const traitKey = "interest:music";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
      reviewed: true,
    }),
  );
  const week = weekAt(0);
  const at = (hours) => week.start + hours * HOUR;
  const common = {
    personaId,
    traitKey,
    delivered: true,
    decision: "approved",
  };

  const first = valueOf(
    await c.evolution.recordEvidence({
      ...common,
      episodeId: "ep-1",
      sourceRef: "src-1",
      sourceVersion: 1,
      identityId: "identity-a",
      accountId: "account-a",
      sign: 1,
      occurredAt: at(10),
    }),
  );
  assert.equal(first.duplicate, false);
  assert.equal(first.counted, true);
  assert.equal(first.windowId, week.windowId);

  const duplicate = valueOf(
    await c.evolution.recordEvidence({
      ...common,
      episodeId: "ep-1",
      sourceRef: "src-1-copy",
      sourceVersion: 1,
      identityId: "identity-b",
      accountId: "account-b",
      sign: 1,
      occurredAt: at(10),
    }),
  );
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.counted, false);
  assert.equal(duplicate.evidence.evidenceId, first.evidence.evidenceId);
  assert.equal(duplicate.evidence.sign, 1);
  assert.equal(duplicate.evidence.sourceRefs.length, 2);

  const duplicateFlip = valueOf(
    await c.evolution.recordEvidence({
      ...common,
      episodeId: "ep-1",
      sourceRef: "src-1-copy",
      identityId: "identity-c",
      accountId: "account-c",
      sign: -1,
      occurredAt: at(11),
    }),
  );
  assert.equal(duplicateFlip.duplicate, true);
  assert.equal(duplicateFlip.counted, false);
  assert.equal(duplicateFlip.evidence.sign, 1);

  const second = valueOf(
    await c.evolution.recordEvidence({
      ...common,
      episodeId: "ep-2",
      sourceRef: "src-2",
      sourceVersion: 1,
      identityId: "identity-a",
      accountId: "account-a",
      sign: 1,
      occurredAt: at(11),
    }),
  );
  const third = valueOf(
    await c.evolution.recordEvidence({
      ...common,
      episodeId: "ep-3",
      sourceRef: "src-3",
      sourceVersion: 1,
      identityId: "identity-a",
      accountId: "account-a",
      sign: 1,
      occurredAt: at(34),
    }),
  );
  assert.equal(second.counted, true);
  assert.equal(third.counted, true);
  assert.equal(valueOf(c.evolution.listEvidence({ personaId, traitKey })).length, 3);

  const settled = await settle(c.evolution, { personaId, traitKey, week });
  assert.equal(settled.settled, true);
  assert.equal(settled.summary.p, 3);
  assert.equal(settled.summary.n, 0);
  assert.equal(settled.summary.distinctDates, 2);
  assert.equal(settled.summary.qualifying, true);
  assert.equal(settled.summary.direction, 1);
  assert.equal(settled.summary.step, 0.02);
  assert.equal(settled.summary.d, 0.02);
  assert.equal(settled.summary.y, 0.57);
  assert.equal(settled.summary.pull, 0);
  assert.equal(settled.summary.next, 0.57);
  assert.equal(settled.trait.current, 0.57);
  assert.equal(settled.window.appliedSpeed, "slow");
  assert.equal(settled.window.status, "applied");
  assert.equal(settled.changes.length, 1);
  assert.equal(settled.changes[0].kind, "evidence_delta");
  assert.equal(settled.changes[0].delta, 0.02);
  assert.equal(settled.changes[0].afterValue, 0.57);

  const again = await settle(c.evolution, { personaId, traitKey, week });
  assert.equal(again.alreadySettled, true);
  assert.equal(again.windowId, week.windowId);
  assert.equal(again.trait.current, 0.57);

  const late = valueOf(
    await c.evolution.recordEvidence({
      ...common,
      episodeId: "ep-late",
      sourceRef: "src-late",
      sourceVersion: 1,
      sign: 1,
      occurredAt: at(35),
    }),
  );
  assert.equal(late.late, true);
  assert.equal(late.counted, false);
  assert.equal(valueOf(c.evolution.listWindows({ personaId, traitKey }))[0].p, 3);

  // 倒序结算被拒绝。
  const earlier = await c.evolution.settleWindow({
    personaId,
    traitKey,
    now: weekAt(-1).start + 30 * HOUR,
  });
  expectFail(earlier, "WINDOW_OUT_OF_ORDER");
});

test("T06 thresholds and no-support: no empty revision, non-qualifying week pulls back instead of claiming support", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const week = weekAt(0);
  const personaId = "persona-threshold";

  // 2 条样本不足 3 条：不达标、不产生任何变更、也不写空修订。
  const t1 = "initiative";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey: t1,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
    }),
  );
  await seedWeek(c.evolution, {
    personaId,
    traitKey: t1,
    week,
    prefix: "few",
    p: 2,
  });
  const s1 = await settle(c.evolution, { personaId, traitKey: t1, week });
  assert.equal(s1.settled, true);
  assert.equal(s1.summary.p, 2);
  assert.equal(s1.summary.qualifying, false);
  assert.equal(s1.summary.d, 0);
  assert.equal(s1.summary.pull, 0);
  assert.equal(s1.summary.next, 0.55);
  assert.equal(s1.changes.length, 0);
  assert.equal(s1.window.status, "noop");
  assert.equal(s1.window.deltaD, 0);
  assert.equal(s1.trait.rev, 0);
  assert.equal(s1.trait.current, 0.55);
  assert.equal(valueOf(c.evolution.listChanges({ personaId, traitKey: t1 })).length, 0);

  // 3 条样本但都落在同一个本地日期：不达标。
  const t2 = "interest:garden";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey: t2,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
      reviewed: true,
    }),
  );
  for (let i = 0; i < 3; i += 1) {
    valueOf(
      await c.evolution.recordEvidence({
        personaId,
        traitKey: t2,
        episodeId: `same-day-${i}`,
        sourceRef: `same-day-src-${i}`,
        sign: 1,
        occurredAt: week.start + (10 + i) * HOUR,
        delivered: true,
      }),
    );
  }
  const s2 = await settle(c.evolution, { personaId, traitKey: t2, week });
  assert.equal(s2.summary.p, 3);
  assert.equal(s2.summary.distinctDates, 1);
  assert.equal(s2.summary.qualifying, false);
  assert.equal(s2.summary.d, 0);
  assert.equal(s2.changes.length, 0);
  assert.equal(s2.trait.rev, 0);

  // 不达标但已偏离稳定基准超过死区：只回拉，不宣称同向支持。
  const t3 = "interest:cooking";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey: t3,
      value: 0.7,
      stable: 0.5,
      current: 0.7,
      reviewed: true,
    }),
  );
  await seedWeek(c.evolution, {
    personaId,
    traitKey: t3,
    week,
    prefix: "beyond",
    p: 2,
  });
  const s3 = await settle(c.evolution, { personaId, traitKey: t3, week });
  assert.equal(s3.summary.qualifying, false);
  assert.equal(s3.summary.y, 0.7);
  assert.equal(s3.summary.pull, 0.01);
  assert.equal(s3.summary.next, 0.69);
  assert.equal(s3.changes.length, 1);
  assert.equal(s3.changes[0].kind, "baseline_pull");
  assert.equal(s3.changes[0].delta, -0.01);
  assert.equal(s3.changes[0].details.sameDirectionSupport, false);
  assert.equal(s3.trait.current, 0.69);
});

test("T06 changing speed or pausing never rewrites settled history", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const personaId = "persona-speed";
  const traitKey = "interest:book";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      reviewed: true,
    }),
  );
  const w0 = weekAt(0);
  const w1 = weekAt(1);
  const w2 = weekAt(2);
  await seedWeek(c.evolution, { personaId, traitKey, week: w0, prefix: "sp0" });
  const s0 = await settle(c.evolution, { personaId, traitKey, week: w0 });
  assert.equal(s0.window.appliedSpeed, "slow");
  assert.equal(s0.window.step, 0.02);
  assert.equal(s0.window.deltaD, 0.02);
  assert.equal(s0.window.nextValue, 0.52);

  c.evolution.setSpeed({ speed: "normal" });
  assert.equal(c.evolution.getRuntimeConfig().speed, "normal");
  await seedWeek(c.evolution, { personaId, traitKey, week: w1, prefix: "sp1" });
  const s1 = await settle(c.evolution, { personaId, traitKey, week: w1 });
  assert.equal(s1.window.appliedSpeed, "normal");
  assert.equal(s1.window.step, 0.04);
  assert.equal(s1.window.deltaD, 0.04);
  assert.equal(s1.summary.y, 0.56);
  assert.equal(s1.summary.next, 0.56);
  assert.equal(s1.trait.current, 0.56);

  const windows = valueOf(c.evolution.listWindows({ personaId, traitKey }));
  const w0Row = windows.find((item) => item.windowId === w0.windowId);
  assert.equal(w0Row.appliedSpeed, "slow");
  assert.equal(w0Row.step, 0.02);
  assert.equal(w0Row.deltaD, 0.02);
  assert.equal(w0Row.nextValue, 0.52);
  const w1Row = windows.find((item) => item.windowId === w1.windowId);
  assert.equal(w1Row.appliedSpeed, "normal");
  assert.equal(w1Row.deltaD, 0.04);

  c.evolution.setSpeed({ speed: "paused" });
  await seedWeek(c.evolution, { personaId, traitKey, week: w2, prefix: "sp2" });
  const paused = await settle(c.evolution, { personaId, traitKey, week: w2 });
  assert.equal(paused.settled, false);
  assert.equal(paused.skipped, true);
  assert.equal(paused.reason, "paused");
  assert.equal(valueOf(c.evolution.listWindows({ personaId, traitKey })).length, 2);

  c.evolution.setSpeed({ speed: "slow" });
  c.evolution.setEnabled(false);
  const disabled = await settle(c.evolution, { personaId, traitKey, week: w2 });
  assert.equal(disabled.reason, "disabled");
  assert.equal(valueOf(c.evolution.listWindows({ personaId, traitKey })).length, 2);
  c.evolution.setEnabled(true);
  const resumed = await settle(c.evolution, { personaId, traitKey, week: w2 });
  assert.equal(resumed.settled, true);
  assert.equal(resumed.window.appliedSpeed, "slow");
  assert.equal(resumed.trait.current, 0.58);
});

test("T06 four-week stabilization: rejected proposal re-proposes after new weeks; accept uses four-week mean", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const personaId = "persona-stabilize";
  const traitKey = "interest:movie";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      reviewed: true,
    }),
  );
  const weeks = [weekAt(0), weekAt(1), weekAt(2), weekAt(3), weekAt(4)];
  let last = null;
  for (let i = 0; i < 4; i += 1) {
    await seedWeek(c.evolution, {
      personaId,
      traitKey,
      week: weeks[i],
      prefix: `stab${i}`,
    });
    last = await settle(c.evolution, { personaId, traitKey, week: weeks[i] });
    if (i < 3) assert.equal(last.proposal, null);
  }
  assert.equal(last.trait.current, 0.58);
  assert.equal(last.trait.stable, 0.5);
  assert.ok(last.proposal);
  assert.equal(last.proposal.status, "pending");
  assert.deepEqual(
    last.proposal.windowIds,
    weeks.slice(0, 4).map((item) => item.windowId),
  );
  assert.equal(last.proposal.proposedStable, 0.55);
  const firstProposalId = last.proposal.proposalId;

  const rejected = valueOf(
    await c.evolution.rejectStabilization({
      proposalId: firstProposalId,
      decidedBy: "human-1",
      reason: "观察不足",
    }),
  );
  assert.equal(rejected.proposal.status, "rejected");
  assert.equal(rejected.trait.stable, 0.5);
  assert.equal(rejected.trait.current, 0.58);

  await seedWeek(c.evolution, {
    personaId,
    traitKey,
    week: weeks[4],
    prefix: "stab4",
  });
  const s4 = await settle(c.evolution, {
    personaId,
    traitKey,
    week: weeks[4],
  });
  assert.equal(s4.trait.current, 0.6);
  assert.ok(s4.proposal);
  assert.equal(s4.proposal.status, "pending");
  assert.notEqual(s4.proposal.proposalId, firstProposalId);
  assert.deepEqual(
    s4.proposal.windowIds,
    weeks.slice(1, 5).map((item) => item.windowId),
  );
  assert.equal(s4.proposal.proposedStable, 0.57);

  const accepted = valueOf(
    await c.evolution.acceptStabilization({
      proposalId: s4.proposal.proposalId,
      decidedBy: "human-2",
      reason: "稳定",
    }),
  );
  assert.equal(accepted.trait.stable, 0.57);
  assert.equal(accepted.trait.current, 0.6);
  assert.equal(accepted.proposal.status, "accepted");
  assert.equal(accepted.change.kind, "stabilize");
  assert.equal(accepted.change.delta, 0.07);
  assert.equal(accepted.change.beforeValue, 0.5);
  assert.equal(accepted.change.afterValue, 0.57);
  expectFail(
    await c.evolution.acceptStabilization({
      proposalId: s4.proposal.proposalId,
    }),
    "PROPOSAL_NOT_PENDING",
  );
});

test("T06 manual override sits above projection, survives settlements and keeps original/history", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const personaId = "persona-override";
  const traitKey = "interest:travel";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
      reviewed: true,
    }),
  );
  const w0 = weekAt(0);
  const w1 = weekAt(1);
  await seedWeek(c.evolution, { personaId, traitKey, week: w0, prefix: "ov0" });
  const s0 = await settle(c.evolution, { personaId, traitKey, week: w0 });
  assert.equal(s0.trait.current, 0.57);

  const over = valueOf(
    await c.evolution.setManualOverride({
      personaId,
      traitKey,
      value: 0.9,
      operator: "owner",
      reason: "人工校准",
    }),
  );
  assert.equal(over.changed, true);
  assert.equal(over.trait.current, 0.57);
  assert.equal(over.trait.stable, 0.5);
  assert.equal(over.trait.original, 0.5);
  assert.equal(over.trait.override.value, 0.9);
  assert.equal(over.trait.override.operator, "owner");
  assert.equal(over.trait.effective, 0.9);
  assert.equal(over.trait.relation.overrideDeltaFromProjection, 0.33);

  const snapshot = valueOf(c.evolution.current(personaId, "pkg-rev-7"));
  assert.equal(snapshot.packageRev, "pkg-rev-7");
  assert.equal(snapshot.traits[traitKey].current, 0.57);
  assert.equal(snapshot.traits[traitKey].override, 0.9);
  assert.equal(snapshot.traits[traitKey].effective, 0.9);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.traits), true);
  assert.equal(Object.isFrozen(snapshot.traits[traitKey]), true);

  await seedWeek(c.evolution, { personaId, traitKey, week: w1, prefix: "ov1" });
  const s1 = await settle(c.evolution, { personaId, traitKey, week: w1 });
  assert.equal(s1.trait.current, 0.59);
  assert.equal(s1.trait.override.value, 0.9);
  assert.equal(s1.trait.effective, 0.9);
  assert.equal(s1.trait.original, 0.5);

  expectFail(
    await c.evolution.setManualOverride({
      personaId,
      traitKey,
      value: 0.8,
      operator: "owner",
      expectedRev: 999,
    }),
    "REV_CONFLICT",
  );

  const cleared = valueOf(
    await c.evolution.clearManualOverride({
      personaId,
      traitKey,
      operator: "owner",
      reason: "回归自动投影",
    }),
  );
  assert.equal(cleared.changed, true);
  assert.equal(cleared.trait.override, null);
  assert.equal(cleared.trait.effective, 0.59);
  assert.equal(cleared.trait.current, 0.59);

  const changes = valueOf(c.evolution.listChanges({ personaId, traitKey }));
  const kinds = changes.map((item) => item.kind);
  assert.ok(kinds.includes("manual_override"));
  assert.ok(kinds.includes("override_clear"));
  const overrideChange = changes.find((item) => item.kind === "manual_override");
  assert.equal(overrideChange.status, "applied");
  assert.equal(overrideChange.details.projectionCurrent, 0.57);

  const over2 = valueOf(
    await c.evolution.setManualOverride({
      personaId,
      traitKey,
      value: 0.8,
      operator: "owner",
      reason: "再次校准",
    }),
  );
  const undone = valueOf(
    await c.evolution.revokeChange({
      changeId: over2.change.changeId,
      decidedBy: "owner",
      reason: "撤销人工覆盖",
    }),
  );
  assert.equal(undone.change.kind, "override_revoke");
  assert.equal(undone.trait.override, null);
  assert.equal(undone.trait.effective, 0.59);
  assert.equal(valueOf(c.evolution.listChanges({ personaId, traitKey })).length, changes.length + 2);
});

test("T06 package update: explicit adopt/keep per changed trait, baseline-only updates, never double-applies", async (t) => {
  const c = await openEvolution(t);
  const personaId = "persona-package";
  const traitKey = "interest:game";
  const created = valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      stable: 0.5,
      current: 0.6,
      baselineRev: "pkg-1",
      reviewed: true,
    }),
  );
  assert.equal(created.original, 0.5);
  assert.equal(created.baselineRev, "pkg-1");

  const values = { [traitKey]: 0.7, "interest:unknown": 0.2 };
  const preview = valueOf(
    c.evolution.previewPackageUpdate({
      personaId,
      packageRev: "pkg-2",
      values,
    }),
  );
  assert.deepEqual(preview.pendingDecisions, [traitKey]);
  assert.deepEqual(preview.unmatched, ["interest:unknown"]);
  const item = preview.traits.find((entry) => entry.traitKey === traitKey);
  assert.equal(item.changed, true);
  assert.equal(item.automatic, "manual_decision_required");
  assert.equal(item.options.adopt.stable, 0.7);
  assert.equal(item.options.adopt.current, 0.8);
  assert.equal(item.options.keep.stable, 0.5);
  assert.equal(item.options.keep.current, 0.6);

  const pending = valueOf(
    await c.evolution.applyPackageUpdate({
      personaId,
      packageRev: "pkg-2",
      values,
      decisions: {},
      decidedBy: "owner",
    }),
  );
  assert.equal(pending.adopted.length, 0);
  assert.equal(pending.pending.length, 1);
  assert.equal(pending.traits[0].stable, 0.5);
  assert.equal(pending.traits[0].current, 0.6);
  assert.equal(pending.traits[0].baselineRev, "pkg-1");

  const kept = valueOf(
    await c.evolution.applyPackageUpdate({
      personaId,
      packageRev: "pkg-2",
      values,
      decisions: { [traitKey]: "keep" },
      decidedBy: "owner",
    }),
  );
  assert.equal(
    kept.kept.some((entry) => entry.traitKey === traitKey && entry.decision === "keep"),
    true,
  );
  assert.equal(kept.traits[0].baselineRev, "pkg-2");
  assert.equal(kept.traits[0].packageValue, 0.7);
  assert.equal(kept.traits[0].stable, 0.5);
  assert.equal(kept.traits[0].current, 0.6);

  const preview3 = valueOf(
    c.evolution.previewPackageUpdate({
      personaId,
      packageRev: "pkg-3",
      values: { [traitKey]: 0.8 },
    }),
  );
  assert.equal(preview3.traits[0].options.adopt.current, 0.9);
  const adopted = valueOf(
    await c.evolution.applyPackageUpdate({
      personaId,
      packageRev: "pkg-3",
      values: { [traitKey]: 0.8 },
      decisions: { [traitKey]: "adopt" },
      decidedBy: "owner",
    }),
  );
  assert.equal(adopted.adopted.length, 1);
  assert.equal(adopted.traits[0].stable, 0.8);
  assert.equal(adopted.traits[0].current, 0.9);
  assert.equal(adopted.traits[0].baselineRev, "pkg-3");

  const changesBefore = valueOf(c.evolution.listChanges({ personaId, traitKey }));
  const kinds = changesBefore.map((entry) => entry.kind);
  assert.ok(kinds.includes("package_keep"));
  assert.ok(kinds.includes("package_adopt"));
  const adoptChange = changesBefore.find((entry) => entry.kind === "package_adopt");
  assert.equal(adoptChange.delta, 0.3);
  assert.equal(adoptChange.details.preservedOffset, 0.1);

  const revBefore = adopted.traits[0].rev;
  const again = valueOf(
    await c.evolution.applyPackageUpdate({
      personaId,
      packageRev: "pkg-3",
      values: { [traitKey]: 0.8 },
      decisions: {},
      decidedBy: "owner",
    }),
  );
  assert.equal(
    again.kept.some(
      (entry) => entry.traitKey === traitKey && entry.decision === "unchanged",
    ),
    true,
  );
  assert.equal(again.pending.length, 0);
  assert.equal(again.traits[0].rev, revBefore);
  assert.equal(
    valueOf(c.evolution.listChanges({ personaId, traitKey })).length,
    changesBefore.length,
  );
});

test("T06 evidence guards reject debug, restricted, undelivered, scene and unsafe sources", async (t) => {
  const c = await openEvolution(t);
  const personaId = "persona-guards-ev";
  const traitKey = "initiative";
  valueOf(
    await c.evolution.createTrait({ personaId, traitKey, value: 0.5 }),
  );
  const base = {
    personaId,
    traitKey,
    episodeId: "guard-1",
    sourceRef: "guard-src",
    sign: 1,
    occurredAt: weekAt(0).start + 10 * HOUR,
    delivered: true,
  };
  expectFail(await c.evolution.recordEvidence({ ...base, sign: 0 }), "INVALID_SIGN");
  expectFail(
    await c.evolution.recordEvidence({ ...base, delivered: false }),
    "UNDELIVERED_SOURCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, debug: true }),
    "DEBUG_SOURCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, restricted: true }),
    "RESTRICTED_SOURCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, sourceType: "model_imagination" }),
    "NOT_REAL_EXPERIENCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, sourceType: "repetition" }),
    "NOT_NEW_EXPERIENCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, sourceType: "hearsay" }),
    "NOT_NEW_EXPERIENCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, sourceType: "passive_response" }),
    "PASSIVE_NOT_DIRECTIONAL",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, sourceType: "rate_limit" }),
    "NOT_REAL_EXPERIENCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, sourceType: "draft" }),
    "UNDELIVERED_SOURCE",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, scope: "scene" }),
    "SCENE_EVIDENCE_NOT_PERSONA",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, decision: "maybe" }),
    "INVALID_DECISION",
  );
  expectFail(
    await c.evolution.recordEvidence({ ...base, episodeId: "" }),
    "INVALID_EPISODE_ID",
  );
  assert.equal(valueOf(c.evolution.listEvidence({ personaId, traitKey })).length, 0);

  const pending = valueOf(
    await c.evolution.recordEvidence({
      ...base,
      episodeId: "guard-pending",
      decision: "pending",
    }),
  );
  assert.equal(pending.counted, false);
  assert.equal(pending.evidence.decision, "pending");
  assert.equal(valueOf(c.evolution.listEvidence({ personaId, traitKey })).length, 1);
});

test("T06 evidence revocation replays the trajectory; revokeBySource withdraws a source", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const personaId = "persona-replay";
  const traitKey = "initiative";
  valueOf(
    await c.evolution.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
    }),
  );
  const week = weekAt(0);
  const ids = await seedWeek(c.evolution, {
    personaId,
    traitKey,
    week,
    prefix: "rv",
  });
  assert.equal(ids.length, 3);
  const settled = await settle(c.evolution, { personaId, traitKey, week });
  assert.equal(settled.trait.current, 0.57);
  assert.equal(settled.trait.rev, 1);

  const evId = settled.summary.evidenceIds[0];
  const revoked = valueOf(
    await c.evolution.decideEvidence({
      evidenceId: evId,
      decision: "invalidated",
      decidedBy: "owner",
      reason: "识别错误",
    }),
  );
  assert.equal(revoked.changed, true);
  assert.equal(revoked.replay.changed, true);
  assert.equal(revoked.replay.current, 0.55);
  assert.equal(revoked.replay.stable, 0.5);
  assert.equal(revoked.evidence.decision, "invalidated");
  assert.ok(revoked.replay.trait.rev > 1);

  const evidence = valueOf(c.evolution.listEvidence({ personaId, traitKey })).find(
    (entry) => entry.evidenceId === evId,
  );
  assert.equal(evidence.decision, "invalidated");

  const windowsAfter = valueOf(c.evolution.listWindows({ personaId, traitKey }));
  assert.equal(windowsAfter[0].p, 2);
  assert.equal(windowsAfter[0].qualifying, false);
  assert.equal(windowsAfter[0].replayRev, 1);
  assert.equal(windowsAfter[0].nextValue, 0.55);

  const changes = valueOf(c.evolution.listChanges({ personaId, traitKey }));
  const original = changes.find(
    (entry) =>
      entry.supportRef === `window:${week.windowId}#evidence` &&
      entry.kind === "evidence_delta",
  );
  assert.equal(original.status, "invalidated");
  assert.ok(
    changes.some((entry) => entry.kind === "replay" && entry.status === "applied"),
  );
  expectFail(
    await c.evolution.decideEvidence({
      evidenceId: evId,
      decision: "approved",
      decidedBy: "owner",
    }),
    "EVIDENCE_INVALIDATED",
  );

  const persona2 = "persona-source";
  const trait2 = "interest:walk";
  valueOf(
    await c.evolution.createTrait({
      personaId: persona2,
      traitKey: trait2,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
      reviewed: true,
    }),
  );
  const week2 = weekAt(2);
  await seedWeek(c.evolution, {
    personaId: persona2,
    traitKey: trait2,
    week: week2,
    prefix: "src",
  });
  const settled2 = await settle(c.evolution, {
    personaId: persona2,
    traitKey: trait2,
    week: week2,
  });
  assert.equal(settled2.trait.current, 0.57);
  const bySource = valueOf(
    await c.evolution.revokeBySource({
      sourceRef: "src-src-0",
      decidedBy: "owner",
      reason: "来源撤回",
    }),
  );
  assert.equal(bySource.revoked, 1);
  assert.equal(bySource.replays.length, 1);
  assert.equal(bySource.replays[0].current, 0.55);
  assert.equal(valueOf(c.evolution.getTrait(persona2, trait2)).current, 0.55);
});

test("T06 revokeChange undoes window-derived changes and stabilize changes through replay", async (t) => {
  const c = await openEvolution(t, { enabled: true });
  const persona1 = "persona-undo-window";
  const trait1 = "initiative";
  valueOf(
    await c.evolution.createTrait({
      personaId: persona1,
      traitKey: trait1,
      value: 0.5,
      stable: 0.5,
      current: 0.55,
    }),
  );
  const w0 = weekAt(0);
  await seedWeek(c.evolution, {
    personaId: persona1,
    traitKey: trait1,
    week: w0,
    prefix: "uw",
  });
  const s0 = await settle(c.evolution, { personaId: persona1, traitKey: trait1, week: w0 });
  assert.equal(s0.trait.current, 0.57);
  const evidenceChangeId = s0.changes.find(
    (entry) => entry.kind === "evidence_delta",
  ).changeId;
  const undone = valueOf(
    await c.evolution.revokeChange({
      changeId: evidenceChangeId,
      decidedBy: "owner",
      reason: "误记",
    }),
  );
  assert.equal(undone.revokedChangeId, evidenceChangeId);
  assert.equal(undone.trait.current, 0.55);
  assert.equal(valueOf(c.evolution.getTrait(persona1, trait1)).current, 0.55);
  const windowRow = valueOf(
    c.evolution.listWindows({ personaId: persona1, traitKey: trait1 }),
  ).find((item) => item.windowId === w0.windowId);
  assert.equal(windowRow.status, "revoked");
  const changeRow = valueOf(
    c.evolution.listChanges({ personaId: persona1, traitKey: trait1 }),
  ).find((item) => item.changeId === evidenceChangeId);
  assert.equal(changeRow.status, "invalidated");

  const persona2 = "persona-undo-stabilize";
  const trait2 = "interest:walk";
  valueOf(
    await c.evolution.createTrait({
      personaId: persona2,
      traitKey: trait2,
      value: 0.5,
      reviewed: true,
    }),
  );
  const weeks = [weekAt(3), weekAt(4), weekAt(5), weekAt(6)];
  let last = null;
  for (let i = 0; i < 4; i += 1) {
    await seedWeek(c.evolution, {
      personaId: persona2,
      traitKey: trait2,
      week: weeks[i],
      prefix: `us${i}`,
    });
    last = await settle(c.evolution, {
      personaId: persona2,
      traitKey: trait2,
      week: weeks[i],
    });
  }
  assert.ok(last.proposal);
  const accepted = valueOf(
    await c.evolution.acceptStabilization({
      proposalId: last.proposal.proposalId,
      decidedBy: "owner",
    }),
  );
  assert.equal(accepted.trait.stable, 0.55);
  assert.equal(accepted.trait.current, 0.58);
  const undoStable = valueOf(
    await c.evolution.revokeChange({
      changeId: accepted.change.changeId,
      decidedBy: "owner",
      reason: "撤销稳定化",
    }),
  );
  assert.equal(undoStable.trait.stable, 0.5);
  assert.equal(undoStable.trait.current, 0.58);
  const proposalAfter = valueOf(
    c.evolution.listProposals({ personaId: persona2, traitKey: trait2 }),
  ).find((item) => item.proposalId === last.proposal.proposalId);
  assert.equal(proposalAfter.status, "invalidated");
});

test("T06 self-memory: confirmation, revisions, correction, rejection and terminal forgetting", async (t) => {
  const c = await openEvolution(t);
  const personaId = "persona-selfmem";
  const baseInput = {
    personaId,
    narrative: "今天帮朋友整理了学习计划，觉得很充实。",
    eventRefs: ["evt-1"],
    sourceRef: "conv-1",
    sourceVersion: "v1",
    identityId: "identity-a",
    occurredAt: weekAt(0).start + 12 * HOUR,
    visibility: "persona",
    delivered: true,
  };
  expectFail(
    await c.selfMemory.record({ ...baseInput, delivered: false }),
    "UNDELIVERED_SELF_MEMORY",
  );
  expectFail(
    await c.selfMemory.record({ ...baseInput, debug: true }),
    "DEBUG_SOURCE",
  );
  expectFail(
    await c.selfMemory.record({
      ...baseInput,
      narrative: "我昨天去了北京见朋友。",
    }),
    "UNVERIFIED_REAL_WORLD_CLAIM",
  );
  const reviewed = valueOf(
    await c.selfMemory.record({
      ...baseInput,
      narrative: "我昨天去了朋友家帮忙。",
      evidenceType: "reviewed_experience",
      reviewed: true,
    }),
  );
  assert.equal(reviewed.confirmationStatus, "pending");

  const pending = valueOf(await c.selfMemory.record(baseInput));
  assert.equal(pending.confirmationStatus, "pending");
  assert.equal(pending.rev, 1);
  assert.equal(pending.kind, "claim");
  assert.equal(pending.owner, "self");
  assert.equal(pending.predicate, "self_experience");
  assert.equal(pending.sourceRef, "conv-1");
  const pendingId = pending.memoryId;
  assert.equal(valueOf(c.selfMemory.query({ personaId })).memories.length, 0);

  expectFail(
    await c.selfMemory.confirm({ memoryId: pendingId }),
    "DECIDED_BY_REQUIRED",
  );
  expectFail(
    await c.selfMemory.confirm({
      memoryId: pendingId,
      expectedRev: 99,
      decidedBy: "owner",
    }),
    "REV_CONFLICT",
  );
  const confirmed = valueOf(
    await c.selfMemory.confirm({
      memoryId: pendingId,
      expectedRev: 1,
      decidedBy: "owner",
    }),
  );
  assert.equal(confirmed.changed, true);
  assert.equal(confirmed.memory.confirmationStatus, "confirmed");
  assert.equal(confirmed.memory.rev, 2);
  const same = valueOf(
    await c.selfMemory.confirm({ memoryId: pendingId, decidedBy: "owner" }),
  );
  assert.equal(same.changed, false);
  const queried = valueOf(c.selfMemory.query({ personaId }));
  assert.equal(queried.memories.length, 1);
  assert.equal(queried.memories[0].memoryId, pendingId);

  expectFail(
    await c.selfMemory.correct({
      memoryId: pendingId,
      decidedBy: "owner",
      narrative: baseInput.narrative,
    }),
    "NO_MEMORY_CHANGES",
  );
  const corrected = valueOf(
    await c.selfMemory.correct({
      memoryId: pendingId,
      expectedRev: 2,
      decidedBy: "owner",
      narrative: "今天帮朋友整理了学习计划，并一起复盘了难点。",
    }),
  );
  assert.equal(corrected.changed, true);
  assert.equal(corrected.memory.confirmationStatus, "corrected");
  assert.equal(corrected.memory.rev, 3);
  const revs = valueOf(c.selfMemory.revisions(pendingId));
  assert.deepEqual(
    revs.map((entry) => entry.rev),
    [1, 2, 3],
  );
  assert.equal(revs[0].changeKind, "record");
  assert.equal(revs[1].changeKind, "confirm");
  assert.equal(revs[2].changeKind, "correct");

  const rejectedEntry = valueOf(
    await c.selfMemory.record({
      ...baseInput,
      memoryId: "mem-reject",
      narrative: "今天等消息等了很久。",
    }),
  );
  assert.equal(rejectedEntry.memoryId, "mem-reject");
  const rejected = valueOf(
    await c.selfMemory.reject({
      memoryId: "mem-reject",
      decidedBy: "owner",
      reason: "不是自我经历",
    }),
  );
  assert.equal(rejected.memory.confirmationStatus, "rejected");
  expectFail(
    await c.selfMemory.confirm({ memoryId: "mem-reject", decidedBy: "owner" }),
    "INVALID_STATUS_TRANSITION",
  );
  expectFail(
    await c.selfMemory.reject({
      memoryId: pendingId,
      decidedBy: "owner",
    }),
    "INVALID_STATUS_TRANSITION",
  );
  const fixed = valueOf(
    await c.selfMemory.correct({
      memoryId: "mem-reject",
      decidedBy: "owner",
      narrative: "今天安静地等了一会儿消息。",
    }),
  );
  assert.equal(fixed.memory.confirmationStatus, "corrected");

  const forgotten = valueOf(
    await c.selfMemory.forget({
      memoryId: pendingId,
      decidedBy: "owner",
      reason: "用户要求遗忘",
    }),
  );
  assert.equal(forgotten.memory.confirmationStatus, "forgotten");
  expectFail(
    await c.selfMemory.correct({
      memoryId: pendingId,
      decidedBy: "owner",
      narrative: "改一下",
    }),
    "MEMORY_FORGOTTEN",
  );
  expectFail(
    await c.selfMemory.confirm({ memoryId: pendingId, decidedBy: "owner" }),
    "MEMORY_FORGOTTEN",
  );
  assert.equal(
    valueOf(c.selfMemory.get(pendingId)).confirmationStatus,
    "forgotten",
  );
});

test("T06 self-memory visibility: scenes stay scoped, persona queries exclude scenes, purposes/subject filters and forgetBySource", async (t) => {
  const c = await openEvolution(t);
  const personaId = "persona-selfmem-scope";
  const occurredAt = weekAt(0).start + 12 * HOUR;
  const base = {
    personaId,
    eventRefs: ["evt-scope"],
    sourceRef: "conv-scope",
    occurredAt,
    delivered: true,
  };
  const personaMem = valueOf(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-persona",
      narrative: "今天和朋友聊了计划。",
      visibility: "persona",
      purposes: ["prompt"],
      subject: "alice",
    }),
  );
  const sceneA = valueOf(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-scene-a",
      narrative: "在A场景里聊了心事。",
      visibility: "scene",
      scopeKey: "solitary:group:1",
      subject: "alice",
    }),
  );
  const sceneB = valueOf(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-scene-b",
      narrative: "在B场景里聊了心事。",
      visibility: "scene",
      scopeKey: "solitary:group:2",
      subject: "alice",
    }),
  );
  const recallOnly = valueOf(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-recall-only",
      narrative: "今天只用于回忆的经历。",
      visibility: "persona",
      purposes: ["recall"],
    }),
  );
  expectFail(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-bad-scene",
      narrative: "无场景。",
      visibility: "scene",
    }),
    "SCENE_SCOPE_REQUIRED",
  );
  expectFail(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-bad-conflict",
      narrative: "冲突。",
      visibility: "scene",
      scopeKey: "solitary:group:1",
      targetPersonaOnly: true,
    }),
    "VISIBILITY_CONFLICT",
  );
  expectFail(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-bad-refs",
      narrative: "无引用。",
      eventRefs: [],
    }),
    "INVALID_EVENT_REFS",
  );

  for (const item of [personaMem, sceneA, sceneB, recallOnly]) {
    valueOf(
      await c.selfMemory.confirm({
        memoryId: item.memoryId,
        decidedBy: "owner",
      }),
    );
  }
  const pendingMem = valueOf(
    await c.selfMemory.record({
      ...base,
      memoryId: "mem-pending",
      narrative: "待确认的新经历。",
      visibility: "persona",
    }),
  );
  assert.equal(pendingMem.confirmationStatus, "pending");

  const personaQuery = valueOf(c.selfMemory.query({ personaId }));
  assert.deepEqual(idsOf(personaQuery.memories), ["mem-persona", "mem-recall-only"]);
  const promptQuery = valueOf(c.selfMemory.query({ personaId, purpose: "prompt" }));
  assert.deepEqual(idsOf(promptQuery.memories), ["mem-persona"]);
  const withPending = valueOf(
    c.selfMemory.query({ personaId, includePending: true }),
  );
  assert.deepEqual(idsOf(withPending.memories), [
    "mem-pending",
    "mem-persona",
    "mem-recall-only",
  ]);
  const sceneQueryA = valueOf(
    c.selfMemory.query({
      personaId,
      visibility: "scene",
      scopeKey: "solitary:group:1",
    }),
  );
  assert.deepEqual(idsOf(sceneQueryA.memories), [
    "mem-persona",
    "mem-recall-only",
    "mem-scene-a",
  ]);
  const sceneQueryB = valueOf(
    c.selfMemory.query({
      personaId,
      visibility: "scene",
      scopeKey: "solitary:group:2",
    }),
  );
  assert.deepEqual(idsOf(sceneQueryB.memories), [
    "mem-persona",
    "mem-recall-only",
    "mem-scene-b",
  ]);
  const subjectQuery = valueOf(c.selfMemory.query({ personaId, subject: "alice" }));
  assert.deepEqual(idsOf(subjectQuery.memories), [
    "mem-persona",
    "mem-recall-only",
  ]);

  const forgotten = valueOf(
    await c.selfMemory.forgetBySource({
      sourceRef: "conv-scope",
      personaId,
      decidedBy: "owner",
      reason: "来源撤回",
    }),
  );
  assert.equal(forgotten.forgotten, 5);
  assert.equal(forgotten.memoryIds.length, 5);
  assert.equal(valueOf(c.selfMemory.query({ personaId })).memories.length, 0);
  const revisions = valueOf(c.selfMemory.revisions("mem-persona"));
  assert.equal(revisions.at(-1).confirmationStatus, "forgotten");
  assert.equal(revisions.at(-1).changeKind, "forget_source");
});

test("T06 persistence: evolution rows and self-memory rows reopen from SQLite", async (t) => {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  t.after(async () => {
    try {
      await storage.close();
    } catch {
      // 已关闭时忽略。
    }
    rmSync(dir, { recursive: true, force: true });
  });

  const personaId = "persona-persist";
  const traitKey = "interest:music";
  const week = weekAt(0);
  const evolution1 = new EvolutionService(storage, {
    now: () => BASE,
    timeZone: TZ,
    enabled: true,
  });
  valueOf(
    await evolution1.createTrait({
      personaId,
      traitKey,
      value: 0.5,
      reviewed: true,
    }),
  );
  await seedWeek(evolution1, {
    personaId,
    traitKey,
    week,
    prefix: "persist",
  });
  const settled = await settle(evolution1, { personaId, traitKey, week });
  assert.equal(settled.trait.current, 0.52);
  const self1 = new SelfMemoryService(storage, { now: () => BASE });
  const mem = valueOf(
    await self1.record({
      personaId,
      memoryId: "mem-persist",
      narrative: "今天写下了一条自我记忆。",
      eventRefs: ["evt-persist"],
      sourceRef: "conv-persist",
      occurredAt: BASE,
      visibility: "persona",
      delivered: true,
    }),
  );

  await storage.close();
  storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const evolution2 = new EvolutionService(storage, { now: () => BASE, timeZone: TZ });
  const reopened = valueOf(evolution2.getTrait(personaId, traitKey));
  assert.equal(reopened.current, 0.52);
  assert.equal(reopened.stable, 0.5);
  assert.equal(reopened.original, 0.5);
  assert.equal(valueOf(evolution2.listWindows({ personaId })).length, 1);
  assert.equal(valueOf(evolution2.listEvidence({ personaId })).length, 3);
  const self2 = new SelfMemoryService(storage, { now: () => BASE });
  assert.equal(valueOf(self2.get(mem.memoryId)).narrative, "今天写下了一条自我记忆。");
});
