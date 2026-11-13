import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig, loadConfig, saveConfig } from "../src/config.js";
import { formatText, detectProtectedRanges } from "../src/chat/format-text.js";
import { routeKey } from "../src/core/keys.js";
import { Engine } from "../src/engine.js";
import {
  ExpressionPlanError,
  buildExpressionPlan,
  maxUnitsFor,
  parseExpressionEnvelope,
} from "../src/gateway/expression-plan.js";
import { DebugSessionService } from "../src/hub/debug-session.js";
import { Store } from "../src/store.js";

async function temporaryDirectory(t) {
  const root = await mkdtemp(path.join(tmpdir(), "xiaoyu-stage5-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function setupStore(t) {
  const root = await temporaryDirectory(t);
  const store = await new Store(root).init();
  return { root, store };
}

function configured(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.ai.apiKey = "test-key";
  config.policy.cooldownMs = 0;
  config.qzone.enabled = true;
  config.demo = false;
  return {
    ...config,
    ...overrides,
    ai: { ...config.ai, ...(overrides.ai ?? {}) },
    gateway: { ...config.gateway, ...(overrides.gateway ?? {}) },
  };
}

function event(overrides = {}) {
  return {
    id: `event-${Math.random()}`,
    channel: "local",
    userId: "owner",
    scope: "private",
    conversationId: "local-owner",
    text: "你好",
    timestamp: Date.now(),
    ...overrides,
  };
}

function aiReply(content, toolCalls = []) {
  return {
    content,
    reasoningContent: "",
    toolCalls: toolCalls.map((call, index) => ({
      id: call.id ?? `call-${index}`,
      name: call.name,
      arguments: call.arguments,
    })),
    rawMessage: { role: "assistant", content },
  };
}

const ROUTE = {
  platform: "onebot",
  namespace: "stage5-test",
  botAccountId: "fixture-bot",
  conversationType: "private",
  conversationId: "user-1",
};

const ACCESS = Object.freeze({
  actor: { identityId: "identity-1", linkId: null, refs: [] },
  route: ROUTE,
  routeId: routeKey(ROUTE),
  purpose: "chat",
  identityVersion: 3,
  permissionVersion: 7,
  sharedRouteIds: [],
  postKey: null,
});

const SNAPSHOT = Object.freeze({
  sources: [{ key: "event-1", version: 4 }],
  keys: ["event-1"],
});

const DATA_IMAGE = "data:image/png;base64,AAAA";

function unitsEnvelope(units) {
  return `[[alice-units]]${JSON.stringify({ units })}`;
}

test("formatText collapses only CJK boundaries and keeps English/number spacing", () => {
  assert.equal(formatText("用 Node 写 代码").text, "用Node写代码");
  assert.equal(formatText("Node 22 和 50 kg 都不变").text, "Node 22和50 kg都不变");
  assert.equal(formatText("第一行\n第二行").text, "第一行\n第二行");
  assert.equal(formatText("hello   world").text, "hello   world");
  assert.equal(formatText("  你好  ").text, "  你好  ");
  assert.equal(formatText("中文 English 中文").text, "中文English中文");
});

test("formatText keeps representative protected spans byte-identical", () => {
  const protectedSamples = [
    "`a  b`",
    "```js\nconst a = 1; // 中 文\n```",
    "https://example.com/a b",
    "name@example.com",
    "C:\\Users\\me  file.txt",
    "/home/me/a.txt",
    "$$ a  b $$",
    "| 中 | 英 |\n| --- | --- |",
    '{"a": "中 文"}',
    "“引 用”",
    "「例 子」",
  ];
  for (const sample of protectedSamples) {
    assert.equal(formatText(sample).text, sample, sample);
  }
  // 保护区外仍然格式化，保护区内的空格以及保护区边界空格保持原样。
  assert.equal(
    formatText("中 文 `code  x` 后 文").text,
    "中文 `code  x` 后文",
  );
  const ranges = detectProtectedRanges("看 `a  b` 和 https://x.test/p q");
  assert.ok(ranges.some((range) => range.type === "inline_code"));
  assert.ok(ranges.some((range) => range.type === "url"));
});

test("parseExpressionEnvelope accepts ordered text/face units and rejects trusted fields", () => {
  const parsed = parseExpressionEnvelope(
    `${unitsEnvelope([
      { type: "text", text: "第一句" },
      { type: "face", faceId: 14 },
      { type: "text", text: "第二句" },
    ])}\n`,
  );
  assert.equal(parsed.status, "units");
  assert.deepEqual(
    parsed.units.map((unit) => unit.kind),
    ["text", "face", "text"],
  );
  assert.equal(parsed.units[1].payload.faceId, 14);

  // 没有前缀的 JSON 是普通回复，不进入信封解析。
  const plain = parseExpressionEnvelope('{"units":[{"type":"text","text":"hi"}]}');
  assert.equal(plain.status, "plain");

  const fenced = parseExpressionEnvelope(
    '[[alice-units]]\n```json\n{"units":[{"type":"text","text":"好"}]}\n```',
  );
  assert.equal(fenced.status, "units");

  for (const extra of ["routeId", "planId", "unitId", "url", "path", "status"]) {
    const result = parseExpressionEnvelope(
      `[[alice-units]]{"units":[{"type":"text","text":"hi","${extra}":"x"}]}`,
    );
    assert.equal(result.status, "invalid");
    assert.equal(result.reason, "UNTRUSTED_FIELDS");
  }
  assert.equal(
    parseExpressionEnvelope('[[alice-units]]{"units":[],"planId":"x"}').reason,
    "UNTRUSTED_FIELDS",
  );
  assert.equal(
    parseExpressionEnvelope("[[alice-units]]{oops").reason,
    "MALFORMED_JSON",
  );
  assert.equal(
    parseExpressionEnvelope('[[alice-units]]{"units":[{"type":"video","url":"x"}]}')
      .reason,
    "UNTRUSTED_FIELDS",
  );
  assert.equal(
    parseExpressionEnvelope('[[alice-units]]{"units":[{"type":"video"}]}').reason,
    "UNSUPPORTED_UNIT",
  );
  assert.equal(
    parseExpressionEnvelope('[[alice-units]]{"units":[{"type":"face","faceId":9999}]}')
      .reason,
    "INVALID_UNIT",
  );
});

test("buildExpressionPlan derives trusted refs, keeps order and stable unit ids", () => {
  const plan = buildExpressionPlan({
    text: unitsEnvelope([
      { type: "text", text: "第一句" },
      { type: "face", faceId: 14 },
      { type: "text", text: "第二句" },
    ]),
    access: ACCESS,
    route: ROUTE,
    sourceSnapshot: SNAPSHOT,
    sourceEventIds: ["event-1"],
    maxUnits: 4,
    now: 1_700_000_000_000,
  });
  assert.match(plan.planId, /^plan_[0-9a-f]{32}$/);
  assert.equal(plan.routeId, ACCESS.routeId);
  assert.equal(plan.botAccountId, "fixture-bot");
  assert.equal(plan.access.purpose, "chat");
  assert.equal(plan.access.permissionVersion, 7);
  assert.equal(plan.source.inputVersion, 4);
  assert.deepEqual(plan.units.map((unit) => unit.ordinal), [0, 1, 2]);
  assert.deepEqual(
    plan.units.map((unit) => unit.kind),
    ["text", "face", "text"],
  );
  assert.equal(plan.legacy.text, "第一句\n第二句");
  assert.deepEqual(plan.legacy.faces, [14]);
  assert.deepEqual(plan.legacy.images, []);
  for (const unit of plan.units) {
    assert.match(unit.unitId, /^unit_[0-9a-f]{16}$/);
    assert.equal(unit.refs.planId, plan.planId);
    assert.equal(unit.refs.unitId, unit.unitId);
    assert.equal(unit.refs.routeId, ACCESS.routeId);
    assert.deepEqual(unit.refs.sourceEventIds, ["event-1"]);
    assert.equal(unit.refs.accessVersion, 7);
  }
  assert.ok(Object.isFrozen(plan));
  assert.ok(Object.isFrozen(plan.units[0]));
});

test("buildExpressionPlan merges text safely and fails loudly when it cannot", () => {
  const merged = buildExpressionPlan({
    text: unitsEnvelope([
      { type: "text", text: "你好" },
      { type: "text", text: "呀" },
      { type: "text", text: "！" },
    ]),
    maxUnits: 2,
    now: 1,
  });
  assert.equal(merged.units.length, 2);
  assert.equal(merged.legacy.text, "你好呀\n！");
  assert.ok(merged.warnings.includes("merged_text_units"));

  assert.throws(
    () =>
      buildExpressionPlan({
        text: unitsEnvelope([
          { type: "text", text: "Hello" },
          { type: "text", text: "world" },
        ]),
        maxUnits: 1,
        now: 1,
      }),
    (error) =>
      error instanceof ExpressionPlanError && error.code === "MAX_UNITS_EXCEEDED",
  );
  assert.throws(
    () =>
      buildExpressionPlan({
        text: "hi",
        faces: [1, 2],
        maxUnits: 2,
        now: 1,
      }),
    (error) => error.code === "MAX_UNITS_EXCEEDED",
  );
  assert.throws(
    () => buildExpressionPlan({ text: "", maxUnits: 9, now: 1 }),
    (error) => error.code === "INVALID_MAX_UNITS",
  );
});

test("buildExpressionPlan accepts only authorized data-image resources", () => {
  const publicPlan = buildExpressionPlan({
    text: "看",
    media: [
      {
        dataUrl: DATA_IMAGE,
        resource: {
          kind: "sticker",
          id: "st_1",
          visibility: "public",
          routeId: null,
          sourceKeys: ["sticker:1"],
        },
      },
    ],
    access: ACCESS,
    maxUnits: 4,
    now: 1,
  });
  assert.equal(publicPlan.units[1].kind, "image");
  assert.equal(publicPlan.units[1].resource.verified, true);
  assert.deepEqual(publicPlan.legacy.images, [DATA_IMAGE]);

  const routePlan = buildExpressionPlan({
    text: "",
    media: [
      {
        dataUrl: DATA_IMAGE,
        resource: {
          kind: "sticker",
          id: "st_2",
          visibility: "route",
          routeId: ACCESS.routeId,
          sourceKeys: [],
        },
      },
    ],
    access: ACCESS,
    now: 1,
  });
  assert.equal(routePlan.units[0].resource.routeId, ACCESS.routeId);

  assert.throws(
    () =>
      buildExpressionPlan({
        text: "",
        media: [
          {
            dataUrl: DATA_IMAGE,
            resource: {
              kind: "sticker",
              id: "st_3",
              visibility: "route",
              routeId: "other-route",
              sourceKeys: [],
            },
          },
        ],
        access: ACCESS,
        now: 1,
      }),
    (error) => error.code === "UNTRUSTED_MEDIA",
  );
  assert.throws(
    () =>
      buildExpressionPlan({
        text: "",
        images: ["https://example.com/a.png"],
        now: 1,
      }),
    (error) => error.code === "UNTRUSTED_MEDIA",
  );

  const legacyInline = buildExpressionPlan({
    text: "",
    images: [DATA_IMAGE],
    now: 1,
  });
  assert.equal(legacyInline.units[0].resource.kind, "inline_compat");
  assert.equal(legacyInline.units[0].resource.verified, false);
  assert.ok(legacyInline.warnings.includes("inline_image_without_resource"));
});

test("maxUnits reads config gateway with a safe default", () => {
  assert.equal(maxUnitsFor({ gateway: { maxUnits: 6 } }), 6);
  assert.equal(maxUnitsFor({ gateway: { maxUnits: 0 } }), 4);
  assert.equal(maxUnitsFor({ gateway: { maxUnits: 9 } }), 4);
  assert.equal(maxUnitsFor({}), 4);
});

test("gateway.maxUnits is validated by config and available to debug overrides", async (t) => {
  assert.equal(defaultConfig.gateway.maxUnits, 4);
  const root = await temporaryDirectory(t);
  await assert.rejects(
    () => saveConfig(root, { gateway: { maxUnits: 9 } }),
    /gateway\.maxUnits/,
  );
  await saveConfig(root, { gateway: { maxUnits: 6 } });
  assert.equal((await loadConfig(root)).gateway.maxUnits, 6);

  const service = new DebugSessionService({
    setTimer: () => 0,
    clearTimer: () => {},
  });
  const started = await service.start({
    scope: { type: "route", routeIds: [routeKey(ROUTE)] },
    ignoreCost: true,
    overrides: { gateway: { maxUnits: 8 } },
  });
  assert.equal(started.ok, true);
  assert.equal(service.effectiveConfig(configured(), ROUTE).gateway.maxUnits, 8);
  await service.close();
});

test("Engine consumes an ordered unit plan without extra chat calls", async (t) => {
  const { store } = await setupStore(t);
  const readGate = {
    async access({ purpose }) {
      return { ...ACCESS, purpose };
    },
    async captureSnapshot() {
      return { sources: [{ key: "event-1", version: 4 }], keys: ["event-1"] };
    },
    mergeSnapshots(...snapshots) {
      return snapshots.filter(Boolean).at(-1) ?? { sources: [], keys: [] };
    },
    async snapshotIsCurrent() {
      return true;
    },
    inputVersionForSnapshot() {
      return 4;
    },
    audienceFor() {
      return { kind: "private", routeIds: [ACCESS.routeId] };
    },
    async sourceKeysForEventIds() {
      return ["event-1"];
    },
    filterHistoryRows(rows) {
      return rows;
    },
    filterRemoteHistory(_access, rows) {
      return rows;
    },
    filterMemoryRows(_access, rows) {
      return rows;
    },
    async isCurrentForEventIds() {
      return true;
    },
  };
  let chatCalls = 0;
  let systemPrompt;
  const engine = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      readGate,
      chat: async ({ messages }) => {
        chatCalls += 1;
        systemPrompt = messages[0].content;
        return aiReply(
          unitsEnvelope([
            { type: "text", text: "第一句" },
            { type: "face", faceId: 14 },
            { type: "text", text: "第二句" },
          ]),
        );
      },
    },
  });
  const result = await engine.handle(event({ id: "units-plan" }));
  assert.equal(chatCalls, 1);
  assert.match(systemPrompt, /\[\[alice-units\]\]/);
  assert.equal(result.text, "第一句\n第二句");
  assert.deepEqual(result.faces, [14]);
  assert.deepEqual(result.images, []);
  assert.equal(result.expressionPlan.units.length, 3);
  assert.equal(result.expressionPlan.legacy.text, result.text);
  assert.equal(result.turn.assistantText, result.text);
  assert.equal(result.expressionPlan.routeId, ACCESS.routeId);
  assert.equal(result.expressionPlan.access.purpose, "chat");
  assert.equal(result.expressionPlan.access.permissionVersion, 7);
  assert.equal(result.expressionPlan.source.inputVersion, 4);
});

