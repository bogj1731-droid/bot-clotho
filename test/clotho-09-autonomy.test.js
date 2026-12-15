import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { Autonomy } from "../src/autonomy.js";
import {
  CANDIDATE_CAPABILITIES,
  buildCandidate,
  candidateIdFor,
  candidateView,
  validateCandidate,
} from "../src/hub/candidates/catalog.js";
import { createCandidateExecutor } from "../src/hub/candidates/executor.js";
import { createCandidateGate } from "../src/hub/candidates/gate.js";
import { createCandidateService } from "../src/hub/candidates/service.js";
import { createQzoneScenarioCoordinator } from "../src/hub/scenarios/qzone.js";
import { routeKey } from "../src/core/keys.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const NOW = Date.parse("2026-12-15T04:00:00.000Z"); // 12:00 Asia/Shanghai
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-09",
  conversationType: "private",
  conversationId: "user-09",
});
const PERSONA = Object.freeze({
  personaId: "xi",
  bindingRev: 1,
  packageRev: 2,
  bindingActive: true,
  personaSource: "fallback",
});

function persona() {
  return { ...PERSONA };
}

function expiredAt(ms = 10 * 60_000) {
  return new Date(NOW + ms).toISOString();
}

function chatCandidate(overrides = {}) {
  return buildCandidate(
    {
      producer: "first-contact",
      capability: "first_contact",
      dedupeKey: "first_contact:private:route-09",
      route: ROUTE,
      accountId: ROUTE.botAccountId,
      persona: persona(),
      target: { kind: "chat", surface: "private" },
      intent: { kind: "welcome", lifecycleId: "first-1", eventId: "evt-1" },
      evidenceRefs: ["first-1", "evt-1"],
      sourceKeys: ["source:evt-1"],
      templateRef: "first-contact:private",
      expiresAt: expiredAt(),
      metadata: { kind: "private", subjectKey: "user-09", realm: "first_contact" },
      ...overrides,
    },
    { now: NOW },
  );
}

function followupCandidate(overrides = {}) {
  return buildCandidate(
    {
      producer: "follow-up",
      capability: "followup",
      dedupeKey: "followup:send:route-09:2026-12-15T04:00:00.000Z",
      route: ROUTE,
      accountId: ROUTE.botAccountId,
      persona: persona(),
      target: { kind: "chat", surface: "private" },
      intent: { kind: "followup", entryKey: "entry-09", sourceEventIds: ["evt-1"] },
      evidenceRefs: ["entry-09", "evt-1"],
      sourceKeys: ["source:evt-1"],
      expiresAt: expiredAt(),
      metadata: { key: "entry-09" },
      ...overrides,
    },
    { now: NOW },
  );
}

function makeGateContext(overrides = {}) {
  const calls = [];
  const context = {
    now: NOW,
    config: { demo: false, ai: { apiKey: "test-key" } },
    switchEnabled: async () => {
      calls.push("switch");
      return true;
    },
    routeCheck: async () => {
      calls.push("route");
      return { ok: true, version: 1 };
    },
    sourceCheck: async () => {
      calls.push("source");
      return { ok: true, version: "source-v1" };
    },
    permissionCheck: async () => {
      calls.push("permission");
      return { ok: true, version: 1 };
    },
    rhythmCheck: async () => {
      calls.push("rhythm");
      return { ok: true, version: 1 };
    },
    budgetCheck: async () => {
      calls.push("budget");
      return { ok: true };
    },
    idempotencyCheck: async () => {
      calls.push("idempotency");
      return { ok: true };
    },
    resolvePersona: async () => {
      calls.push("persona");
      return persona();
    },
    capabilityCheck: async () => {
      calls.push("capability");
      return { ok: true, version: "platform-v1" };
    },
    ...overrides,
  };
  return { context, calls };
}

