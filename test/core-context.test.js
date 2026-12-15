import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTEXT_SCHEMA_VERSION,
  assertContextSnapshot,
  composeContextSnapshot,
  contextVersions,
} from "../src/core/context.js";
import { routeKey } from "../src/core/keys.js";
import { createRuntimeContext } from "../src/hub/runtime-context.js";
import { makeAccessContext } from "../src/security/access.js";

function makeRoute(overrides = {}) {
  return {
    platform: "onebot",
    namespace: "default",
    botAccountId: "10001",
    conversationType: "private",
    conversationId: "20002",
    ...overrides,
  };
}

function makeAccount(overrides = {}) {
  return {
    accountId: "account-bot-1",
    platform: "onebot",
    namespace: "default",
    nativeId: "10001",
    displayName: "Bot",
    connectionInstanceId: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function makeIdentityContext(route, account, overrides = {}) {
  const isGroup = route.conversationType === "group";
  return Object.freeze({
    personaId: "persona-1",
    packageRev: 7,
    accountId: account.accountId,
    bindingRev: 1,
    bindingActive: true,
    actorLinkId: "link-1",
    identityId: "identity-1",
    identityRev: 3,
    groupId: isGroup ? "group-1" : null,
    groupKey: isGroup ? "group-key" : null,
    groupMapped: isGroup,
    groupMappingRev: isGroup ? 2 : null,
    routeId: routeKey(route),
    purpose: "chat",
    audienceRev: 0,
    sourceRefs: Object.freeze([Object.freeze({ key: "source-1", version: 1 })]),
    snapshot: Object.freeze({
      personaId: "persona-1",
      packageRev: 7,
      active: true,
    }),
    ...overrides,
  });
}

function makeAccess(route, overrides = {}) {
  return makeAccessContext({
    actor: {
      identityId: "identity-1",
      linkId: "link-1",
      refs: [
        {
          platform: route.platform,
          namespace: route.namespace,
          externalId: "20002",
        },
      ],
    },
    route,
    purpose: "chat",
    identityVersion: 3,
    permissionVersion: 5,
    sharedRouteIds: [],
    postKey: null,
    ...overrides,
  });
}

function makeRuntime(route, overrides = {}) {
  return createRuntimeContext({
    route,
    routeId: routeKey(route),
    bucket: "passive",
    source: "event",
    actionId: "action-1",
    turnId: "turn-1",
    inputVersion: 2,
    accessVersion: 4,
    ...overrides,
  });
}

function makeInput(route = makeRoute(), overrides = {}) {
  const account = "account" in overrides ? overrides.account : makeAccount();
  const identityContext =
    "identityContext" in overrides
      ? overrides.identityContext
      : makeIdentityContext(route, account ?? makeAccount());
  const accessContext =
    "accessContext" in overrides ? overrides.accessContext : makeAccess(route);
  const runtime = "runtime" in overrides ? overrides.runtime : makeRuntime(route);
  const input = { route, account, identityContext, accessContext, runtime };
  if ("compat" in overrides) input.compat = overrides.compat;
  return input;
}

function expectFail(input, code) {
  const result = composeContextSnapshot(input);
  assert.equal(result.ok, false);
  assert.equal(result.code, code);
  assert.equal("value" in result, false);
  return result;
}

const BASE_VERSIONS = {
  schemaVersion: 1,
  inputVersion: 2,
  accessVersion: 4,
  identityVersion: 3,
  permissionVersion: 5,
  bindingRev: 1,
  packageRev: 7,
  audienceRev: 0,
  groupMappingRev: null,
  identityRev: 3,
};

test("composeContextSnapshot 组装一致快照并冻结版本元组", () => {
  const route = makeRoute();
  const input = makeInput(route);
  const result = composeContextSnapshot(input);
  assert.equal(result.ok, true, result.message);
  const snapshot = result.value;

  assert.equal(snapshot.schemaVersion, CONTEXT_SCHEMA_VERSION);
  assert.equal(snapshot.schemaVersion, 1);
  assert.match(snapshot.contextId, /^ctx_[0-9a-f]{32}$/);
  assert.deepEqual(snapshot.route, route);
  assert.equal(snapshot.routeId, routeKey(route));
  assert.deepEqual(snapshot.account, makeAccount());
  assert.deepEqual(snapshot.identity, {
    identityId: "identity-1",
    linkId: "link-1",
    identityRev: 3,
    refs: [{ platform: "onebot", namespace: "default", externalId: "20002" }],
  });
  assert.equal(snapshot.group, null);
  assert.equal(snapshot.persona.personaId, "persona-1");
  assert.equal(snapshot.persona.packageRev, 7);
  assert.equal(snapshot.persona.bindingRev, 1);
  assert.equal(snapshot.persona.bindingActive, true);
  assert.equal(snapshot.persona.personaSource, "account-binding");
  assert.equal(snapshot.persona.snapshot, input.identityContext.snapshot);
  assert.equal(snapshot.access, input.accessContext);
  assert.equal(snapshot.purpose, "chat");
  assert.equal(snapshot.audienceRev, 0);
  assert.deepEqual(snapshot.sourceRefs, [{ key: "source-1", version: 1 }]);
  assert.deepEqual(snapshot.versions, BASE_VERSIONS);
  assert.deepEqual(snapshot.runtime, {
    bucket: "passive",
    source: "event",
    actionId: "action-1",
    turnId: "turn-1",
    debugToken: null,
    ignoreCost: false,
    inputVersion: 2,
    accessVersion: 4,
  });
  assert.deepEqual(snapshot.compat, {
    legacy: false,
    personaSource: "account-binding",
  });

  assert.equal(Object.isFrozen(snapshot), true);
  for (const part of [
    snapshot.route,
    snapshot.account,
    snapshot.identity,
    snapshot.persona,
    snapshot.versions,
    snapshot.sourceRefs,
    snapshot.runtime,
    snapshot.compat,
  ]) {
    assert.equal(Object.isFrozen(part), true);
  }
  assert.equal(Object.isFrozen(snapshot.sourceRefs[0]), true);
  assert.doesNotThrow(() => assertContextSnapshot(snapshot));

  const versions = contextVersions(snapshot);
  assert.deepEqual(versions, BASE_VERSIONS);
  assert.equal(Object.isFrozen(versions), true);
  assert.notEqual(versions, snapshot.versions);
  assert.throws(() => contextVersions(null), TypeError);
  assert.throws(() => contextVersions({}), TypeError);
});

test("仅按契约五字段输入时用受信 route 与 accountId 投影账号", () => {
  const route = makeRoute();
  const input = makeInput(route);
  delete input.account;
  const result = composeContextSnapshot(input);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.value.account, {
    accountId: "account-bot-1",
    platform: "onebot",
    namespace: "default",
    nativeId: "10001",
    displayName: null,
    connectionInstanceId: null,
    createdAt: null,
    updatedAt: null,
  });
  assert.deepEqual(Object.keys(input).sort(), [
    "accessContext",
    "identityContext",
    "route",
    "runtime",
  ]);
  assert.doesNotThrow(() => assertContextSnapshot(result.value));
});

test("群路由携带已解析的群映射并进入版本元组", () => {
  const route = makeRoute({
    conversationType: "group",
    conversationId: "group-chat",
  });
  const input = makeInput(route);
  const result = composeContextSnapshot(input);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.value.group, {
    groupId: "group-1",
    groupKey: "group-key",
    groupMapped: true,
    groupMappingRev: 2,
  });
  assert.equal(Object.isFrozen(result.value.group), true);
  assert.equal(result.value.versions.groupMappingRev, 2);
  assert.doesNotThrow(() => assertContextSnapshot(result.value));

  const unmappedContext = makeIdentityContext(route, makeAccount(), {
    groupId: null,
    groupKey: "group-key",
    groupMapped: false,
    groupMappingRev: null,
  });
  const unmapped = composeContextSnapshot(
    makeInput(route, { identityContext: unmappedContext }),
  );
  assert.equal(unmapped.ok, true, unmapped.message);
  assert.deepEqual(unmapped.value.group, {
    groupId: null,
    groupKey: "group-key",
    groupMapped: false,
    groupMappingRev: null,
  });
  assert.equal(unmapped.value.versions.groupMappingRev, null);
});

