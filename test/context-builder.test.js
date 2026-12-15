// Clotho 03 ContextBuilder 契约测试。
// 只使用合成快照与内存假服务，不读取真实数据、不调用模型/网络。
import test from "node:test";
import assert from "node:assert/strict";
import { routeKey } from "../src/core/keys.js";
import { defaultConfig } from "../src/config.js";
import {
  ContextBuilder,
  createLegacyContextSnapshot,
} from "../src/context-builder/index.js";

const NOW = Date.UTC(2026, 11, 15, 0, 0, 0);
const PERSONA = "persona-xi";
const ROUTE = Object.freeze({
  platform: "qq",
  namespace: "clotho",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "10001",
});
const ROUTE_ID = routeKey(ROUTE);

function makeAccess() {
  return Object.freeze({
    personaId: PERSONA,
    routeId: ROUTE_ID,
    route: ROUTE,
    actor: Object.freeze({
      identityId: "person-1",
      linkId: "link-1",
      refs: Object.freeze([
        { platform: "qq", namespace: "clotho", externalId: "10001" },
      ]),
    }),
    purpose: "chat",
    identityVersion: 1,
    permissionVersion: 1,
    writeAllowed: true,
    sharedRouteIds: Object.freeze([]),
  });
}

function makePersona() {
  return {
    id: "fallback/xi",
    name: "汐",
    systemPrompt: "你是汐。",
    studio: { packageId: "fallback/xi", revision: 1 },
  };
}

function makeEvent(overrides = {}) {
  return {
    id: "evt-1",
    channel: "qq",
    scope: "private",
    userId: "person-1",
    conversationId: "10001",
    text: "今天想喝点热茶",
    scopeKey: "scope-1",
    mergedCount: 1,
    ...overrides,
  };
}

function makeSnapshot(access, event) {
  const result = createLegacyContextSnapshot({
    access,
    persona: makePersona(),
    event,
    accountId: "bot-account-1",
    sourceRefs: [{ key: "src-base", version: 1 }],
  });
  assert.equal(result.ok, true, `snapshot failed: ${JSON.stringify(result)}`);
  return result.snapshot;
}

test("ContextBuilder 汇总冻结 PromptContext，只经服务与读适配器获取数据", async () => {
  const access = makeAccess();
  const event = makeEvent();
  const snapshot = makeSnapshot(access, event);
  const config = structuredClone(defaultConfig);
  config.userUnderstanding.maxInjectedChars = 500;
  const calls = { memory: [], profile: [], state: [], history: [] };
  const memoryService = {
    async read(ctx, options) {
      calls.memory.push({ ctx, options });
      return {
        items: [
          {
            memoryId: "mem-1",
            key: "memory-key",
            kind: "claim",
            type: "preference",
            content: "用户喜欢热茶",
            status: "confirmed",
            importance: 8,
            sourceSnapshot: { sources: [{ key: "src-memory", version: 2 }] },
          },
        ],
        snapshot: { sources: [{ key: "src-memory", version: 2 }] },
        partial: false,
      };
    },
  };
  const profileService = {
    async view(ctx, options) {
      calls.profile.push({ ctx, options });
      return {
        fields: [
          {
            fieldId: "field-1",
            value: "小汐",
            sourceVersions: { "src-profile": 3 },
          },
        ],
        rendered: "- 称呼：小汐",
        snapshot: { subjectKeys: ["user:person-1"] },
      };
    },
  };
  const readAdapter = {
    async state(ctx, stateKey, options) {
      calls.state.push({ ctx, stateKey, options });
      return {
        visibleState: {
          scope: "private",
          currentConversationKey: "conv-1",
          contexts: [{ conversationKey: "conv-1", topic: "聊茶" }],
        },
        conversationContext: null,
        artifactIds: ["artifact-state-1"],
      };
    },
    async history(ctx, conversationKey, options) {
      calls.history.push({ ctx, conversationKey, options });
      return [
        { role: "user", content: "你好" },
        { role: "assistant", content: "你好呀" },
      ];
    },
  };
  const builder = new ContextBuilder({
    memoryService,
    profileService,
    readAdapter,
    config,
    now: () => NOW,
  });

  const prompt = await builder.build(snapshot, {
    event,
    config,
    conversationKey: "conv-1",
    systemPrompt: "你是汐，请自然回复。",
    memoryKey: "memory-key",
    memoryLimit: 3,
    profileSubjectKeys: ["user:person-1"],
    stateKey: "state-1",
    historyRange: { limit: 4 },
    timeText: "12月15日",
    tools: [],
  });

  assert.equal(calls.memory.length, 1);
  assert.equal(calls.memory[0].ctx, access);
  assert.deepEqual(calls.memory[0].options.keys, ["memory-key"]);
  assert.equal(calls.memory[0].options.limit, 3);
  assert.equal(calls.memory[0].options.includeCandidate, false);

  assert.equal(calls.profile.length, 1);
  assert.equal(calls.profile[0].ctx, access);
  assert.deepEqual(calls.profile[0].options.subjectKeys, ["user:person-1"]);
  assert.equal(calls.profile[0].options.charBudget, 500);
  assert.equal(calls.profile[0].options.limit, 4);

  assert.equal(calls.state.length, 1);
  assert.equal(calls.state[0].ctx, access);
  assert.equal(calls.state[0].stateKey, "state-1");
  assert.equal(calls.state[0].options.event, event);
  assert.equal(calls.state[0].options.visible, true);
  assert.equal(calls.state[0].options.withContext, true);

  assert.equal(calls.history.length, 1);
  assert.equal(calls.history[0].ctx, access);
  assert.equal(calls.history[0].conversationKey, "conv-1");
  assert.equal(calls.history[0].options.limit, 4);

  assert.equal(prompt.schemaVersion, 1);
  assert.match(prompt.promptContextId, /^pc_/);
  assert.equal(prompt.contextId, snapshot.contextId);
  assert.equal(prompt.routeId, ROUTE_ID);
  assert.equal(prompt.conversationKey, "conv-1");
  assert.equal(prompt.purpose, "chat");
  assert.equal(prompt.access, snapshot.access);
  assert.equal(prompt.inputVersion, snapshot.versions.inputVersion);
  assert.equal(prompt.blocks.memory.items.length, 1);
  assert.match(prompt.blocks.memory.text, /用户喜欢热茶/);
  assert.equal(prompt.blocks.memory.truncated, false);
  assert.match(prompt.blocks.profile.rendered, /称呼：小汐/);
  assert.match(prompt.blocks.state.text, /聊茶/);
  assert.deepEqual(prompt.blocks.state.artifactIds, ["artifact-state-1"]);
  assert.deepEqual(prompt.degradation, []);
  assert.equal(prompt.historyRows.length, 2);
  assert.equal(prompt.historySpan.count, 2);
  assert.equal(prompt.sourceVersions["src-base"], 1);
  assert.equal(prompt.sourceVersions["src-memory"], 2);
  assert.equal(prompt.sourceVersions["src-profile"], 3);
  assert.deepEqual(prompt.sourceKeys, ["src-base", "src-memory", "src-profile"]);
  assert.equal(prompt.stats.historyCount, 2);
  assert.equal(prompt.stats.droppedHistory, 0);
  assert.equal(prompt.stats.tooLong, false);
  assert.equal(prompt.builtAt, NOW);
  assert.ok(Array.isArray(prompt.messages));
  assert.ok(prompt.messages.some((message) => message.role === "system"));
  assert.ok(prompt.messages.some((message) => message.role === "user"));
  assert.equal(Object.isFrozen(prompt), true);
});

