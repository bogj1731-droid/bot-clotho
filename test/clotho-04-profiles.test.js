// Clotho 04 Profiles 定向测试（T04）。
// 仅使用临时 SQLite、合成来源与合成画像；不触碰真实 data/napcat/账号/凭据。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { ProfileService } from "../src/memory/profile-service.js";
import {
  USER_UNDERSTANDING_DEFAULTS,
  UserUnderstanding,
  understandingScopeKey,
} from "../src/user-understanding.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T04",
  "tmp",
);
const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);
const ACTOR = "identity-u1";
const OTHER_ACTOR = "identity-u2";
const ROUTE_PRIVATE = "route-private-u1";
const ROUTE_PRIVATE_OTHER = "route-private-u2";
const ROUTE_GROUP = "route-group-g1";
const ROUTE_GROUP_OTHER = "route-group-g2";
const USER_KEY = "user:u1";
const MEMBER_KEY = "member:G1:u1";
const GROUP_KEY = "group:G1";

function makeTempDir() {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, "clotho04-"));
}

async function createCase(t) {
  const dir = makeTempDir();
  const clock = { now: NOW };
  const storage = new SqliteStorage(dir);
  await storage.init();
  const sources = new SourceService(storage, {
    journalPath: path.join(dir, "revocations.jsonl"),
    now: () => clock.now,
  });
  const profile = new ProfileService(storage, {
    sources,
    now: () => clock.now,
    logger: { warn() {}, error() {}, log() {} },
  });
  await profile.init();
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, clock, storage, sources, profile };
}

function privateAccess(overrides = {}) {
  return {
    routeId: ROUTE_PRIVATE,
    actor: { identityId: ACTOR, refs: [] },
    purpose: "chat",
    route: { conversationType: "private", conversationId: "u1" },
    identityVersion: 1,
    permissionVersion: 1,
    sharedRouteIds: [],
    ...overrides,
  };
}

function groupAccess(overrides = {}) {
  return {
    routeId: ROUTE_GROUP,
    groupId: "G1",
    actor: { identityId: ACTOR, refs: [] },
    purpose: "chat",
    route: { conversationType: "group", conversationId: "G1" },
    identityVersion: 1,
    permissionVersion: 1,
    sharedRouteIds: [],
    ...overrides,
  };
}

async function observeRefs(caseRef, routeId, messageIds, audience) {
  const refs = [];
  for (const messageId of messageIds) {
    const key = sourceKey({ routeId, platformMessageId: messageId });
    const result = await caseRef.sources.observe({
      key,
      eventId: null,
      routeId,
      audience,
    });
    assert.equal(result.ok, true, `observe failed: ${JSON.stringify(result)}`);
    refs.push({ key, version: result.value.version });
  }
  return refs;
}

function evidenceFrom(refs, actorKeys = []) {
  return refs.map((ref, index) => ({
    sourceKey: ref.key,
    sourceVersion: ref.version,
    independentKey: `ind:${ref.key}`,
    actorKey: actorKeys[index] ?? "actor-1",
  }));
}

function fieldByKey(view, fieldKey) {
  return view.fields.find((field) => field.fieldKey === fieldKey) ?? null;
}

function config(overrides = {}) {
  return {
    demo: false,
    policy: { paused: false },
    ai: {
      baseUrl: "https://ai.invalid",
      apiKey: "fake-key",
      model: "fake-model",
      temperature: 0.8,
    },
    identityLinks: overrides.identityLinks ?? {},
    userUnderstanding: {
      ...USER_UNDERSTANDING_DEFAULTS,
      ...(overrides.userUnderstanding ?? {}),
    },
  };
}

function privateEvent(userId = "10001", channel = "onebot") {
  return {
    channel,
    scope: "private",
    userId,
    conversationId: userId,
  };
}