test("Engine keeps legacy plain text and formats it locally", async (t) => {
  const { store } = await setupStore(t);
  const engine = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      chat: async () => aiReply("用 Node 写 代码，好吗？"),
    },
  });
  const result = await engine.handle(event({ id: "plain-text" }));
  assert.equal(result.text, "用Node写代码，好吗？");
  assert.equal(result.expressionPlan.units.length, 1);
  assert.equal(result.expressionPlan.units[0].kind, "text");
});

test("Engine rejects forged envelopes and unsafe unit overflows", async (t) => {
  const { store } = await setupStore(t);
  const forged = new Engine({
    getConfig: async () => configured(),
    store,
    services: {
      chat: async () =>
        aiReply(
          '[[alice-units]]{"units":[{"type":"text","text":"hi","routeId":"forged"}]}',
        ),
    },
  });
  const forgedResult = await forged.handle(event({ id: "forged" }));
  assert.equal(forgedResult.suppressed, true);
  assert.equal(forgedResult.reason, "expression_plan_invalid");

  const overflow = new Engine({
    getConfig: async () => configured({ gateway: { maxUnits: 1 } }),
    store,
    services: {
      chat: async () =>
        aiReply(
          unitsEnvelope([
            { type: "text", text: "Hello" },
            { type: "text", text: "world" },
          ]),
        ),
    },
  });
  const overflowResult = await overflow.handle(event({ id: "overflow" }));
  assert.equal(overflowResult.suppressed, true);
  assert.equal(overflowResult.reason, "expression_plan_invalid");
});
