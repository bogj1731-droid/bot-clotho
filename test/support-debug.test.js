import assert from "node:assert/strict";
import test from "node:test";

import { routeKey } from "../src/core/keys.js";
import {
  classifySupport,
  decideSupport,
  supportFallback,
} from "../src/hub/support.js";
import { DebugSessionService } from "../src/hub/debug-session.js";

const BASE_TIME = 1_700_000_000_000;
const tick = () => new Promise((resolve) => setImmediate(resolve));

const ROUTE_A = {
  platform: "onebot",
  namespace: "test",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
};
const ROUTE_A2 = { ...ROUTE_A, conversationId: "user-2" };
const ROUTE_GROUP = {
  ...ROUTE_A,
  conversationType: "group",
  conversationId: "group-1",
};
const ROUTE_OTHER_BOT = { ...ROUTE_A, botAccountId: "bot-2" };
const keyOf = (route) => routeKey(route);

const allStyle = (value) => ({
  noAttack: value,
  noDeliberateSilence: value,
  noTypos: value,
  noDramaDelay: value,
  noReview: value,
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createClock(start = BASE_TIME) {
  let current = start;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    timers,
    now: () => current,
    setTimer(callback, delay) {
      const timer = {
        id: nextId,
        dueAt: current + Math.max(0, delay),
        callback,
        unref() {},
      };
      nextId += 1;
      timers.set(timer.id, timer);
      return timer;
    },
    clearTimer(timer) {
      if (timer === null || timer === undefined) return;
      timers.delete(timer.id);
    },
    advanceTo(target) {
      let guard = 0;
      while (guard < 64) {
        guard += 1;
        let next = null;
        for (const timer of timers.values()) {
          if (timer.dueAt > target) continue;
          if (
            next === null ||
            timer.dueAt < next.dueAt ||
            (timer.dueAt === next.dueAt && timer.id < next.id)
          ) {
            next = timer;
          }
        }
        if (next === null) break;
        timers.delete(next.id);
        current = Math.max(current, next.dueAt);
        next.callback();
      }
      current = Math.max(current, target);
    },
    advance(ms) {
      clock.advanceTo(current + ms);
    },
    advanceSilent(ms) {
      current += ms;
    },
  };
  return clock;
}

function createService(clock, onInvalidate) {
  const calls = [];
  const service = new DebugSessionService({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onInvalidate:
      onInvalidate ??
      (async (info) => {
        calls.push(info);
      }),
  });
  return { service, calls };
}

async function statusOf(service) {
  const result = await service.status();
  assert.equal(result.ok, true);
  return result.value;
}

test("classifySupport：引文、否定、他人与故事不直接升为自身危险", () => {
  const ordinary = classifySupport({ text: "今天天气不错" });
  assert.deepEqual(ordinary, {
    level: "ordinary",
    bypassOrdinaryGates: false,
    style: allStyle(false),
  });

  const distress = classifySupport({ text: "我最近压力很大，好难过" });
  assert.equal(distress.level, "distress");
  assert.equal(distress.bypassOrdinaryGates, false);
  assert.deepEqual(distress.style, allStyle(true));

  const quoted = classifySupport({ text: "他说他想死", quoted: true });
  assert.equal(quoted.level, "distress");
  assert.equal(quoted.bypassOrdinaryGates, false);

  const explicitNegation = classifySupport({
    text: "我没有想死，只是最近好累",
    negated: true,
  });
  assert.equal(explicitNegation.level, "distress");
  assert.equal(explicitNegation.bypassOrdinaryGates, false);

  const localNegation = classifySupport({
    text: "我没有想死，只是最近好累",
  });
  assert.equal(localNegation.level, "distress");
  assert.equal(localNegation.bypassOrdinaryGates, false);

  const otherPerson = classifySupport({ text: "我朋友说他想死" });
  assert.equal(otherPerson.level, "distress");
  assert.equal(otherPerson.bypassOrdinaryGates, false);

  const story = classifySupport({ text: "我在写的小说里，主角想死" });
  assert.equal(story.level, "ordinary");
  assert.equal(story.bypassOrdinaryGates, false);
});

test("classifySupport：自身直接危险、含糊危险与可选 generationHint", () => {
  const direct = classifySupport({ text: "我现在正在割腕" });
  assert.equal(direct.level, "direct_danger");
  assert.equal(direct.bypassOrdinaryGates, true);
  assert.deepEqual(direct.style, allStyle(true));

  const meds = classifySupport({ text: "我已经吃了很多药" });
  assert.equal(meds.level, "direct_danger");

  const tonight = classifySupport({ text: "我今晚准备自杀" });
  assert.equal(tonight.level, "direct_danger");

  const ambiguous = classifySupport({ text: "我有时候真的想死" });
  assert.equal(ambiguous.level, "ambiguous_danger");
  assert.equal(ambiguous.bypassOrdinaryGates, true);

  const plan = classifySupport({ text: "我准备自杀" });
  assert.equal(plan.level, "ambiguous_danger");

  const hinted = classifySupport({
    text: "今天好累",
    generationHint: "direct_danger",
  });
  assert.equal(hinted.level, "direct_danger");
  assert.equal(hinted.bypassOrdinaryGates, true);

  const notDowngraded = classifySupport({
    text: "我想死",
    generationHint: "ordinary",
  });
  assert.equal(notDowngraded.level, "ambiguous_danger");

  assert.throws(
    () => classifySupport({ text: "x", generationHint: "panic" }),
    TypeError,
  );
});

test("decideSupport：危险绕过亲密度门槛，抑制/受限/本地支持顺序稳定", () => {
  const danger = classifySupport({ text: "我想死" });
  const ordinaryAssessment = classifySupport({ text: "今天天气不错" });
  const distressAssessment = classifySupport({ text: "我最近好难过" });

  assert.deepEqual(decideSupport({ assessment: danger }), {
    mode: "model_support",
    reason: "danger_support",
    allowHistory: true,
    allowTools: true,
    style: allStyle(true),
  });

  for (const [reason, flags] of [
    ["globally_paused", { globallyPaused: true }],
    ["takeover", { takeover: true }],
    ["platform_unavailable", { platformAvailable: false }],
    ["restore_blocked", { restoreBlocked: true }],
    ["collection_disallowed", { collectionAllowed: false }],
  ]) {
    const decision = decideSupport({ assessment: danger, ...flags });
    assert.equal(decision.mode, "suppressed", reason);
    assert.equal(decision.reason, reason);
    assert.equal(decision.allowHistory, false);
    assert.equal(decision.allowTools, false);
    assert.deepEqual(decision.style, allStyle(true));
  }

  const ordinaryPaused = decideSupport({
    assessment: ordinaryAssessment,
    globallyPaused: true,
  });
  assert.equal(ordinaryPaused.mode, "suppressed");
  assert.equal(ordinaryPaused.reason, "globally_paused");
  assert.deepEqual(ordinaryPaused.style, allStyle(false));

  const ordinaryInteractionDenied = decideSupport({
    assessment: ordinaryAssessment,
    interactionAllowed: false,
  });
  assert.equal(ordinaryInteractionDenied.mode, "suppressed");
  assert.equal(ordinaryInteractionDenied.reason, "interaction_not_allowed");

  const restricted = decideSupport({
    assessment: danger,
    interactionAllowed: false,
  });
  assert.deepEqual(restricted, {
    mode: "local_support",
    reason: "restricted_local_support",
    allowHistory: false,
    allowTools: false,
    style: allStyle(true),
  });

  const noProvider = decideSupport({
    assessment: danger,
    providerAvailable: false,
  });
  assert.equal(noProvider.mode, "local_support");
  assert.equal(noProvider.reason, "provider_unavailable");
  assert.equal(noProvider.allowHistory, false);
  assert.equal(noProvider.allowTools, false);

  const noBudget = decideSupport({
    assessment: danger,
    budgetAvailable: false,
  });
  assert.equal(noBudget.mode, "local_support");
  assert.equal(noBudget.reason, "budget_unavailable");

  const bothDown = decideSupport({
    assessment: danger,
    providerAvailable: false,
    budgetAvailable: false,
  });
  assert.equal(bothDown.reason, "provider_unavailable");

  const restrictedWins = decideSupport({
    assessment: danger,
    interactionAllowed: false,
    providerAvailable: false,
  });
  assert.equal(restrictedWins.reason, "restricted_local_support");

  const distressNoProvider = decideSupport({
    assessment: distressAssessment,
    providerAvailable: false,
  });
  assert.deepEqual(distressNoProvider, {
    mode: "ordinary",
    reason: "distress_ordinary",
    allowHistory: true,
    allowTools: true,
    style: allStyle(true),
  });

  const ordinaryNoProvider = decideSupport({
    assessment: ordinaryAssessment,
    providerAvailable: false,
    budgetAvailable: false,
  });
  assert.equal(ordinaryNoProvider.mode, "ordinary");
  assert.equal(ordinaryNoProvider.reason, "ordinary");

  assert.throws(() => decideSupport({ assessment: {} }), TypeError);
  assert.throws(
    () => decideSupport({ assessment: danger, takeover: "yes" }),
    TypeError,
  );
});

test("supportFallback：有限中文、无号码/诊断/第三方承诺", () => {
  assert.equal(supportFallback("ordinary"), null);

  for (const level of ["distress", "ambiguous_danger", "direct_danger"]) {
    const text = supportFallback(level);
    assert.equal(typeof text, "string");
    assert.ok(text.length > 0 && text.length <= 200, `${level} 长度`);
    assert.ok(!/\d/.test(text), `${level} 不应含号码`);
    assert.ok(!/热线|诊断|抑郁症|报警|通知/.test(text), `${level} 边界`);
  }

  assert.match(supportFallback("ambiguous_danger"), /伤害自己|撑不住/);
  assert.match(supportFallback("direct_danger"), /急救|急诊/);
  assert.equal(
    supportFallback("direct_danger"),
    supportFallback("direct_danger"),
  );
  assert.throws(() => supportFallback("panic"), TypeError);
});

test("DebugSessionService：显式 route/account/global 范围捕获与越界拒绝", async () => {
  const clock = createClock();
  const { service, calls } = createService(clock);
  const keyA = keyOf(ROUTE_A);

  const routeStart = await service.start({
    scope: { type: "route", routeIds: [keyA] },
  });
  assert.equal(routeStart.ok, true);
  assert.equal(routeStart.value.version, 1);
  assert.equal(routeStart.value.durationMinutes, 30);
  assert.equal(routeStart.value.ignoreCost, false);
  const token = service.capture(ROUTE_A);
  assert.deepEqual(token, {
    sessionId: routeStart.value.sessionId,
    version: 1,
    routeId: keyA,
  });
  assert.equal(service.capture(ROUTE_A2), null);
  assert.equal(service.capture(ROUTE_OTHER_BOT), null);
  assert.equal(
    service.isCurrent({ ...token, routeId: keyOf(ROUTE_A2) }),
    false,
  );
  assert.equal(
    service.isCurrent({ ...token, version: token.version + 1 }),
    false,
  );
  assert.equal(service.isCurrent(token), true);

  const duplicate = await service.start({ scope: { type: "global" } });
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.code, "SESSION_ACTIVE");

  const routeStop = await service.stop(routeStart.value.sessionId);
  assert.equal(routeStop.ok, true);
  assert.equal(routeStop.value.stopped, true);
  assert.equal(calls[0].reason, "manual");
  assert.equal(service.isCurrent(token), false);
  assert.equal(service.capture(ROUTE_A), null);

  const accountStart = await service.start({
    scope: {
      type: "account",
      platform: "onebot",
      namespace: "test",
      botAccountId: "bot-1",
    },
  });
  assert.equal(accountStart.ok, true);
  assert.equal(
    service.capture(ROUTE_GROUP).sessionId,
    accountStart.value.sessionId,
  );
  assert.equal(service.capture(ROUTE_OTHER_BOT), null);
  await service.stop(accountStart.value.sessionId);

  const globalStart = await service.start({ scope: { type: "global" } });
  assert.equal(globalStart.ok, true);
  assert.equal(
    service.capture(ROUTE_OTHER_BOT).sessionId,
    globalStart.value.sessionId,
  );
  assert.equal(
    service.capture(ROUTE_GROUP).sessionId,
    globalStart.value.sessionId,
  );
  await service.stop(globalStart.value.sessionId);

  const idempotent = await service.stop(globalStart.value.sessionId);
  assert.equal(idempotent.ok, true);
  assert.equal(idempotent.value.stopped, false);
  assert.equal(service.capture(ROUTE_A), null);
});