function makeLearning() {
  let epoch = 0;
  const docs = new Map();
  const inputs = [];
  return {
    docs,
    inputs,
    getDocument(kind, key) {
      return docs.get(`${kind}:${key}`) ?? null;
    },
    async putDocument(kind, key, payload) {
      docs.set(`${kind}:${key}`, { payload: structuredClone(payload) });
    },
    async registerInput(input) {
      inputs.push(structuredClone(input));
      return { ok: true };
    },
    getEpoch() {
      return epoch;
    },
    async bumpEpoch() {
      epoch += 1;
    },
    async markInputsSupersededByScope() {},
    async markInputsSupersededByPipeline() {},
    async markInputsSupersededBySources() {},
    async affectedScopesBySources() {
      return [];
    },
    pendingDays() {
      return [];
    },
    pendingInputs() {
      return [];
    },
    async finishJob() {},
    async setWatermark() {},
  };
}

test("001 四类画像、场景适用与视图受众隔离", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const gAccess = groupAccess();

  const personal = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "乌龙茶",
    category: "self_report",
    contextKey: "private",
  });
  assert.equal(personal.status, "active");

  const work = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "work_style",
    label: "工作沟通偏好",
    value: "先给结论",
    category: "self_report",
    contextKey: "work",
  });
  assert.equal(work.status, "active");

  const member = await c.profile.ingest(gAccess, {
    kind: "member",
    subjectKey: MEMBER_KEY,
    fieldKey: "group_call",
    label: "群内称呼",
    value: "小一",
    category: "self_report",
    contextKey: "group",
  });
  assert.equal(member.status, "active");

  const groupRefs = await observeRefs(c, ROUTE_GROUP, ["g-habit-1", "g-habit-2"], {
    kind: "group",
    routeId: ROUTE_GROUP,
  });
  const group = await c.profile.ingest(gAccess, {
    kind: "group",
    subjectKey: GROUP_KEY,
    fieldKey: "habit_checkin",
    label: "群习惯：早间打卡",
    value: "工作日早上常有人打卡",
    category: "observation",
    contextKey: "group",
    evidence: evidenceFrom(groupRefs, ["actor-a", "actor-b"]),
  });
  assert.equal(group.status, "active");

  const impressionRefs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["u-style-1", "u-style-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const impression = await c.profile.ingest(pAccess, {
    kind: "impression",
    subjectKey: USER_KEY,
    fieldKey: "style",
    label: "表达印象",
    value: "简洁直接",
    category: "impression",
    contextKey: "private",
    evidence: evidenceFrom(impressionRefs),
  });
  assert.equal(impression.status, "active");

  const privateView = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal", "impression"],
    scenario: "private",
  });
  assert.equal(fieldByKey(privateView, "drink")?.value, "乌龙茶");
  assert.equal(fieldByKey(privateView, "style")?.value, "简洁直接");
  assert.equal(fieldByKey(privateView, "work_style"), null);

  const workView = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
    scenario: "work",
  });
  assert.equal(fieldByKey(workView, "work_style")?.value, "先给结论");
  assert.equal(fieldByKey(workView, "drink"), null);

  const groupView = await c.profile.view(gAccess, {
    subjectKeys: [MEMBER_KEY, GROUP_KEY],
    kinds: ["member", "group"],
    scenario: "group",
  });
  assert.equal(fieldByKey(groupView, "group_call")?.value, "小一");
  assert.equal(fieldByKey(groupView, "habit_checkin")?.kind, "group");

  const otherMember = await c.profile.view(
    groupAccess({ actor: { identityId: OTHER_ACTOR, refs: [] } }),
    {
      subjectKeys: [MEMBER_KEY, GROUP_KEY],
      kinds: ["member", "group"],
      scenario: "group",
    },
  );
  assert.equal(fieldByKey(otherMember, "group_call"), null);
  assert.equal(
    fieldByKey(otherMember, "habit_checkin")?.value,
    "工作日早上常有人打卡",
  );

  const history = await c.profile.history(pAccess, { fieldId: personal.fieldId });
  assert.equal(history.versions.length, 1);
  assert.equal(history.versions[0].value, "乌龙茶");
});

