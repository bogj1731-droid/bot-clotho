import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { SqliteStorage } from "../src/storage/sqlite.js";
import { LearningRepository } from "../src/learning/repository.js";
import {
  JOB_STATUSES,
  JOB_TYPE_LIST,
  classifyJobError,
  computeBackoffMs,
  jobTypeForStage3WorkType,
  normalizeJobEnvelope,
  resolveJobMode,
  validateJobEnvelope,
  canTransitionJob,
} from "../src/background/job-envelope.js";
import {
  BackgroundObserver,
  OBSERVATION_KINDS,
} from "../src/background/observer.js";
import { ApplyService } from "../src/background/apply-service.js";
import { BackgroundJobRunner } from "../src/background/job-runner.js";
import { currentRuntimeContext } from "../src/hub/runtime-context.js";
import { backgroundLearningDefaults, memoryDefaults } from "../src/config.js";
import {
  candidateFromConfirmedProposal,
  validateLearningCandidate,
} from "../src/hub/learning-commit.js";

const TMP_ROOT = process.env.TMPDIR || os.tmpdir();

async function createRepository(t) {
  const dir = mkdtempSync(path.join(TMP_ROOT, "t06-bg-"));
  const storage = new SqliteStorage(dir);
  await storage.init();
  const clock = { now: 1_800_000_000_000 };
  const repository = new LearningRepository(storage, { now: () => clock.now });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { storage, repository, clock };
}

function makeBackgroundConfig(overrides = {}) {
  return {
    backgroundLearning: {
      enabled: true,
      defaultMode: "off",
      types: {
        memory_extract: { mode: "active" },
        profile_daily: { mode: "active" },
        profile_weekly: { mode: "active" },
        passive_extract: { mode: "off" },
      },
      maxConcurrentJobs: 2,
      maxAttempts: 3,
      backoffBaseMs: 0,
      backoffMaxMs: 0,
      jitterRatio: 0,
      deadlineMs: 60_000,
      tickMs: 1000,
      ...overrides,
    },
  };
}

function makeMemoryRepository() {
  const docs = new Map();
  return {
    docs,
    getDocument(kind, key) {
      const payload = docs.get(`${kind}:${key}`);
      return payload === undefined ? null : { payload, updatedAt: 1 };
    },
    async putDocument(kind, key, payload) {
      docs.set(`${kind}:${key}`, payload);
      return payload;
    },
  };
}

test("job catalog and envelope validation preserve defaults and secrets", () => {
  assert.ok(JOB_TYPE_LIST.includes("passive_extract"));
  assert.ok(JOB_TYPE_LIST.includes("memory_extract"));
  assert.ok(JOB_TYPE_LIST.includes("media_derivation"));
  assert.equal(jobTypeForStage3WorkType("memory"), "memory_extract");
  assert.equal(jobTypeForStage3WorkType("understanding"), "profile_daily");
  assert.equal(jobTypeForStage3WorkType("summary"), null);
  assert.ok(JOB_STATUSES.includes("deferred"));
  assert.equal(canTransitionJob("pending", "started"), true);
  assert.equal(canTransitionJob("started", "committed"), true);
  assert.equal(canTransitionJob("unknown", "started"), false);

  assert.equal(resolveJobMode("memory_extract", {}), "active");
  assert.equal(resolveJobMode("passive_extract", {}), "off");
  assert.equal(resolveJobMode("media_derivation", {}), "off");
  assert.equal(
    resolveJobMode("memory_extract", makeBackgroundConfig(), {
      legacyAllowed: false,
    }),
    "off",
  );
  assert.equal(
    resolveJobMode("memory_extract", { backgroundLearning: { enabled: false } }),
    "off",
  );
  assert.equal(
    resolveJobMode(
      "passive_extract",
      makeBackgroundConfig({
        types: { passive_extract: { mode: "active" } },
      }),
    ),
    "active",
  );
  assert.equal(
    resolveJobMode("self_memory_revision", {
      backgroundLearning: {
        enabled: true,
        defaultMode: "shadow",
        types: { self_memory_revision: { mode: "off" } },
      },
    }),
    "off",
  );

  const envelope = normalizeJobEnvelope({
    jobType: "memory_extract",
    scopeKey: "scope-1",
    inputHash: "hash",
    bucket: "background",
  });
  assert.equal(envelope.mode, "active");
  assert.equal(envelope.bucket, "background");
  assert.equal(envelope.pipeline, "memory");

  const secret = validateJobEnvelope({
    jobType: "memory_extract",
    scopeKey: "scope-1",
    metadata: { apiKey: "should-not-be-stored" },
  });
  assert.equal(secret.ok, false);
  assert.equal(secret.code, "INVALID_INPUT");
  assert.throws(
    () =>
      normalizeJobEnvelope({
        jobType: "passive_extract",
        scopeKey: "scope-1",
        bucket: "background",
      }),
    /必须使用 passive bucket/,
  );
});

