import assert from "node:assert/strict";
import test from "node:test";

import { api, createFixture } from "./fixture.js";

test("settings API 返回 schema、版本、元数据与有限预设", async (t) => {
  const app = await createFixture(t);
  const response = await api(app.base, app.token, "GET", "/api/settings");
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.version, 1);
  assert.equal(payload.config.version, 1);
  assert.ok(Array.isArray(payload.metadata));
  const byPath = new Map(payload.metadata.map((entry) => [entry.path, entry]));
  assert.equal(byPath.get("port").scope, "restart");
  assert.equal(byPath.get("qq.enabled").scope, "transport");
  assert.equal(byPath.get("generation.maxOutputTokens").debugOverridable, true);
  assert.equal(byPath.get("ai.temperature").debugOverridable, false);
  assert.equal(byPath.get("backup.enabled").default, true);
  assert.deepEqual(byPath.get("backup.intervalMinutes").range, { min: 1, max: 1440 });
  const secret = byPath.get("ai.apiKey");
  assert.equal(secret.secret, true);
  assert.equal(secret.default, null);
  assert.deepEqual(Object.keys(payload.presets), ["quiet", "balanced", "active"]);
});

test("settings PATCH 在队列内比较版本并返回新配置", async (t) => {
  const app = await createFixture(t);
  const first = await api(app.base, app.token, "PATCH", "/api/settings", {
    expectedVersion: 1,
    patch: { inputDelayMs: 2000, qq: { enabled: false } },
  });
  assert.equal(first.status, 200);
  const saved = await first.json();
  assert.equal(saved.ok, true);
  assert.equal(saved.version, 2);
  assert.equal(saved.config.version, 2);
  assert.equal(saved.config.inputDelayMs, 2000);
  assert.equal(saved.transportRestartRequired, true);
  assert.equal(app.getConfig().inputDelayMs, 2000);

  const stale = await api(app.base, app.token, "PATCH", "/api/settings", {
    expectedVersion: 1,
    patch: { inputDelayMs: 9999 },
  });
  assert.equal(stale.status, 409);
  const conflict = await stale.json();
  assert.equal(conflict.code, "VERSION_CONFLICT");
  assert.equal(app.getConfig().inputDelayMs, 2000);
  assert.equal(app.saveCount(), 2);
});

test("settings PATCH 校验保留字段、必填版本与调试只读锁", async (t) => {
  const app = await createFixture(t);
  const reserved = await api(app.base, app.token, "PATCH", "/api/settings", {
    expectedVersion: 1,
    patch: { version: 7 },
  });
  assert.equal(reserved.status, 400);
  assert.equal((await reserved.json()).code, "RESERVED_FIELD");

  const missing = await api(app.base, app.token, "PATCH", "/api/settings", {
    patch: { inputDelayMs: 2000 },
  });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, "VALIDATION_ERROR");

  const lockedApp = await createFixture(t, {
    debugSessions: {
      async start() {
        throw new Error("not used");
      },
      async status() {
        return { ok: true, value: { active: true, closing: false, session: { sessionId: "s" } } };
      },
    },
  });
  const locked = await api(lockedApp.base, lockedApp.token, "PATCH", "/api/settings", {
    expectedVersion: 1,
    patch: { inputDelayMs: 2000 },
  });
  assert.equal(locked.status, 409);
  assert.equal((await locked.json()).code, "DEBUG_CONFIG_LOCKED");
  assert.equal(lockedApp.saveCount(), 0);
  assert.equal(lockedApp.getConfig().inputDelayMs, 2000);
});
