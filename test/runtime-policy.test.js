import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { defaultConfig, loadConfig, saveConfig } from "../src/config.js";
import {
  canCollectEvent,
  canCollectTrustedNotice,
  canFirstContactEvent,
  canInteractEvent,
  loadRuntimeGate,
} from "../src/hub/runtime-policy.js";

const TASK_DIR = path.resolve(
  import.meta.dirname,
  "..",
  ".harness",
  "runs",
  "20261107-compat",
  "T03",
);

const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-1",
  conversationType: "group",
  conversationId: "group-1",
});

const BASE_FACT = Object.freeze({
  route: ROUTE,
  platformEventId: "event-1",
  kind: "message",
  direction: "in",
  senderId: "user-1",
  text: "hello",
  segments: [],
  occurredAt: 1_700_000_000_000,
  receivedAt: 1_700_000_000_001,
  originalTimestamp: null,
  replyToKey: null,
  epoch: "epoch-1",
  sequence: 1,
  metadata: Object.freeze({ mentionedSelf: true, selfMessage: false }),
});

const VALID_MARKER = Object.freeze({
  version: 1,
  outboundDisabled: true,
  restoredAt: "2026-11-07T00:00:00.000Z",
});

function route(overrides = {}) {
  return { ...ROUTE, ...overrides };
}

function makeFact({ route: routeOverrides = {}, metadata = {}, ...rest } = {}) {
  return {
    ...BASE_FACT,
    ...rest,
    route: { ...BASE_FACT.route, ...routeOverrides },
    metadata: { ...BASE_FACT.metadata, ...metadata },
  };
}

function privateFact(overrides = {}) {
  return makeFact({
    ...overrides,
    route: {
      conversationType: "private",
      conversationId: "user-1",
      ...(overrides.route ?? {}),
    },
    metadata: {
      mentionedSelf: false,
      ...(overrides.metadata ?? {}),
    },
  });
}

function makeConfig({ policy = {}, onebot = {}, collection } = {}) {
  const config = {
    policy: {
      paused: false,
      allowedUsers: [],
      allowedGroups: [],
      ...policy,
    },
    onebot: { botUserIds: [], ...onebot },
  };
  if (collection !== undefined) config.collection = collection;
  return config;
}