test("002 本人陈述/观察/印象区分，证据不足不猜测", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["obs-1", "obs-2", "imp-1", "imp-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );

  const self = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "stated_preference",
    label: "本人陈述的偏好",
    value: "喜欢清淡口味",
    category: "self_report",
  });
  assert.equal(self.status, "active");

  const observation = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "observed_food",
    label: "观察：饮食倾向",
    value: "可能偏好甜食",
    category: "observation",
    evidence: evidenceFrom([refs[0]]),
  });
  assert.equal(observation.status, "pending_confirmation");
  assert.equal(observation.outcome, "pending_confirmation");
  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_food"), null);
  let history = await c.profile.history(pAccess, { fieldId: observation.fieldId });
  assert.equal(history.field.status, "pending_confirmation");
  assert.equal(history.versions.at(-1).value, null);
  assert.equal(history.evidence.length, 1);

  const observationConfirmed = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "observed_food",
    label: "观察：饮食倾向",
    value: "偏好甜食",
    category: "observation",
    evidence: evidenceFrom([refs[1]]),
  });
  assert.equal(observationConfirmed.status, "active");
  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_food")?.category, "observation");

  const impression = await c.profile.ingest(pAccess, {
    kind: "impression",
    subjectKey: USER_KEY,
    fieldKey: "first_impression",
    label: "主观印象",
    value: "说话直接",
    category: "impression",
    evidence: evidenceFrom([refs[2]]),
  });
  assert.equal(impression.status, "pending_confirmation");
  const impressionConfirmed = await c.profile.ingest(pAccess, {
    kind: "impression",
    subjectKey: USER_KEY,
    fieldKey: "first_impression",
    label: "主观印象",
    value: "说话直接",
    category: "impression",
    evidence: evidenceFrom([refs[3]]),
  });
  assert.equal(impressionConfirmed.status, "active");

  const categories = new Set();
  const finalView = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal", "impression"],
  });
  for (const field of finalView.fields) categories.add(field.category);
  assert.deepEqual([...categories].sort(), ["impression", "observation", "self_report"]);
});

test("003 字段级纠错、CAS 冲突与历史保留", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "乌龙茶",
    category: "self_report",
  });
  assert.equal(created.rev, 1);

  const stale = await c.profile.correct(pAccess, {
    fieldId: created.fieldId,
    expectedRev: 99,
    intent: "change",
    value: "绿茶",
  });
  assert.equal(stale.outcome, "conflict");
  assert.equal(stale.reason, "REVISION_MISMATCH");
  assert.equal(stale.rev, 1);

  const wrong = await c.profile.correct(pAccess, {
    fieldId: created.fieldId,
    expectedRev: 1,
    intent: "wrong",
    reason: "用户否定旧值",
  });
  assert.equal(wrong.outcome, "wrong");
  assert.equal(wrong.status, "pending_confirmation");
  assert.equal(wrong.rev, 2);
  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "drink"), null);

  const changed = await c.profile.correct(pAccess, {
    fieldId: created.fieldId,
    expectedRev: 2,
    intent: "change",
    value: "绿茶",
    reason: "用户改口",
  });
  assert.equal(changed.outcome, "changed");
  assert.equal(changed.status, "active");
  assert.equal(changed.rev, 3);
  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "drink")?.value, "绿茶");

  const history = await c.profile.history(pAccess, { fieldId: created.fieldId });
  assert.equal(history.versions.length, 3);
  assert.equal(history.versions[0].value, "乌龙茶");
  assert.equal(history.versions[0].status, "wrong");
  assert.equal(history.versions[1].status, "superseded");
  assert.equal(history.versions[2].value, "绿茶");
});

