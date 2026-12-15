import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { Autonomy } from "../src/autonomy.js";

const START = new Date("2026-10-19T04:00:00.000Z");

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), "xiaoyu-autonomy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function makeConfig(overrides = {}) {
  const config = structuredClone(defaultConfig);
  config.demo = false;
  config.ai.apiKey = "test-key";
  config.qzone.enabled = true;
  config.qzone.autoPublish = true;
  config.policy.autoActions = true;
  config.policy.paused = false;
  config.autonomy.enabled = true;
  config.autonomy.intervalMinutes = 60;
  config.autonomy.timezone = "Asia/Shanghai";
  config.autonomy.quietHours = { start: 23, end: 8 };
  return {
    ...config,
    ...overrides,
    ai: { ...config.ai, ...(overrides.ai ?? {}) },
    qzone: { ...config.qzone, ...(overrides.qzone ?? {}) },
    policy: { ...config.policy, ...(overrides.policy ?? {}) },
    autonomy: { ...config.autonomy, ...(overrides.autonomy ?? {}) },
  };
}

async function writeSchedule(root, nextAt, intervalMinutes = 60) {
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(
    path.join(root, "data", "autonomy.json"),
    `${JSON.stringify(
      {
        version: 1,
        intervalMinutes,
        nextAt,
        quietDeferred: false,
        lastRunAt: null,
        lastAttemptAt: null,
        lastStatus: "scheduled",
        lastError: null,
        lastResult: null,
      },
      null,
      2,
    )}\n`,
  );
}

async function dueScheduler(t, configOverrides = {}, dependencies = {}) {
  const root = await temporaryRoot(t);
  let clock = new Date(START);
  await writeSchedule(root, new Date(START.getTime() + 60 * 60_000).toISOString());
  const config = makeConfig(configOverrides);
  let chatCalls = 0;
  let publishCalls = 0;
  const autonomy = new Autonomy({
    root,
    getConfig: () => config,
    qzone: {
      async publish(text, options) {
        publishCalls += 1;
        return dependencies.publish
          ? dependencies.publish(text, options)
          : { status: "sent", providerId: "tid-1" };
      },
    },
    chat: async (request) => {
      chatCalls += 1;
      return dependencies.chat
        ? dependencies.chat(request)
        : { content: "今天窗外很安静。", toolCalls: [] };
    },
    weather: dependencies.weather ?? (async () => ({
      description: "多云",
      temperature: 20,
      apparentTemperature: 19,
      humidity: 60,
      windSpeed: 5,
    })),
    now: () => new Date(clock),
    logger: { error() {}, debug() {} },
  });
  await autonomy.init();
  return {
    root,
    autonomy,
    config,
    advanceToDue() {
      clock = new Date(START.getTime() + 60 * 60_000);
    },
    setClock(date) {
      clock = new Date(date);
    },
    chatCalls: () => chatCalls,
    publishCalls: () => publishCalls,
  };
}

test("retired Autonomy never creates timers, calls model/publish, or catches up legacy schedule", async (t) => {
  const root = await temporaryRoot(t);
  const stale = "2026-10-19T04:00:00.000Z";
  await writeSchedule(root, stale);
  const before = await readFile(path.join(root, "data", "autonomy.json"), "utf8");
  let chatCalls = 0;
  let publishCalls = 0;
  const autonomy = new Autonomy({
    root,
    getConfig: () => makeConfig(),
    qzone: {
      async publish() {
        publishCalls += 1;
        return { status: "sent" };
      },
    },
    chat: async () => {
      chatCalls += 1;
      return { content: "不应生成" };
    },
    logger: { error() {}, debug() {} },
  });
  await autonomy.init();
  const initial = autonomy.status();
  assert.equal(initial.enabled, false);
  assert.equal(initial.candidateOnly, true);
  assert.equal(initial.backgroundPublish, false);
  assert.equal(initial.legacyStateReadOnly, true);
  assert.equal(initial.nextAt, null);
  assert.equal(initial.catchUp, false);
  assert.equal(initial.legacyState.lastStatus, "scheduled");
  assert.equal(initial.legacyState.nextAt, stale);
  await autonomy.start();
  assert.deepEqual(await autonomy.tick(), {
    skipped: true,
    reason: "candidate_only",
    note: "旧空间定时直发已退役；发布需由 space_publish 候选经统一门执行",
  });
  assert.equal(chatCalls, 0);
  assert.equal(publishCalls, 0);
  assert.equal(autonomy.status().lastStatus, "candidate_only");
  assert.equal(await readFile(path.join(root, "data", "autonomy.json"), "utf8"), before);
  await autonomy.stop();
  assert.deepEqual(await autonomy.tick(), { skipped: true, reason: "stopped" });
});

test("legacy autonomy state stays read-only and invalid state is recovered without writing", async (t) => {
  const root = await temporaryRoot(t);
  await mkdir(path.join(root, "data"), { recursive: true });
  const invalid = "{not-json";
  await writeFile(path.join(root, "data", "autonomy.json"), invalid);
  const autonomy = new Autonomy({
    root,
    getConfig: () => makeConfig({ autonomy: { enabled: true } }),
    logger: { error() {}, debug() {} },
  });
  await autonomy.init();
  await autonomy.start();
  await autonomy.tick();
  assert.equal(autonomy.status().legacyState.lastStatus, "state_recovered");
  assert.equal(await readFile(path.join(root, "data", "autonomy.json"), "utf8"), invalid);
  await autonomy.stop();
});