test("统一 Candidate 信封校验：能力/生产者绑定、隔离字段与禁止正文", () => {
  const candidate = chatCandidate();
  assert.equal(candidate.kind, "first_contact");
  assert.equal(candidate.capability, "first_contact");
  assert.equal(candidate.producer, "first-contact");
  assert.equal(candidate.status, "proposed");
  assert.equal(
    candidate.candidateId,
    candidateIdFor({
      producer: "first-contact",
      capability: "first_contact",
      dedupeKey: candidate.dedupeKey,
    }),
  );
  assert.equal(Object.isFrozen(candidate), true);
  assert.equal(Object.isFrozen(candidate.intent), true);
  assert.equal(validateCandidate(candidate, { now: NOW }).ok, true);
  assert.equal(validateCandidate(candidate, { now: NOW }).candidate.routeId, routeKey(ROUTE));

  assert.throws(
    () => chatCandidate({ producer: "group-participation" }),
    (error) => error.code === "CANDIDATE_INVALID" && error.field === "producer",
  );
  assert.throws(
    () => chatCandidate({ metadata: { text: "不应进入候选的正文" } }),
    (error) => error.code === "CANDIDATE_UNSAFE_FIELD",
  );
  assert.throws(
    () => chatCandidate({ metadata: { apiKey: "secret" } }),
    (error) => error.code === "CANDIDATE_UNSAFE_FIELD",
  );
  assert.throws(
    () => chatCandidate({ access: { allowed: true } }),
    (error) => error.code === "CANDIDATE_UNSAFE_FIELD",
  );
  assert.throws(
    () => chatCandidate({ accountId: "another-bot" }),
    (error) => error.code === "CANDIDATE_INVALID" && error.field === "accountId",
  );
  assert.throws(
    () => chatCandidate({ capability: "space_browse", producer: "qzone-scenario" }),
    (error) => error.code === "CANDIDATE_INVALID",
  );

  const view = candidateView(candidate);
  assert.equal(view.valid, true);
  assert.equal(view.candidateId, candidate.candidateId);
  assert.equal("metadata" in view, false);
  assert.equal("route" in view, false);
});

test("统一门固定顺序、缺失即拒绝，未 proposed/过期/模板缺失/模型门均不执行", async () => {
  const gate = createCandidateGate({ now: () => NOW });

  {
    const candidate = chatCandidate();
    const { context, calls } = makeGateContext();
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, true);
    assert.deepEqual(calls, [
      "switch",
      "route",
      "source",
      "permission",
      "rhythm",
      "budget",
      "idempotency",
      "persona",
      "capability",
    ]);
    assert.equal(admission.gateVersions.source, "source-v1");
  }

  {
    const candidate = chatCandidate();
    const { context, calls } = makeGateContext({ switchEnabled: async () => false });
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "capability_disabled");
    assert.deepEqual(calls, []);
    assert.equal(admission.checks.at(-1).name, "source");
  }

  {
    const candidate = chatCandidate();
    const { context, calls } = makeGateContext({
      permissionCheck: async () => {
        calls.push("permission");
        return { ok: false, code: "permission_denied", reason: "名单拒绝" };
      },
    });
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "permission_denied");
    assert.deepEqual(calls, ["switch", "route", "source", "permission"]);
  }

  {
    const { context } = makeGateContext();
    delete context.switchEnabled;
    const admission = await gate.admit(chatCandidate(), context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "gate_check_unavailable");
  }

  {
    const candidate = chatCandidate({ status: "unknown" });
    const { context, calls } = makeGateContext();
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "CANDIDATE_NOT_PROPOSED");
    assert.equal(calls.includes("idempotency"), false);
    assert.equal(calls.includes("capability"), false);
  }

  {
    const candidate = chatCandidate({ expiresAt: new Date(NOW - 1).toISOString() });
    const { context, calls } = makeGateContext();
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "CANDIDATE_EXPIRED");
    assert.equal(calls.includes("persona"), false);
  }

  {
    const candidate = chatCandidate({ templateRef: null });
    const { context, calls } = makeGateContext();
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "template_missing");
    assert.equal(calls.includes("capability"), true);
  }

  {
    const candidate = chatCandidate();
    const { context, calls } = makeGateContext({
      resolvePersona: async () => {
        calls.push("persona");
        return { ...PERSONA, bindingRev: 99 };
      },
    });
    const admission = await gate.admit(candidate, context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "persona_binding_rev_mismatch");
    assert.equal(calls.includes("capability"), false);
  }
});

test("模型能力在门处检查 demo/密钥/预算/作息，拒绝前不进入执行器", async () => {
  const gate = createCandidateGate({ now: () => NOW });

  {
    const { context, calls } = makeGateContext({
      config: { demo: true, ai: { apiKey: "test-key" } },
    });
    const admission = await gate.admit(followupCandidate(), context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "demo_mode");
    assert.equal(calls.includes("capability"), false);
  }
  {
    const { context } = makeGateContext({
      config: { demo: false, ai: { apiKey: "" } },
    });
    const admission = await gate.admit(followupCandidate(), context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "ai_key_missing");
  }
  {
    const { context, calls } = makeGateContext({
      budgetCheck: async () => {
        calls.push("budget");
        return { ok: false, code: "budget_denied", reason: "预算不足" };
      },
    });
    const admission = await gate.admit(followupCandidate(), context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "budget_denied");
    assert.equal(calls.includes("persona"), false);
  }
  {
    const { context, calls } = makeGateContext({
      rhythmCheck: async () => {
        calls.push("rhythm");
        return { ok: false, code: "rhythm_sleeping", reason: "睡眠" };
      },
    });
    const admission = await gate.admit(followupCandidate(), context);
    assert.equal(admission.allowed, false);
    assert.equal(admission.code, "rhythm_sleeping");
    assert.equal(calls.includes("budget"), false);
  }
  {
    const { context } = makeGateContext();
    const admission = await gate.admit(followupCandidate(), context);
    assert.equal(admission.allowed, true);
    assert.equal(CANDIDATE_CAPABILITIES.followup.mode, "generated");
  }
});