test("004 撤回立即阻断读取，历史账簿仍在且重建不复活", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["retract-1", "retract-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "observed_hobby",
    label: "观察：爱好",
    value: "周末去徒步",
    category: "observation",
    evidence: evidenceFrom(refs),
  });
  assert.equal(created.status, "active");

  const retracted = await c.profile.correct(pAccess, {
    fieldId: created.fieldId,
    expectedRev: created.rev,
    intent: "retract",
    reason: "用户撤回该描述",
  });
  assert.equal(retracted.outcome, "retracted");
  assert.equal(retracted.status, "retracted");

  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_hobby"), null);

  const history = await c.profile.history(pAccess, { fieldId: created.fieldId });
  assert.equal(history.versions.length, 2);
  assert.equal(history.versions[0].value, "周末去徒步");
  assert.equal(history.versions[1].status, "retracted");
  assert.equal(history.evidence.length, 2);
  assert.equal(history.evidence.every((item) => item.revokedAt !== null), true);

  const rebuilt = await c.profile.rebuild(pAccess, { subjectKey: USER_KEY });
  assert.equal(rebuilt.applied.length, 0);
  assert.equal(
    rebuilt.skipped.some(
      (item) => item.fieldId === created.fieldId && item.reason === "RETRACTED",
    ),
    true,
  );
  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_hobby"), null);
});

test("005 来源撤回后立即不可见，重建得到 stale 待确认", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["stale-1", "stale-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "observed_stale",
    label: "观察：会受来源撤回影响",
    value: "最近常喝咖啡",
    category: "observation",
    evidence: evidenceFrom(refs),
  });
  assert.equal(created.status, "active");

  const invalidated = await c.sources.invalidate({
    operationId: "t04-op-stale-1",
    kind: "recall",
    sourceKeys: [refs[0].key],
    routeIds: [],
    metadata: { test: "T04" },
  });
  assert.equal(invalidated.ok, true);

  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_stale"), null);
  assert.equal(view.snapshot.staleFieldIds.includes(created.fieldId), true);

  const rebuilt = await c.profile.rebuild(pAccess, {
    subjectKey: USER_KEY,
    dirtyKeys: ["observed_stale"],
  });
  assert.equal(rebuilt.outcome, "committed");
  assert.equal(rebuilt.applied.length, 1);
  assert.equal(rebuilt.applied[0].fieldId, created.fieldId);
  assert.equal(rebuilt.applied[0].status, "pending_confirmation");
  assert.equal(rebuilt.applied[0].value, null);

  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_stale"), null);
  const history = await c.profile.history(pAccess, { fieldId: created.fieldId });
  assert.equal(history.versions[0].value, "最近常喝咖啡");
  assert.equal(history.versions.at(-1).status, "pending_confirmation");
  assert.equal(history.versions.at(-1).value, null);
});

test("006 forget 立即阻断读取，水位阻止重建复活且不删原账簿", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["forget-1", "forget-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "observed_forget",
    label: "观察：要求遗忘的字段",
    value: "常去某地",
    category: "observation",
    evidence: evidenceFrom(refs),
  });
  assert.equal(created.status, "active");

  const forgotten = await c.profile.forget(pAccess, {
    fieldId: created.fieldId,
    expectedRev: created.rev,
  });
  assert.equal(forgotten.outcome, "forgotten");
  assert.equal(forgotten.status, "forgotten");

  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_forget"), null);

  const rebuilt = await c.profile.rebuild(pAccess, { subjectKey: USER_KEY });
  assert.equal(rebuilt.applied.length, 0);
  assert.equal(
    rebuilt.skipped.some(
      (item) => item.fieldId === created.fieldId && item.reason === "FORGOTTEN",
    ),
    true,
  );

  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_forget"), null);
  const history = await c.profile.history(pAccess, { fieldId: created.fieldId });
  assert.equal(history.versions.length, 2);
  assert.equal(history.versions[0].value, "常去某地");
  assert.equal(history.versions[1].status, "forgotten");
  assert.equal(history.evidence.length, 2);
  assert.equal(history.evidence.every((item) => item.revokedAt !== null), true);
});

