import assert from "node:assert/strict";
import test from "node:test";

import { api, createFixture } from "./fixture.js";

function consoleStorage() {
  return {
    main: {
      prepare(sql) {
        if (sql.includes("FROM identities")) {
          return {
            all: () => [{ id: "identity-1", status: "active", version: 3 }],
          };
        }
        if (sql.includes("FROM platform_links")) {
          return {
            all: () => [
              { platform: "qq", namespace: "onebot", external_id: "user-1" },
            ],
          };
        }
        if (sql.includes("kind = 'group'")) {
          return {
            all: () => [
              {
                id: "group-route-1",
                platform: "qq",
                namespace: "onebot",
                bot_account_id: "10001",
                external_id: "30001",
                enabled: 1,
              },
            ],
          };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      },
    },
  };
}

test("runtime 视图只暴露真实服务状态与缺省原因", async (t) => {
  const app = await createFixture(t, {
    rhythm: { async current() { return { ok: true, value: { state: "active", day: "2026-11-16" } }; } },
    budget: { async summary() { return { ok: true, value: { remainingMicros: 100, requests: 2 } }; } },
    actions: { async status() { return { ok: true, value: { active: 0, counts: { total: 1 } } }; } },
    debugSessions: {
      async start() {},
      async status() { return { ok: true, value: { active: false, closing: false, session: null } }; },
    },
    backupManager: {
      async status() { return { enabled: true, offsite: { configured: false, status: "not_configured" } }; },
    },
  });
  const response = await api(app.base, app.token, "GET", "/api/runtime");
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.available, true);
  assert.equal(payload.rhythm.state, "active");
  assert.equal(payload.budget.requests, 2);
  assert.equal(payload.actions.counts.total, 1);
  assert.equal(payload.debug.session, null);
  assert.equal(payload.backup.enabled, true);
  assert.equal(payload.capabilities.rhythm.available, true);
  assert.equal(payload.capabilities.rhythm.reason, null);
  assert.equal(payload.capabilities.offsite.available, false);

  const missing = await createFixture(t);
  const emptyPayload = await (await api(missing.base, missing.token, "GET", "/api/runtime")).json();
  assert.equal(emptyPayload.rhythm, null);
  assert.equal(emptyPayload.capabilities.rhythm.available, false);
  assert.match(emptyPayload.capabilities.rhythm.reason, /未装配/);
});

test("console 九视图数据来自真实表且有界，扩展状态脱敏", async (t) => {
  const app = await createFixture(t, {
    storage: consoleStorage(),
    qzone: {
      async status() {
        return { connected: true, token: "must-not-leak" };
      },
    },
    stickers: {
      detail: { count: 2 },
    },
  });
  const response = await api(app.base, app.token, "GET", "/api/console");
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.sections.identities.items, [
    {
      id: "identity-1",
      status: "active",
      version: 3,
      links: [{ platform: "qq", namespace: "onebot", externalId: "user-1" }],
    },
  ]);
  assert.equal(payload.sections.identities.detail.limit, 50);
  assert.equal(payload.sections.groups.items[0].conversationId, "30001");
  assert.equal(payload.sections.groups.items[0].enabled, true);
  assert.equal(payload.sections.persona.available, true);
  assert.equal(payload.sections.persona.detail.name, "Alice");
  assert.equal(payload.sections.extensions.items.length, 2);
  const raw = JSON.stringify(payload);
  assert.equal(raw.includes("must-not-leak"), false);
  assert.equal(raw.includes("[redacted]"), true);
});

test("未装配身份/群/扩展时显式 unavailable 而不是空壳成功", async (t) => {
  const app = await createFixture(t);
  const payload = await (await api(app.base, app.token, "GET", "/api/console")).json();
  assert.equal(payload.sections.identities.available, false);
  assert.match(payload.sections.identities.reason, /未装配/);
  assert.equal(payload.sections.identities.items.length, 0);
  assert.equal(payload.sections.persona.available, true);
  assert.equal(payload.sections.persona.detail.name, "Alice");
  assert.equal(payload.sections.extensions.available, false);
  assert.equal(payload.sections.extensions.reason, "扩展状态未装配");
});
