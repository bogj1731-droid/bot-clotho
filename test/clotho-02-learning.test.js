import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";

import { SqliteStorage } from "../src/storage/sqlite.js";
import { LearningRepository } from "../src/learning/repository.js";
import {
  LISTEN_DEFAULTS,
  PassiveWindowManager,
  passiveScopeKey,
  resolveListenConfig,
} from "../src/learning/passive-window.js";
import {
  AttentionService,
  PASSIVE_PIPELINE,
  TURN_MARKER,
  UNVERIFIED_LEARNING_REPLY,
  guardLearningReply,
  splitTurnOutput,
  validateProposal,
} from "../src/learning/attention-service.js";
import { IngressService } from "../src/hub/ingress.js";
import { BudgetService } from "../src/hub/budget.js";
import {
  LearningCommitBridge,
  LearningDeliveryTracker,
  confirmLearningProposals,
  createLearningCommitBridge,
} from "../src/hub/learning-commit.js";

const T02_DIR = path.join(
  import.meta.dirname,
  "..",
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T02",
);
const TEST_TMP_ROOT = path.join(T02_DIR, "tmp");
mkdirSync(TEST_TMP_ROOT, { recursive: true });

const NOW = Date.UTC(2026, 0, 5, 4, 0, 0);
const PERSONA = "persona-xi";
const ROUTE = "route-group-g1";
const LOCAL_SCOPE = passiveScopeKey({
  personaId: PERSONA,
  routeId: ROUTE,
  topicRef: "local",
});
const PASSIVE_SCOPE = passiveScopeKey({
  personaId: PERSONA,
  routeId: ROUTE,
  topicRef: "trip-1",
});

function turn(reply, proposals = []) {
  return `${TURN_MARKER}\n${JSON.stringify({ reply, proposals })}`;
}

async function createCase(t) {
  const dir = mkdtempSync(path.join(TEST_TMP_ROOT, "clotho02-"));
  const storage = new SqliteStorage(dir);
  await storage.init();
  const clock = { now: NOW };
  const repository = new LearningRepository(storage, { now: () => clock.now });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, storage, repository, clock };
}

function makeConfig(overrides = {}) {
  const listen = {
    enabled: true,
    idleSeconds: 45,
    maxEvents: 8,
    windowSeconds: 180,
    ...(overrides.listen ?? {}),
  };
  return {
    memory: {
      enabled: overrides.enabled ?? true,
      autoExtract: overrides.autoExtract ?? true,
      minImportance: overrides.minImportance ?? 7,
      listen,
    },
  };
}

function localEntry(overrides = {}) {
  return {
    personaId: PERSONA,
    routeId: ROUTE,
    eventId: "local-evt-1",
    sourceKey: "local:msg:1",
    sourceVersion: 1,
    speakerId: "user-a",
    text: "记住：这周日去紫金山",
    ...overrides,
  };
}

function makeService({ repository, clock, config, generate, applyProposal, ...rest }) {
  return new AttentionService({
    repository,
    getConfig: () => config,
    now: () => clock.now,
    generate:
      generate ??
      (async () => {
        throw new Error("unexpected generate call");
      }),
    applyProposal: applyProposal ?? (async () => true),
    ...rest,
  });
}