test("007 人工纠错在来源撤回与重建后保持有效", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["manual-1", "manual-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "observed_manual",
    label: "观察：可被本人更正",
    value: "旧观察",
    category: "observation",
    evidenceRef: "legacy:ref-1",
    evidence: evidenceFrom(refs),
  });
  assert.equal(created.status, "active");

  const corrected = await c.profile.correct(pAccess, {
    fieldId: created.fieldId,
    expectedRev: created.rev,
    intent: "change",
    value: "本人更正后的值",
    reason: "本人明确更正",
  });
  assert.equal(corrected.status, "active");

  const retracted = await c.profile.markRetraction({
    sourceKeys: [refs[0].key],
    routeId: ROUTE_PRIVATE,
    kind: "recall",
    metadata: { test: "T04" },
  });
  assert.equal(retracted.suspendedFieldIds.includes(created.fieldId), false);

  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_manual")?.value, "本人更正后的值");

  const rebuilt = await c.profile.rebuild(pAccess, { subjectKey: USER_KEY });
  assert.equal(rebuilt.applied.length, 0);
  assert.equal(rebuilt.preserved.some((item) => item.fieldId === created.fieldId), true);

  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "observed_manual")?.value, "本人更正后的值");
});

test("008 观察与本人陈述冲突时挂起，等待本人确认", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["conflict-1", "conflict-2", "conflict-3", "conflict-4"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "乌龙茶",
    category: "self_report",
  });

  const conflict = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "咖啡",
    category: "observation",
    evidence: evidenceFrom([refs[0], refs[1]]),
  });
  assert.equal(conflict.status, "pending_confirmation");
  let view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "drink"), null);
  let history = await c.profile.history(pAccess, { fieldId: created.fieldId });
  assert.equal(history.versions.at(-1).reason, "conflict_pending");

  const repeated = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "咖啡",
    category: "observation",
    evidence: evidenceFrom([refs[2], refs[3]]),
  });
  assert.equal(repeated.status, "pending_confirmation");

  const confirmed = await c.profile.correct(pAccess, {
    fieldId: created.fieldId,
    expectedRev: repeated.rev,
    intent: "confirm",
    value: "咖啡",
    reason: "本人确认",
  });
  assert.equal(confirmed.status, "active");
  view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "drink")?.value, "咖啡");
  assert.equal(fieldByKey(view, "drink")?.category, "self_report");
});

test("009 来源与受众隔离，跨 route 来源被拒绝", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const gAccess = groupAccess();
  const gOtherAccess = groupAccess({ routeId: ROUTE_GROUP_OTHER });

  await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "private_fact",
    label: "私聊事实",
    value: "只存在于私聊",
    category: "self_report",
  });

  const groupRefs = await observeRefs(c, ROUTE_GROUP, ["group-only-1", "group-only-2"], {
    kind: "group",
    routeId: ROUTE_GROUP,
  });
  const group = await c.profile.ingest(gAccess, {
    kind: "group",
    subjectKey: GROUP_KEY,
    fieldKey: "group_visible",
    label: "群内公共事实",
    value: "群内可见",
    category: "observation",
    evidence: evidenceFrom(groupRefs, ["actor-a", "actor-b"]),
  });
  assert.equal(group.status, "active");

  const sameIdentityOtherRoute = await c.profile.view(
    privateAccess({
      routeId: ROUTE_PRIVATE_OTHER,
      route: { conversationType: "private", conversationId: "u2" },
    }),
    { subjectKey: USER_KEY, kinds: ["personal"] },
  );
  assert.equal(fieldByKey(sameIdentityOtherRoute, "private_fact"), null);

  const otherIdentity = await c.profile.view(
    privateAccess({ actor: { identityId: OTHER_ACTOR, refs: [] } }),
    { subjectKey: USER_KEY, kinds: ["personal"] },
  );
  assert.equal(fieldByKey(otherIdentity, "private_fact"), null);

  const groupReadingPrivate = await c.profile.view(gAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(groupReadingPrivate, "private_fact"), null);

  const otherGroup = await c.profile.view(gOtherAccess, {
    subjectKey: GROUP_KEY,
    kinds: ["group"],
  });
  assert.equal(fieldByKey(otherGroup, "group_visible"), null);

  const foreignRefs = await observeRefs(
    c,
    ROUTE_GROUP_OTHER,
    ["foreign-1", "foreign-2"],
    { kind: "group", routeId: ROUTE_GROUP_OTHER },
  );
  const blocked = await c.profile.ingest(gAccess, {
    kind: "group",
    subjectKey: GROUP_KEY,
    fieldKey: "foreign_attempt",
    label: "跨群来源尝试",
    value: "不应写入",
    category: "observation",
    evidence: evidenceFrom(foreignRefs, ["actor-a", "actor-b"]),
  });
  assert.equal(blocked.outcome, "blocked");
  assert.equal(blocked.reason, "SOURCE_ROUTE_DENIED");
});