test("error classification never treats retryable=false as free", () => {
  const timeout = classifyJobError(
    Object.assign(new Error("timeout"), { code: "TIMEOUT", retryable: false }),
  );
  assert.equal(timeout.status, "unknown");
  assert.equal(timeout.retryable, false);
  assert.equal(timeout.costMayHaveOccurred, true);
  assert.equal(timeout.releaseBudget, false);

  const notAccepted = classifyJobError(
    Object.assign(new Error("no key"), { code: "NO_API_KEY" }),
  );
  assert.equal(notAccepted.status, "deferred");
  assert.equal(notAccepted.confirmedNotAccepted, true);
  assert.equal(notAccepted.releaseBudget, true);

  const budget = classifyJobError({ code: "BUDGET_INSUFFICIENT" });
  assert.equal(budget.status, "deferred");
  assert.equal(budget.confirmedNotAccepted, true);

  assert.equal(computeBackoffMs(1, { backoffBaseMs: 1000, backoffMaxMs: 5000, jitterRatio: 0 }), 1000);
  assert.equal(computeBackoffMs(3, { backoffBaseMs: 1000, backoffMaxMs: 3000, jitterRatio: 0 }), 3000);
});

test("observer is bounded, non-throwing and isolates listener failures", async () => {
  assert.ok(OBSERVATION_KINDS.includes("profile_material"));
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const received = [];
  const warnings = [];
  const observer = new BackgroundObserver({
    maxQueue: 1,
    logger: { warn: (...args) => warnings.push(args) },
  });
  observer.subscribe("profile_material", async (payload) => {
    received.push(payload.n);
    await gate;
  });
  observer.subscribe("profile_material", async () => {
    throw new Error("listener failed");
  });
  assert.equal(observer.notify("profile_material", { n: 1 }), true);
  assert.equal(observer.notify("profile_material", { n: 2 }), true);
  assert.equal(observer.notify("profile_material", { n: 3 }), true);
  assert.equal(observer.stats().queued, 1);
  release();
  await observer.flush();
  assert.deepEqual(received, [1, 3]);
  assert.equal(observer.stats().dropped, 1);
  assert.ok(warnings.length >= 2);
  observer.close();
  assert.equal(observer.notify("profile_material", { n: 4 }), false);
});