test("候选服务只读产出/门拒绝不触发模型、执行器或发送；放行后只调用 Stage3 一次", async () => {
  const works = [];
  let workCalls = 0;
  const stage3 = {
    async runWork(options, fn) {
      works.push(options);
      return fn({
        async chat() {
          throw new Error("测试工作不应调用模型");
        },
      });
    },
  };
  const service = createCandidateService({ stage3, now: () => NOW });
  let produces = 0;
  let gateContexts = 0;

  service.register({
    id: "denied-producer",
    capability: "first_contact",
    produce: async () => {
      produces += 1;
      return [chatCandidate({ dedupeKey: "first_contact:denied" })];
    },
    gateContext: async () => {
      gateContexts += 1;
      return makeGateContext({ switchEnabled: async () => false }).context;
    },
  });

  const denied = await service.run("denied-producer", {
    work: async () => {
      workCalls += 1;
      return "不应执行";
    },
  });
  assert.equal(denied.produced, 1);
  assert.equal(denied.results[0].allowed, false);
  assert.equal(denied.results[0].executed, false);
  assert.equal(produces, 1);
  assert.equal(gateContexts, 1);
  assert.equal(works.length, 0);
  assert.equal(workCalls, 0);

  service.register({
    id: "readonly-producer",
    capability: "first_contact",
    produce: async () => [
      chatCandidate({ dedupeKey: "first_contact:readonly" }),
    ],
    gateContext: async () => makeGateContext().context,
  });

  const view = await service.view("readonly-producer", {
    work: async () => {
      workCalls += 1;
      return "视图不应执行";
    },
  });
  assert.equal(view.results[0].allowed, true);
  assert.equal(view.results[0].executed, false);
  assert.equal(view.results[0].dryRun, true);
  assert.equal(works.length, 0);
  assert.equal(workCalls, 0);

  const ran = await service.run("readonly-producer", {
    work: async (scope, admission) => {
      workCalls += 1;
      assert.equal(admission.allowed, true);
      assert.equal(typeof scope.chat, "function");
      return "done";
    },
  });
  assert.equal(ran.results[0].allowed, true);
  assert.equal(ran.results[0].executed, true);
  assert.equal(ran.results[0].ok, true);
  assert.equal(ran.results[0].value, "done");
  assert.equal(works.length, 1);
  assert.equal(workCalls, 1);
  assert.equal(works[0].type, "first_contact");
  assert.equal(
    works[0].dedupeKey,
    `candidate:${chatCandidate({ dedupeKey: "first_contact:readonly" }).candidateId}`,
  );

  const missing = await service.run("missing-producer", {});
  assert.equal(missing.error.code, "PRODUCER_NOT_FOUND");

  const candidate = chatCandidate({ dedupeKey: "first_contact:admission" });
  const executor = createCandidateExecutor({ stage3, now: () => NOW });
  const { context } = makeGateContext();
  const admission = await createCandidateGate({ now: () => NOW }).admit(candidate, context);
  assert.equal(admission.allowed, true);
  const mismatched = await executor.execute(
    candidate,
    { ...admission, candidateId: "cand_other" },
    {
      now: NOW,
      work: async () => {
        workCalls += 1;
      },
    },
  );
  assert.equal(mismatched.executed, false);
  assert.equal(mismatched.code, "ADMISSION_MISMATCH");
  const noWork = await executor.execute(candidate, admission, { now: NOW });
  assert.equal(noWork.executed, false);
  assert.equal(noWork.code, "EXECUTOR_WORK_MISSING");
  assert.equal(works.length, 1);
  assert.equal(workCalls, 1);
});