test("010 群习惯至少需要两名不同成员作为独立依据", async (t) => {
  const c = await createCase(t);
  const gAccess = groupAccess();
  const refs = await observeRefs(
    c,
    ROUTE_GROUP,
    ["habit-1", "habit-2", "habit-3"],
    { kind: "group", routeId: ROUTE_GROUP },
  );

  const pending = await c.profile.ingest(gAccess, {
    kind: "group",
    subjectKey: GROUP_KEY,
    fieldKey: "habit_tea",
    label: "群习惯：喝茶",
    value: "下午常一起喝茶",
    category: "observation",
    evidence: evidenceFrom([refs[0], refs[1]], ["actor-1", "actor-1"]),
  });
  assert.equal(pending.status, "pending_confirmation");

  let view = await c.profile.view(gAccess, {
    subjectKey: GROUP_KEY,
    kinds: ["group"],
  });
  assert.equal(fieldByKey(view, "habit_tea"), null);

  const active = await c.profile.ingest(gAccess, {
    kind: "group",
    subjectKey: GROUP_KEY,
    fieldKey: "habit_tea",
    label: "群习惯：喝茶",
    value: "下午常一起喝茶",
    category: "observation",
    evidence: evidenceFrom([refs[2]], ["actor-2"]),
  });
  assert.equal(active.status, "active");

  view = await c.profile.view(gAccess, {
    subjectKey: GROUP_KEY,
    kinds: ["group"],
  });
  assert.equal(fieldByKey(view, "habit_tea")?.actorCount, 2);
});

test("011 UserUnderstanding 画像模式保留增量学习查询但停用旧摘要写者", async (t) => {
  const c = await createCase(t);
  const learning = makeLearning();
  const cfg = config({
    userUnderstanding: {
      enabled: true,
      hour: 0,
      minute: 0,
      timezone: "UTC",
      maxInjectedChars: 1200,
    },
  });
  const event = privateEvent();
  const pAccess = privateAccess();
  const scope = understandingScopeKey(event, cfg);
  assert.equal(scope.startsWith("profile:"), true);
  const subject = `user:${scope.slice("profile:".length)}`;

  const seeded = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: subject,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "乌龙茶",
    category: "self_report",
    contextKey: "private",
  });
  assert.equal(seeded.status, "active");

  let chatCalls = 0;
  const manager = new UserUnderstanding({
    root: c.dir,
    getConfig: () => cfg,
    chat: async () => {
      chatCalls += 1;
      return { content: JSON.stringify({ summary: "旧摘要不应生成" }) };
    },
    logger: { warn() {} },
    now: () => c.clock.now,
    learning,
    profileService: c.profile,
    setIntervalImpl: () => ({ unref() {} }),
    clearIntervalImpl: () => {},
  });
  await manager.init();

  const injected = await manager.context(event, cfg, { access: pAccess });
  assert.match(injected, /场景画像/);
  assert.match(injected, /乌龙茶/);
  assert.equal(await manager.context(event, cfg), "");

  const artifactIds = manager.artifactIdsFor(event, cfg);
  assert.equal(artifactIds.length, 1);
  assert.match(artifactIds[0], /^profile-field:/);

  const docsBefore = JSON.stringify([...learning.docs.entries()]);
  const recorded = await manager.recordTurn({
    event,
    messages: [{ role: "user", content: "我喜欢乌龙茶" }],
    at: c.clock.now,
    access: pAccess,
  });
  assert.equal(recorded, true);
  assert.equal(learning.inputs.length, 1);
  assert.equal(learning.inputs[0].pipeline, "profile");
  assert.equal(learning.inputs[0].payload.access.routeId, ROUTE_PRIVATE);
  assert.equal(JSON.stringify([...learning.docs.entries()]), docsBefore);

  c.clock.now = Date.UTC(2026, 5, 2, 0, 5, 0);
  await manager.tick();
  assert.equal(chatCalls, 0);

  const cleared = await manager.clearUser(event);
  assert.equal(cleared, true);
  assert.equal(await manager.context(event, cfg, { access: pAccess }), "");
  const history = await c.profile.history(pAccess, { fieldId: seeded.fieldId });
  assert.equal(history.field.status, "forgotten");
  assert.equal(history.versions.at(-1).status, "forgotten");
  assert.equal(history.versions[0].value, "乌龙茶");
});

