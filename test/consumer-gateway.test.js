// 阶段5 S5B 消费者接线：绑定控制只把明文令牌交给内存 transport，
// 持久计划/尝试/日志只保留脱敏占位与稳定错误码。合成目录、假 adapter，不连网。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { routeKey } from "../src/core/keys.js";
import { BindingCommandRouter } from "../src/hub/binding-commands.js";
import { BindingService } from "../src/identity/binding.js";
import { IdentityService } from "../src/identity/service.js";
import { ConversationDeliveryQueue } from "../src/gateway/delivery.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage5-implementation/S5B-CONSUMERS/tmp/consumer-tests",
);
const NOW = Date.parse("2026-11-13T04:00:00Z");

const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
});

let caseSeq = 0;

function config() {
  return {
    policy: { paused: false, allowedUsers: [], allowedGroups: [] },
  };
}

function gate() {
  return {
    isOutboundEnabled: () => true,
    isBusinessReadEnabled: () => true,
  };
}

function eventFor(route, id, text) {
  return {
    id,
    channel: "onebot",
    scope: "private",
    userId: route.conversationId,
    conversationId: route.conversationId,
    text,
    fact: {
      route,
      platformEventId: id,
      kind: "message",
      direction: "in",
      senderId: route.conversationId,
      text,
    },
  };
}