test("旧 Autonomy 只读退役：无定时器、无 qzone.publish/chat 路径、旧计划不补发", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "clotho09-autonomy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "data"), { recursive: true });
  const legacy = {
    version: 1,
    intervalMinutes: 60,
    nextAt: "2026-12-15T03:00:00.000Z",
    quietDeferred: false,
    lastRunAt: null,
    lastAttemptAt: null,
    lastStatus: "scheduled",
    lastError: null,
    lastResult: null,
  };
  const statePath = path.join(root, "data", "autonomy.json");
  await writeFile(statePath, JSON.stringify(legacy, null, 2));
  const before = await readFile(statePath, "utf8");
  let publishCalls = 0;
  let chatCalls = 0;
  const config = {
    autonomy: {
      enabled: true,
      intervalMinutes: 60,
      timezone: "Asia/Shanghai",
      quietHours: { start: 23, end: 8 },
    },
    qzone: { enabled: true, autoPublish: true },
    policy: { paused: false, autoActions: true },
    demo: false,
    ai: { apiKey: "test-key" },
  };
  const autonomy = new Autonomy({
    root,
    getConfig: () => config,
    now: () => new Date(NOW),
    logger: { error() {}, debug() {} },
    qzone: {
      async publish() {
        publishCalls += 1;
        return { status: "sent" };
      },
    },
    chat: async () => {
      chatCalls += 1;
      return { content: "不应生成" };
    },
  });

  await autonomy.init();
  await autonomy.start();
  await new Promise((resolve) => setTimeout(resolve, 30));
  const tick = await autonomy.tick();
  assert.equal(tick.skipped, true);
  assert.equal(tick.reason, "candidate_only");
  const status = autonomy.status();
  assert.equal(status.enabled, false);
  assert.equal(status.running, true);
  assert.equal(status.candidateOnly, true);
  assert.equal(status.backgroundPublish, false);
  assert.equal(status.nextAt, null);
  assert.equal(status.due, false);
  assert.equal(status.legacyStateReadOnly, true);
  assert.equal(status.legacyState.nextAt, legacy.nextAt);
  await autonomy.stop();
  assert.equal(autonomy.status().running, false);
  assert.equal(publishCalls, 0);
  assert.equal(chatCalls, 0);
  assert.equal(await readFile(statePath, "utf8"), before);
});

function qzoneConfig(overrides = {}) {
  const base = {
    demo: false,
    ai: { apiKey: "test-key" },
    policy: { paused: false, autoActions: true, allowedUsers: [], blockedUsers: [] },
    qzone: {
      enabled: true,
      autoPublish: false,
      scenario: { browse: true, postLike: true },
    },
    qzoneComments: { enabled: true, onlyFriends: false, allowedUsers: [], blockedUsers: [] },
    autonomy: {
      enabled: false,
      intervalMinutes: 240,
      timezone: "Asia/Shanghai",
      quietHours: { start: 23, end: 8 },
    },
  };
  return {
    ...base,
    ...overrides,
    policy: { ...base.policy, ...(overrides.policy ?? {}) },
    qzone: {
      ...base.qzone,
      ...(overrides.qzone ?? {}),
      scenario: { ...base.qzone.scenario, ...(overrides.qzone?.scenario ?? {}) },
    },
    qzoneComments: { ...base.qzoneComments, ...(overrides.qzoneComments ?? {}) },
    autonomy: { ...base.autonomy, ...(overrides.autonomy ?? {}) },
  };
}

async function makeQzoneHarness(t, { feedAvailable = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "clotho09-qzone-"));
  const storage = new SqliteStorage(root, { dataDir: "data" });
  await storage.init();
  t.after(async () => {
    await storage.close();
    await rm(root, { recursive: true, force: true });
  });
  const config = qzoneConfig();
  const calls = {
    works: 0,
    workOptions: [],
    chats: 0,
    likes: 0,
    replies: 0,
    feeds: 0,
    publishes: 0,
  };
  const stage3 = {
    async runWork(options, fn) {
      calls.works += 1;
      calls.workOptions.push(options);
      return fn({
        async chat() {
          calls.chats += 1;
          return { content: "不应调用模型" };
        },
      });
    },
    async candidatePlatformAvailable() {
      return true;
    },
    async candidateBudgetAvailable() {
      return true;
    },
    rhythm: {
      async current() {
        return { ok: true, value: { state: "awake" } };
      },
    },
    activity: {
      async get() {
        return { ok: true, value: { mode: "active" } };
      },
    },
  };
  const edge = {
    capabilities() {
      return {
        feed: { available: feedAvailable },
        postLike: { available: true },
        comment: { available: true },
      };
    },
    async ensureSession() {
      return { uin: ROUTE.botAccountId };
    },
    async getFriendIds() {
      return new Set();
    },
    async likePost() {
      calls.likes += 1;
      return { ok: true, providerId: "like-1" };
    },
    async replyComment() {
      calls.replies += 1;
      return { ok: true, providerId: "comment-1" };
    },
    async fetchFeed() {
      calls.feeds += 1;
      return [];
    },
    async fetchCommentTree() {
      return [];
    },
    invalidateSession() {},
    isAmbiguousFailure() {
      return true;
    },
  };
  const qzone = {
    async publish() {
      calls.publishes += 1;
      throw new Error("测试不应发布空间动态");
    },
  };
  const readGate = {
    async access() {
      return {
        routeId: routeKey(ROUTE),
        permissionVersion: 1,
        allowed: true,
      };
    },
    async snapshotIsCurrent() {
      return true;
    },
    async captureSnapshot({ eventIds }) {
      return {
        sources: eventIds.map((key) => ({ key, version: 1 })),
        keys: eventIds,
      };
    },
  };
  const service = createCandidateService({ stage3, now: () => NOW });
  const coordinator = createQzoneScenarioCoordinator({
    root,
    storage,
    readGate,
    getConfig: async () => config,
    stage3,
    edge,
    qzone,
    route: ROUTE,
    now: () => new Date(NOW),
    logger: null,
    isReady: () => true,
    getPersona: async () => persona(),
    candidateService: service,
  });
  await coordinator.init();
  return { root, storage, coordinator, service, config, calls, stage3 };
}