test("012 UserUnderstanding 来源失效委托画像服务并立即清空注入", async (t) => {
  const c = await createCase(t);
  const cfg = config({
    userUnderstanding: {
      enabled: true,
      hour: 0,
      minute: 0,
      timezone: "UTC",
      maxInjectedChars: 1200,
    },
  });
  const event = privateEvent();
  const pAccess = privateAccess();
  const subject = `user:${understandingScopeKey(event, cfg).slice("profile:".length)}`;
  const refs = await observeRefs(
    c,
    ROUTE_PRIVATE,
    ["u-invalidate-1", "u-invalidate-2"],
    { kind: "private", routeIds: [ROUTE_PRIVATE] },
  );
  const seeded = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: subject,
    fieldKey: "observed_style",
    label: "观察：表达倾向",
    value: "表达简洁",
    category: "observation",
    evidence: evidenceFrom(refs),
  });
  assert.equal(seeded.status, "active");

  let chatCalls = 0;
  const manager = new UserUnderstanding({
    root: c.dir,
    getConfig: () => cfg,
    chat: async () => {
      chatCalls += 1;
      return { content: "{}" };
    },
    logger: { warn() {} },
    now: () => c.clock.now,
    profileService: c.profile,
    setIntervalImpl: () => ({ unref() {} }),
    clearIntervalImpl: () => {},
  });
  await manager.init();
  assert.match(await manager.context(event, cfg, { access: pAccess }), /表达简洁/);

  const ids = manager.artifactIdsFor(event, cfg);
  assert.equal(ids.length, 1);
  const changed = await manager.invalidateDerived({ artifactIds: ids });
  assert.equal(changed, true);
  assert.equal(await manager.context(event, cfg, { access: pAccess }), "");
  assert.equal(await manager.recordTurn({
    event,
    messages: [{ role: "user", content: "不应再写旧摘要" }],
    at: c.clock.now,
    access: pAccess,
  }), false);
  assert.equal(chatCalls, 0);
  assert.equal(existsSync(path.join(c.dir, "data", "user-understanding.json")), true);
});

test("013 本人改口通过 ingest 立即生效且旧值仅在账簿中保留", async (t) => {
  const c = await createCase(t);
  const pAccess = privateAccess();
  const created = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "乌龙茶",
    category: "self_report",
  });
  assert.equal(created.status, "active");

  const changed = await c.profile.ingest(pAccess, {
    kind: "personal",
    subjectKey: USER_KEY,
    fieldKey: "drink",
    label: "饮品偏好",
    value: "绿茶",
    category: "self_report",
    reason: "本人改口",
  });
  assert.equal(changed.outcome, "updated");
  assert.equal(changed.status, "active");
  assert.equal(changed.rev, 2);

  const view = await c.profile.view(pAccess, {
    subjectKey: USER_KEY,
    kinds: ["personal"],
  });
  assert.equal(fieldByKey(view, "drink")?.value, "绿茶");

  const history = await c.profile.history(pAccess, { fieldId: created.fieldId });
  assert.equal(history.versions.length, 2);
  assert.equal(history.versions[0].value, "乌龙茶");
  assert.equal(history.versions[0].status, "superseded");
  assert.equal(history.versions[1].value, "绿茶");
  assert.equal(history.versions[1].reason, "本人改口");
});