test("route 与 account 不一致时拒绝且不生成快照", () => {
  const route = makeRoute();
  for (const account of [
    makeAccount({ nativeId: "99999" }),
    makeAccount({ platform: "qq" }),
    makeAccount({ namespace: "other" }),
  ]) {
    const result = expectFail(
      makeInput(route, { account }),
      "ROUTE_ACCOUNT_MISMATCH",
    );
    assert.equal(result.retryable, false);
  }
});

test("缺账号与缺有效绑定返回明确拒绝码", () => {
  const route = makeRoute();
  expectFail(makeInput(route, { account: null }), "ACCOUNT_NOT_FOUND");
  const withoutAccountId = {
    route,
    identityContext: makeIdentityContext(route, makeAccount(), {
      accountId: "",
    }),
    accessContext: makeAccess(route),
    runtime: makeRuntime(route),
  };
  expectFail(withoutAccountId, "ACCOUNT_NOT_FOUND");

  const unbound = makeIdentityContext(route, makeAccount(), {
    bindingRev: null,
  });
  expectFail(
    makeInput(route, {
      identityContext: unbound,
      compat: { personaSource: "account-binding" },
    }),
    "BINDING_REQUIRED",
  );
  expectFail(
    makeInput(route, {
      identityContext: unbound,
      compat: { legacy: false },
    }),
    "CONTEXT_INCONSISTENT",
  );
});