async function createTempRoot(t) {
  await mkdir(TASK_DIR, { recursive: true });
  const root = await mkdtemp(path.join(TASK_DIR, "tmp-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return root;
}

async function writeMarker(root, marker) {
  await mkdir(path.join(root, "data"), { recursive: true });
  const text =
    typeof marker === "string" ? marker : `${JSON.stringify(marker, null, 2)}\n`;
  await writeFile(path.join(root, "data", "restore-state.json"), text, {
    encoding: "utf8",
    mode: 0o600,
  });
}

test("defaultConfig 不默认新增全域 collection", () => {
  assert.equal(Object.hasOwn(defaultConfig, "collection"), false);
});

test("无 collection 配置保持旧字段默认", async (t) => {
  const root = await createTempRoot(t);
  const loaded = await loadConfig(root);
  assert.equal(Object.hasOwn(loaded, "collection"), false);
  assert.equal(loaded.port, defaultConfig.port);
});

test("config 可选 collection 校验并保存", async (t) => {
  const root = await createTempRoot(t);
  const collection = { enabled: true, routes: [route()] };
  const saved = await saveConfig(root, { collection });
  assert.deepEqual(saved.collection, collection);
  assert.equal(saved.port, defaultConfig.port);

  const loaded = await loadConfig(root);
  assert.deepEqual(loaded.collection, collection);

  const raw = JSON.parse(
    await readFile(path.join(root, "data", "config.json"), "utf8"),
  );
  assert.deepEqual(raw.collection, collection);
});

test("config 拒绝非法 collection 且不落盘", async (t) => {
  const missingConversationId = route();
  delete missingConversationId.conversationId;
  const cases = [
    ["非对象", null, /collection 必须是对象/],
    ["数组", [], /collection 必须是对象/],
    ["enabled 类型", { enabled: "yes", routes: [] }, /collection\.enabled 必须是布尔值/],
    ["routes 类型", { enabled: true, routes: "x" }, /collection\.routes 必须是数组/],
    ["顶层未知字段", { enabled: true, routes: [], extra: 1 }, /collection 不支持字段 extra/],
    ["route 非对象", { enabled: true, routes: [null] }, /collection\.routes\[0\] 必须是对象/],
    ["route 缺字段", { enabled: true, routes: [missingConversationId] }, /conversationId 缺失/],
    ["route 数值 ID", { enabled: true, routes: [route({ botAccountId: 123 })] }, /botAccountId 必须是非空字符串/],
    ["route 未知字段", { enabled: true, routes: [route({ extra: "x" })] }, /不支持字段 extra/],
    ["route 通配符", { enabled: true, routes: [route({ conversationId: "*" })] }, /不允许通配符/],
    ["route 会话类型", { enabled: true, routes: [route({ conversationType: "channel" })] }, /conversationType 必须是/],
  ];

  for (const [name, collection, expected] of cases) {
    const root = await createTempRoot(t);
    await assert.rejects(saveConfig(root, { collection }), expected, name);
    await assert.rejects(
      readFile(path.join(root, "data", "config.json"), "utf8"),
      { code: "ENOENT" },
      name,
    );
  }
});

test("缺 collection 时未@群不采，@群才采", () => {
  const config = makeConfig();
  assert.equal(
    canCollectEvent(config, makeFact({ metadata: { mentionedSelf: false } })),
    false,
  );
  assert.equal(
    canCollectEvent(config, makeFact({ metadata: { mentionedSelf: true } })),
    true,
  );
});

test("缺 collection 时暂停仍采集，但不能互动", () => {
  const config = makeConfig({ policy: { paused: true } });
  const event = makeFact();
  assert.equal(canCollectEvent(config, event), true);
  assert.equal(canInteractEvent(config, event), false);
});

test("私有会话按原空名单范围采集和互动", () => {
  const config = makeConfig();
  const event = privateFact();
  assert.equal(canCollectEvent(config, event), true);
  assert.equal(canInteractEvent(config, event), true);
});

test("旧允许用户/群名单限制采集与互动", () => {
  const event = makeFact({ senderId: "user-1" });
  const userBlocked = makeConfig({ policy: { allowedUsers: ["user-2"] } });
  assert.equal(canCollectEvent(userBlocked, event), false);
  assert.equal(canInteractEvent(userBlocked, event), false);

  const userAllowed = makeConfig({ policy: { allowedUsers: ["user-1"] } });
  assert.equal(canCollectEvent(userAllowed, event), true);
  assert.equal(canInteractEvent(userAllowed, event), true);

  const groupBlocked = makeConfig({ policy: { allowedGroups: ["group-2"] } });
  assert.equal(canCollectEvent(groupBlocked, event), false);
  assert.equal(canInteractEvent(groupBlocked, event), false);

  const groupAllowed = makeConfig({ policy: { allowedGroups: ["group-1"] } });
  assert.equal(canCollectEvent(groupAllowed, event), true);
  assert.equal(canInteractEvent(groupAllowed, event), true);
});

test("self/bot 不采集也不互动", () => {
  const config = makeConfig();
  const outbound = makeFact({ direction: "out" });
  const selfMarked = makeFact({ metadata: { selfMessage: true } });
  const senderIsBot = makeFact({ senderId: "bot-1" });
  const botFlagged = makeFact({ metadata: { senderIsBot: true } });
  for (const event of [outbound, selfMarked, senderIsBot, botFlagged]) {
    assert.equal(canCollectEvent(config, event), false);
    assert.equal(canInteractEvent(config, event), false);
  }

  const otherBot = makeFact({ senderId: "bot-9" });
  const withBotList = makeConfig({ onebot: { botUserIds: ["bot-9"] } });
  assert.equal(canCollectEvent(withBotList, otherBot), false);
  assert.equal(canInteractEvent(withBotList, otherBot), false);
});

test("旧回调 event 携带 .fact 才有效，裸旧 event 不当作已落盘事实", () => {
  const config = makeConfig();
  const fact = makeFact();
  const legacy = {
    channel: "onebot",
    userId: "user-1",
    scope: "group",
    conversationId: "group-1",
    groupId: "group-1",
    text: "hello",
    fact,
  };
  assert.equal(canCollectEvent(config, legacy), true);
  assert.equal(canInteractEvent(config, legacy), true);

  const bare = { ...legacy };
  delete bare.fact;
  assert.equal(canCollectEvent(config, bare), false);
  assert.equal(canInteractEvent(config, bare), false);
});

test("明确 collection 可采未@群但不互动", () => {
  const config = makeConfig({
    collection: { enabled: true, routes: [route()] },
  });
  const event = makeFact({ metadata: { mentionedSelf: false } });
  assert.equal(canCollectEvent(config, event), true);
  assert.equal(canInteractEvent(config, event), false);
});

test("collection enabled=false 或 routes=[] 不采集", () => {
  const event = makeFact();
  assert.equal(
    canCollectEvent(
      makeConfig({ collection: { enabled: false, routes: [route()] } }),
      event,
    ),
    false,
  );
  assert.equal(
    canCollectEvent(
      makeConfig({ collection: { enabled: true, routes: [] } }),
      event,
    ),
    false,
  );
});

test("collection 精确匹配完整 route（含 bot/namespace）", () => {
  const config = makeConfig({
    collection: { enabled: true, routes: [route()] },
  });
  assert.equal(canCollectEvent(config, makeFact()), true);
  assert.equal(
    canCollectEvent(config, makeFact({ route: { botAccountId: "bot-2" } })),
    false,
  );
  assert.equal(
    canCollectEvent(config, makeFact({ route: { namespace: "other" } })),
    false,
  );
  assert.equal(
    canCollectEvent(config, makeFact({ route: { conversationId: "group-2" } })),
    false,
  );
});

test("collection 不把普通名单当采集限制或互动授权", () => {
  const config = makeConfig({
    collection: { enabled: true, routes: [route()] },
    policy: { allowedUsers: ["user-2"], allowedGroups: ["group-2"] },
  });
  const unmentioned = makeFact({ metadata: { mentionedSelf: false } });
  assert.equal(canCollectEvent(config, unmentioned), true);
  assert.equal(canInteractEvent(config, unmentioned), false);

  const mentioned = makeFact();
  assert.equal(canCollectEvent(config, mentioned), true);
  assert.equal(canInteractEvent(config, mentioned), false);
});

test("collection 畸形时失败关闭，不回退旧范围", () => {
  const event = makeFact();
  assert.equal(canCollectEvent(makeConfig({ collection: null }), event), false);
  assert.equal(
    canCollectEvent(
      makeConfig({ collection: { enabled: "yes", routes: [route()] } }),
      event,
    ),
    false,
  );
  assert.equal(
    canCollectEvent(
      makeConfig({ collection: { enabled: true, routes: "x" } }),
      event,
    ),
    false,
  );
});

test("recall 缺 collection 不采；明确 route 可采但仍不互动", () => {
  const recall = makeFact({
    kind: "recall",
    text: "",
    segments: [],
    metadata: { mentionedSelf: false },
  });
  assert.equal(canCollectEvent(makeConfig(), recall), false);
  assert.equal(canInteractEvent(makeConfig(), recall), false);

  const config = makeConfig({
    collection: { enabled: true, routes: [route()] },
  });
  assert.equal(canCollectEvent(config, recall), true);
  assert.equal(canInteractEvent(config, recall), false);
});

test("QQ 群事实按 GROUP_AT 规则视为已@", () => {
  const config = makeConfig();
  const event = makeFact({
    route: {
      platform: "qq",
      conversationType: "group",
      conversationId: "qq-group-1",
    },
    metadata: { mentionedSelf: false },
  });
  assert.equal(canCollectEvent(config, event), true);
  assert.equal(canInteractEvent(config, event), true);
});

test("OneBot 群缺少 @ 标记不互动", () => {
  const event = makeFact({ metadata: { mentionedSelf: undefined } });
  assert.equal(canCollectEvent(makeConfig(), event), false);
  assert.equal(canInteractEvent(makeConfig(), event), false);
});

test("无 marker：初始禁发，ready 后按用户暂停放行", async (t) => {
  const root = await createTempRoot(t);
  const gate = await loadRuntimeGate(root);
  assert.deepEqual(gate.status(), {
    ready: false,
    restoredOutboundDisabled: false,
    outboundEnabled: false,
  });

  const config = makeConfig();
  assert.equal(gate.isOutboundEnabled(config), false);
  gate.setReady(true);
  assert.equal(gate.isOutboundEnabled(config), true);
  assert.equal(gate.status(config).outboundEnabled, true);
  assert.equal(
    gate.isOutboundEnabled(makeConfig({ policy: { paused: true } })),
    false,
  );
  assert.equal(
    gate.status(makeConfig({ policy: { paused: true } })).outboundEnabled,
    false,
  );

  gate.setReady(false);
  assert.equal(gate.isOutboundEnabled(config), false);
});

test("marker outboundDisabled=true：ready 后仍禁发且派生 paused", async (t) => {
  const root = await createTempRoot(t);
  await writeMarker(root, VALID_MARKER);
  const gate = await loadRuntimeGate(root);
  gate.setReady(true);

  const config = makeConfig();
  const snapshot = structuredClone(config);
  assert.equal(gate.isOutboundEnabled(config), false);
  assert.equal(gate.status(config).outboundEnabled, false);
  assert.deepEqual(gate.status(), {
    ready: true,
    restoredOutboundDisabled: true,
    outboundEnabled: false,
  });

  const effective = gate.effectiveConfig(config);
  assert.equal(effective.policy.paused, true);
  assert.deepEqual(config, snapshot);
  assert.notEqual(effective, config);
  assert.notEqual(effective.policy, config.policy);
  assert.equal(
    gate.isOutboundEnabled(makeConfig({ policy: { paused: false } })),
    false,
  );
});

test("marker outboundDisabled=false：ready 后解除恢复禁发", async (t) => {
  const root = await createTempRoot(t);
  await writeMarker(root, {
    version: 2,
    outboundDisabled: false,
    restoredAt: "2026-11-07T00:00:00.000Z",
    governance: {
      status: "complete",
      journalPath: "data/revocations.jsonl",
      lastSeq: 0,
      appliedAt: "2026-11-07T00:00:01.000Z",
      error: null,
    },
  });
  const gate = await loadRuntimeGate(root);
  gate.setReady(true);
  assert.equal(gate.isOutboundEnabled(makeConfig()), true);
  assert.equal(
    gate.isOutboundEnabled(makeConfig({ policy: { paused: true } })),
    false,
  );
  assert.equal(
    gate.effectiveConfig(makeConfig({ policy: { paused: true } })).policy.paused,
    true,
  );
});

test("管理员改 marker 并重启才解除恢复禁发", async (t) => {
  const root = await createTempRoot(t);
  await writeMarker(root, {
    version: 2,
    outboundDisabled: true,
    restoredAt: "2026-11-07T00:00:00.000Z",
    governance: {
      status: "complete",
      journalPath: "data/revocations.jsonl",
      lastSeq: 0,
      appliedAt: "2026-11-07T00:00:01.000Z",
      error: null,
    },
  });
  const first = await loadRuntimeGate(root);
  first.setReady(true);
  assert.equal(first.isOutboundEnabled(makeConfig()), false);

  await writeMarker(root, {
    version: 2,
    outboundDisabled: false,
    restoredAt: "2026-11-07T00:00:00.000Z",
    governance: {
      status: "complete",
      journalPath: "data/revocations.jsonl",
      lastSeq: 0,
      appliedAt: "2026-11-07T00:00:01.000Z",
      error: null,
    },
  });
  const second = await loadRuntimeGate(root);
  assert.equal(second.isOutboundEnabled(makeConfig()), false);
  second.setReady(true);
  assert.equal(second.isOutboundEnabled(makeConfig()), true);
});

test("v2 governance pending：ready 后读与发均关闭", async (t) => {
  const root = await createTempRoot(t);
  await writeMarker(root, {
    version: 2,
    outboundDisabled: false,
    restoredAt: "2026-11-07T00:00:00.000Z",
    governance: {
      status: "pending",
      journalPath: null,
      lastSeq: 0,
      appliedAt: null,
      error: "REVOCATIONS_MISSING",
    },
  });
  const gate = await loadRuntimeGate(root);
  assert.equal(gate.isBusinessReadEnabled(), false);
  assert.equal(gate.isOutboundEnabled(makeConfig()), false);
  gate.setReady(true);
  assert.equal(gate.isBusinessReadEnabled(), false);
  assert.equal(gate.isOutboundEnabled(makeConfig()), false);
  assert.equal(gate.effectiveConfig(makeConfig()).policy.paused, true);
  assert.deepEqual(gate.restoreState(), {
    restored: true,
    markerVersion: 2,
    governanceComplete: false,
  });
});

test("v1 marker 视为治理未完成：ready 后读与发均关闭", async (t) => {
  const root = await createTempRoot(t);
  await writeMarker(root, { ...VALID_MARKER, outboundDisabled: false });
  const gate = await loadRuntimeGate(root);
  gate.setReady(true);
  assert.equal(gate.isBusinessReadEnabled(), false);
  assert.equal(gate.isOutboundEnabled(makeConfig()), false);
  assert.equal(gate.effectiveConfig(makeConfig()).policy.paused, true);
  assert.deepEqual(gate.restoreState(), {
    restored: true,
    markerVersion: 1,
    governanceComplete: false,
  });
});

test("v2 governance complete：读开启，外发仍受 outboundDisabled 控制", async (t) => {
  const root = await createTempRoot(t);
  await writeMarker(root, {
    version: 2,
    outboundDisabled: true,
    restoredAt: "2026-11-07T00:00:00.000Z",
    governance: {
      status: "complete",
      journalPath: "data/revocations.jsonl",
      lastSeq: 0,
      appliedAt: "2026-11-07T00:00:01.000Z",
      error: null,
    },
  });
  const gate = await loadRuntimeGate(root);
  gate.setReady(true);
  assert.equal(gate.isBusinessReadEnabled(), true);
  assert.equal(gate.isOutboundEnabled(makeConfig()), false);
  assert.equal(gate.effectiveConfig(makeConfig()).policy.paused, true);
  assert.deepEqual(gate.restoreState(), {
    restored: true,
    markerVersion: 2,
    governanceComplete: true,
  });
});

test("无效 marker 阻止启动而不是静默放行", async (t) => {
  const cases = [
    ["坏 JSON", "{not-json", /不是合法 JSON/],
    ["非对象", "[]", /必须是对象/],
    ["缺版本", { outboundDisabled: true, restoredAt: VALID_MARKER.restoredAt }, /版本不受支持/],
    ["版本不支持", { ...VALID_MARKER, version: 99 }, /版本不受支持/],
    ["禁用标记非布尔", { ...VALID_MARKER, outboundDisabled: "true" }, /outboundDisabled 必须是布尔值/],
    ["恢复时间无效", { ...VALID_MARKER, restoredAt: "not-a-date" }, /restoredAt 必须是有效时间/],
  ];

  for (const [name, marker, expected] of cases) {
    const root = await createTempRoot(t);
    await writeMarker(root, marker);
    await assert.rejects(loadRuntimeGate(root), expected, name);
  }
});

test("effectiveConfig 只派生 paused，不反写原配置", async (t) => {
  const root = await createTempRoot(t);
  const gate = await loadRuntimeGate(root);
  const config = makeConfig({
    policy: { paused: false, allowedUsers: ["user-1"] },
  });

  const effective = gate.effectiveConfig(config);
  assert.equal(effective.policy.paused, true);
  assert.deepEqual(effective.policy.allowedUsers, ["user-1"]);
  assert.equal(config.policy.paused, false);

  gate.setReady(true);
  const after = gate.effectiveConfig(config);
  assert.equal(after.policy.paused, false);
  assert.equal(config.policy.paused, false);
});

test("status 无 config 时只表达系统门", async (t) => {
  const root = await createTempRoot(t);
  const gate = await loadRuntimeGate(root);
  gate.setReady(true);
  assert.deepEqual(gate.status(), {
    ready: true,
    restoredOutboundDisabled: false,
    outboundEnabled: true,
  });
});

test("setReady 只接受布尔值", async (t) => {
  const root = await createTempRoot(t);
  const gate = await loadRuntimeGate(root);
  assert.throws(() => gate.setReady("true"), /ready 必须是布尔值/);
  assert.throws(() => gate.setReady(1), /ready 必须是布尔值/);
  assert.equal(gate.status().ready, false);
});

test("可信初见通知：采集只认建立形状，主动默认关闭", () => {
  const friend = makeFact({
    kind: "friend_add",
    route: { conversationType: "private", conversationId: "user-1" },
    senderId: "user-1",
    text: "",
    metadata: { noticeType: "friend_add" },
  });
  const paused = makeConfig({ policy: { paused: true } });
  assert.equal(canCollectEvent(paused, friend), false);
  assert.equal(
    canCollectTrustedNotice(paused, friend),
    true,
    "采集是形状信任，不因暂停改变，避免重放洗白",
  );

  assert.equal(canFirstContactEvent(makeConfig(), friend), false, "默认关闭");
  const on = makeConfig();
  on.firstContact = { enabled: true, groupGreeting: false };
  assert.equal(canFirstContactEvent(on, friend), true);

  const pausedOn = makeConfig({ policy: { paused: true } });
  pausedOn.firstContact = { enabled: true };
  assert.equal(canFirstContactEvent(pausedOn, friend), false);

  const denied = makeConfig({ policy: { allowedUsers: ["someone-else"] } });
  denied.firstContact = { enabled: true };
  assert.equal(canFirstContactEvent(denied, friend), false);

  const botSender = makeConfig({ onebot: { botUserIds: ["user-1"] } });
  botSender.firstContact = { enabled: true };
  assert.equal(canFirstContactEvent(botSender, friend), false);

  const mismatched = {
    ...friend,
    route: { ...friend.route, conversationId: "user-2" },
  };
  assert.equal(canCollectTrustedNotice(makeConfig(), mismatched), false);
  assert.equal(canFirstContactEvent(on, mismatched), false);
});

test("自身入群与自涉群事件：采集窄信任，群欢迎需显式开启", () => {
  const join = makeFact({
    kind: "group_increase",
    senderId: "bot-1",
    text: "",
    metadata: {
      noticeType: "group_increase",
      selfJoined: true,
      groupId: "group-1",
    },
  });
  assert.equal(canCollectEvent(makeConfig(), join), false);
  assert.equal(canCollectTrustedNotice(makeConfig(), join), true);

  const on = makeConfig();
  on.firstContact = { enabled: true, groupGreeting: false };
  assert.equal(canFirstContactEvent(on, join), false);
  on.firstContact.groupGreeting = true;
  assert.equal(canFirstContactEvent(on, join), true);

  const deniedGroups = makeConfig({ policy: { allowedGroups: ["group-2"] } });
  deniedGroups.firstContact = { enabled: true, groupGreeting: true };
  assert.equal(canFirstContactEvent(deniedGroups, join), false);

  const ordinary = {
    ...join,
    senderId: "user-2",
    metadata: { ...join.metadata, selfJoined: false },
  };
  assert.equal(canCollectTrustedNotice(makeConfig(), ordinary), false);
  assert.equal(canFirstContactEvent(on, ordinary), false);

  const selfBan = makeFact({
    kind: "group_ban",
    senderId: "bot-1",
    text: "",
    metadata: {
      noticeType: "group_ban",
      selfAffected: true,
      groupId: "group-1",
    },
  });
  assert.equal(canCollectTrustedNotice(makeConfig(), selfBan), true);
  assert.equal(canFirstContactEvent(on, selfBan), false);
});