test("apply service supports idempotent active, shadow and guard failures", async () => {
  const repository = makeMemoryRepository();
  let applyCalls = 0;
  let previewCalls = 0;
  const adapter = {
    async preview(candidate) {
      previewCalls += 1;
      return { ok: true, currentVersion: 2, diff: { value: [null, candidate.payload.value] } };
    },
    async apply() {
      applyCalls += 1;
      return { ok: true, value: { version: 3, receiptId: "r-1" } };
    },
  };
  const service = new ApplyService({ repository, now: () => 100 });
  const base = {
    jobKey: "job-1",
    jobType: "memory_extract",
    scopeKey: "scope-1",
    authority: "memory",
    action: "add",
    opId: "op-1",
    epoch: 1,
    expectedVersion: 2,
    sourceSnapshot: { keys: ["s1"] },
    payload: { value: "hello" },
    mode: "active",
  };
  const checks = {
    epoch: async () => true,
    source: async () => true,
    permission: async () => true,
  };
  const first = await service.applyCandidate(base, { mode: "active", adapter, checks });
  assert.equal(first.outcome, "applied");
  assert.equal(applyCalls, 1);
  assert.ok(repository.docs.has("apply_receipt:op-1"));

  const duplicate = await service.applyCandidate(base, { mode: "active", adapter, checks });
  assert.equal(duplicate.outcome, "duplicate");
  assert.equal(duplicate.duplicate, true);
  assert.equal(applyCalls, 1);

  const conflict = await service.applyCandidate(
    { ...base, payload: { value: "changed" } },
    { mode: "active", adapter, checks },
  );
  assert.equal(conflict.outcome, "skipped");
  assert.equal(conflict.reason, "opid_conflict");
  assert.equal(applyCalls, 1);

  const shadow = await service.applyCandidate(
    { ...base, opId: "op-2" },
    { mode: "shadow", adapter, checks },
  );
  assert.equal(shadow.outcome, "shadow");
  assert.equal(shadow.applied, false);
  assert.ok(repository.docs.has("apply_shadow:op-2"));
  assert.equal(applyCalls, 1);
  assert.ok(previewCalls >= 2);

  const stale = await service.applyCandidate(
    { ...base, opId: "op-3" },
    {
      mode: "active",
      adapter,
      checks: { ...checks, epoch: async () => false },
    },
  );
  assert.equal(stale.outcome, "skipped");
  assert.equal(stale.reason, "stale_epoch");
  assert.equal(applyCalls, 1);

  const missing = await service.applyCandidate(
    { ...base, opId: "op-4" },
    { mode: "active", adapter, checks: { epoch: async () => true } },
  );
  assert.equal(missing.outcome, "skipped");
  assert.equal(missing.reason, "source_guard_missing");
  assert.equal(applyCalls, 1);

  const missingAll = await service.applyCandidate(
    { ...base, opId: "op-5" },
    { mode: "active", adapter },
  );
  assert.equal(missingAll.outcome, "skipped");
  assert.equal(missingAll.reason, "epoch_guard_missing");
  assert.equal(applyCalls, 1);
});

test("runner cancels claimed job when mode turned off and stop does not resurrect", async (t) => {
  const { repository, clock } = await createRepository(t);
  let config = makeBackgroundConfig();
  const runner = new BackgroundJobRunner({
    repository,
    getConfig: () => config,
    now: () => clock.now,
    logger: { warn: () => {} },
  });
  runner.registerHandler("memory_extract", async () => ({ status: "committed" }));
  const submitted = await runner.submit({
    jobType: "memory_extract",
    scopeKey: "scope-stop",
    inputHash: "hash-stop",
  });
  assert.equal(submitted.created, true);
  const originalClaim = repository.claimPendingJob.bind(repository);
  repository.claimPendingJob = async (...args) => {
    const claimed = await originalClaim(...args);
    config = makeBackgroundConfig({
      types: {
        memory_extract: { mode: "off" },
        profile_daily: { mode: "active" },
        profile_weekly: { mode: "active" },
        passive_extract: { mode: "off" },
      },
    });
    return claimed;
  };
  await runner.tick();
  assert.equal(repository.getJob(submitted.jobKey).status, "cancelled");
  assert.equal(repository.getJob(submitted.jobKey).result.reason, "mode_off");
  repository.claimPendingJob = originalClaim;

  let runs = 0;
  let gatedConfig = makeBackgroundConfig({
    types: {
      memory_extract: { mode: "off" },
      profile_daily: { mode: "active" },
      profile_weekly: { mode: "active" },
      passive_extract: { mode: "off" },
    },
  });
  const gated = new BackgroundJobRunner({
    repository,
    getConfig: () => gatedConfig,
    now: () => clock.now,
    logger: { warn: () => {} },
  });
  gated.registerLegacyHandler("memory_extract", {
    run: async () => {
      runs += 1;
    },
  });
  await gated.start();
  await gated.stop();
  gatedConfig = makeBackgroundConfig();
  await gated.tick();
  assert.equal(runs, 0);
  assert.equal(gated._stopped, true);
});