test("legacy-global 必须显式标注且不得伪造账号绑定", () => {
  const route = makeRoute();
  const unbound = makeIdentityContext(route, makeAccount(), {
    bindingRev: null,
  });
  for (const compat of [
    undefined,
    { legacy: true, personaSource: "legacy-global" },
  ]) {
    const input = makeInput(route, { identityContext: unbound });
    if (compat !== undefined) input.compat = compat;
    const result = composeContextSnapshot(input);
    assert.equal(result.ok, true, result.message);
    assert.equal(result.value.persona.bindingRev, null);
    assert.equal(result.value.persona.personaSource, "legacy-global");
    assert.deepEqual(result.value.compat, {
      legacy: true,
      personaSource: "legacy-global",
    });
    assert.equal(result.value.versions.bindingRev, null);
    assert.doesNotThrow(() => assertContextSnapshot(result.value));
  }

  const bound = makeIdentityContext(route, makeAccount());
  for (const compat of [
    { legacy: true, personaSource: "legacy-global" },
    { legacy: true },
  ]) {
    expectFail(
      makeInput(route, { identityContext: bound, compat }),
      "CONTEXT_INCONSISTENT",
    );
  }
});

test("context 内部不一致会被拒绝", () => {
  const route = makeRoute();
  const otherRoute = makeRoute({ conversationId: "20003" });

  expectFail(
    makeInput(route, {
      identityContext: makeIdentityContext(route, makeAccount(), {
        routeId: routeKey(otherRoute),
      }),
    }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, {
      identityContext: makeIdentityContext(route, makeAccount(), {
        accountId: "account-other",
      }),
    }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, { accessContext: makeAccess(otherRoute) }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, {
      accessContext: makeAccess(route, { purpose: "recall" }),
    }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, {
      accessContext: makeAccess(route, {
        actor: {
          identityId: "identity-2",
          linkId: "link-1",
          refs: [],
        },
      }),
    }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, {
      accessContext: makeAccess(route, {
        actor: {
          identityId: "identity-1",
          linkId: "link-2",
          refs: [],
        },
      }),
    }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, {
      runtime: makeRuntime(route, { routeId: routeKey(otherRoute) }),
    }),
    "CONTEXT_INCONSISTENT",
  );
  expectFail(
    makeInput(route, {
      identityContext: makeIdentityContext(route, makeAccount(), {
        groupId: "group-1",
        groupKey: "group-key",
        groupMapped: true,
        groupMappingRev: 1,
      }),
    }),
    "CONTEXT_INCONSISTENT",
  );
});

