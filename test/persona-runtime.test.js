// Clotho v2 T07 PersonaRuntime 定向测试。
// 仅使用 T07/tmp 下的临时 SQLite、合成人格与合成账号，不接触真实 data/、
// 真实账号、网络或服务，不运行 git/npm。
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { AccountService } from "../src/identity/account-service.js";
import { IdentityContextService } from "../src/identity/context.js";
import { routeKey } from "../src/core/keys.js";
import { PersonaService } from "../src/persona/identity-service.js";
import { PersonaPublishService } from "../src/persona/publish-service.js";
import {
  PERSONA_RUNTIME_MODES,
  PERSONA_SOURCE_ACCOUNT_BINDING,
  PERSONA_SOURCE_LEGACY_GLOBAL,
  PersonaRuntime,
} from "../src/persona/runtime.js";
import { PersonaDraftService } from "../src/persona/studio/draft-service.js";
import { DRAFT_FIELD_PATHS } from "../src/persona/studio/package-format.js";
import { PersonaSnapshotService } from "../src/persona/studio/snapshot-service.js";
import { canRead, makeAccessContext } from "../src/security/access.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "20261215-clotho-v2-impl",
  "T07",
  "tmp",
);
const NOW = Date.UTC(2026, 11, 1, 0, 0, 0);
const SEQUENCE = { value: 0 };

function valueOf(result, label = "result") {
  assert.equal(
    result?.ok,
    true,
    `${label} 失败: ${result?.code ?? "UNKNOWN"}: ${result?.message ?? ""}`,
  );
  return result.value;
}

function expectFail(result, code) {
  assert.equal(result?.ok, false, `期望失败 ${code}`);
  assert.equal(result?.code, code);
  return result;
}

async function openFixture(t) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  SEQUENCE.value += 1;
  const dir = mkdtempSync(
    path.join(TEST_TMP_ROOT, `persona-runtime-${process.pid}-${SEQUENCE.value}-`),
  );
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const clock = { now: NOW };
  const storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const personaService = new PersonaService(storage, { now: () => clock.now });
  const accountService = new AccountService(storage, { now: () => clock.now });
  const drafts = new PersonaDraftService(storage, { now: () => clock.now });
  const snapshots = new PersonaSnapshotService(storage, { now: () => clock.now });
  const publish = new PersonaPublishService(storage, {
    now: () => clock.now,
    personaService,
    snapshotService: snapshots,
  });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, clock, storage, personaService, accountService, drafts, snapshots, publish };
}

async function createPublishedPersona(c, name) {
  SEQUENCE.value += 1;
  const draftId = `draft-${SEQUENCE.value}`;
  const created = valueOf(
    await c.drafts.createDraft({
      id: draftId,
      materials: [{ id: "m1", kind: "text", content: `素材：${name}` }],
    }),
    "createDraft",
  );
  assert.equal(created.fields.length, DRAFT_FIELD_PATHS.length);
  const edited = valueOf(
    await c.drafts.updateDraft(draftId, {
      expectedRev: created.draftRev,
      edits: [
        {
          path: "displayName",
          action: "edit",
          value: name,
          decision: "accepted",
        },
        {
          path: "sections.identity",
          action: "edit",
          value: `${name} 的合成身份描述`,
          decision: "accepted",
        },
        {
          path: "language",
          action: "edit",
          value: "zh",
          decision: "accepted",
        },
        {
          path: "behavior.humor",
          action: "edit",
          value: "medium",
          decision: "accepted",
        },
      ],
    }),
    "updateDraft",
  );
  valueOf(
    await c.drafts.approveDraft(draftId, { expectedRev: edited.draftRev }),
    "approveDraft",
  );
  const published = valueOf(
    await c.publish.publish({ draftId, expectedVersion: 0 }),
    "publish",
  );
  return { personaId: published.personaId, packageRev: published.packageRev };
}

function runtimeFor(fixture, options = {}) {
  return new PersonaRuntime({
    accountService: fixture.accountService,
    personaService: fixture.personaService,
    snapshotService: fixture.snapshots,
    getConfig: options.getConfig ?? (() => ({ persona: { runtimeMode: "strict" } })),
    legacyLoader: options.legacyLoader,
    warn: options.warn ?? null,
    mode: options.mode ?? null,
  });
}

const ROUTE = Object.freeze({
  platform: "qq",
  namespace: "default",
  botAccountId: "10001",
  conversationType: "private",
  conversationId: "u-1001",
});

