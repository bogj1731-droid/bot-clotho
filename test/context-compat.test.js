import assert from "node:assert/strict";
import test from "node:test";

import {
  legacyAccessFields,
  legacyEventToContextInput,
  legacyPersonaProvenance,
} from "../src/compat/context.js";
import { composeContextSnapshot } from "../src/core/context.js";
import { identityKey, routeKey } from "../src/core/keys.js";
import { createRuntimeContext } from "../src/hub/runtime-context.js";
import { makeAccessContext } from "../src/security/access.js";

const BASE_TIME = Date.UTC(2026, 11, 15, 12, 0, 0);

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

function makeAccount() {
  return {
    accountId: "account-bot-1",
    platform: "onebot",
    namespace: "default",
    nativeId: "10001",
    displayName: "Bot",
    connectionInstanceId: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
}

function makeEvent(route, overrides = {}) {
  return {
    route,
    platformEventId: "message-1",
    kind: "message",
    direction: "in",
    senderId: "20002",
    text: "旧账本消息",
    segments: [],
    occurredAt: BASE_TIME,
    receivedAt: BASE_TIME + 1000,
    originalTimestamp: null,
    replyToKey: null,
    epoch: "epoch-1",
    sequence: 1,
    metadata: {},
    ...overrides,
  };
}

function makeSnapshot({ route = makeRoute(), legacy = false } = {}) {
  const account = makeAccount();
  const identityContext = Object.freeze({
    personaId: "persona-1",
    packageRev: 7,
    accountId: account.accountId,
    bindingRev: legacy ? null : 1,
    bindingActive: true,
    actorLinkId: "link-1",
    identityId: "identity-1",
    identityRev: 3,
    groupId: null,
    groupKey: null,
    groupMapped: false,
    groupMappingRev: null,
    routeId: routeKey(route),
    purpose: "chat",
    audienceRev: 0,
    sourceRefs: Object.freeze([Object.freeze({ key: "source-1", version: 1 })]),
    snapshot: Object.freeze({
      personaId: "persona-1",
      packageRev: 7,
      active: true,
    }),
  });
  const accessContext = makeAccessContext({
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
  });
  const runtime = createRuntimeContext({
    route,
    routeId: routeKey(route),
    bucket: "passive",
    source: "event",
    inputVersion: 2,
    accessVersion: 4,
  });
  const input = { route, account, identityContext, accessContext, runtime };
  if (legacy) {
    input.compat = { legacy: true, personaSource: "legacy-global" };
  }
  const result = composeContextSnapshot(input);
  assert.equal(result.ok, true, result.message);
  return result.value;
}

test("legacyEventToContextInput 只映射旧事件且不合成身份", () => {
  const route = makeRoute();
  const event = makeEvent(route);
  const before = JSON.stringify(event);
  const mapped = legacyEventToContextInput(event);

  assert.deepEqual(mapped.route, route);
  assert.notEqual(mapped.route, event.route);
  assert.equal(mapped.routeId, routeKey(route));
  assert.deepEqual(JSON.parse(mapped.routeId), [
    "onebot",
    "default",
    "10001",
    "private",
    "20002",
  ]);
  assert.deepEqual(mapped.actorRef, {
    platform: "onebot",
    namespace: "default",
    externalId: "20002",
  });
  assert.equal(
    identityKey(mapped.actorRef),
    identityKey({
      platform: "onebot",
      namespace: "default",
      externalId: "20002",
    }),
  );
  assert.equal(Object.isFrozen(mapped), true);
  assert.equal(Object.isFrozen(mapped.route), true);
  assert.equal(Object.isFrozen(mapped.actorRef), true);
  assert.deepEqual(Object.keys(mapped).sort(), ["actorRef", "route", "routeId"]);
  assert.equal("identityId" in mapped, false);
  assert.equal(JSON.stringify(event), before);
});

test("legacyEventToContextInput 缺少 sender 时返回 null", () => {
  const route = makeRoute();
  const mapped = legacyEventToContextInput(
    makeEvent(route, { senderId: null }),
  );
  assert.equal(mapped.actorRef, null);
  assert.deepEqual(Object.keys(mapped).sort(), ["actorRef", "route", "routeId"]);
  assert.equal(mapped.routeId, routeKey(route));
});

test("legacyEventToContextInput 拒绝无效旧事件", () => {
  const route = makeRoute();
  assert.throws(
    () => legacyEventToContextInput(makeEvent(route, { senderId: 20002 })),
    TypeError,
  );
  assert.throws(
    () => legacyEventToContextInput(makeEvent(route, { route: null })),
    TypeError,
  );
  assert.throws(() => legacyEventToContextInput(null), TypeError);
});

test("旧账本事件与新快照保持同一 routeId", () => {
  const route = makeRoute();
  const mapped = legacyEventToContextInput(makeEvent(route));
  const snapshot = makeSnapshot({ route });
  assert.equal(mapped.routeId, snapshot.routeId);
  assert.equal(snapshot.routeId, routeKey(snapshot.route));
  assert.equal(snapshot.persona.personaSource, "account-binding");
});

test("legacyAccessFields 原样返回快照 access", () => {
  const snapshot = makeSnapshot();
  const access = legacyAccessFields(snapshot);
  assert.equal(access, snapshot.access);
  assert.equal(access.purpose, "chat");
  assert.equal("schemaVersion" in access, false);
  assert.equal("versions" in access, false);
  assert.throws(() => legacyAccessFields(null), TypeError);
  assert.throws(() => legacyAccessFields({}), TypeError);
});

test("legacyPersonaProvenance 暴露真实绑定与 legacy-global", () => {
  const bound = makeSnapshot();
  const boundProvenance = legacyPersonaProvenance(bound);
  assert.deepEqual(boundProvenance, {
    personaId: "persona-1",
    packageRev: 7,
    personaSource: "account-binding",
  });
  assert.equal(Object.isFrozen(boundProvenance), true);

  const legacy = makeSnapshot({ legacy: true });
  assert.equal(legacy.persona.bindingRev, null);
  assert.equal(legacy.compat.legacy, true);
  const legacyProvenance = legacyPersonaProvenance(legacy);
  assert.deepEqual(legacyProvenance, {
    personaId: "persona-1",
    packageRev: 7,
    personaSource: "legacy-global",
  });
  assert.equal("bindingRev" in legacyProvenance, false);
  assert.notEqual(legacyProvenance.personaSource, "account-binding");
  assert.throws(() => legacyPersonaProvenance({}), TypeError);
});

test("兼容映射重复调用结果一致且输入不变", () => {
  const route = makeRoute();
  const event = makeEvent(route);
  const before = JSON.stringify(event);
  const first = legacyEventToContextInput(event);
  const second = legacyEventToContextInput(event);
  assert.deepEqual(first, second);
  assert.notEqual(first, second);
  assert.equal(JSON.stringify(event), before);
});