test("access.persona 只有与人格快照为同一冻结对象时才接受", () => {
  const route = makeRoute();
  const identityContext = makeIdentityContext(route, makeAccount());
  const baseAccess = makeAccess(route);
  const sameAccess = Object.freeze({
    ...baseAccess,
    persona: identityContext.snapshot,
  });
  const accepted = composeContextSnapshot(
    makeInput(route, { identityContext, accessContext: sameAccess }),
  );
  assert.equal(accepted.ok, true, accepted.message);
  assert.equal(accepted.value.access.persona, accepted.value.persona.snapshot);
  assert.doesNotThrow(() => assertContextSnapshot(accepted.value));

  const otherAccess = Object.freeze({
    ...baseAccess,
    persona: Object.freeze({ personaId: "other" }),
  });
  expectFail(
    makeInput(route, { identityContext, accessContext: otherAccess }),
    "CONTEXT_INCONSISTENT",
  );
});

test("purpose 仅接受现有 5 值", () => {
  const route = makeRoute();
  for (const purpose of ["chat", "recall", "memory", "media_prompt", "admin_audit"]) {
    const identityContext = makeIdentityContext(route, makeAccount(), {
      purpose,
    });
    const accessContext = makeAccess(route, { purpose });
    const result = composeContextSnapshot(
      makeInput(route, { identityContext, accessContext }),
    );
    assert.equal(result.ok, true, `${purpose}: ${result.message}`);
    assert.equal(result.value.purpose, purpose);
    assert.equal(result.value.access.purpose, purpose);
  }

  expectFail(
    makeInput(route, {
      identityContext: makeIdentityContext(route, makeAccount(), {
        purpose: "system_admin",
      }),
    }),
    "INVALID_PURPOSE",
  );
  const invalidAccess = Object.freeze({
    ...makeAccess(route),
    purpose: "system_admin",
  });
  expectFail(
    makeInput(route, { accessContext: invalidAccess }),
    "INVALID_PURPOSE",
  );
});

test("sourceRefs 与版本元组逐项一致", () => {
  const route = makeRoute();
  const identityContext = makeIdentityContext(route, makeAccount(), {
    sourceRefs: [
      { key: "source-a", version: 0 },
      { key: "source-b", version: 5 },
    ],
    audienceRev: 6,
  });
  const accessContext = makeAccess(route, {
    identityVersion: 9,
    permissionVersion: 11,
  });
  const runtime = makeRuntime(route, { inputVersion: 12, accessVersion: 13 });
  const result = composeContextSnapshot(
    makeInput(route, { identityContext, accessContext, runtime }),
  );
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.value.sourceRefs, [
    { key: "source-a", version: 0 },
    { key: "source-b", version: 5 },
  ]);
  assert.equal(Object.isFrozen(result.value.sourceRefs[0]), true);
  assert.deepEqual(result.value.versions, {
    schemaVersion: 1,
    inputVersion: 12,
    accessVersion: 13,
    identityVersion: 9,
    permissionVersion: 11,
    bindingRev: 1,
    packageRev: 7,
    audienceRev: 6,
    groupMappingRev: null,
    identityRev: 3,
  });
  assert.deepEqual(contextVersions(result.value), result.value.versions);

  for (const sourceRefs of [
    [{ key: "", version: 1 }],
    [{ key: "source-x", version: -1 }],
    "not-array",
  ]) {
    expectFail(
      makeInput(route, {
        identityContext: makeIdentityContext(route, makeAccount(), {
          sourceRefs,
        }),
      }),
      "INVALID_CONTEXT",
    );
  }
  expectFail(
    makeInput(route, { identityContext: makeIdentityContext(route, makeAccount(), { audienceRev: -1 }) }),
    "INVALID_CONTEXT",
  );
  expectFail(
    makeInput(route, { runtime: makeRuntime(route, { inputVersion: -1 }) }),
    "INVALID_CONTEXT",
  );
  expectFail(
    makeInput(route, {
      runtime: Object.freeze({ ...makeRuntime(route), accessVersion: 1.5 }),
    }),
    "INVALID_CONTEXT",
  );
});

test("重复组装结果确定且无输入副作用", () => {
  const route = makeRoute();
  const input = makeInput(route);
  const before = JSON.stringify(input);
  const first = composeContextSnapshot(input);
  const second = composeContextSnapshot(input);
  assert.equal(first.ok, true, first.message);
  assert.equal(second.ok, true, second.message);
  assert.deepEqual(first.value, second.value);
  assert.equal(first.value.contextId, second.value.contextId);
  assert.notEqual(first.value, second.value);
  assert.notEqual(first.value.sourceRefs, second.value.sourceRefs);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(Object.keys(input).sort(), [
    "accessContext",
    "account",
    "identityContext",
    "route",
    "runtime",
  ]);
});