test("默认配置显式声明兼容模式，且 legacy-global/strict 是仅有的运行时模式", () => {
  assert.equal(defaultConfig.persona.runtimeMode, "legacy-global");
  assert.deepEqual([...PERSONA_RUNTIME_MODES].sort(), ["legacy-global", "strict"]);
});

test("绑定账号解析冻结快照与版本元组，钉住校验按版本显式失败", async (t) => {
  const c = await openFixture(t);
  const p1 = await createPublishedPersona(c, "绑定汐");
  valueOf(
    await c.accountService.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: ROUTE.botAccountId,
    }),
    "registerAccount",
  );
  valueOf(
    await c.accountService.switchBinding("B1", 0, p1.personaId),
    "switchBinding",
  );

  const runtime = runtimeFor(c);
  const resolved = valueOf(
    await runtime.resolve({ accountId: "B1", routeId: null, purpose: "chat" }),
    "resolve binding",
  );
  assert.equal(resolved.personaSource, PERSONA_SOURCE_ACCOUNT_BINDING);
  assert.equal(resolved.bindingActive, true);
  assert.equal(resolved.personaId, p1.personaId);
  assert.equal(resolved.bindingRev, 1);
  assert.equal(resolved.packageRev, p1.packageRev);
  assert.equal(resolved.snapshot.name, "绑定汐");
  assert.equal(resolved.snapshot.id, p1.personaId);
  assert.equal(typeof resolved.snapshot.studio.packageId, "string");
  assert.ok(resolved.snapshot.studio.packageId.length > 0);
  assert.equal(resolved.snapshot.studio.revision, p1.packageRev);
  assert.deepEqual(Object.keys(resolved.version).sort(), [
    "accountId",
    "audienceRev",
    "bindingRev",
    "groupMappingRev",
    "identityRev",
    "packageRev",
    "permissionVersion",
    "personaId",
  ]);
  assert.equal(resolved.version.accountId, "B1");
  assert.equal(resolved.version.bindingRev, 1);
  assert.equal(resolved.version.packageRev, p1.packageRev);
  assert.equal(resolved.version.personaId, p1.personaId);
  // 结果、版本元组与快照全部冻结。
  for (const value of [
    resolved,
    resolved.version,
    resolved.snapshot,
    resolved.snapshot.studio,
    resolved.snapshot.sections,
  ]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.throws(() => {
    resolved.snapshot.name = "被改写";
  }, TypeError);

  // 受信 routeId 五元组同样能解析到账号与绑定。
  const byRoute = valueOf(
    await runtime.resolve({ accountId: null, routeId: routeKey(ROUTE), purpose: "chat" }),
    "resolve route",
  );
  assert.equal(byRoute.personaId, p1.personaId);
  assert.equal(byRoute.version.accountId, "B1");

  // 钉住一致的版本通过。
  const pinnedOk = valueOf(
    await runtime.resolve({
      accountId: "B1",
      routeId: null,
      purpose: "chat",
      pinned: {
        bindingRev: 1,
        packageRev: p1.packageRev,
        personaId: p1.personaId,
      },
    }),
    "resolve pinned ok",
  );
  assert.equal(pinnedOk.bindingRev, 1);

  // 绑定、包、人格任一版本不符都显式失败，不回退旧配置或默认人格。
  expectFail(
    await runtime.resolve({
      accountId: "B1",
      routeId: null,
      purpose: "chat",
      pinned: { bindingRev: 2 },
    }),
    "PERSONA_VERSION_MISMATCH",
  );
  expectFail(
    await runtime.resolve({
      accountId: "B1",
      routeId: null,
      purpose: "chat",
      pinned: { packageRev: p1.packageRev + 1 },
    }),
    "PERSONA_VERSION_MISMATCH",
  );
  expectFail(
    await runtime.resolve({
      accountId: "B1",
      routeId: null,
      purpose: "chat",
      pinned: { personaId: "another-persona" },
    }),
    "PERSONA_VERSION_MISMATCH",
  );

  // 非法/非可信 routeId 显式失败。
  expectFail(
    await runtime.resolve({ accountId: null, routeId: "not-a-route", purpose: "chat" }),
    "INVALID_ROUTE",
  );
});