function insertRoute(storage, route) {
  storage.main
    .prepare(
      `INSERT INTO routes
         (id, platform, namespace, bot_account_id, kind, external_id, enabled)
       VALUES (?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      routeKey(route),
      route.platform,
      route.namespace,
      route.botAccountId,
      route.conversationType,
      route.conversationId,
    );
}

async function createCase(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const storage = new SqliteStorage(dir);
  await storage.init();
  const identity = new IdentityService(storage);
  return {
    storage,
    identity,
    journal: new DeliveryRepository(storage),
    async close() {
      await storage.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

function captureLogger() {
  const warnings = [];
  return {
    warnings,
    logger: {
      debug() {},
      info() {},
      warn(...args) {
        warnings.push(args.map((value) => String(value)).join(" "));
      },
      error() {},
    },
  };
}

function bindingRows(storage) {
  return {
    plans: storage.main.prepare("SELECT * FROM delivery_plans").all(),
    units: storage.main.prepare("SELECT * FROM delivery_units").all(),
    attempts: storage.main.prepare("SELECT * FROM delivery_attempts").all(),
    requests: storage.main.prepare("SELECT * FROM binding_requests").all(),
  };
}

test("绑定成功时明文令牌只交内存 transport，持久计划与尝试均脱敏", async () => {
  const c = await createCase("binding-redacted");
  try {
    insertRoute(c.storage, ROUTE);
    const { warnings, logger } = captureLogger();
    const binding = new BindingService(c.identity, { now: () => NOW });
    const sent = [];
    const adapter = {
      async send(event, reply) {
        sent.push({ event, text: reply.text });
        return { message_id: "platform-1" };
      },
    };
    const router = new BindingCommandRouter({
      binding,
      getConfig: () => config(),
      gate: gate(),
      canDeliver: () => ({ allowed: true }),
      journal: c.journal,
      queue: new ConversationDeliveryQueue(),
      logger,
      now: () => NOW,
    });

    const result = await router.handle(
      adapter,
      eventFor(ROUTE, "binding-1", "/绑定 发起"),
    );
    assert.equal(result.status, "sent");
    assert.equal(sent.length, 1);
    const token = /\/绑定 认领 (\S+)/u.exec(sent[0].text)?.[1];
    const requestId = /申请号：(\S+)/u.exec(sent[0].text)?.[1];
    assert.ok(token, "绑定命令必须逐字送达一次性令牌");
    assert.ok(requestId, "绑定命令必须逐字送达申请号");

    const rows = bindingRows(c.storage);
    assert.equal(rows.plans.length, 1);
    assert.equal(rows.plans[0].route_id, routeKey(ROUTE));
    assert.equal(rows.units.length, 1);
    assert.equal(rows.units[0].status, "sent");
    assert.deepEqual(JSON.parse(rows.units[0].payload_json), {
      redacted: true,
      text: "[redacted]",
    });
    assert.equal(rows.units[0].platform_message_id, "platform-1");
    assert.equal(rows.attempts.length, 1);
    assert.equal(rows.attempts[0].status, "sent");
    assert.equal(
      rows.requests[0].token_digest,
      createHash("sha256").update(token).digest("hex"),
    );
    assert.equal(JSON.stringify(rows).includes(token), false);
    assert.equal(warnings.length, 0);
    assert.equal(
      c.storage.main.prepare("SELECT COUNT(*) AS n FROM event_locator").get().n,
      0,
    );
  } finally {
    await c.close();
  }
});

test("绑定发送回显正文且结果不明时只保留稳定错误码", async () => {
  const c = await createCase("binding-failure-redacted");
  try {
    insertRoute(c.storage, ROUTE);
    const { warnings, logger } = captureLogger();
    const binding = new BindingService(c.identity, { now: () => NOW });
    const echoed = [];
    const adapter = {
      async send(event, reply) {
        echoed.push({ event, text: reply.text });
        const error = new Error(reply.text);
        error.code = "PLATFORM_ECHO";
        throw error;
      },
    };
    const router = new BindingCommandRouter({
      binding,
      getConfig: () => config(),
      gate: gate(),
      canDeliver: () => ({ allowed: true }),
      journal: c.journal,
      queue: new ConversationDeliveryQueue(),
      logger,
      now: () => NOW,
    });

    const result = await router.handle(
      adapter,
      eventFor(ROUTE, "binding-2", "/绑定 发起"),
    );
    // 平台只在内存中抛错，未给出“可证明未执行”的分类，按 unknown 收敛；
    // 不把可能已出网的结果假称 failed，也不重发。
    assert.equal(result.status, "unknown");
    assert.equal(result.errorCode, "PLATFORM_ECHO");
    const token = /\/绑定 认领 (\S+)/u.exec(echoed[0].text)?.[1];
    assert.ok(token, "假 adapter 内存里应收到明文令牌");

    const rows = bindingRows(c.storage);
    assert.equal(rows.units[0].status, "unknown");
    assert.equal(rows.attempts[0].status, "unknown");
    assert.equal(rows.attempts[0].error_code, "PLATFORM_ECHO");
    assert.equal(JSON.stringify(rows).includes(token), false);
    assert.equal(warnings.some((line) => line.includes(token)), false);
  } finally {
    await c.close();
  }
});

test("route 未登记时绑定先幂等登记最小 route 并落脱敏计划", async () => {
  const c = await createCase("binding-route-missing");
  try {
    const { warnings, logger } = captureLogger();
    const binding = new BindingService(c.identity, { now: () => NOW });
    const sent = [];
    const adapter = {
      async send(event, reply) {
        sent.push(reply.text);
        return { status: "sent", message_id: "binding-3-msg" };
      },
    };
    const router = new BindingCommandRouter({
      binding,
      getConfig: () => config(),
      gate: gate(),
      canDeliver: () => ({ allowed: true }),
      journal: c.journal,
      queue: new ConversationDeliveryQueue(),
      logger,
      now: () => NOW,
    });

    const result = await router.handle(
      adapter,
      eventFor(ROUTE, "binding-3", "/绑定 发起"),
    );
    assert.equal(result.status, "sent");
    assert.equal(sent.length, 1);
    assert.match(sent[0], /\/绑定 认领 \S+/u);
    const token = /\/绑定 认领 (\S+)/u.exec(sent[0])?.[1];
    assert.ok(token);

    // 首次控制回复也必须在 adapter 调用前已有持久、脱敏的 plan/unit/attempt。
    const route = c.storage.main
      .prepare("SELECT * FROM routes WHERE id = ?")
      .get(routeKey(ROUTE));
    assert.ok(route, "绑定发送前必须幂等登记最小 route 元数据");
    assert.equal(route.external_id, ROUTE.conversationId);
    assert.equal(route.kind, ROUTE.conversationType);
    assert.equal(route.enabled, 1);

    const rows = bindingRows(c.storage);
    assert.equal(rows.plans.length, 1);
    assert.equal(rows.plans[0].route_id, routeKey(ROUTE));
    assert.equal(rows.units.length, 1);
    assert.equal(rows.units[0].status, "sent");
    assert.deepEqual(JSON.parse(rows.units[0].payload_json), {
      redacted: true,
      text: "[redacted]",
    });
    assert.equal(rows.attempts.length, 1);
    assert.equal(rows.attempts[0].status, "sent");
    assert.equal(JSON.stringify(rows).includes(token), false);
    // 控制命令不采集聊天事实，也不新增身份/权限。
    assert.equal(
      c.storage.main.prepare("SELECT COUNT(*) AS n FROM event_locator").get().n,
      0,
    );
    assert.equal(warnings.length, 0);
  } finally {
    await c.close();
  }
});