test("runner claims, commits, retries confirmed-deferred and never replays unknown", async (t) => {
  const { repository, clock } = await createRepository(t);
  const runner = new BackgroundJobRunner({
    repository,
    getConfig: () => makeBackgroundConfig(),
    now: () => clock.now,
    logger: { warn: () => {} },
  });
  let calls = 0;
  let seenContext = null;
  runner.registerHandler("memory_extract", async (_job, { mode }) => {
    calls += 1;
    seenContext = { bucket: currentRuntimeContext()?.bucket ?? null, mode };
    if (calls === 1) {
      const error = new Error("budget low");
      error.code = "BUDGET_INSUFFICIENT";
      throw error;
    }
    return { status: "committed" };
  });
  const submitted = await runner.submit({
    jobType: "memory_extract",
    scopeKey: "scope-1",
    inputHash: "h1",
    epochs: { "scope-1": 0 },
  });
  assert.equal(submitted.created, true);
  await runner.tick();
  const firstJob = repository.getJob(submitted.jobKey);
  assert.equal(firstJob.status, "deferred");
  assert.ok(firstJob.result.nextRunAt >= clock.now);
  assert.equal(calls, 1);

  const attempts = repository.listJobs({ jobType: "memory_extract" });
  const next = attempts.find((job) => job.status === "pending");
  assert.ok(next);
  assert.notEqual(next.jobKey, submitted.jobKey);
  await runner.tick();
  assert.equal(repository.getJob(next.jobKey).status, "committed");
  assert.equal(calls, 2);
  assert.deepEqual(seenContext, { bucket: "background", mode: "active" });

  let unknownCalls = 0;
  runner.registerHandler("profile_daily", async () => {
    unknownCalls += 1;
    const error = new Error("provider timeout");
    error.code = "TIMEOUT";
    throw error;
  });
  const unknown = await runner.submit({
    jobType: "profile_daily",
    scopeKey: "scope-2",
    inputHash: "h2",
  });
  await runner.tick();
  assert.equal(repository.getJob(unknown.jobKey).status, "unknown");
  const afterUnknown = repository.listJobs({ jobType: "profile_daily" });
  assert.equal(afterUnknown.length, 1);
  assert.equal(unknownCalls, 1);

  runner.registerHandler("passive_extract", async () => ({ status: "committed" }));
  const off = await runner.submit({
    jobType: "passive_extract",
    scopeKey: "scope-3",
    inputHash: "h3",
  });
  assert.equal(off.created, false);
  assert.equal(off.reason, "mode_off");
});

test("runner recovers started jobs as unknown and legacy handlers respect old gates", async (t) => {
  const { repository, clock } = await createRepository(t);
  await repository.claimJob({
    jobKey: "legacy-memory-1",
    pipeline: "memory",
    scopeKey: "scope-1",
    inputHash: "old",
    jobType: "memory_extract",
  });
  const runner = new BackgroundJobRunner({
    repository,
    getConfig: () => makeBackgroundConfig(),
    now: () => clock.now,
    logger: { warn: () => {} },
  });
  const recovered = await runner.recover();
  assert.equal(recovered.length, 1);
  assert.equal(repository.getJob("legacy-memory-1").status, "unknown");
  assert.equal((await runner.recover()).length, 0);

  let legacyRuns = 0;
  let legacyBucket = null;
  runner.registerLegacyHandler("memory_extract", {
    run: async () => {
      legacyRuns += 1;
      legacyBucket = currentRuntimeContext()?.bucket ?? null;
    },
    legacyAllowed: (config) =>
      config.memory?.enabled !== false && config.memory?.autoExtract !== false,
  });
  await runner.tick();
  assert.equal(legacyRuns, 1);
  assert.equal(legacyBucket, "background");
  await assert.rejects(
    () =>
      runner.submit({
        jobType: "memory_extract",
        scopeKey: "scope-1",
        inputHash: "legacy-boundary",
      }),
    /legacy handler/,
  );

  const disabled = new BackgroundJobRunner({
    repository,
    getConfig: () => ({
      memory: { enabled: true, autoExtract: false },
      backgroundLearning: makeBackgroundConfig().backgroundLearning,
    }),
    now: () => clock.now,
    logger: { warn: () => {} },
  });
  let disabledRuns = 0;
  disabled.registerLegacyHandler("memory_extract", {
    run: async () => {
      disabledRuns += 1;
    },
    legacyAllowed: (config) =>
      config.memory?.enabled !== false && config.memory?.autoExtract !== false,
  });
  await disabled.tick();
  assert.equal(disabledRuns, 0);
});