test("换绑只影响下一回合：在途结果保持旧冻结快照，新解析使用新绑定", async (t) => {
  const c = await openFixture(t);
  const p1 = await createPublishedPersona(c, "旧汐");
  const p2 = await createPublishedPersona(c, "新汐");
  valueOf(
    await c.accountService.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: ROUTE.botAccountId,
    }),
    "registerAccount",
  );
  valueOf(await c.accountService.switchBinding("B1", 0, p1.personaId), "bind p1");

  const runtime = runtimeFor(c);
  const inFlight = valueOf(
    await runtime.resolve({ accountId: "B1", routeId: null, purpose: "chat" }),
    "in-flight resolve",
  );
  assert.equal(inFlight.personaId, p1.personaId);
  assert.equal(inFlight.snapshot.name, "旧汐");

  valueOf(
    await c.accountService.switchBinding("B1", 1, p2.personaId),
    "rebind p2",
  );

  // 在途快照不被换绑影响。
  assert.equal(inFlight.personaId, p1.personaId);
  assert.equal(inFlight.bindingRev, 1);
  assert.equal(inFlight.snapshot.name, "旧汐");
  assert.equal(Object.isFrozen(inFlight.snapshot), true);

  // 下一回合解析得到新绑定与版本。
  const nextTurn = valueOf(
    await runtime.resolve({ accountId: "B1", routeId: null, purpose: "chat" }),
    "next-turn resolve",
  );
  assert.equal(nextTurn.personaId, p2.personaId);
  assert.equal(nextTurn.bindingRev, 2);
  assert.equal(nextTurn.personaSource, PERSONA_SOURCE_ACCOUNT_BINDING);
  assert.equal(nextTurn.snapshot.name, "新汐");

  // 用旧绑定版本钉住的新解析必须失败。
  expectFail(
    await runtime.resolve({
      accountId: "B1",
      routeId: null,
      purpose: "chat",
      pinned: { bindingRev: 1 },
    }),
    "PERSONA_VERSION_MISMATCH",
  );
});

test("无绑定默认拒绝；只有显式 legacy-global 兼容模式返回带标记快照且不写库", async (t) => {
  const c = await openFixture(t);
  valueOf(
    await c.accountService.registerAccount({
      id: "B2",
      platform: "qq",
      namespace: "default",
      nativeId: ROUTE.botAccountId,
    }),
    "registerAccount",
  );
  const bindingRow = () =>
    c.storage.main
      .prepare("SELECT COUNT(*) AS count FROM account_bindings")
      .get().count;
  const beforeRows = bindingRow();

  // 配置明确 strict：无绑定显式失败。
  const strictRuntime = runtimeFor(c, {
    getConfig: () => ({ persona: { runtimeMode: "strict" } }),
  });
  expectFail(
    await strictRuntime.resolve({ accountId: "B2", routeId: null, purpose: "chat" }),
    "BINDING_REQUIRED",
  );

  // 缺失 runtimeMode（无兼容开关）也不能静默选默认。
  const noSwitchRuntime = runtimeFor(c, {
    getConfig: () => ({ persona: {} }),
  });
  expectFail(
    await noSwitchRuntime.resolve({ accountId: "B2", routeId: null, purpose: "chat" }),
    "BINDING_REQUIRED",
  );

  // 非法开关值显式失败。
  const badConfigRuntime = runtimeFor(c, {
    getConfig: () => ({ persona: { runtimeMode: "loose" } }),
  });
  expectFail(
    await badConfigRuntime.resolve({ accountId: "B2", routeId: null, purpose: "chat" }),
    "INVALID_CONFIG",
  );

  // 显式 legacy-global：带 legacy-global 标记，走旧 loader，不写库、不改配置。
  const warnings = [];
  const legacyCalls = [];
  const legacySnapshot = Object.freeze({
    id: "fallback/xi",
    personaId: "fallback/xi",
    name: "汐",
    systemPrompt: "旧配置系统提示词",
    preferences: ["旧偏好"],
    opinions: ["旧观点"],
    firstContactTemplates: { friend: ["旧初见"], group: ["旧群初见"] },
    goodnightTemplates: ["旧晚安"],
    studio: Object.freeze({ packageId: "fallback/xi", revision: 1 }),
  });
  const config = Object.freeze({ persona: Object.freeze({ runtimeMode: "legacy-global" }) });
  const legacyRuntime = runtimeFor(c, {
    getConfig: () => config,
    warn: (message) => warnings.push(message),
    legacyLoader: (input) => {
      legacyCalls.push(input);
      return legacySnapshot;
    },
  });
  const legacy = valueOf(
    await legacyRuntime.resolve({ accountId: "B2", routeId: null, purpose: "chat" }),
    "legacy resolve",
  );
  assert.equal(legacy.personaSource, PERSONA_SOURCE_LEGACY_GLOBAL);
  assert.equal(legacy.bindingActive, false);
  assert.equal(legacy.bindingRev, null);
  assert.equal(legacy.version.bindingRev, null);
  assert.equal(legacy.version.accountId, "B2");
  assert.equal(legacy.snapshot, legacySnapshot);
  assert.equal(Object.isFrozen(legacy), true);
  assert.equal(Object.isFrozen(legacy.version), true);
  assert.match(legacy.warning, /legacy-global/);
  assert.equal(legacyCalls.length, 1);
  assert.equal(legacyCalls[0].config, config);
  assert.equal(warnings.length >= 1, true);
  // 兼容模式下钉住绑定版本也不能伪造有效绑定。
  expectFail(
    await legacyRuntime.resolve({
      accountId: "B2",
      routeId: null,
      purpose: "chat",
      pinned: { bindingRev: 1 },
    }),
    "PERSONA_VERSION_MISMATCH",
  );
  // 未注册账号在 strict 下按 ACCOUNT_NOT_FOUND 显式失败；legacy-global 下才回退旧快照。
  expectFail(
    await strictRuntime.resolve({ accountId: "missing", routeId: null, purpose: "chat" }),
    "ACCOUNT_NOT_FOUND",
  );
  const legacyMissing = valueOf(
    await legacyRuntime.resolve({ accountId: "missing", routeId: null, purpose: "chat" }),
    "legacy missing account",
  );
  assert.equal(legacyMissing.personaSource, PERSONA_SOURCE_LEGACY_GLOBAL);
  assert.equal(bindingRow(), beforeRows);
  assert.deepEqual(config, { persona: { runtimeMode: "legacy-global" } });
});

