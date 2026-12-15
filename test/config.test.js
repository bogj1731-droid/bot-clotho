import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ConfigVersionConflictError,
  defaultConfig,
  loadConfig,
  publicConfig,
  saveConfig,
} from "../src/config.js";

async function tempRoot(t) {
  const root = await mkdtemp(path.join(tmpdir(), "alice-config-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("默认配置带配置版本与三线备份默认值", () => {
  assert.equal(defaultConfig.version, 1);
  assert.deepEqual(defaultConfig.backup, {
    enabled: true,
    timezone: "Asia/Shanghai",
    intervalMinutes: 30,
    intervalKeep: 5,
    dailyKeep: 7,
    monthlyKeep: 12,
    httpRestoreEnabled: false,
  });
  assert.equal(Object.isFrozen(defaultConfig), true);
});

test("saveConfig 每次持久化都递增版本并写回磁盘", async (t) => {
  const root = await tempRoot(t);
  const saved = await saveConfig(root, { policy: { paused: true } });
  assert.equal(saved.version, 2);
  assert.equal(saved.policy.paused, true);
  const loaded = await loadConfig(root);
  assert.equal(loaded.version, 2);
  assert.equal(loaded.policy.paused, true);
});

test("saveConfig 拒绝过期版本且不覆盖磁盘上的新配置", async (t) => {
  const root = await tempRoot(t);
  await saveConfig(root, { inputDelayMs: 1200 }, { expectedVersion: 1 });
  await assert.rejects(
    saveConfig(root, { inputDelayMs: 9999 }, { expectedVersion: 1 }),
    (error) => {
      assert.ok(error instanceof ConfigVersionConflictError);
      assert.equal(error.code, "VERSION_CONFLICT");
      assert.equal(error.expectedVersion, 1);
      assert.equal(error.actualVersion, 2);
      return true;
    },
  );
  const loaded = await loadConfig(root);
  assert.equal(loaded.version, 2);
  assert.equal(loaded.inputDelayMs, 1200);
});

test("同一根目录的并发保存按串行队列执行，只有一个乐观更新成功", async (t) => {
  const root = await tempRoot(t);
  const results = await Promise.allSettled([
    saveConfig(root, { inputDelayMs: 1300 }, { expectedVersion: 1 }),
    saveConfig(root, { inputDelayMs: 1400 }, { expectedVersion: 1 }),
  ]);
  assert.equal(results[0].status, "fulfilled");
  assert.equal(results[1].status, "rejected");
  assert.equal(results[1].reason.code, "VERSION_CONFLICT");
  const loaded = await loadConfig(root);
  assert.equal(loaded.version, 2);
  assert.equal(loaded.inputDelayMs, 1300);
});

test("保存时忽略 patch 里的 version 字段", async (t) => {
  const root = await tempRoot(t);
  const saved = await saveConfig(root, { version: 99, inputDelayMs: 1500 });
  assert.equal(saved.version, 2);
  const loaded = await loadConfig(root);
  assert.equal(loaded.version, 2);
});

test("空白密钥字段保存时保留上一次的真实值", async (t) => {
  const root = await tempRoot(t);
  const first = await saveConfig(root, {
    ai: { apiKey: "keep-ai-key" },
    qq: { secret: "keep-qq-secret" },
    onebot: { token: "keep-onebot-token" },
  });
  assert.equal(first.ai.apiKey, "keep-ai-key");
  const second = await saveConfig(root, {
    ai: { apiKey: "  " },
    qq: { secret: "" },
    onebot: { token: "" },
    inputDelayMs: 1600,
  });
  assert.equal(second.ai.apiKey, "keep-ai-key");
  assert.equal(second.qq.secret, "keep-qq-secret");
  assert.equal(second.onebot.token, "keep-onebot-token");
  const loaded = await loadConfig(root);
  assert.equal(loaded.ai.apiKey, "keep-ai-key");
  assert.equal(loaded.qq.secret, "keep-qq-secret");
  assert.equal(loaded.onebot.token, "keep-onebot-token");
});

test("备份配置校验三线保留数与 IANA 时区", async (t) => {
  const root = await tempRoot(t);
  await assert.rejects(
    saveConfig(root, { backup: { intervalKeep: 0 } }),
    /backup\.intervalKeep/,
  );
  await assert.rejects(
    saveConfig(root, { backup: { intervalMinutes: 0 } }),
    /backup\.intervalMinutes/,
  );
  await assert.rejects(
    saveConfig(root, { backup: { timezone: "Mars/Olympus" } }),
    /backup\.timezone/,
  );
  await assert.rejects(
    saveConfig(root, { backup: { httpRestoreEnabled: "true" } }),
    /backup\.httpRestoreEnabled/,
  );
  const saved = await saveConfig(root, { backup: { httpRestoreEnabled: true } });
  assert.equal(saved.backup.httpRestoreEnabled, true);
  const loaded = await loadConfig(root);
  assert.equal(loaded.backup.intervalKeep, 5);
  assert.equal(loaded.backup.httpRestoreEnabled, true);
});

test("旧配置缺少 backup.httpRestoreEnabled 时按 false 读取", async (t) => {
  const root = await tempRoot(t);
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(
    path.join(root, "data", "config.json"),
    JSON.stringify({
      version: 1,
      backup: {
        enabled: true,
        timezone: "Asia/Shanghai",
        intervalMinutes: 30,
        intervalKeep: 5,
        dailyKeep: 7,
        monthlyKeep: 12,
      },
    }),
  );
  const loaded = await loadConfig(root);
  assert.equal(loaded.backup.httpRestoreEnabled, false);
});

test("publicConfig 隐藏嵌套密钥但保留普通字段", () => {
  const source = structuredClone(defaultConfig);
  source.ai.apiKey = "ai-secret-value";
  source.qq.secret = "qq-secret-value";
  source.onebot.token = "onebot-secret-value";
  source.webSearch.apiKey = "search-secret-value";
  const visible = publicConfig(source);
  assert.equal("apiKey" in visible.ai, false);
  assert.equal("secret" in visible.qq, false);
  assert.equal("token" in visible.onebot, false);
  assert.equal("apiKey" in visible.webSearch, false);
  assert.equal(visible.version, 1);
  assert.equal(visible.port, defaultConfig.port);
  assert.deepEqual(visible.persona.preferences, defaultConfig.persona.preferences);
  assert.equal(visible.policy.paused, defaultConfig.policy.paused);
});