test("空间候选：feed 能力未安装时点赞在门处拒绝且 0 模型/0 平台；点赞与评论能力区分", async (t) => {
  const harness = await makeQzoneHarness(t, { feedAvailable: false });
  const like = await harness.service.view("qzone-like", {
    config: harness.config,
    source: { eventId: "evt-like-1", key: "source:evt-like-1" },
    tid: "post-1",
    owner: "20002",
    dedupeKey: "qzone_like:bot-09:post-1",
  });
  assert.equal(like.produced, 1);
  assert.equal(like.results[0].allowed, false);
  assert.equal(like.results[0].code, "capability_disabled");
  assert.equal(harness.calls.works, 0);
  assert.equal(harness.calls.chats, 0);
  assert.equal(harness.calls.likes, 0);
  assert.equal(harness.calls.replies, 0);
  assert.equal(harness.calls.publishes, 0);

  const comment = await harness.service.view("qzone-comment", {
    config: harness.config,
    tid: "post-1",
    owner: "20002",
    self: ROUTE.botAccountId,
    dedupeKey: "qzone_comment:bot-09:post-1:c1",
  });
  assert.equal(comment.produced, 1);
  assert.equal(comment.results[0].allowed, false);
  assert.equal(comment.results[0].code, "source_unavailable");
  assert.notEqual(comment.results[0].code, like.results[0].code);
  assert.equal(harness.calls.works, 0);
  assert.equal(harness.calls.chats, 0);
  assert.equal(harness.calls.likes, 0);
  assert.equal(harness.calls.replies, 0);
});

test("空间点赞候选过门后可执行：本地模板 0 模型，仅一次 Stage3 工作", async (t) => {
  const harness = await makeQzoneHarness(t, { feedAvailable: true });
  const context = {
    config: harness.config,
    source: {
      eventId: "evt-like-2",
      key: "source:evt-like-2",
      snapshot: { digest: "digest-1" },
    },
    tid: "post-2",
    owner: "20002",
    dedupeKey: "qzone_like:bot-09:post-2",
  };
  const view = await harness.service.view("qzone-like", context);
  assert.equal(view.results[0].allowed, true);
  assert.equal(view.results[0].executed, false);
  assert.equal(view.results[0].candidate.templateRef, "qzone-like");
  assert.equal(harness.calls.works, 0);
  assert.equal(harness.calls.likes, 0);
  assert.equal(harness.calls.chats, 0);

  let workCalls = 0;
  const ran = await harness.service.run("qzone-like", {
    ...context,
    work: async (scope, admission) => {
      workCalls += 1;
      assert.equal(admission.allowed, true);
      assert.equal(typeof scope.chat, "function");
      return "like-work-done";
    },
  });
  assert.equal(ran.results[0].allowed, true);
  assert.equal(ran.results[0].executed, true);
  assert.equal(ran.results[0].ok, true);
  assert.equal(ran.results[0].value, "like-work-done");
  assert.equal(workCalls, 1);
  assert.equal(harness.calls.works, 1);
  assert.equal(harness.calls.workOptions[0].type, "qzone_like");
  assert.equal(harness.calls.chats, 0);
  assert.equal(harness.calls.likes, 0);
  assert.equal(harness.calls.replies, 0);
  assert.equal(harness.calls.publishes, 0);
});
