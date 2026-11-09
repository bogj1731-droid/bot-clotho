import assert from "node:assert/strict";
import test from "node:test";

import { chat } from "../src/ai.js";

const CONFIG = {
  baseUrl: "https://api.example.test",
  apiKey: "test-key",
  model: "deepseek-flash",
  temperature: 0.35,
  reasoningEffort: "max",
};

function fakeFetch(payload, calls) {
  return async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      async json() {
        return payload;
      },
    };
  };
}

test("chat 顶层追加安全 usage，不污染 rawMessage，也不改请求/推理设置", async () => {
  const calls = [];
  const payload = {
    choices: [
      {
        message: {
          role: "assistant",
          content: "你好",
          reasoning_content: "想一想",
          tool_calls: [
            {
              id: "call-1",
              type: "function",
              function: { name: "lookup", arguments: '{"q":"x"}' },
            },
          ],
        },
      },
    ],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 6,
      total_tokens: 16,
      prompt_cache_hit_tokens: 4,
      prompt_cache_miss_tokens: 6,
      unknown_field: 99,
    },
  };

  const result = await chat({
    config: CONFIG,
    messages: [{ role: "user", content: "hi" }],
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    maxTokens: 100,
    temperature: 0.2,
    fetchImpl: fakeFetch(payload, calls),
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.example.test/chat/completions");
  assert.equal(calls[0].init.headers.authorization, "Bearer test-key");
  assert.equal(calls[0].body.model, "deepseek-flash");
  assert.equal(calls[0].body.temperature, 0.2);
  assert.deepEqual(calls[0].body.thinking, { type: "enabled" });
  assert.equal(calls[0].body.reasoning_effort, "max");
  assert.equal(calls[0].body.max_tokens, 100);
  assert.equal(calls[0].body.tool_choice, "auto");

  assert.equal(result.content, "你好");
  assert.equal(result.reasoningContent, "想一想");
  assert.deepEqual(result.toolCalls, [{ id: "call-1", name: "lookup", arguments: { q: "x" } }]);
  assert.deepEqual(result.usage, {
    prompt_tokens: 10,
    completion_tokens: 6,
    total_tokens: 16,
    prompt_cache_hit_tokens: 4,
    prompt_cache_miss_tokens: 6,
  });
  assert.equal("usage" in result.rawMessage, false);
  assert.deepEqual(result.rawMessage, {
    role: "assistant",
    content: "你好",
    reasoning_content: "想一想",
    tool_calls: [
      {
        id: "call-1",
        type: "function",
        function: { name: "lookup", arguments: '{"q":"x"}' },
      },
    ],
  });
});

test("usage 缺失时显式返回 null，不伪造 0", async () => {
  const calls = [];
  const result = await chat({
    config: CONFIG,
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: fakeFetch(
      { choices: [{ message: { role: "assistant", content: "no usage" } }] },
      calls,
    ),
  });
  assert.equal(result.content, "no usage");
  assert.equal(result.usage, null);
  assert.equal(Object.hasOwn(result, "usage"), true);
  assert.equal("usage" in result.rawMessage, false);
});

test("usage 只保留合法顶层数字计数", async () => {
  const calls = [];
  const result = await chat({
    config: CONFIG,
    messages: [{ role: "user", content: "hi" }],
    fetchImpl: fakeFetch(
      {
        choices: [{ message: { role: "assistant", content: "partial" } }],
        usage: {
          prompt_tokens: "10",
          completion_tokens: -1,
          total_tokens: 5.5,
          prompt_cache_hit_tokens: 3,
          reasoning_tokens: 2,
          input_tokens: Number.MAX_SAFE_INTEGER + 2,
          nested: { total_tokens: 1 },
        },
      },
      calls,
    ),
  });
  assert.deepEqual(result.usage, { prompt_cache_hit_tokens: 3, reasoning_tokens: 2 });
});