test("assertContextSnapshot 拒绝篡改、未冻结与契约类型错误", () => {
  const snapshot = composeContextSnapshot(makeInput()).value;
  assert.doesNotThrow(() => assertContextSnapshot(snapshot));
  assert.throws(() => assertContextSnapshot(null), TypeError);
  assert.throws(() => assertContextSnapshot({ ...snapshot }), TypeError);
  assert.throws(
    () => assertContextSnapshot(Object.freeze({ ...snapshot, schemaVersion: 2 })),
    TypeError,
  );
  assert.throws(
    () => assertContextSnapshot(Object.freeze({ ...snapshot, routeId: "other" })),
    TypeError,
  );
  assert.throws(
    () => assertContextSnapshot(Object.freeze({ ...snapshot, purpose: "recall" })),
    TypeError,
  );
  assert.throws(
    () =>
      assertContextSnapshot(
        Object.freeze({
          ...snapshot,
          versions: Object.freeze({
            ...snapshot.versions,
            permissionVersion: 999,
          }),
        }),
      ),
    TypeError,
  );
  assert.throws(
    () =>
      assertContextSnapshot(
        Object.freeze({
          ...snapshot,
          compat: Object.freeze({
            legacy: true,
            personaSource: "account-binding",
          }),
        }),
      ),
    TypeError,
  );
  assert.throws(
    () =>
      assertContextSnapshot(
        Object.freeze({
          ...snapshot,
          access: Object.freeze({ ...snapshot.access, purpose: "recall" }),
        }),
      ),
    TypeError,
  );
});

test("actor:null 的系统事件分支保持显式空身份", () => {
  const route = makeRoute();
  const account = makeAccount();
  const identityContext = makeIdentityContext(route, account, {
    actorLinkId: null,
    identityId: null,
    identityRev: null,
  });
  const baseAccess = makeAccess(route);
  const accessContext = Object.freeze({
    ...baseAccess,
    actor: Object.freeze({
      identityId: null,
      linkId: null,
      refs: Object.freeze([]),
    }),
  });
  const result = composeContextSnapshot(
    makeInput(route, { account, identityContext, accessContext }),
  );
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(result.value.identity, {
    identityId: null,
    linkId: null,
    identityRev: null,
    refs: [],
  });
  assert.equal(result.value.versions.identityRev, null);
  assert.doesNotThrow(() => assertContextSnapshot(result.value));
});

test("无效输入与结构错误明确拒绝", () => {
  assert.equal(composeContextSnapshot(null).code, "INVALID_CONTEXT");
  assert.equal(composeContextSnapshot({}).code, "INVALID_CONTEXT");
  const validRoute = makeRoute();
  const invalidRouteInput = {
    route: makeRoute({ botAccountId: 10001 }),
    identityContext: makeIdentityContext(validRoute, makeAccount()),
    accessContext: makeAccess(validRoute),
    runtime: makeRuntime(validRoute),
  };
  assert.equal(
    composeContextSnapshot(invalidRouteInput).code,
    "INVALID_ROUTE",
  );
  assert.equal(
    composeContextSnapshot(makeInput(makeRoute(), { identityContext: null })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    composeContextSnapshot(makeInput(makeRoute(), { accessContext: "bad" })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    composeContextSnapshot(makeInput(makeRoute(), { runtime: null })).code,
    "INVALID_CONTEXT",
  );
  assert.equal(
    composeContextSnapshot(
      makeInput(makeRoute(), { account: makeAccount({ accountId: "" }) }),
    ).code,
    "INVALID_CONTEXT",
  );
  const groupRoute = makeRoute({
    conversationType: "group",
    conversationId: "group-chat",
  });
  assert.equal(
    composeContextSnapshot(
      makeInput(groupRoute, {
        identityContext: makeIdentityContext(groupRoute, makeAccount(), {
          groupKey: null,
        }),
      }),
    ).code,
    "INVALID_CONTEXT",
  );
});