test("AccessContext 可携带受信 persona 且不改变读写权限判断", async (t) => {
  const c = await openFixture(t);
  const p1 = await createPublishedPersona(c, "权限汐");
  valueOf(
    await c.accountService.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: ROUTE.botAccountId,
    }),
    "registerAccount",
  );
  valueOf(await c.accountService.switchBinding("B1", 0, p1.personaId), "bind");
  const resolved = valueOf(
    await runtimeFor(c).resolve({ accountId: "B1", routeId: null, purpose: "chat" }),
    "resolve",
  );
  const persona = Object.freeze({
    personaId: resolved.personaId,
    bindingRev: resolved.bindingRev,
    packageRev: resolved.packageRev,
    bindingActive: resolved.bindingActive,
    personaSource: resolved.personaSource,
    snapshot: resolved.snapshot,
  });
  const base = {
    actor: { identityId: "identity-1", linkId: null, refs: [] },
    route: ROUTE,
    purpose: "chat",
    identityVersion: 1,
    permissionVersion: 1,
  };
  const withoutPersona = makeAccessContext(base);
  const withPersona = makeAccessContext({ ...base, persona });
  assert.equal(withPersona.persona.personaSource, PERSONA_SOURCE_ACCOUNT_BINDING);
  assert.equal(withPersona.persona.snapshot, resolved.snapshot);
  assert.equal(Object.isFrozen(withPersona.persona), true);
  assert.equal(withPersona.persona.bindingRev, 1);
  // 01 ContextSnapshot 契约：也接受原始冻结人格快照并保留同一引用。
  const withRawSnapshot = makeAccessContext({
    ...base,
    persona: resolved.snapshot,
  });
  assert.equal(withRawSnapshot.persona, resolved.snapshot);
  assert.equal(Object.isFrozen(withRawSnapshot.persona), true);

  // 同一条记录在带/不带 persona 的 AccessContext 下权限结果完全一致。
  const ownRecord = {
    source: { status: "active", kind: "platform" },
    audience: { kind: "private", routeIds: [routeKey(ROUTE)] },
    identityVersion: 1,
    permissionVersion: 1,
  };
  const foreignRecord = {
    ...ownRecord,
    audience: { kind: "private", routeIds: ["other-route"] },
  };
  const groupRecord = {
    ...ownRecord,
    audience: { kind: "group", groupId: "g-1" },
  };
  for (const record of [ownRecord, foreignRecord, groupRecord]) {
    assert.equal(canRead(withPersona, record), canRead(withoutPersona, record));
  }
  assert.equal(canRead(withPersona, ownRecord), true);
  assert.equal(canRead(withPersona, foreignRecord), false);
  assert.equal(canRead(withPersona, groupRecord), false);

  // 非法 persona 形状被拒绝，legacy-global 不允许伪造 bindingRev。
  assert.throws(
    () =>
      makeAccessContext({
        ...base,
        persona: { ...persona, personaSource: "legacy-global" },
      }),
    TypeError,
  );
  assert.throws(
    () =>
      makeAccessContext({
        ...base,
        persona: { ...persona, snapshot: null },
      }),
    TypeError,
  );
});

