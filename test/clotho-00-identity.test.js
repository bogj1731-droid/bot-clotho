/**
 * T00 定向自测：人格、平台账号、账号绑定、会话路由归属、群映射、
 * 受信上下文与旧身份/共享语义兼容。
 *
 * 全部使用合成 ID 与 T00/tmp 下的临时 SQLite；不导入运行入口、不启动服务、
 * 不访问网络或真实数据。定向覆盖 00-Identity 的 V00 最小归属断言：
 * P 绑定 B1/B2、Q 争用 B1、换绑后的旧回执与队列、显式共享仍由旧服务裁决。
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { identityKey, routeKey } from "../src/core/keys.js";
import { AccountService } from "../src/identity/account-service.js";
import { BindingService } from "../src/identity/binding.js";
import { IdentityContextService } from "../src/identity/context.js";
import { IdentityService } from "../src/identity/service.js";
import { SessionOwnershipService } from "../src/identity/session-service.js";
import { PersonaService } from "../src/persona/identity-service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const TEST_FILE = fileURLToPath(import.meta.url);
const PROJECT_ROOT = path.dirname(path.dirname(TEST_FILE));
const TASK_DIR = path.join(
  PROJECT_ROOT,
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T00",
);
const WORK_ROOT = path.join(TASK_DIR, "tmp", "clotho-00-identity-tests");

let sequence = 0;

function valueOf(result) {
  assert.equal(result.ok, true, `${result.code ?? "UNKNOWN"}: ${result.message ?? ""}`);
  return result.value;
}

function makeRoute(
  botAccountId,
  conversationType,
  conversationId,
  { platform = "qq", namespace = "default" } = {},
) {
  return {
    platform,
    namespace,
    botAccountId,
    conversationType,
    conversationId,
  };
}

function insertLegacyRoute(storage, route) {
  storage.main
    .prepare(
      `INSERT INTO routes (
         id, platform, namespace, bot_account_id, kind, external_id, enabled
       ) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      routeKey(route),
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );
}

async function openStorage(t, label) {
  sequence += 1;
  const dir = path.join(WORK_ROOT, `${label}-${process.pid}-${sequence}`);
  mkdirSync(path.join(dir, "data"), { recursive: true, mode: 0o700 });
  const storage = new SqliteStorage(dir, { dataDir: path.join(dir, "data") });
  await storage.init();
  t.after(async () => {
    await storage.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  return { storage, dir };
}

async function openServices(t, label, { startClock = 1_700_000_000_000 } = {}) {
  const { storage, dir } = await openStorage(t, label);
  const clock = { value: startClock };
  const now = () => clock.value;
  const personas = new PersonaService(storage, { now });
  const accounts = new AccountService(storage, { now });
  const sessions = new SessionOwnershipService(storage, { now });
  const identities = new IdentityService(storage, { now });
  const context = new IdentityContextService({
    identityService: identities,
    personaService: personas,
    accountService: accounts,
    sessionService: sessions,
  });
  return { storage, dir, clock, now, personas, accounts, sessions, identities, context };
}

test("人格：稳定 personaId、包版本更新与复制隔离，绑定中不可归档", async (t) => {
  const { storage, clock, personas, accounts } = await openServices(
    t,
    "persona-lifecycle",
  );

  const p = valueOf(
    await personas.createPersona({ id: "P", displayName: "汐" }),
  );
  assert.equal(p.personaId, "P");
  assert.equal(p.activePackageRev, 1);
  assert.equal(p.state, "active");

  assert.equal(
    (await personas.createPersona({ id: "P", displayName: "重名" })).code,
    "PERSONA_CONFLICT",
  );

  const updated = valueOf(
    await personas.updatePackage("P", { expectedRev: 1, nextRev: 2 }),
  );
  assert.equal(updated.personaId, "P");
  assert.equal(updated.activePackageRev, 2);

  const stale = await personas.updatePackage("P", {
    expectedRev: 1,
    nextRev: 3,
  });
  assert.equal(stale.code, "PERSONA_REV_CONFLICT");
  assert.equal(stale.retryable, true);
  assert.equal(
    (
      await personas.updatePackage("P", { expectedRev: 2, nextRev: 2 })
    ).code,
    "INVALID_PACKAGE_REV",
  );

  const q = valueOf(
    await personas.copyPersona("P", { id: "Q", displayName: "另一人格" }),
  );
  assert.notEqual(q.personaId, p.personaId);
  assert.equal(q.activePackageRev, 2);
  assert.equal(
    storage.main
      .prepare(
        "SELECT COUNT(*) AS count FROM account_bindings WHERE persona_id = ?",
      )
      .get("Q").count,
    0,
  );

  valueOf(
    await accounts.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  valueOf(
    await accounts.registerAccount({
      id: "B2",
      platform: "qq",
      namespace: "default",
      nativeId: "10002",
    }),
  );
  clock.value += 1000;
  valueOf(await accounts.switchBinding("B1", 0, "P"));
  valueOf(await accounts.switchBinding("B2", 0, "P"));

  const blocked = await personas.archivePersona("P", { expectedRev: 2 });
  assert.equal(blocked.code, "PERSONA_BOUND");

  const archivedQ = valueOf(await personas.archivePersona("Q"));
  assert.equal(archivedQ.state, "archived");
  assert.equal(
    (await accounts.switchBinding("B1", 1, "Q")).code,
    "PERSONA_UNAVAILABLE",
  );
  assert.equal(
    (await accounts.switchBinding("B1", 1, "missing-persona")).code,
    "PERSONA_NOT_FOUND",
  );

  const snapshot = valueOf(await personas.snapshotFor("B1", 1));
  assert.equal(snapshot.personaId, "P");
  assert.equal(snapshot.packageRev, 2);
  assert.equal(snapshot.active, true);
  assert.equal(snapshot.validTo, null);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal((await personas.snapshotFor("B1", 99)).code, "BINDING_NOT_FOUND");
});

test("平台账号：唯一键含平台/命名空间，连接实例与显示名不进入账号身份", async (t) => {
  const { accounts } = await openServices(t, "platform-account");

  const b1 = valueOf(
    await accounts.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
      displayName: "合成机器人",
      connectionInstanceId: "conn-a",
    }),
  );
  assert.equal(b1.accountId, "B1");
  assert.equal(b1.nativeId, "10001");

  const again = valueOf(
    await accounts.registerAccount({
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  assert.equal(again.accountId, "B1");

  assert.equal(
    (
      await accounts.registerAccount({
        id: "B-other",
        platform: "qq",
        namespace: "default",
        nativeId: "10001",
      })
    ).code,
    "ACCOUNT_CONFLICT",
  );
  assert.equal(
    (
      await accounts.registerAccount({
        platform: "qq",
        namespace: "default",
        nativeId: 10001,
      })
    ).code,
    "INVALID_ACCOUNT",
  );

  const otherNamespace = valueOf(
    await accounts.registerAccount({
      id: "B-other-ns",
      platform: "qq",
      namespace: "other",
      nativeId: "10001",
    }),
  );
  assert.equal(otherNamespace.namespace, "other");

  const otherPlatform = valueOf(
    await accounts.registerAccount({
      id: "B-onebot",
      platform: "onebot",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  assert.equal(otherPlatform.platform, "onebot");

  const leadingZero = valueOf(
    await accounts.registerAccount({
      id: "B-zero",
      platform: "qq",
      namespace: "default",
      nativeId: "00123",
    }),
  );
  const plain = valueOf(
    await accounts.registerAccount({
      id: "B-plain",
      platform: "qq",
      namespace: "default",
      nativeId: "123",
    }),
  );
  assert.equal(leadingZero.nativeId, "00123");
  assert.notEqual(leadingZero.accountId, plain.accountId);

  const changed = valueOf(
    await accounts.setConnectionInstance("B1", "conn-b"),
  );
  assert.equal(changed.accountId, "B1");
  assert.equal(changed.nativeId, "10001");
  assert.equal(changed.connectionInstanceId, "conn-b");
  assert.ok(changed.updatedAt >= b1.updatedAt);

  const route = makeRoute("B1", "private", "20001");
  assert.equal(
    valueOf(await accounts.resolveAccountForRoute(route)).accountId,
    "B1",
  );
  assert.equal(
    valueOf(
      await accounts.resolveAccountForRoute(
        makeRoute("10001", "private", "20001"),
      ),
    ).accountId,
    "B1",
  );
  assert.equal(
    (
      await accounts.resolveAccountForRoute(
        makeRoute("10001", "private", "20001", { platform: "unknown" }),
      )
    ).code,
    "ACCOUNT_NOT_FOUND",
  );
  assert.equal(
    (
      await accounts.resolveAccountForRoute({
        ...route,
        botAccountId: 10001,
      })
    ).code,
    "INVALID_ROUTE",
  );
});

test("绑定：单有效区间、版本冲突、相同绑定幂等、切回生成新版本", async (t) => {
  const { storage, clock, personas, accounts } = await openServices(
    t,
    "binding-lifecycle",
  );

  valueOf(await personas.createPersona({ id: "P", displayName: "汐" }));
  valueOf(await personas.createPersona({ id: "Q", displayName: "晴" }));
  valueOf(
    await accounts.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  valueOf(
    await accounts.registerAccount({
      id: "B2",
      platform: "qq",
      namespace: "default",
      nativeId: "10002",
    }),
  );

  const unbound = await accounts.getCurrentBinding("B1");
  assert.equal(unbound.code, "BINDING_REQUIRED");

  clock.value += 1000;
  const first = valueOf(await accounts.switchBinding("B1", 0, "P"));
  assert.equal(first.changed, true);
  assert.equal(first.previous, null);
  assert.equal(first.binding.bindingRev, 1);
  assert.equal(first.binding.personaId, "P");
  clock.value += 1000;
  const b2 = valueOf(await accounts.switchBinding("B2", 0, "P"));
  assert.equal(b2.binding.bindingRev, 1);

  const noop = valueOf(await accounts.switchBinding("B1", 1, "P"));
  assert.equal(noop.changed, false);
  assert.equal(noop.binding.bindingRev, 1);
  assert.deepEqual(noop.cancelledTaskIds, []);
  assert.equal(noop.clearedRouteStateCount, 0);

  const stale = await accounts.switchBinding("B1", 0, "Q");
  assert.equal(stale.code, "BINDING_CONFLICT");
  assert.equal(stale.retryable, true);
  assert.equal(
    valueOf(await accounts.getCurrentBinding("B1")).personaId,
    "P",
  );

  clock.value += 1000;
  const switched = valueOf(await accounts.switchBinding("B1", 1, "Q"));
  assert.equal(switched.changed, true);
  assert.equal(switched.binding.bindingRev, 2);
  assert.equal(switched.binding.personaId, "Q");
  assert.equal(switched.previous.personaId, "P");
  assert.equal(switched.previous.active, false);
  assert.equal(switched.previous.validTo, clock.value);

  assert.equal(
    (await accounts.switchBinding("B1", 1, "P")).code,
    "BINDING_CONFLICT",
  );
  const history = valueOf(await accounts.listBindings("B1"));
  assert.equal(history.length, 2);
  assert.equal(history[0].active, false);
  assert.equal(history[0].validTo, clock.value);
  assert.equal(history[1].active, true);
  assert.equal(history[1].personaId, "Q");
  assert.equal(
    valueOf(await accounts.getBinding("B1", 1)).personaId,
    "P",
  );
  assert.equal(
    (await accounts.getBinding("B1", 99)).code,
    "BINDING_NOT_FOUND",
  );

  assert.throws(() =>
    storage.main
      .prepare(
        `INSERT INTO account_bindings (
           account_id, binding_rev, persona_id, valid_from, valid_to
         ) VALUES (?, ?, ?, ?, NULL)`,
      )
      .run("B1", 3, "P", clock.value),
  );

  const regressing = new AccountService(storage, { now: () => 1 });
  const regressed = await regressing.switchBinding("B1", 2, "P");
  assert.equal(regressed.code, "BINDING_CLOCK_REGRESSION");
  assert.equal(
    valueOf(await accounts.getCurrentBinding("B1")).personaId,
    "Q",
  );

  clock.value += 1000;
  const back = valueOf(await accounts.switchBinding("B1", 2, "P"));
  assert.equal(back.changed, true);
  assert.equal(back.binding.bindingRev, 3);
  assert.equal(back.binding.personaId, "P");
  assert.equal(
    valueOf(await accounts.getCurrentBinding("B2")).personaId,
    "P",
  );
});

test("换绑：取消旧排队、在途回执归 P、清局部历史、Q 不继承且 B2 不受影响", async (t) => {
  const { storage, clock, personas, accounts, sessions, context } =
    await openServices(t, "binding-switch-routes");

  valueOf(await personas.createPersona({ id: "P", displayName: "汐" }));
  valueOf(await personas.createPersona({ id: "Q", displayName: "晴" }));
  valueOf(
    await accounts.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  valueOf(
    await accounts.registerAccount({
      id: "B2",
      platform: "qq",
      namespace: "default",
      nativeId: "10002",
    }),
  );

  const privateB1 = makeRoute("B1", "private", "20001");
  const groupB1 = makeRoute("B1", "group", "80001");
  const privateB2 = makeRoute("B2", "private", "20001");
  assert.notEqual(routeKey(privateB1), routeKey(privateB2));

  valueOf(await accounts.switchBinding("B1", 0, "P"));
  valueOf(await accounts.switchBinding("B2", 0, "P"));

  const bound = valueOf(await sessions.bindRoute(privateB1));
  assert.equal(bound.routeId, routeKey(privateB1));
  assert.equal(bound.accountId, "B1");
  assert.equal(bound.personaId, "P");
  assert.equal(bound.bindingRev, 1);
  valueOf(await sessions.bindRoute(groupB1));
  const stateBefore = valueOf(
    await sessions.recordRouteState(privateB1, {
      typing: { userId: "20001" },
      shortHistory: [{ role: "user", text: "排错先给结论" }],
    }),
  );
  assert.equal(stateBefore.bindingRev, 1);
  valueOf(
    await sessions.recordRouteState(groupB1, {
      typing: {},
      shortHistory: [{ role: "user", text: "群里的历史" }],
    }),
  );
  valueOf(await sessions.bindRoute(privateB2));
  valueOf(
    await sessions.recordRouteState(privateB2, {
      typing: {},
      shortHistory: [{ role: "user", text: "B2 的局部历史" }],
    }),
  );

  const tQueued = valueOf(
    await sessions.enqueueTask({ route: privateB1, purpose: "reply" }),
  );
  assert.equal(tQueued.state, "queued");
  assert.equal(tQueued.personaId, "P");
  assert.equal(tQueued.bindingRev, 1);
  assert.equal(tQueued.packageRev, 1);

  const tFlight = valueOf(
    await sessions.enqueueTask({ route: privateB1, purpose: "reply" }),
  );
  const flight = valueOf(
    await sessions.beginAttempt(tFlight.taskId, { attemptId: "attempt-old" }),
  );
  assert.equal(flight.state, "in_flight");
  assert.equal(flight.personaId, "P");
  assert.equal(flight.attemptId, "attempt-old");

  valueOf(await personas.updatePackage("P", { expectedRev: 1, nextRev: 2 }));
  clock.value += 1000;
  const tB2 = valueOf(
    await sessions.enqueueTask({ route: privateB2, purpose: "reply" }),
  );
  assert.equal(tB2.packageRev, 2);
  assert.equal(tB2.bindingRev, 1);
  assert.equal(tB2.personaId, "P");

  const switched = valueOf(await accounts.switchBinding("B1", 1, "Q"));
  assert.equal(switched.changed, true);
  assert.equal(switched.binding.bindingRev, 2);
  assert.deepEqual(switched.cancelledTaskIds, [tQueued.taskId]);
  assert.equal(switched.clearedRouteStateCount, 2);

  const cancelled = valueOf(await sessions.getTask(tQueued.taskId));
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.outcome, "binding_switched");
  assert.equal(cancelled.personaId, "P");
  const stillFlight = valueOf(await sessions.getTask(tFlight.taskId));
  assert.equal(stillFlight.state, "in_flight");
  assert.equal(stillFlight.personaId, "P");
  assert.equal(stillFlight.bindingRev, 1);

  assert.equal(valueOf(await sessions.getRouteState(privateB1)), null);
  assert.equal(valueOf(await sessions.getRouteState(groupB1)), null);
  const owned = valueOf(await sessions.getRouteOwnership(privateB1));
  assert.equal(owned.personaId, "Q");
  assert.equal(owned.bindingRev, 2);
  const b2State = valueOf(await sessions.getRouteState(privateB2));
  assert.ok(b2State);
  assert.equal(b2State.bindingRev, 1);

  assert.equal(
    (await sessions.beginAttempt(tQueued.taskId)).code,
    "TASK_CANCELLED",
  );
  assert.equal(
    (await sessions.settleAttempt(tQueued.taskId, { attemptId: "attempt-old" }))
      .code,
    "TASK_CANCELLED",
  );

  const settled = valueOf(
    await sessions.settleAttempt(tFlight.taskId, {
      attemptId: "attempt-old",
      outcome: "sent",
      receipt: { messageId: "m-1" },
    }),
  );
  assert.equal(settled.personaId, "P");
  assert.equal(settled.bindingRev, 1);
  assert.equal(settled.packageRev, 1);
  assert.equal(settled.currentPersonaId, "Q");
  assert.equal(settled.currentBindingRev, 2);
  assert.equal(settled.outcome, "sent");
  assert.deepEqual(settled.receipt, { messageId: "m-1" });
  assert.equal(settled.idempotent, false);

  const receiptAgain = valueOf(
    await sessions.settleAttempt(tFlight.taskId, {
      attemptId: "attempt-old",
      outcome: "sent",
      receipt: { messageId: "m-1" },
    }),
  );
  assert.equal(receiptAgain.idempotent, true);
  assert.equal(receiptAgain.personaId, "P");
  assert.equal(
    (
      await sessions.settleAttempt(tFlight.taskId, {
        attemptId: "attempt-other",
        outcome: "sent",
      })
    ).code,
    "TASK_SETTLED",
  );

  const tQ = valueOf(
    await sessions.enqueueTask({ route: privateB1, purpose: "reply" }),
  );
  assert.equal(tQ.personaId, "Q");
  assert.equal(tQ.bindingRev, 2);
  assert.equal(tQ.packageRev, 1);
  assert.equal(valueOf(await sessions.getRouteState(privateB1)), null);
  const boundAfter = valueOf(await sessions.bindRoute(privateB1));
  assert.equal(boundAfter.personaId, "Q");
  assert.equal(boundAfter.bindingRev, 2);
  assert.equal(boundAfter.routeId, routeKey(privateB1));

  const currentCtx = valueOf(await context.resolve({ route: privateB1 }));
  assert.equal(currentCtx.personaId, "Q");
  assert.equal(currentCtx.bindingRev, 2);
  assert.equal(currentCtx.accountId, "B1");
  const historicalCtx = valueOf(
    await context.resolve({
      route: privateB1,
      bindingRev: 1,
      packageRev: 1,
    }),
  );
  assert.equal(historicalCtx.personaId, "P");
  assert.equal(historicalCtx.bindingRev, 1);
  assert.equal(historicalCtx.packageRev, 1);
  assert.equal(historicalCtx.bindingActive, false);
  assert.equal(historicalCtx.snapshot.personaId, "P");

  const tUnknown = valueOf(
    await sessions.enqueueTask({ route: privateB1, purpose: "follow_up" }),
  );
  valueOf(
    await sessions.beginAttempt(tUnknown.taskId, {
      attemptId: "attempt-unknown",
    }),
  );
  const unknown = valueOf(
    await sessions.settleAttempt(tUnknown.taskId, {
      attemptId: "attempt-unknown",
      outcome: "unknown",
      receipt: null,
    }),
  );
  assert.equal(unknown.outcome, "unknown");
  assert.equal(unknown.personaId, "Q");
  assert.equal(unknown.receipt, null);
  assert.equal(
    (
      await sessions.beginAttempt(tUnknown.taskId, {
        attemptId: "attempt-unknown-2",
      })
    ).code,
    "TASK_SETTLED",
  );
  assert.equal(
    (
      await sessions.settleAttempt(tUnknown.taskId, {
        attemptId: "attempt-unknown",
        outcome: "sent",
      })
    ).code,
    "TASK_SETTLED",
  );

  clock.value += 1000;
  const back = valueOf(await accounts.switchBinding("B1", 2, "P"));
  assert.equal(back.binding.bindingRev, 3);
  assert.deepEqual(back.cancelledTaskIds, [tQ.taskId]);
  assert.equal(
    (await sessions.beginAttempt(tQ.taskId)).code,
    "TASK_CANCELLED",
  );
  assert.equal(
    (await sessions.beginAttempt(tQueued.taskId)).code,
    "TASK_CANCELLED",
  );
  const backCtx = valueOf(await context.resolve({ route: privateB1 }));
  assert.equal(backCtx.personaId, "P");
  assert.equal(backCtx.bindingRev, 3);

  const b2Attempt = valueOf(
    await sessions.beginAttempt(tB2.taskId, { attemptId: "attempt-b2" }),
  );
  assert.equal(b2Attempt.personaId, "P");
  assert.equal(b2Attempt.bindingRev, 1);
  const b2Settled = valueOf(
    await sessions.settleAttempt(tB2.taskId, {
      attemptId: "attempt-b2",
      outcome: "sent",
      receipt: { messageId: "m-2" },
    }),
  );
  assert.equal(b2Settled.personaId, "P");
  assert.equal(b2Settled.currentPersonaId, "P");

  const changedConn = valueOf(
    await accounts.setConnectionInstance("B1", "conn-new"),
  );
  assert.equal(changedConn.accountId, "B1");
  const ownedAgain = valueOf(await sessions.getRouteOwnership(privateB1));
  assert.equal(ownedAgain.routeId, routeKey(privateB1));
  assert.equal(ownedAgain.personaId, "P");
});

test("群映射：命名空间唯一、平台依据、未映射局部键且不能跨群套用", async (t) => {
  const { clock, sessions } = await openServices(t, "group-mapping");

  const g1B1 = makeRoute("B1", "group", "80001");
  const g1B2 = makeRoute("B2", "group", "80001");
  const g2B1 = makeRoute("B1", "group", "80002");
  const g1OtherNs = makeRoute("B1", "group", "80001", { namespace: "other" });

  const mapped = valueOf(
    await sessions.confirmGroupMapping({
      platform: "qq",
      namespace: "default",
      nativeId: "80001",
      confirmedBy: "admin-1",
      evidence: { kind: "platform_evidence", ref: "synthetic-proof-1" },
      groupId: "G1",
      route: g1B1,
    }),
  );
  assert.equal(mapped.groupId, "G1");
  assert.equal(mapped.rev, 1);
  assert.equal(mapped.status, "active");
  assert.equal(mapped.routeId, routeKey(g1B1));
  assert.deepEqual(JSON.parse(mapped.evidence), {
    kind: "platform_evidence",
    ref: "synthetic-proof-1",
  });

  const idempotent = valueOf(
    await sessions.confirmGroupMapping({
      platform: "qq",
      namespace: "default",
      nativeId: "80001",
      confirmedBy: "admin-2",
      evidence: "another proof",
      groupId: "G1",
    }),
  );
  assert.equal(idempotent.groupId, "G1");
  assert.equal(idempotent.rev, 1);

  assert.equal(
    (
      await sessions.confirmGroupMapping({
        platform: "qq",
        namespace: "default",
        nativeId: "80001",
        confirmedBy: "admin-1",
        evidence: "proof",
        groupId: "G2",
      })
    ).code,
    "GROUP_CONFLICT",
  );
  assert.equal(
    (
      await sessions.confirmGroupMapping({
        platform: "qq",
        namespace: "default",
        nativeId: "80002",
        confirmedBy: "admin-1",
        evidence: "proof",
        groupId: "G1",
      })
    ).code,
    "GROUP_CONFLICT",
  );
  assert.equal(
    (
      await sessions.confirmGroupMapping({
        platform: "qq",
        namespace: "default",
        nativeId: "80001",
        confirmedBy: "admin-1",
        evidence: "proof",
        groupId: "G9",
        route: g2B1,
      })
    ).code,
    "GROUP_REF_MISMATCH",
  );
  assert.equal(
    (
      await sessions.confirmGroupMapping({
        platform: "qq",
        namespace: "default",
        nativeId: "80001",
        confirmedBy: "admin-1",
        evidence: "proof",
        groupId: "G9",
        route: makeRoute("B1", "private", "20001"),
      })
    ).code,
    "NOT_GROUP_ROUTE",
  );
  assert.equal(
    (
      await sessions.confirmGroupMapping({
        platform: "qq",
        namespace: "default",
        nativeId: "80001",
        confirmedBy: "admin-1",
        evidence: "   ",
        groupId: "G9",
      })
    ).code,
    "INVALID_GROUP",
  );

  const resolvedB1 = valueOf(await sessions.resolveGroup(g1B1));
  const resolvedB2 = valueOf(await sessions.resolveGroup(g1B2));
  assert.equal(resolvedB1.mapped, true);
  assert.equal(resolvedB1.local, false);
  assert.equal(resolvedB1.groupId, "G1");
  assert.equal(resolvedB1.groupKey, "G1");
  assert.equal(resolvedB1.mappingRev, 1);
  assert.equal(resolvedB1.routeId, routeKey(g1B1));
  assert.equal(resolvedB2.groupId, "G1");
  assert.notEqual(resolvedB1.routeId, resolvedB2.routeId);

  const local = valueOf(await sessions.resolveGroup(g2B1));
  assert.equal(local.mapped, false);
  assert.equal(local.local, true);
  assert.equal(local.groupId, null);
  assert.equal(
    local.groupKey,
    JSON.stringify(["route-local-group", "qq", "default", "B1", "80002"]),
  );
  const localOtherBot = valueOf(
    await sessions.resolveGroup(makeRoute("B2", "group", "80002")),
  );
  assert.notEqual(local.groupKey, localOtherBot.groupKey);

  assert.equal(
    (
      await sessions.resolveGroup(g2B1, {
        groupRef: {
          platform: "qq",
          namespace: "default",
          nativeId: "80001",
        },
      })
    ).code,
    "GROUP_REF_MISMATCH",
  );
  const viaRef = valueOf(
    await sessions.resolveGroup(g1B1, {
      groupRef: {
        platform: "qq",
        namespace: "default",
        nativeId: "80001",
      },
    }),
  );
  assert.equal(viaRef.groupId, "G1");

  const nsLocal = valueOf(await sessions.resolveGroup(g1OtherNs));
  assert.equal(nsLocal.mapped, false);
  assert.equal(nsLocal.local, true);
  clock.value += 1000;
  const nsMapped = valueOf(
    await sessions.confirmGroupMapping({
      platform: "qq",
      namespace: "other",
      nativeId: "80001",
      confirmedBy: "admin-1",
      evidence: "synthetic-proof-ns",
      groupId: "G1-other-ns",
    }),
  );
  assert.equal(nsMapped.groupId, "G1-other-ns");
  assert.equal(
    valueOf(await sessions.resolveGroup(g1OtherNs)).groupId,
    "G1-other-ns",
  );

  const otherPlatformLocal = valueOf(
    await sessions.resolveGroup(
      makeRoute("B1", "group", "80001", { platform: "onebot" }),
    ),
  );
  assert.equal(otherPlatformLocal.mapped, false);
  const sameNameCandidate = makeRoute("B1", "group", "80003");
  assert.equal(
    valueOf(await sessions.resolveGroup(sameNameCandidate)).mapped,
    false,
  );
  assert.equal(
    (await sessions.resolveGroup(makeRoute("B1", "private", "20001"))).code,
    "NOT_GROUP_ROUTE",
  );
});

test("受信上下文：字段冻结、历史绑定、发言者链接、群映射与默认不共享", async (t) => {
  const { storage, clock, personas, accounts, sessions, identities, context } =
    await openServices(t, "trusted-context");

  valueOf(await personas.createPersona({ id: "P", displayName: "汐" }));
  valueOf(await personas.createPersona({ id: "Q", displayName: "晴" }));
  valueOf(
    await accounts.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  valueOf(await accounts.switchBinding("B1", 0, "P"));

  const groupRoute = makeRoute("B1", "group", "80001");
  const privateRoute = makeRoute("B1", "private", "20001");
  valueOf(await sessions.bindRoute(groupRoute));
  valueOf(await sessions.bindRoute(privateRoute));
  valueOf(
    await sessions.confirmGroupMapping({
      platform: "qq",
      namespace: "default",
      nativeId: "80001",
      confirmedBy: "admin-1",
      evidence: "synthetic-proof",
      groupId: "G1",
      route: groupRoute,
    }),
  );

  const userRef = { platform: "qq", namespace: "default", externalId: "20001" };
  const actor = valueOf(await identities.resolve(userRef));
  assert.equal(actor.linkId, identityKey(userRef));

  const ctx = valueOf(
    await context.resolve({
      route: groupRoute,
      actorRef: userRef,
      purpose: "group_reply",
      audienceRev: 4,
      sourceRefs: [{ key: "e1", version: 1 }],
    }),
  );
  assert.equal(ctx.personaId, "P");
  assert.equal(ctx.packageRev, 1);
  assert.equal(ctx.accountId, "B1");
  assert.equal(ctx.bindingRev, 1);
  assert.equal(ctx.bindingActive, true);
  assert.equal(ctx.actorLinkId, actor.linkId);
  assert.equal(ctx.identityId, actor.identityId);
  assert.equal(ctx.identityRev, actor.identityVersion);
  assert.equal(ctx.groupId, "G1");
  assert.equal(ctx.groupKey, "G1");
  assert.equal(ctx.groupMapped, true);
  assert.equal(ctx.groupMappingRev, 1);
  assert.equal(ctx.routeId, routeKey(groupRoute));
  assert.equal(ctx.purpose, "group_reply");
  assert.equal(ctx.audienceRev, 4);
  assert.deepEqual(ctx.sourceRefs, [{ key: "e1", version: 1 }]);
  assert.equal(Object.isFrozen(ctx), true);
  assert.equal(Object.isFrozen(ctx.sourceRefs), true);
  assert.equal(Object.isFrozen(ctx.snapshot), true);

  assert.equal(
    storage.main
      .prepare("SELECT COUNT(*) AS count FROM identity_private_shares")
      .get().count,
    0,
  );
  assert.deepEqual(
    valueOf(await identities.getSharing(actor.identityId)).routeIds,
    [],
  );

  const privateCtx = valueOf(await context.resolve({ route: privateRoute }));
  assert.equal(privateCtx.groupId, null);
  assert.equal(privateCtx.groupKey, null);
  assert.equal(privateCtx.groupMapped, false);
  assert.equal(privateCtx.actorLinkId, null);
  assert.equal(privateCtx.audienceRev, 0);
  assert.deepEqual(privateCtx.sourceRefs, []);

  clock.value += 1000;
  valueOf(await accounts.switchBinding("B1", 1, "Q"));
  const historical = valueOf(
    await context.resolve({
      route: groupRoute,
      actorRef: userRef,
      bindingRev: 1,
      purpose: "group_reply",
    }),
  );
  assert.equal(historical.personaId, "P");
  assert.equal(historical.bindingRev, 1);
  assert.equal(historical.bindingActive, false);
  assert.equal(historical.identityId, actor.identityId);
  const current = valueOf(await context.resolve({ route: groupRoute }));
  assert.equal(current.personaId, "Q");
  assert.equal(current.bindingRev, 2);
  assert.equal(current.bindingActive, true);

  assert.equal(
    (await context.resolve({ route: { ...privateRoute, conversationType: "x" } }))
      .code,
    "INVALID_ROUTE",
  );
  assert.equal(
    (await context.resolve({ route: privateRoute, bindingRev: 0 })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    (await context.resolve({ route: privateRoute, packageRev: 0 })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    (await context.resolve({ route: privateRoute, purpose: " " })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    (await context.resolve({ route: privateRoute, audienceRev: -1 })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    (
      await context.resolve({
        route: privateRoute,
        sourceRefs: [{ key: "e1", version: -1 }],
      })
    ).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    (
      await context.resolve({
        route: groupRoute,
        groupRef: { platform: "qq", namespace: "default", nativeId: "80002" },
      })
    ).code,
    "GROUP_REF_MISMATCH",
  );
});

test("兼容：旧身份链接、双端绑定与显式共享语义保持不变", async (t) => {
  const { storage, clock, identities } = await openServices(
    t,
    "legacy-compat",
  );
  const bindings = new BindingService(identities, { now: () => clock.value });

  const refA = { platform: "qq", namespace: "default", externalId: "30001" };
  const refB = { platform: "qq", namespace: "default", externalId: "30002" };
  const routeA = makeRoute("legacy-bot", "private", "30001");
  const routeB = makeRoute("legacy-bot", "private", "30002");
  insertLegacyRoute(storage, routeA);
  insertLegacyRoute(storage, routeB);

  const directA = valueOf(await identities.resolve(refA));
  const directB = valueOf(await identities.resolve(refB));
  assert.equal(directA.linkId, identityKey(refA));
  assert.notEqual(directA.identityId, directB.identityId);

  const started = valueOf(
    await bindings.start({ initiator: refA, route: routeA }),
  );
  assert.ok(started.token.length > 0);
  const requestRow = storage.main
    .prepare("SELECT token_digest FROM binding_requests WHERE id = ?")
    .get(started.requestId);
  assert.notEqual(requestRow.token_digest, started.token);

  valueOf(
    await bindings.claim({ token: started.token, claimant: refB, route: routeB }),
  );
  const pending = valueOf(
    await bindings.confirm({ requestId: started.requestId, actor: refA }),
  );
  assert.equal(pending.status, "pending");
  clock.value += 1000;
  const completed = valueOf(
    await bindings.confirm({ requestId: started.requestId, actor: refB }),
  );
  assert.equal(completed.status, "completed");
  assert.equal(
    (
      await bindings.claim({
        token: started.token,
        claimant: refB,
        route: routeB,
      })
    ).code,
    "BINDING_COMPLETED",
  );

  const afterA = valueOf(await identities.resolve(refA));
  const afterB = valueOf(await identities.resolve(refB));
  assert.equal(afterA.identityId, afterB.identityId);
  assert.notEqual(afterA.linkId, afterB.linkId);
  assert.equal(afterA.linkId, identityKey(refA));
  assert.equal(afterB.linkId, identityKey(refB));

  assert.deepEqual(
    valueOf(await identities.getSharing(completed.identityId)).routeIds,
    [],
  );
  const shared = valueOf(
    await identities.setSharing(completed.identityId, [routeKey(routeA)]),
  );
  assert.deepEqual(shared.routeIds, [routeKey(routeA)]);
  const sharing = valueOf(await identities.getSharing(completed.identityId));
  assert.deepEqual(sharing.routeIds, [routeKey(routeA)]);
  assert.ok(!sharing.routeIds.includes(routeKey(routeB)));
  assert.equal(
    (
      await identities.setSharing(completed.identityId, ["route-not-exist"])
    ).code,
    "ROUTE_NOT_FOUND",
  );
});

test("重启：归属数据、任务与路由短期状态可重开读取，惰性 schema 幂等", async (t) => {
  sequence += 1;
  const dir = path.join(WORK_ROOT, `reopen-${process.pid}-${sequence}`);
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  let storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  t.after(async () => {
    await storage.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  const now = () => 1_700_000_000_000;

  new PersonaService(storage, { now });
  const personasFirst = new PersonaService(storage, { now });
  const accountsFirst = new AccountService(storage, { now });
  const sessionsFirst = new SessionOwnershipService(storage, { now });

  valueOf(await personasFirst.createPersona({ id: "P", displayName: "汐" }));
  valueOf(
    await accountsFirst.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: "10001",
    }),
  );
  valueOf(await accountsFirst.switchBinding("B1", 0, "P"));
  const route = makeRoute("B1", "private", "20001");
  valueOf(await sessionsFirst.bindRoute(route));
  valueOf(
    await sessionsFirst.recordRouteState(route, {
      typing: { state: "composing" },
      shortHistory: [{ role: "user", text: "合成历史" }],
    }),
  );
  const task = valueOf(
    await sessionsFirst.enqueueTask({ route, purpose: "reply" }),
  );
  valueOf(
    await sessionsFirst.beginAttempt(task.taskId, { attemptId: "attempt-persist" }),
  );

  await storage.close();
  storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const personasSecond = new PersonaService(storage, { now });
  const accountsSecond = new AccountService(storage, { now });
  const sessionsSecond = new SessionOwnershipService(storage, { now });

  assert.equal(
    valueOf(await personasSecond.getPersona("P")).displayName,
    "汐",
  );
  assert.equal(
    valueOf(await accountsSecond.getCurrentBinding("B1")).personaId,
    "P",
  );
  assert.equal(
    valueOf(await sessionsSecond.getRouteOwnership(route)).personaId,
    "P",
  );
  const state = valueOf(await sessionsSecond.getRouteState(route));
  assert.equal(state.bindingRev, 1);
  assert.deepEqual(state.shortHistory, [{ role: "user", text: "合成历史" }]);
  const persisted = valueOf(await sessionsSecond.getTask(task.taskId));
  assert.equal(persisted.state, "in_flight");
  const settled = valueOf(
    await sessionsSecond.settleAttempt(task.taskId, {
      attemptId: "attempt-persist",
      outcome: "unknown",
      receipt: null,
    }),
  );
  assert.equal(settled.personaId, "P");
  assert.equal(settled.outcome, "unknown");
});