test("ContextBuilder 服务失败按块降级，不回落旧 store 直读", async () => {
  const access = makeAccess();
  const event = makeEvent();
  const snapshot = makeSnapshot(access, event);
  const config = structuredClone(defaultConfig);
  const storeCalls = [];
  const oldStore = {
    memories(...args) {
      storeCalls.push(["memories", args]);
      return [{ text: "旧 store 泄漏正文" }];
    },
    history(...args) {
      storeCalls.push(["history", args]);
      return [{ role: "user", content: "旧历史" }];
    },
    searchMemories(...args) {
      storeCalls.push(["searchMemories", args]);
      return [];
    },
    remember(...args) {
      storeCalls.push(["remember", args]);
      return null;
    },
  };
  const fail = (code = "partial_read") => {
    const error = new Error("synthetic failure");
    error.code = code;
    return error;
  };
  const builder = new ContextBuilder({
    memoryService: {
      async read() {
        throw fail();
      },
    },
    profileService: {
      async view() {
        throw fail();
      },
    },
    readAdapter: {
      async state() {
        throw fail();
      },
      async history() {
        throw fail();
      },
    },
    store: oldStore,
    config,
    now: () => NOW,
  });

  const prompt = await builder.build(snapshot, {
    event,
    config,
    conversationKey: "conv-1",
    systemPrompt: "你是汐。",
    memoryKey: "memory-key",
    profileSubjectKeys: ["user:person-1"],
    stateKey: "state-1",
    timeText: "12月15日",
    tools: [],
  });

  assert.equal(prompt.blocks.memory, undefined);
  assert.equal(prompt.blocks.profile, undefined);
  assert.equal(prompt.blocks.state, undefined);
  assert.equal(prompt.historyRows.length, 0);
  const sources = prompt.degradation.map((item) => item.source).sort();
  assert.deepEqual(sources, ["history", "memory", "profile", "state"]);
  assert.deepEqual(storeCalls, []);
  assert.equal(
    prompt.messages.some((message) => String(message.content).includes("旧 store 泄漏正文")),
    false,
  );
  assert.equal(
    prompt.messages.some((message) => String(message.content).includes("旧历史")),
    false,
  );
  assert.match(
    prompt.messages.map((message) => String(message.content)).join("\n"),
    /长期记忆|当前会话长期记忆/,
  );
  assert.equal(Object.isFrozen(prompt), true);
});

test("createLegacyContextSnapshot 保持保守兼容且不伪造身份绑定", () => {
  const access = makeAccess();
  const event = makeEvent();
  const result = createLegacyContextSnapshot({
    access,
    persona: makePersona(),
    event,
    accountId: "bot-account-1",
  });
  assert.equal(result.ok, true);
  const snapshot = result.snapshot;
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.routeId, ROUTE_ID);
  assert.equal(snapshot.identity.identityId, "person-1");
  assert.equal(snapshot.identity.linkId, "link-1");
  assert.equal(snapshot.identity.identityRev, 1);
  assert.equal(snapshot.persona.personaId, "fallback/xi");
  assert.equal(snapshot.persona.bindingActive, false);
  assert.equal(snapshot.persona.bindingRev, null);
  assert.equal(snapshot.persona.personaSource, "legacy-global");
  assert.equal(snapshot.compat.legacy, true);
  assert.equal(snapshot.compat.personaSource, "legacy-global");
  assert.equal(snapshot.persona.snapshot.systemPrompt, "你是汐。");
  assert.equal(snapshot.access.routeId, ROUTE_ID);
  assert.equal(snapshot.access.purpose, "chat");
  assert.equal(snapshot.runtime.bucket, `legacy:${ROUTE_ID}`);
  assert.equal(snapshot.runtime.source, "legacy-engine");
  assert.equal(Object.isFrozen(snapshot), true);
});
