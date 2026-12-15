import test from "node:test";
import assert from "node:assert/strict";

import { Engine } from "../src/engine.js";
import { commitTurn } from "../src/gateway/commit.js";
import {
  createBackgroundJobRuntimeContext,
  currentRuntimeContext,
  runWithRuntimeContext,
} from "../src/hub/runtime-context.js";
import { Stage3Hub } from "../src/hub/stage3.js";
import { bucketForJobType } from "../src/background/job-envelope.js";

test("background runtime context uses job-type bucket and never inherits chat passive", async () => {
  let seen = null;
  await runWithRuntimeContext(
    createBackgroundJobRuntimeContext("passive_extract", { now: 5 }),
    async () => {
      seen = currentRuntimeContext();
    },
  );
  assert.equal(seen.source, "background");
  assert.equal(seen.bucket, "passive");
  assert.equal(currentRuntimeContext(), null);

  await runWithRuntimeContext(
    createBackgroundJobRuntimeContext("memory_extract"),
    async () => {
      assert.equal(currentRuntimeContext().bucket, "background");
    },
  );
  await runWithRuntimeContext(
    createBackgroundJobRuntimeContext("profile_daily"),
    async () => {
      assert.equal(currentRuntimeContext().bucket, "background");
    },
  );
  assert.equal(bucketForJobType("media_derivation"), "media");
  assert.throws(() => createBackgroundJobRuntimeContext("not_a_job"), /未知后台 Job 类型/);
  assert.throws(() => createBackgroundJobRuntimeContext(null), /未知后台 Job 类型/);
});

test("stage3 exposes learning job mapping without guessing new types", () => {
  assert.equal(Stage3Hub.jobTypeForWork("memory"), "memory_extract");
  assert.equal(Stage3Hub.jobTypeForWork({ type: "understanding" }), "profile_daily");
  assert.equal(Stage3Hub.jobTypeForWork("summary"), null);
  assert.equal(Stage3Hub.jobTypeForWork("sticker"), null);
  assert.equal(Stage3Hub.jobTypeForWork("unknown"), null);
});

test("engine observation notification is synchronous and never awaits the listener", () => {
  const warnings = [];
  const engine = Object.create(Engine.prototype);
  engine._logWarning = (...args) => warnings.push(args);
  const observed = [];
  engine.profileCompat = {
    recordTurn() {
      throw new Error("observer path must not fall back");
    },
  };
  engine.backgroundObserver = {
    notify(kind, payload) {
      observed.push({ kind, payload });
      return true;
    },
  };
  const event = { id: "e1", sourceEventIds: ["s1"] };
  const messages = [{ role: "user", content: "你好" }];
  const ok = engine._recordUnderstanding(event, messages, {
    access: { id: "a1" },
    sourceSnapshot: { keys: ["s1"] },
  });
  assert.equal(ok, true);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].kind, "profile_material");
  assert.equal(observed[0].payload.event, event);
  assert.equal(observed[0].payload.messages, messages);
  assert.deepEqual(observed[0].payload.options.access, { id: "a1" });

  engine.backgroundObserver = null;
  let called = false;
  engine.profileCompat = {
    recordTurn() {
      called = true;
      return new Promise(() => {});
    },
  };
  assert.equal(engine._recordUnderstanding(event, messages), true);
  assert.equal(called, true);
  assert.equal(warnings.length, 0);
});

test("gateway commit does not await a pending learning task", async () => {
  const appended = [];
  let scheduled = 0;
  let recordCalls = 0;
  const engine = {
    store: {
      async append(key, messages) {
        appended.push({ key, messages });
        return true;
      },
    },
    async _stage3CanLearn() {
      return true;
    },
    _stage3TurnEntry() {
      return { type: "chat" };
    },
    async _applyRelationshipTurn() {},
    _recordUnderstanding() {
      recordCalls += 1;
      return new Promise(() => {});
    },
    _scheduleMemory() {
      scheduled += 1;
    },
    _logWarning() {},
    conversationState: null,
    _dedupe: new Map(),
    _requestKey() {
      return "req-1";
    },
    _serialize(_key, fn) {
      return fn();
    },
  };
  const turn = {
    committed: false,
    finalized: false,
    assistantText: "在的",
    conversationKey: "conv-1",
    userText: "早上好",
    event: { sourceEventIds: ["s1"] },
    deliveredAssistantCount: 0,
    deliveredUserSupplementCount: 0,
    stateReview: null,
    styleFlags: null,
    access: null,
    sourceSnapshot: null,
    evidenceSnapshot: null,
    memoryKey: "m1",
    config: {},
    history: [],
    explicitRemembered: [],
    evidenceKeys: ["s1"],
  };
  const result = await commitTurn(engine, { turn }, { assistantUnitId: "u1" });
  assert.equal(result, true);
  assert.equal(recordCalls, 1);
  assert.equal(scheduled, 1);
  assert.equal(appended.length, 1);
  assert.equal(turn.committed, true);
  assert.equal(turn.finalized, true);
});