test("IdentityContext 返回兼容旧字段的版本元组", async (t) => {
  const c = await openFixture(t);
  const p1 = await createPublishedPersona(c, "上下文汐");
  valueOf(
    await c.accountService.registerAccount({
      id: "B1",
      platform: "qq",
      namespace: "default",
      nativeId: ROUTE.botAccountId,
    }),
    "registerAccount",
  );
  valueOf(await c.accountService.switchBinding("B1", 0, p1.personaId), "bind");

  const context = new IdentityContextService({
    identityService: {
      resolve: async () => ({
        ok: true,
        value: { linkId: null, identityId: "identity-1", identityVersion: 1 },
      }),
    },
    personaService: c.personaService,
    accountService: c.accountService,
    sessionService: {
      resolveGroup: async () => ({
        ok: true,
        value: {
          groupId: null,
          groupKey: null,
          mapped: false,
          mappingRev: null,
        },
      }),
    },
  });
  const resolved = valueOf(
    await context.resolve({
      route: ROUTE,
      actorRef: { platform: "qq", nativeId: "u-1001" },
      purpose: "chat",
      permissionVersion: 1,
    }),
    "identity context resolve",
  );
  // 既有返回字段保留。
  assert.equal(resolved.accountId, "B1");
  assert.equal(resolved.personaId, p1.personaId);
  assert.equal(resolved.packageRev, p1.packageRev);
  assert.equal(resolved.bindingRev, 1);
  assert.equal(resolved.bindingActive, true);
  assert.equal(resolved.actorLinkId, null);
  assert.equal(resolved.identityId, "identity-1");
  assert.equal(resolved.identityRev, 1);
  assert.equal(resolved.routeId, routeKey(ROUTE));
  assert.equal(resolved.audienceRev, 0);
  assert.equal(resolved.permissionVersion, 1);
  // 新增版本元组，冻结且字段齐全。
  assert.deepEqual(Object.keys(resolved.version).sort(), [
    "accountId",
    "audienceRev",
    "bindingRev",
    "groupMappingRev",
    "identityRev",
    "packageRev",
    "permissionVersion",
    "personaId",
  ]);
  assert.equal(resolved.version.accountId, "B1");
  assert.equal(resolved.version.bindingRev, 1);
  assert.equal(resolved.version.personaId, p1.personaId);
  assert.equal(resolved.version.packageRev, p1.packageRev);
  assert.equal(resolved.version.identityRev, 1);
  assert.equal(resolved.version.audienceRev, 0);
  assert.equal(resolved.version.groupMappingRev, null);
  assert.equal(resolved.version.permissionVersion, 1);
  assert.equal(Object.isFrozen(resolved.version), true);
});

test("三处主动场景的 getPersona 调用携带受信 route/account 上下文而非模型正文", () => {
  const files = {
    firstContact: "../src/hub/scenarios/first-contact.js",
    groupParticipation: "../src/hub/scenarios/group-participation.js",
    goodnight: "../src/hub/scenarios/goodnight.js",
  };
  for (const [label, relative] of Object.entries(files)) {
    const source = readFileSync(
      path.resolve(import.meta.dirname, relative),
      "utf8",
    );
    assert.match(source, /#getPersona\(\{/, `${label} 必须给 getPersona 传受信上下文`);
    assert.match(source, /routeId:/, `${label} 必须传 routeId`);
    assert.match(source, /purpose: "(first_contact|group_participation|goodnight)"/, `${label} 必须声明固定 purpose`);
  }
  // index 中三处场景都使用统一 runtime provider，而不是旧 config-loader 闭包。
  const indexSource = readFileSync(
    path.resolve(import.meta.dirname, "../src/index.js"),
    "utf8",
  );
  assert.equal((indexSource.match(/getPersona: resolveScenarioPersona/g) ?? []).length, 3);
  assert.equal(indexSource.includes("getPersona: () =>"), false);
  assert.equal(indexSource.includes("loadPersonaSnapshot({"), false);
});