test("DebugSessionService：start 参数校验不留下活动会话", async () => {
  const clock = createClock();
  const { service } = createService(clock);

  const invalidCases = [
    [{}, "INVALID_SCOPE"],
    [{ scope: null }, "INVALID_SCOPE"],
    [{ scope: { type: "route", routeIds: [] } }, "INVALID_SCOPE"],
    [
      { scope: { type: "route", routeIds: ["not-a-route-key"] } },
      "INVALID_SCOPE",
    ],
    [
      {
        scope: {
          type: "route",
          routeIds: [["onebot", "test", "bot-1", "private", "user-1"]],
        },
      },
      "INVALID_SCOPE",
    ],
    [
      { scope: { type: "account", platform: "onebot", namespace: "test" } },
      "INVALID_SCOPE",
    ],
    [{ scope: { type: "global" }, durationMinutes: 0 }, "INVALID_DURATION"],
    [{ scope: { type: "global" }, durationMinutes: 121 }, "INVALID_DURATION"],
    [
      { scope: { type: "global" }, durationMinutes: 1.5 },
      "INVALID_DURATION",
    ],
    [
      { scope: { type: "global" }, ignoreCost: "yes" },
      "INVALID_IGNORE_COST",
    ],
    [{ scope: { type: "global" }, overrides: null }, "INVALID_OVERRIDE"],
  ];

  for (const [options, code] of invalidCases) {
    const result = await service.start(options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(result.code, code, `${JSON.stringify(options)} -> ${result.code}`);
  }
  assert.equal((await statusOf(service)).active, false);

  const valid = await service.start({
    scope: { type: "global" },
    durationMinutes: 1,
    ignoreCost: true,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.value.durationMinutes, 1);
  assert.equal(valid.value.ignoreCost, true);
  assert.throws(
    () => service.capture({ ...ROUTE_A, conversationId: 42 }),
    TypeError,
  );
});

test("DebugSessionService：白名单覆盖只读生效，非法字段不写回配置", async () => {
  const clock = createClock();
  const { service } = createService(clock);
  const base = {
    relationships: { closeness: 50, keep: true },
    rhythm: { state: "normal" },
    generation: { maxConcurrent: 2, maxOutputTokens: 1024 },
    budget: { dailyLimitMicros: null, maxRequestsPerDay: 10 },
    policy: { paused: true },
    identity: { userId: "user-1" },
    night: { minCloseness: 70 },
  };
  const snapshot = JSON.parse(JSON.stringify(base));
  const overrides = {
    relationships: { closeness: 80 },
    rhythm: { state: "sleep" },
    generation: { maxConcurrent: 4, maxOutputTokens: 2048 },
    budget: {
      dailyLimitMicros: 500000,
      maxRequestsPerDay: null,
      maxTokensPerDay: 20,
    },
    activity: { cooldownMs: 0 },
    night: {
      minCloseness: 50,
      effectiveMessages: 5,
      windowMs: 600000,
      probability: 0.5,
      retryMs: 0,
    },
  };

  const started = await service.start({
    scope: { type: "route", routeIds: [keyOf(ROUTE_A)] },
    ignoreCost: true,
    overrides,
  });
  assert.equal(started.ok, true);
  assert.deepEqual(started.value.overrides, overrides);
  assert.equal(started.value.ignoreCost, true);

  const effective = service.effectiveConfig(base, ROUTE_A);
  assert.equal(effective.relationships.closeness, 80);
  assert.equal(effective.relationships.keep, true);
  assert.equal(effective.rhythm.state, "sleep");
  assert.equal(effective.generation.maxConcurrent, 4);
  assert.equal(effective.generation.maxOutputTokens, 2048);
  assert.equal(effective.budget.dailyLimitMicros, 500000);
  assert.equal(effective.budget.maxRequestsPerDay, null);
  assert.equal(effective.budget.maxTokensPerDay, 20);
  assert.equal(effective.activity.cooldownMs, 0);
  assert.equal(effective.night.minCloseness, 50);
  assert.equal(effective.night.effectiveMessages, 5);
  assert.equal(effective.night.windowMs, 600000);
  assert.equal(effective.night.probability, 0.5);
  assert.equal(effective.night.retryMs, 0);
  assert.deepEqual(effective.policy, { paused: true });
  assert.deepEqual(effective.identity, { userId: "user-1" });
  assert.deepEqual(base, snapshot);
  assert.notEqual(effective, base);
  assert.notEqual(effective.relationships, base.relationships);

  const outside = service.effectiveConfig(base, ROUTE_A2);
  assert.deepEqual(outside, snapshot);
  assert.notEqual(outside, base);
  assert.notEqual(outside.relationships, base.relationships);

  await service.stop(started.value.sessionId);
  assert.deepEqual(service.effectiveConfig(base, ROUTE_A), snapshot);

  const forbiddenOverrides = [
    { policy: { paused: false } },
    { collection: { enabled: false } },
    { acl: { allow: ["everyone"] } },
    { identity: { userId: "other" } },
    { lists: { blocked: [] } },
    { secret: { value: "x" } },
    { ignoreCost: true },
    { relationships: { closeness: 101 } },
    { rhythm: { state: "awake" } },
    { generation: { maxConcurrent: 9 } },
    { generation: { maxOutputTokens: 8193 } },
    { budget: { dailyLimitMicros: 0 } },
    { activity: { cooldownMs: -1 } },
    { night: { probability: 1.1 } },
    { night: { windowMs: 59999 } },
  ];
  for (const forbidden of forbiddenOverrides) {
    const result = await service.start({
      scope: { type: "global" },
      overrides: forbidden,
    });
    assert.equal(result.ok, false, JSON.stringify(forbidden));
    assert.equal(result.code, "INVALID_OVERRIDE", JSON.stringify(forbidden));
  }
  assert.equal((await statusOf(service)).active, false);

  const validAfter = await service.start({ scope: { type: "global" } });
  assert.equal(validAfter.ok, true);
});

test("DebugSessionService：update/stop 先撤旧版本再等待回调，晚到旧 token 被拒", async () => {
  const clock = createClock();
  const calls = [];
  const gate = deferred();
  let gated = false;
  const { service } = createService(clock, async (info) => {
    calls.push(info);
    if (info.reason === "update" && !gated) {
      gated = true;
      await gate.promise;
    }
  });

  const started = await service.start({
    scope: { type: "route", routeIds: [keyOf(ROUTE_A)] },
  });
  assert.equal(started.ok, true);
  const session = started.value;
  const oldToken = service.capture(ROUTE_A);
  assert.equal(service.isCurrent(oldToken), true);

  const updating = service.update(session.sessionId, {
    overrides: { rhythm: { state: "sleep" } },
    ignoreCost: true,
    durationMinutes: 5,
  });
  assert.equal(service.capture(ROUTE_A), null);
  assert.equal(service.isCurrent(oldToken), false);
  const during = await statusOf(service);
  assert.equal(during.active, false);
  assert.equal(during.closing, true);
  assert.equal(during.session, null);

  gate.resolve();
  const updated = await updating;
  assert.equal(updated.ok, true);
  assert.equal(updated.value.version, 2);
  assert.equal(updated.value.durationMinutes, 5);
  assert.equal(updated.value.ignoreCost, true);
  assert.equal(calls[0].reason, "update");
  assert.equal(calls[0].version, 2);
  const newToken = service.capture(ROUTE_A);
  assert.equal(newToken.version, 2);
  assert.equal(service.isCurrent(newToken), true);
  assert.equal(service.isCurrent(oldToken), false);
  assert.equal(
    service.effectiveConfig({ rhythm: { state: "normal" } }, ROUTE_A).rhythm
      .state,
    "sleep",
  );

  const second = await service.update(session.sessionId, { ignoreCost: false });
  assert.equal(second.ok, true);
  assert.equal(second.value.version, 3);
  assert.equal(service.isCurrent(newToken), false);
  const thirdToken = service.capture(ROUTE_A);
  assert.equal(thirdToken.version, 3);

  const invalid = await service.update(session.sessionId, {
    overrides: { policy: { paused: true } },
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "INVALID_OVERRIDE");
  assert.equal(service.capture(ROUTE_A).version, 3);

  const stopping = service.stop(session.sessionId);
  assert.equal(service.isCurrent(thirdToken), false);
  assert.equal(service.capture(ROUTE_A), null);
  const stopped = await stopping;
  assert.equal(stopped.ok, true);
  assert.equal(stopped.value.stopped, true);
  assert.equal(stopped.value.version, 4);
  assert.equal(calls.at(-1).reason, "manual");
  assert.equal(calls.at(-1).version, 4);
  const status = await statusOf(service);
  assert.equal(status.active, false);
  assert.equal(status.closing, false);
  assert.equal(status.lastInvalidation.reason, "manual");
  assert.equal(status.lastInvalidation.error, null);
  assert.equal(service.isCurrent(thirdToken), false);

  const again = await service.stop(session.sessionId);
  assert.equal(again.ok, true);
  assert.equal(again.value.stopped, false);
});

test("DebugSessionService：注入计时器过期、同步过期检查、close 与重启空会话", async () => {
  const clock = createClock();
  const calls = [];
  const gate = deferred();
  let gated = false;
  const { service } = createService(clock, async (info) => {
    calls.push(info);
    if (info.reason === "expired" && !gated) {
      gated = true;
      await gate.promise;
    }
  });

  const started = await service.start({
    scope: { type: "route", routeIds: [keyOf(ROUTE_A)] },
    durationMinutes: 1,
  });
  assert.equal(started.ok, true);
  const token = service.capture(ROUTE_A);
  assert.ok(token);

  clock.advance(61_000);
  assert.equal(service.capture(ROUTE_A), null);
  assert.equal(service.isCurrent(token), false);
  const during = await statusOf(service);
  assert.equal(during.active, false);
  assert.equal(during.closing, true);

  gate.resolve();
  await tick();
  await tick();
  const after = await statusOf(service);
  assert.equal(after.closing, false);
  assert.equal(after.lastInvalidation.reason, "expired");
  assert.equal(after.lastInvalidation.version, 2);
  assert.equal(after.lastInvalidation.error, null);
  assert.equal(calls[0].reason, "expired");

  const restarted = await service.start({ scope: { type: "global" } });
  assert.equal(restarted.ok, true);
  assert.equal(restarted.value.version, 1);
  const secondToken = service.capture(ROUTE_GROUP);
  assert.ok(secondToken);

  clock.advanceSilent(31 * 60_000);
  assert.equal(service.isCurrent(secondToken), false);
  assert.equal(service.capture(ROUTE_GROUP), null);
  const syncStatus = await statusOf(service);
  assert.equal(syncStatus.active, false);
  assert.equal(syncStatus.closing, true);
  await tick();
  await tick();

  const activeAgain = await service.start({ scope: { type: "global" } });
  assert.equal(activeAgain.ok, true);
  const closeToken = service.capture(ROUTE_A);
  const closed = await service.close();
  assert.equal(closed.ok, true);
  assert.equal(closed.value.closed, true);
  assert.equal(service.isCurrent(closeToken), false);

  const noActive = await service.close();
  assert.equal(noActive.ok, true);
  assert.equal(noActive.value.closed, false);

  const freshClock = createClock(BASE_TIME + 1_000_000);
  const fresh = new DebugSessionService({
    now: freshClock.now,
    setTimer: freshClock.setTimer,
    clearTimer: freshClock.clearTimer,
  });
  const freshStatus = await fresh.status();
  assert.equal(freshStatus.value.active, false);
  assert.equal(freshStatus.value.session, null);
  assert.equal(fresh.capture(ROUTE_A), null);
  assert.deepEqual(
    fresh.effectiveConfig({ rhythm: { state: "normal" } }, ROUTE_A),
    { rhythm: { state: "normal" } },
  );
  const noSession = await fresh.stop("missing-session");
  assert.equal(noSession.ok, true);
  assert.equal(noSession.value.stopped, false);
});

test("DebugSessionService：取消回调失败如实报告，close 等待在途撤销", async () => {
  const clock = createClock();
  const gate = deferred();
  const service = new DebugSessionService({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onInvalidate: async () => {
      await gate.promise;
      throw new Error("cancel failed");
    },
  });

  const started = await service.start({ scope: { type: "global" } });
  assert.equal(started.ok, true);
  const token = service.capture(ROUTE_A);
  assert.ok(token);

  const stopping = service.stop(started.value.sessionId);
  assert.equal(service.isCurrent(token), false);
  let settled = false;
  stopping.then(() => {
    settled = true;
  });
  await tick();
  assert.equal(settled, false);

  gate.resolve();
  const result = await stopping;
  assert.equal(result.ok, false);
  assert.equal(result.code, "INVALIDATION_FAILED");
  assert.match(result.message, /cancel failed/);
  assert.equal(service.isCurrent(token), false);
  assert.equal(service.capture(ROUTE_A), null);
  const status = await statusOf(service);
  assert.equal(status.active, false);
  assert.equal(status.closing, false);
  assert.equal(status.lastInvalidation.error, "cancel failed");

  const again = await service.stop(started.value.sessionId);
  assert.equal(again.ok, true);
  assert.equal(again.value.stopped, false);

  const next = await service.start({ scope: { type: "global" } });
  assert.equal(next.ok, true);
  const closing = await service.close();
  assert.equal(closing.ok, false);
  assert.equal(closing.code, "INVALIDATION_FAILED");
});