test("splitTurnOutput 与 validateProposal：信封有效、坏候选不毁回复、未发送承诺被拒", () => {
  const parsed = splitTurnOutput(
    turn("好，改到周日。", [
      {
        action: "add",
        type: "proposition",
        key: "sunday_trip",
        field: "sunday_trip",
        value: "周日去紫金山",
        sources: ["s1"],
        targets: ["user-a"],
      },
    ]),
  );
  assert.equal(parsed.ok, true);
  assert.equal(parsed.reply, "好，改到周日。");
  assert.equal(parsed.proposals.length, 1);

  const missingMarker = splitTurnOutput("好，改到周日。");
  assert.equal(missingMarker.ok, false);
  assert.equal(missingMarker.reason, "missing_marker");
  assert.equal(missingMarker.reply, "");

  const invalidEnvelope = splitTurnOutput(`${TURN_MARKER}\n{"reply":`);
  assert.equal(invalidEnvelope.ok, false);
  assert.equal(invalidEnvelope.reason, "invalid_envelope");
  assert.equal(invalidEnvelope.reply, "");

  const plain = splitTurnOutput(`${TURN_MARKER}\n我听到了。`);
  assert.equal(plain.ok, true);
  assert.equal(plain.reply, "我听到了。");
  assert.deepEqual(plain.proposals, []);

  const tooMany = splitTurnOutput(
    turn("好的", [
      { type: "proposition", content: "一" },
      { type: "proposition", content: "二" },
      { type: "proposition", content: "三" },
    ]),
  );
  assert.equal(tooMany.ok, true);
  assert.equal(tooMany.proposals.length, 2);
  assert.ok(tooMany.errors.includes("too_many_proposals"));

  const scopeKey = PASSIVE_SCOPE;
  const sources = [
    { id: "s1", sourceKey: "msg:1", sourceVersion: 1, speakerId: "user-a", text: "周六去爬山吧" },
    { id: "s2", sourceKey: "msg:2", sourceVersion: 1, speakerId: "user-b", text: "好，周六见" },
  ];
  const allowedTargets = ["user-a"];
  const badSource = validateProposal(
    { action: "add", type: "proposition", field: "trip", value: "周六去爬山", sources: ["s999"] },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(badSource.valid, false);
  assert.ok(badSource.errors.includes("unknown_source"));

  const scopeMismatch = validateProposal(
    {
      action: "add",
      type: "proposition",
      field: "trip",
      value: "周六去爬山",
      sources: ["s1"],
      scopeKey: "other-scope",
    },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(scopeMismatch.valid, false);
  assert.ok(scopeMismatch.errors.includes("scope_mismatch"));

  const badAction = validateProposal(
    { action: "delete", field: "trip", value: "周六去爬山", sources: ["s1"] },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(badAction.valid, false);
  assert.ok(badAction.errors.includes("invalid_action"));

  const missingTarget = validateProposal(
    { action: "revise", field: "trip", value: "周日去爬山", sources: ["s1"] },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(missingTarget.valid, false);
  assert.ok(missingTarget.errors.includes("missing_target"));
  assert.ok(missingTarget.errors.includes("invalid_expected_rev"));

  const disallowedField = validateProposal(
    { action: "add", field: "secret", value: "周六去爬山", sources: ["s1"] },
    { scopeKey, sources, allowedTargets, allowedFields: ["trip", "preferred_day"], deliveredEvidence: [] },
  );
  assert.equal(disallowedField.valid, false);
  assert.ok(disallowedField.errors.includes("field_not_writable"));

  const badQuote = validateProposal(
    {
      action: "add",
      field: "trip",
      value: "周六去爬山",
      quote: "根本没说过",
      sources: ["s1"],
    },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(badQuote.valid, false);
  assert.ok(badQuote.errors.includes("quote_not_in_source"));

  const revised = validateProposal(
    {
      action: "revise",
      field: "trip",
      target: "mem-1",
      expectedRev: 2,
      value: "周日去紫金山",
      quote: "周六去爬山",
      sources: ["s1"],
    },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(revised.valid, true);
  assert.equal(revised.proposal.action, "revise");
  assert.equal(revised.proposal.target, "mem-1");
  assert.equal(revised.proposal.expectedRev, 2);
  assert.deepEqual(revised.proposal.sourceKeys, ["msg:1"]);
  assert.deepEqual(revised.proposal.sourceRefs, [{ id: "s1", sourceKey: "msg:1", sourceVersion: 1 }]);

  const promiseWithoutDelivery = validateProposal(
    {
      action: "add",
      type: "promise",
      key: "remind_sunday",
      field: "remind_sunday",
      value: "周日会提醒你",
      sources: ["s1"],
      targets: ["user-a"],
    },
    { scopeKey, sources, allowedTargets, deliveredEvidence: [] },
  );
  assert.equal(promiseWithoutDelivery.valid, false);
  assert.ok(promiseWithoutDelivery.errors.includes("promise_not_delivered"));

  const goodPromise = validateProposal(
    {
      action: "add",
      type: "promise",
      key: "remind_sunday",
      field: "remind_sunday",
      value: "周日会提醒你",
      sources: ["s1"],
      targets: ["user-a"],
      evidence: { deliveryId: "delivery-1" },
    },
    { scopeKey, sources, allowedTargets, deliveredEvidence: ["delivery-1"] },
  );
  assert.equal(goodPromise.valid, true);
  assert.deepEqual(goodPromise.proposal.evidence, { deliveryId: "delivery-1" });
  assert.deepEqual(goodPromise.proposal.sourceKeys, ["msg:1"]);

  const guarded = guardLearningReply("已经记住了。", { appliedCount: 0 });
  assert.equal(guarded.substituted, true);
  assert.equal(guarded.reply, UNVERIFIED_LEARNING_REPLY);
  const kept = guardLearningReply("已经记住了。", { appliedCount: 1 });
  assert.equal(kept.substituted, false);
  assert.equal(kept.reply, "已经记住了。");
  const neutral = guardLearningReply("我听到了。", { appliedCount: 0 });
  assert.equal(neutral.substituted, false);
  assert.equal(neutral.reply, "我听到了。");
});

test("本地明确指令优先：单次生成一次拆分、epoch 复核、重复输入不重复付费", async (t) => {
  const { repository, clock } = await createCase(t);
  await repository.bumpEpoch(LOCAL_SCOPE, "t02-test");
  await repository.bumpEpoch(LOCAL_SCOPE, "t02-test");
  assert.equal(repository.getEpoch(LOCAL_SCOPE), 2);

  const config = makeConfig({ autoExtract: false, listen: { enabled: false } });
  const genCalls = [];
  const applyCalls = [];
  const service = makeService({
    repository,
    clock,
    config,
    generate: async (args) => {
      genCalls.push(args);
      return turn("已记住：这周日去紫金山。", [
        {
          action: "add",
          type: "preference",
          key: "sunday_trip",
          field: "sunday_trip",
          value: "周日去紫金山",
          sources: ["s1"],
          targets: ["user-a"],
          confidence: 0.9,
          importance: 8,
        },
      ]);
    },
    applyProposal: async (proposal, context) => {
      applyCalls.push([proposal, context]);
      return { applied: true };
    },
  });

  const result = await service.observe(localEntry());
  assert.equal(result.status, "committed");
  assert.equal(result.purpose, "local_directive");
  assert.equal(result.appliedCount, 1);
  assert.equal(result.reply, "已记住：这周日去紫金山。");
  assert.equal(result.scopeKey, LOCAL_SCOPE);
  assert.equal(genCalls.length, 1);
  assert.equal(applyCalls.length, 1);
  assert.equal(genCalls[0].marker, TURN_MARKER);
  assert.equal(genCalls[0].localDirective, true);
  assert.equal(genCalls[0].scopeKey, LOCAL_SCOPE);
  assert.match(genCalls[0].prompt, /记住：这周日去紫金山/);
  assert.match(genCalls[0].prompt, /local:msg:1@v1/);
  assert.match(genCalls[0].prompt, /\[s1\] role=directive speaker=user-a source=local:msg:1@v1/);
  assert.match(genCalls[0].prompt, /purpose=local_directive/);
  assert.equal(applyCalls[0][1].scopeKey, LOCAL_SCOPE);
  assert.equal(applyCalls[0][1].purpose, "local_directive");
  assert.deepEqual(applyCalls[0][1].sourceKeys, ["local:msg:1"]);

  const job = repository.getJob(result.jobKey);
  assert.ok(result.jobKey.startsWith("local:"));
  assert.equal(job.status, "committed");
  assert.equal(job.pipeline, PASSIVE_PIPELINE);
  assert.equal(job.epochs[LOCAL_SCOPE], 2);
  assert.match(job.inputHash, /^[0-9a-f]{64}$/);
  const generation = repository.getDocument("learning_generation", result.jobKey);
  assert.equal(generation.payload.inputHash, job.inputHash);
  assert.equal(generation.payload.sliceId, result.sliceId);
  assert.ok(repository.getDocument("learning_split", result.jobKey));
  assert.ok(repository.getDocument("learning_apply", result.jobKey));
  assert.ok(repository.getDocument("learning_result", result.jobKey));
  assert.equal(repository.countInputs({ pipeline: PASSIVE_PIPELINE, status: "processed" }), 1);

  const duplicate = await service.observe(localEntry());
  assert.equal(duplicate.status, "committed");
  assert.equal(duplicate.reason, "already_registered");
  assert.equal(genCalls.length, 1);
  assert.equal(applyCalls.length, 1);

  const disabledConfig = makeConfig({ enabled: false });
  const disabled = makeService({
    repository,
    clock,
    config: disabledConfig,
    generate: async () => {
      throw new Error("memory disabled should not generate");
    },
  });
  const disabledResult = await disabled.observe(
    localEntry({ eventId: "local-evt-disabled", sourceKey: "local:msg:disabled" }),
  );
  assert.equal(disabledResult.status, "ledger_only");
  assert.equal(disabledResult.reason, "memory_disabled");
});

test("坏候选保留有效回复与已应用项；无真实写入时本地兜底，坏信封不出站内部字段", async (t) => {
  const { repository, clock } = await createCase(t);
  const config = makeConfig({ autoExtract: false, listen: { enabled: false } });
  const applyCalls = [];
  let mode = "partial";
  const service = makeService({
    repository,
    clock,
    config,
    generate: async () => {
      if (mode === "partial") {
        return turn("已经记住了。", [
          {
            action: "add",
            type: "preference",
            key: "coffee",
            field: "coffee",
            value: "喜欢无糖咖啡",
            sources: ["s1"],
            targets: ["user-a"],
          },
          {
            action: "add",
            type: "proposition",
            key: "bad",
            field: "bad",
            value: "来自未知来源",
            sources: ["s999"],
            targets: ["user-a"],
          },
        ]);
      }
      if (mode === "unverified") {
        return turn("已经记住了。", []);
      }
      return "这不是带标记的有效输出";
    },
    applyProposal: async (proposal) => {
      applyCalls.push(proposal.key);
      return true;
    },
  });

  const partial = await service.observe(
    localEntry({
      eventId: "local-evt-partial",
      sourceKey: "local:partial",
      text: "记住：我喜欢无糖咖啡",
    }),
  );
  assert.equal(partial.status, "committed");
  assert.equal(partial.appliedCount, 1);
  assert.equal(partial.reply, "已经记住了。");
  assert.equal(partial.rejected.length, 1);
  assert.ok(partial.errors.includes("unknown_source"));
  assert.deepEqual(applyCalls, ["coffee"]);

  mode = "unverified";
  const unverified = await service.observe(
    localEntry({
      eventId: "local-evt-unverified",
      sourceKey: "local:unverified",
      text: "记住：周日去爬山",
    }),
  );
  assert.equal(unverified.status, "committed");
  assert.equal(unverified.appliedCount, 0);
  assert.equal(unverified.reply, UNVERIFIED_LEARNING_REPLY);

  mode = "bad_envelope";
  const bad = await service.observe(
    localEntry({
      eventId: "local-evt-bad",
      sourceKey: "local:bad",
      text: "记住：周六去游泳",
    }),
  );
  assert.equal(bad.status, "skipped");
  assert.equal(bad.reply, "");
  assert.deepEqual(bad.proposals, []);
  assert.equal(repository.getJob(bad.jobKey).status, "skipped");
  assert.equal(repository.getInput(bad.inputIds[0]).status, "skipped");
});

test("静默旁听有限窗口：仅合格片段单消费者生成，重复观察与竞争实例不再生成", async (t) => {
  const { repository, clock } = await createCase(t);
  const config = makeConfig();
  const genCalls = [];
  const applyCalls = [];
  const service = makeService({
    repository,
    clock,
    config,
    generate: async (args) => {
      genCalls.push(args);
      return turn("周六下午去紫金山，记得准时。", [
        {
          action: "add",
          type: "proposition",
          key: "trip_sat",
          field: "trip_sat",
          value: "周六下午去紫金山",
          sources: ["s1", "s2"],
          targets: ["user-a"],
        },
      ]);
    },
    applyProposal: async (proposal, context) => {
      applyCalls.push([proposal, context]);
      return { applied: true };
    },
  });

  const invite = {
    personaId: PERSONA,
    routeId: ROUTE,
    eventId: "evt-invite",
    sourceKey: "msg:invite",
    sourceVersion: 1,
    platformMessageId: "pm-1",
    speakerId: "user-a",
    text: "这周六下午去紫金山集合吗？",
    receivedAt: NOW,
    sequence: 1,
    topicRef: "trip-1",
  };
  const affirmative = {
    personaId: PERSONA,
    routeId: ROUTE,
    eventId: "evt-affirm",
    sourceKey: "msg:affirm",
    sourceVersion: 1,
    platformMessageId: "pm-2",
    speakerId: "user-b",
    text: "好",
    receivedAt: NOW + 2000,
    sequence: 2,
    topicRef: "trip-1",
  };
  const context = {
    personaId: PERSONA,
    routeId: ROUTE,
    eventId: "evt-context",
    sourceKey: "msg:context",
    sourceVersion: 1,
    platformMessageId: "pm-3",
    speakerId: "user-c",
    text: "那具体几点出发？",
    receivedAt: NOW + 4000,
    sequence: 3,
    topicRef: "trip-1",
  };

  const first = await service.observe(invite);
  assert.equal(first.status, "ledger_only");
  assert.equal(first.reason, "pending_qualification");
  assert.equal(first.pending, false);
  assert.equal(genCalls.length, 0);

  const second = await service.observe(affirmative);
  assert.equal(second.status, "buffered");
  assert.equal(second.reason, "invite_affirmed");
  assert.equal(second.pending, true);
  assert.equal(second.memberCount, 2);

  const third = await service.observe(context);
  assert.equal(third.status, "buffered");
  assert.equal(third.reason, "invite_affirmed");
  assert.equal(third.memberCount, 3);
  assert.equal(genCalls.length, 0);

  const windowSnapshot = service.window.snapshot();
  assert.equal(windowSnapshot.length, 1);
  assert.equal(windowSnapshot[0].eligibleReason, "invite_affirmed");
  assert.deepEqual(windowSnapshot[0].affirmatives, ["user-b"]);

  clock.now = NOW + 49000;
  const results = await service.tick(NOW + 49000);
  assert.equal(results.length, 1);
  const committed = results[0];
  assert.equal(committed.status, "committed");
  assert.equal(committed.purpose, "passive");
  assert.equal(committed.scopeKey, PASSIVE_SCOPE);
  assert.equal(committed.appliedCount, 1);
  assert.equal(committed.reply, "周六下午去紫金山，记得准时。");
  assert.equal(genCalls.length, 1);
  assert.equal(applyCalls.length, 1);
  assert.ok(genCalls[0].jobKey.startsWith("passive:"));
  assert.equal(genCalls[0].inputIds.length, 3);
  assert.match(genCalls[0].prompt, /有限旁听窗口/);
  assert.match(genCalls[0].prompt, /\[s1\] role=invitation speaker=user-a source=msg:invite@v1/);
  assert.match(genCalls[0].prompt, /\[s2\] role=response speaker=user-b source=msg:affirm@v1/);
  assert.match(genCalls[0].prompt, /\[s3\] role=context speaker=user-c source=msg:context@v1/);
  assert.deepEqual(applyCalls[0][1].sourceKeys, ["msg:invite", "msg:affirm"]);

  const job = repository.getJob(committed.jobKey);
  assert.equal(job.status, "committed");
  assert.equal(job.epochs[PASSIVE_SCOPE], 0);
  assert.match(job.inputHash, /^[0-9a-f]{64}$/);
  assert.equal(repository.countInputs({ pipeline: PASSIVE_PIPELINE, status: "processed" }), 3);
  const slice = service.window.getSlice(committed.sliceId);
  assert.ok(slice);
  assert.equal(slice.members.length, 3);
  assert.equal(slice.validUntil, NOW + 49000 + 360000);

  const again = await service.tick(NOW + 50000);
  assert.deepEqual(again, []);
  assert.equal(genCalls.length, 1);

  const duplicateInvite = await service.observe(invite);
  assert.equal(duplicateInvite.status, "duplicate");
  assert.equal(duplicateInvite.reason, "source_seen");
  assert.equal(genCalls.length, 1);

  const competingGen = [];
  const competing = makeService({
    repository,
    clock,
    config,
    generate: async (args) => {
      competingGen.push(args);
      return turn("不应该再生成", []);
    },
  });
  await competing.observe(invite);
  await competing.observe(affirmative);
  await competing.observe(context);
  const competingResults = await competing.tick(NOW + 49000);
  assert.equal(competingResults.length, 1);
  assert.equal(competingResults[0].status, "committed");
  assert.equal(competingResults[0].reason, "already_registered");
  assert.equal(competingGen.length, 0);
  assert.equal(genCalls.length, 1);
  assert.equal(repository.listJobs({ pipeline: PASSIVE_PIPELINE }).length, 1);

  const competingSlice = competing.window.snapshot();
  assert.deepEqual(competingSlice, []);
});

test("旁听配置夹取与重要性门槛：低重要性只落账本，不触发生成", async (t) => {
  assert.deepEqual(resolveListenConfig({}), LISTEN_DEFAULTS);
  assert.deepEqual(LISTEN_DEFAULTS, {
    enabled: false,
    idleSeconds: 45,
    maxEvents: 8,
    windowSeconds: 180,
  });
  const clamped = resolveListenConfig({
    memory: { listen: { enabled: true, idleSeconds: 1, maxEvents: 100, windowSeconds: 2 } },
  });
  assert.deepEqual({ ...clamped }, {
    enabled: true,
    idleSeconds: 5,
    maxEvents: 32,
    windowSeconds: 5,
  });

  const { repository, clock } = await createCase(t);
  const config = makeConfig({ minImportance: 9 });
  const genCalls = [];
  const service = makeService({
    repository,
    clock,
    config,
    generate: async (args) => {
      genCalls.push(args);
      return turn("不应该生成", []);
    },
  });
  const base = {
    personaId: PERSONA,
    routeId: ROUTE,
    topicRef: "trip-1",
  };
  await service.observe({
    ...base,
    eventId: "evt-low-invite",
    sourceKey: "msg:low-invite",
    speakerId: "user-a",
    text: "这周六下午去紫金山集合吗？",
    receivedAt: NOW,
    sequence: 1,
  });
  await service.observe({
    ...base,
    eventId: "evt-low-affirm",
    sourceKey: "msg:low-affirm",
    speakerId: "user-b",
    text: "好",
    receivedAt: NOW + 1000,
    sequence: 2,
  });
  const scheduled = service.window.snapshot();
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].eligibleReason, "invite_affirmed");

  clock.now = NOW + 49000;
  const results = await service.tick(NOW + 46000);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, "ledger_only");
  assert.equal(results[0].reason, "below_importance");
  assert.equal(results[0].importance, 8);
  assert.equal(genCalls.length, 0);
  assert.equal(
    repository.pendingInputs({ pipeline: PASSIVE_PIPELINE, scopeKey: PASSIVE_SCOPE, limit: 100 })
      .length,
    0,
  );
  assert.equal(repository.listJobs({ pipeline: PASSIVE_PIPELINE }).length, 0);
});

test("epoch 变化：领取后请求前改变与生成后应用前改变都按陈旧处理且不应用", async (t) => {
  const config = makeConfig({ autoExtract: false, listen: { enabled: false } });

  const first = await createCase(t);
  const genA = [];
  const applyA = [];
  const serviceA = makeService({
    repository: first.repository,
    clock: first.clock,
    config,
    generate: async (args) => {
      genA.push(args);
      return turn("已记住：旧内容", [
        {
          action: "add",
          type: "proposition",
          key: "old",
          field: "old",
          value: "旧内容",
          sources: ["s1"],
        },
      ]);
    },
    applyProposal: async (proposal) => {
      applyA.push(proposal.key);
      return true;
    },
  });
  const originalClaim = first.repository.claimInputsAndJob.bind(first.repository);
  let claimSeen = 0;
  first.repository.claimInputsAndJob = async (args) => {
    const claim = await originalClaim(args);
    claimSeen += 1;
    await first.repository.bumpEpoch(args.scopeKey, "race-after-claim");
    return claim;
  };
  const staleBefore = await serviceA.observe(
    localEntry({
      eventId: "local-evt-race-pre",
      sourceKey: "local:race-pre",
      text: "记住：旧内容",
    }),
  );
  assert.equal(claimSeen, 1);
  assert.equal(staleBefore.status, "stale");
  assert.equal(staleBefore.reason, "epoch_changed");
  assert.equal(staleBefore.stage, "before_request");
  assert.equal(staleBefore.epoch, 1);
  assert.equal(staleBefore.expectedEpoch, 0);
  assert.equal(genA.length, 0);
  assert.equal(applyA.length, 0);
  assert.equal(first.repository.getInput(staleBefore.inputIds[0]).status, "superseded");
  assert.equal(first.repository.getJob(staleBefore.jobKey).status, "skipped");

  const second = await createCase(t);
  const genB = [];
  const applyB = [];
  const serviceB = makeService({
    repository: second.repository,
    clock: second.clock,
    config,
    generate: async (args) => {
      genB.push(args);
      await second.repository.bumpEpoch(LOCAL_SCOPE, "race-after-generation");
      return turn("已记住：新内容", [
        {
          action: "add",
          type: "proposition",
          key: "new",
          field: "new",
          value: "新内容",
          sources: ["s1"],
        },
      ]);
    },
    applyProposal: async (proposal) => {
      applyB.push(proposal.key);
      return true;
    },
  });
  const staleAfter = await serviceB.observe(
    localEntry({
      eventId: "local-evt-race-post",
      sourceKey: "local:race-post",
      text: "记住：新内容",
    }),
  );
  assert.equal(genB.length, 1);
  assert.equal(applyB.length, 0);
  assert.equal(staleAfter.status, "stale");
  assert.equal(staleAfter.reason, "epoch_changed");
  assert.equal(staleAfter.stage, "apply");
  assert.equal(second.repository.getInput(staleAfter.inputIds[0]).status, "superseded");
  assert.equal(second.repository.getJob(staleAfter.jobKey).status, "skipped");
  assert.ok(second.repository.getDocument("learning_generation", staleAfter.jobKey));
  assert.equal(second.repository.getDocument("learning_result", staleAfter.jobKey), null);
});

test("预算不足延后不占 support 储备，额度恢复后按原 slice 重领一次且只生成一次", async (t) => {
  const { storage, repository, clock } = await createCase(t);
  const config = makeConfig({ autoExtract: false, listen: { enabled: false } });
  const policy = {
    currency: "CNY",
    dailyLimitMicros: 100,
    supportReserveMicros: 100,
  };
  const budget = new BudgetService(storage, {
    now: () => clock.now,
    getPolicy: () => policy,
  });
  const genCalls = [];
  const applyCalls = [];
  const service = makeService({
    repository,
    clock,
    config,
    budget,
    estimateCost: () => ({ reservedMicros: 10, currency: "CNY" }),
    generate: async (args) => {
      genCalls.push(args);
      return {
        text: turn("已记住：周六去爬山。", [
          {
            action: "add",
            type: "proposition",
            key: "hike_sat",
            field: "hike_sat",
            value: "周六去爬山",
            sources: ["s1"],
            targets: ["user-a"],
          },
        ]),
        actualMicros: 8,
        actualTokens: 12,
        currency: "CNY",
      };
    },
    applyProposal: async (proposal) => {
      applyCalls.push(proposal.key);
      return true;
    },
  });

  const deferred = await service.observe(
    localEntry({
      eventId: "local-evt-budget",
      sourceKey: "local:budget",
      text: "记住：周六去爬山",
    }),
  );
  assert.equal(deferred.status, "deferred");
  assert.equal(deferred.reason, "budget_insufficient");
  assert.equal(deferred.code, "BUDGET_EXCEEDED");
  assert.equal(genCalls.length, 0);
  assert.equal(applyCalls.length, 0);
  assert.equal(repository.getInput(deferred.inputIds[0]).status, "pending");
  const deferredJob = repository.getJob(deferred.jobKey);
  assert.equal(deferredJob.status, "skipped");
  assert.equal(deferredJob.result.reason, "budget_deferred");
  assert.equal(
    repository.pendingInputs({ pipeline: PASSIVE_PIPELINE, scopeKey: LOCAL_SCOPE, limit: 100 })
      .length,
    1,
  );

  const support = await budget.reserve({
    requestId: "support-probe",
    bucket: "support",
    routeId: ROUTE,
    reservedMicros: 50,
    currency: "CNY",
  });
  assert.equal(support.ok, true, "普通桶延期不能挤占 support 储备");
  await budget.settle("support-probe", { confirmedNotAccepted: true });

  policy.dailyLimitMicros = 2000;
  const retried = await service.retryPending({ scopeKey: LOCAL_SCOPE });
  assert.equal(retried.length, 1);
  assert.equal(retried[0].status, "committed");
  assert.equal(retried[0].appliedCount, 1);
  assert.equal(retried[0].reply, "已记住：周六去爬山。");
  assert.notEqual(retried[0].jobKey, deferred.jobKey);
  assert.equal(genCalls.length, 1);
  assert.equal(applyCalls.length, 1);
  assert.equal(repository.getInput(retried[0].inputIds[0]).status, "processed");
  const jobs = repository.listJobs({ pipeline: PASSIVE_PIPELINE, scopeKey: LOCAL_SCOPE });
  assert.equal(jobs.length, 2);
  assert.deepEqual(jobs.map((job) => job.status).sort(), ["committed", "skipped"]);
  const budgetRow = await budget.get(`learning:${retried[0].jobKey}`);
  assert.equal(budgetRow.ok, true);
  assert.equal(budgetRow.value.status, "settled");
  assert.equal(budgetRow.value.actualMicros, 8);

  const retriedAgain = await service.retryPending({ scopeKey: LOCAL_SCOPE });
  assert.deepEqual(retriedAgain, []);
  assert.equal(genCalls.length, 1);
  assert.equal(applyCalls.length, 1);
});

test("未知生成结果保留费用不确定，不重试也不重复申请；待领取输入只按原 slice 重领", async (t) => {
  const { repository, clock } = await createCase(t);
  const config = makeConfig({ autoExtract: false, listen: { enabled: false } });
  const budgetLog = [];
  const budget = {
    async reserve(input) {
      budgetLog.push(["reserve", input.requestId]);
      return { ok: true };
    },
    async markSubmitted(requestId) {
      budgetLog.push(["submit", requestId]);
      return { ok: true };
    },
    async settle(requestId, options) {
      budgetLog.push(["settle", requestId, options]);
      return { ok: true };
    },
  };
  let genCalls = 0;
  const service = makeService({
    repository,
    clock,
    config,
    budget,
    estimateCost: () => ({ reservedMicros: 10, currency: "CNY" }),
    generate: async () => {
      genCalls += 1;
      throw new Error("timeout after submit");
    },
  });
  const entry = localEntry({
    eventId: "local-evt-unknown",
    sourceKey: "local:unknown-gen",
    text: "记住：结果未知",
  });
  const result = await service.observe(entry);
  assert.equal(result.status, "unknown");
  assert.equal(result.reason, "generation_unknown");
  assert.equal(result.costMayHaveOccurred, true);
  assert.equal(genCalls, 1);
  assert.equal(repository.getInput(result.inputIds[0]).status, "skipped");
  assert.equal(repository.getJob(result.jobKey).status, "unknown");
  const reserveCall = budgetLog.find(([kind]) => kind === "reserve");
  assert.ok(reserveCall);
  const settleCall = budgetLog.find(([kind]) => kind === "settle");
  assert.ok(settleCall);
  assert.equal(settleCall[2].confirmedNotAccepted === true, false);

  const pending = await service.retryPending({ scopeKey: LOCAL_SCOPE });
  assert.deepEqual(pending, []);
  const resumed = await service.resume(result.jobKey);
  assert.equal(resumed.status, "not_started");
  assert.equal(resumed.reason, "job_unknown");
  assert.equal(genCalls, 1);
});

test("来源撤回与权限拒绝不触发生成；ReadGate 以 eventIds 捕获来源并复核", async (t) => {
  const config = makeConfig({ autoExtract: false, listen: { enabled: false } });

  const revoked = await createCase(t);
  let revokedGen = 0;
  const readGateRevoked = {
    async captureSnapshot() {
      throw new Error("explicit snapshot should be used");
    },
    async snapshotIsCurrent() {
      return false;
    },
  };
  const revokedService = makeService({
    repository: revoked.repository,
    clock: revoked.clock,
    config,
    readGate: readGateRevoked,
    generate: async () => {
      revokedGen += 1;
      return turn("不应该生成", []);
    },
  });
  const revokedResult = await revokedService.observe(
    localEntry({
      eventId: "local-evt-revoked",
      sourceKey: "local:revoked",
      text: "记住：会被撤回的内容",
      sourceSnapshot: {
        sources: [{ key: "src-revoked", version: 1 }],
        keys: ["src-revoked"],
      },
    }),
  );
  assert.equal(revokedResult.status, "skipped");
  assert.equal(revokedResult.reason, "source_not_current");
  assert.equal(revokedResult.stage, "before_request");
  assert.equal(revokedGen, 0);
  assert.equal(revoked.repository.getInput(revokedResult.inputIds[0]).status, "skipped");
  assert.equal(revoked.repository.getJob(revokedResult.jobKey).status, "skipped");

  const denied = await createCase(t);
  let deniedGen = 0;
  const deniedService = makeService({
    repository: denied.repository,
    clock: denied.clock,
    config,
    authorize: async () => false,
    generate: async () => {
      deniedGen += 1;
      return turn("不应该生成", []);
    },
  });
  const deniedResult = await deniedService.observe(
    localEntry({
      eventId: "local-evt-denied",
      sourceKey: "local:denied",
      text: "记住：无权限的内容",
    }),
  );
  assert.equal(deniedResult.status, "skipped");
  assert.equal(deniedResult.reason, "permission_denied");
  assert.equal(deniedResult.stage, "before_request");
  assert.equal(deniedGen, 0);

  const capturedCase = await createCase(t);
  const captured = [];
  const checked = [];
  const readGate = {
    async captureSnapshot(options) {
      captured.push(options);
      return { sources: [{ key: "src-event", version: 3 }], keys: ["src-event"] };
    },
    async snapshotIsCurrent(snapshot) {
      checked.push(snapshot);
      return true;
    },
  };
  let captureGen = 0;
  const captureService = makeService({
    repository: capturedCase.repository,
    clock: capturedCase.clock,
    config,
    readGate,
    generate: async () => {
      captureGen += 1;
      return turn("已记住：捕获来源", [
        {
          action: "add",
          type: "proposition",
          key: "captured",
          field: "captured",
          value: "捕获来源",
          sources: ["s1"],
        },
      ]);
    },
  });
  const captureResult = await captureService.observe(
    localEntry({
      eventId: "local-evt-capture",
      sourceKey: "local:capture",
      text: "记住：捕获来源",
      event: { id: "event-row-1", sourceEventIds: ["evt-src-1", "evt-src-2"] },
    }),
  );
  assert.equal(captureResult.status, "committed");
  assert.equal(captureGen, 1);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].eventIds, [
    "evt-src-1",
    "evt-src-2",
    "local-evt-capture",
  ]);
  assert.equal(checked.length, 2);
  assert.deepEqual(checked[0].keys, ["src-event"]);
  const input = capturedCase.repository.getInput(captureResult.inputIds[0]);
  assert.equal(input.payload.sourceSnapshot.sources[0].key, "src-event");
});

test("Ingress 钩子失败不回滚入账；学习提交桥只接受已发送文本单元并复核承诺", async (t) => {
  const hookCalls = [];
  const hookErrors = [];
  let registerCalls = 0;
  const ledger = {
    async register() {
      registerCalls += 1;
      return {
        ok: true,
        value: {
          eventId: "evt-row-1",
          status: registerCalls === 1 ? "accepted" : "duplicate",
        },
      };
    },
  };
  const event = {
    route: {
      platform: "qq",
      namespace: "onebot",
      botAccountId: "bot-a",
      conversationType: "group",
      conversationId: "g-1",
    },
    platformEventId: "pm-1",
    kind: "message",
    direction: "in",
    senderId: "sender-1",
    text: "记住：周六去爬山",
    segments: [],
    occurredAt: NOW,
    receivedAt: NOW + 1000,
    originalTimestamp: String(NOW),
    replyToKey: null,
    epoch: "epoch-1",
    sequence: 1,
    metadata: {},
  };
  const ingress = new IngressService({
    ledger,
    canCollect: async () => true,
    onAccepted: async (payload) => {
      hookCalls.push(payload);
      if (hookCalls.length === 1) throw new Error("hook boom");
    },
    onHookError: async (error, sourceEvent) => {
      hookErrors.push({ message: error.message, event: sourceEvent });
    },
  });
  const accepted = await ingress.accept(event);
  assert.equal(accepted.ok, true);
  assert.equal(accepted.value.status, "accepted");
  assert.equal(accepted.value.eventId, "evt-row-1");
  assert.equal(hookCalls.length, 1);
  assert.equal(hookCalls[0].eventId, "evt-row-1");
  assert.equal(hookErrors.length, 1);
  assert.equal(hookErrors[0].message, "hook boom");
  assert.equal(hookErrors[0].event, event);

  const duplicate = await ingress.accept(event);
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.value.status, "duplicate");
  assert.equal(hookCalls.length, 2);
  assert.equal(hookErrors.length, 1);

  const skipped = new IngressService({ ledger, canCollect: async () => false });
  const notCollected = await skipped.accept(event);
  assert.deepEqual(notCollected.value, { eventId: null, status: "not_collected" });
  assert.equal(registerCalls, 2);

  const tracker = new LearningDeliveryTracker({ now: () => NOW + 5000 });
  const bridge = createLearningCommitBridge({
    tracker,
    maxProposals: 2,
  });
  assert.equal(bridge.guardReply("已经记住了。", { appliedCount: 0 }).reply, UNVERIFIED_LEARNING_REPLY);

  const notSent = bridge.recordUnit({
    turnId: "turn-1",
    deliveryId: "draft-1",
    text: "我周日会提醒你。",
    status: "unknown",
  });
  assert.equal(notSent.recorded, false);
  assert.equal(notSent.reason, "not_sent");

  const delivery = bridge.recordDeliveryResult({
    turnId: "turn-1",
    result: {
      status: "unknown",
      sentUnits: [
        {
          unitId: "unit-1",
          planId: "plan-1",
          platformMessageId: "pm-out-1",
          kind: "text",
          text: "我周日会提醒你。",
        },
      ],
    },
  });
  assert.equal(delivery.recorded, 1);
  assert.equal(delivery.duplicates, 0);
  assert.ok(tracker.evidenceIdsFor("turn-1").includes("unit-1"));
  assert.ok(tracker.evidenceIdsFor("turn-1").includes("pm-out-1"));

  const sameAgain = bridge.recordUnit({
    turnId: "turn-1",
    unitId: "unit-1",
    text: "我周日会提醒你。",
  });
  assert.equal(sameAgain.recorded, false);
  assert.equal(sameAgain.duplicate, true);
  const conflicting = bridge.recordUnit({
    turnId: "turn-1",
    unitId: "unit-1",
    text: "我明天会提醒你。",
  });
  assert.equal(conflicting.recorded, false);
  assert.equal(conflicting.reason, "conflicting_text");

  const scopeKey = PASSIVE_SCOPE;
  const bridgeSources = [
    {
      id: "s1",
      sourceKey: "msg:1",
      sourceVersion: 1,
      speakerId: "user-a",
      text: "我周日会提醒你。其实我更喜欢无糖咖啡。",
    },
  ];
  const confirmed = confirmLearningProposals({
    tracker,
    turnId: "turn-1",
    scopeKey,
    sourceKeys: ["msg:1"],
    sources: bridgeSources,
    allowedTargets: ["user-a"],
    proposals: [
      {
        action: "add",
        type: "promise",
        key: "remind_sunday",
        field: "remind_sunday",
        value: "周日会提醒你",
        sources: ["s1"],
        targets: ["user-a"],
        evidence: {
          deliveryId: "unit-1",
          quote: "我周日会提醒你",
          text: "我周日会提醒你。",
        },
      },
      {
        action: "add",
        type: "promise",
        key: "not_sent_promise",
        field: "not_sent_promise",
        value: "明天会提醒你",
        sources: ["s1"],
        targets: ["user-a"],
        evidence: { deliveryId: "never-sent" },
      },
      {
        action: "add",
        type: "promise",
        key: "quote_mismatch",
        field: "quote_mismatch",
        value: "改到周六",
        sources: ["s1"],
        targets: ["user-a"],
        evidence: { deliveryId: "unit-1", quote: "我周六会提醒你" },
      },
      {
        action: "add",
        type: "preference",
        key: "coffee",
        field: "coffee",
        value: "喜欢无糖咖啡",
        sources: ["s1"],
        targets: ["user-a"],
      },
    ],
  });
  assert.equal(confirmed.valid.length, 2);
  assert.equal(confirmed.valid[0].proposal.type, "promise");
  assert.equal(confirmed.valid[0].delivery.deliveryId, "unit-1");
  assert.equal(confirmed.valid[0].delivery.text, "我周日会提醒你。");
  assert.equal(confirmed.valid[1].proposal.key, "coffee");
  assert.equal(confirmed.rejected.length, 2);
  assert.ok(confirmed.rejected[0].errors.includes("promise_not_delivered"));
  assert.ok(confirmed.rejected[1].errors.includes("promise_quote_not_sent"));

  const capped = confirmLearningProposals({
    tracker,
    turnId: "turn-1",
    scopeKey,
    sourceKeys: ["msg:1"],
    allowedTargets: ["user-a"],
    maxProposals: 1,
    proposals: [
      { action: "add", type: "proposition", key: "a", field: "a", value: "一", sources: ["s1"] },
      { action: "add", type: "proposition", key: "b", field: "b", value: "二", sources: ["s1"] },
    ],
  });
  assert.equal(capped.valid.length, 1);
  assert.equal(capped.valid[0].proposal.key, "a");
});