test("learning commit bridge maps confirmed proposals to candidates without writing", () => {
  const candidate = candidateFromConfirmedProposal({
    proposal: {
      action: "add",
      type: "preference",
      field: "likes",
      value: "tea",
      sources: ["s1"],
      confidence: 0.8,
      importance: 8,
    },
    jobKey: "job-1",
    scopeKey: "scope-1",
    opId: "op-1",
  });
  assert.equal(candidate.action, "add");
  assert.equal(candidate.jobType, "passive_extract");
  assert.equal(candidate.payload.value, "tea");
  assert.deepEqual(candidate.evidenceRefs, [{ key: "s1" }]);
  assert.equal(candidate.mode, "active");
  assert.equal(validateLearningCandidate(candidate).ok, true);
  const invalid = validateLearningCandidate({ ...candidate, payload: { apiKey: "x" } });
  assert.equal(invalid.ok, false);

  const mapped = candidateFromConfirmedProposal({
    proposal: {
      action: "add",
      type: "preference",
      field: "likes",
      value: "tea",
      sourceRefs: [
        { sourceKey: "source-1", sourceVersion: 2 },
        { sourceKey: "source-2", sourceVersion: 1 },
      ],
      expectedRev: 3,
      confidence: 0.8,
    },
    jobKey: "job-2",
    scopeKey: "scope-2",
    expectedVersion: 3,
  });
  assert.deepEqual(mapped.evidenceRefs, [
    { key: "source-1", version: 2 },
    { key: "source-2", version: 1 },
  ]);
  assert.deepEqual(mapped.sourceSnapshot, { keys: ["source-1", "source-2"] });
  assert.equal(mapped.expectedVersion, 3);

  const first = candidateFromConfirmedProposal({
    proposal: { action: "add", type: "preference", field: "likes", value: "tea" },
    jobKey: "job-3",
    scopeKey: "scope-3",
  });
  const second = candidateFromConfirmedProposal({
    proposal: { action: "add", type: "preference", field: "likes", value: "tea" },
    jobKey: "job-4",
    scopeKey: "scope-3",
  });
  const changed = candidateFromConfirmedProposal({
    proposal: { action: "add", type: "preference", field: "likes", value: "coffee" },
    jobKey: "job-5",
    scopeKey: "scope-3",
  });
  // 相同内容/作用域的重复映射保持幂等；值变化才产生新 opId。
  assert.equal(first.opId, second.opId);
  assert.notEqual(first.opId, changed.opId);
});

// keep backgroundLearningDefaults imported for schema/default sanity
test("backgroundLearning defaults keep only legacy memory/profile active", () => {
  assert.equal(backgroundLearningDefaults.enabled, true);
  assert.equal(backgroundLearningDefaults.types.memory_extract.mode, "active");
  assert.equal(backgroundLearningDefaults.types.profile_daily.mode, "active");
  assert.equal(backgroundLearningDefaults.types.profile_weekly.mode, "active");
  assert.equal(backgroundLearningDefaults.types.passive_extract.mode, "off");
  assert.equal(backgroundLearningDefaults.types.media_derivation.mode, "off");
  assert.equal(backgroundLearningDefaults.tickMs, 15000);
  assert.equal(backgroundLearningDefaults.maxAttempts, 3);
  assert.equal(backgroundLearningDefaults.jitterRatio, 0.2);
  assert.equal(backgroundLearningDefaults.deadlineMs, 86400000);
  assert.equal(backgroundLearningDefaults.maxConcurrentJobs, 2);
  assert.equal(backgroundLearningDefaults.backoffBaseMs, 60000);
  assert.equal(backgroundLearningDefaults.backoffMaxMs, 3600000);
  assert.equal(memoryDefaults.listen.enabled, false);
});
