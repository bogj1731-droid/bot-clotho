// S7B-RESOURCES-RESTORE：新资源库独立治理 + 旧表情库只读桥接。
// 平台发送器是假的，不触网；资源库、来源服务、投递账本与 gateway 都是真实实现。
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { routeKey } from "../src/core/keys.js";
import { ConversationDeliveryQueue, deliveryCapabilities, deliverExpressionPlan } from "../src/compat/delivery.js";
import { buildExpressionPlan } from "../src/gateway/expression-plan.js";
import { assertPublicHttpsUrl, downloadBytes } from "../src/resources/download.js";
import { createResourceAuthority } from "../src/resources/authority.js";
import { ResourceRepository } from "../src/resources/repository.js";
import { SourceService, sourceKey } from "../src/sources/service.js";
import { DeliveryRepository } from "../src/storage/delivery.js";
import { SqliteStorage } from "../src/storage/sqlite.js";
import { StickerLibrary } from "../src/stickers.js";

const NOW = Date.parse("2026-11-14T01:00:00Z");
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Z4xQAAAAASUVORK5CYII=",
  "base64",
);
const PNG_PUBLIC = Buffer.concat([PNG, Buffer.from([0])]);
const logger = { debug() {}, info() {}, warn() {}, error() {} };

const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "s7b-resources",
  botAccountId: "bot-s7b",
  conversationType: "private",
  conversationId: "chat-s7b",
});
const ROUTE_ID = routeKey(ROUTE);

function config() {
  const value = structuredClone(defaultConfig);
  value.ai.apiKey = "test-key";
  value.demo = false;
  value.policy.paused = false;
  value.policy.cooldownMs = 0;
  value.replyDelay = { ...value.replyDelay, enabled: false };
  return value;
}

async function createCase(t, label) {
  const root = await mkdtemp(path.join(tmpdir(), `qqbot-s7b-${label}-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new SqliteStorage(root);
  await storage.init();
  storage.main
    .prepare(
      `INSERT OR IGNORE INTO routes
        (id, platform, namespace, bot_account_id, kind, external_id, enabled)
       VALUES (?, ?, ?, ?, 'private', ?, 1)`,
    )
    .run(ROUTE_ID, ROUTE.platform, ROUTE.namespace, ROUTE.botAccountId, ROUTE.conversationId);
  const sources = new SourceService(storage, {
    journalPath: path.join(root, "revocations.jsonl"),
    now: () => NOW,
  });
  await sources.init();
  return {
    root,
    storage,
    sources,
    async close() {
      await storage.close().catch(() => {});
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function observeSource(sources, messageId) {
  const key = sourceKey({ routeId: ROUTE_ID, platformMessageId: messageId });
  const result = await sources.observe({
    key,
    eventId: null,
    routeId: ROUTE_ID,
    audience: { kind: "private", routeIds: [ROUTE_ID] },
  });
  assert.equal(result.ok, true, result.message);
  return key;
}

function sourceRecords(sources) {
  return (keys) => sources.sourceRecords(keys);
}

async function writeLegacySticker(root, item, bytes = PNG) {
  const files = path.join(root, "data", "stickers", "files");
  await mkdir(files, { recursive: true });
  await writeFile(path.join(files, item.file), bytes, { mode: 0o600 });
  await writeFile(
    path.join(root, "data", "stickers", "index.json"),
    JSON.stringify({ version: 2, items: [item] }),
    { mode: 0o600 },
  );
}

test("① 旧 StickerLibrary 保持独立权威：重启不迁移、不双写、public/route 隔离", async (t) => {
  const c = await createCase(t, "legacy-owner");
  try {
    const key = await observeSource(c.sources, "legacy-source");
    const legacy = {
      id: "st_legacyroute",
      file: "st_legacyroute.png",
      sha256: null,
      sourceKey: "legacy-source-tuple",
      visibility: "route",
      routeId: ROUTE_ID,
      sourceKeys: [key],
      sourceEventIds: ["event-legacy"],
      summary: "旧路由表情",
      tags: ["旧"],
      category: "cute",
      cuteness: 0.9,
      interestingness: 0.2,
      createdAt: new Date(NOW).toISOString(),
      lastUsedAt: null,
      useCount: 0,
      size: PNG.length,
    };
    await writeLegacySticker(c.root, legacy);
    const indexPath = path.join(c.root, "data", "stickers", "index.json");
    const indexBefore = await readFile(indexPath, "utf8");
    const verifySources = async (keys) => {
      const result = await c.sources.sourceRecords(keys);
      if (!result?.ok) return { ok: false };
      return {
        ok: true,
        activeKeys: new Set(
          (result.value?.sources ?? [])
            .filter((row) => row?.status === "active")
            .map((row) => row.key),
        ),
      };
    };

    // 旧库独立初始化：不注入新资源库，不自动迁移、不复制正文。
    const library = new StickerLibrary({
      root: c.root,
      getConfig: async () => config(),
      logger,
      verifySources,
    });
    await library.init();
    assert.equal(library.status().count, 1);
    assert.equal(
      await stat(path.join(c.root, "data", "resources")).then(() => true).catch(() => false),
      false,
      "旧库初始化不得创建新资源目录",
    );
    assert.equal((await readFile(indexPath, "utf8")), indexBefore, "初始化不得改写旧 index.json");

    // 旧文件仍是唯一正文，管理列表保持旧语义（含 route）。
    assert.equal((await stat(path.join(c.root, "data", "stickers", "files", legacy.file))).isFile(), true);
    assert.equal((await library.listPublic()).some((entry) => entry.id === legacy.id), true);

    // 授权仍由 verify/claim 的当前 access 与来源复核隔离。
    assert.equal((await library.verifyResource({ id: legacy.id })).ok, false);
    assert.equal(
      (await library.verifyResource({ id: legacy.id, access: { routeId: ROUTE_ID } })).ok,
      true,
    );
    assert.equal(
      (await library.verifyResource({ id: legacy.id, access: { routeId: "route-other" } })).ok,
      false,
    );

    const claimedLegacy = await library.claim({
      conversationKey: "c1",
      id: legacy.id,
      config: config(),
      access: { routeId: ROUTE_ID },
    });
    assert.equal(claimedLegacy.ok, true, claimedLegacy.reason);
    assert.match(claimedLegacy.dataUrl, /^data:image\/png;base64,/u);
    const hydrated = await library.hydrateResource({
      id: legacy.id,
      access: { routeId: ROUTE_ID },
    });
    assert.equal(hydrated.ok, true, hydrated.reason);
    assert.match(hydrated.dataUrl, /^data:image\/png;base64,/u);

    // 管理员上传仍写旧 index.json，不写新资源表。
    const uploaded = await library.addUploaded({
      bytes: PNG_PUBLIC,
      fileName: "public.png",
      summary: "公开表情",
      tags: ["公开"],
      category: "cute",
      config: config(),
    });
    assert.equal(uploaded.ok, true, uploaded.reason);
    assert.equal(library.status().count, 2);
    const stored = JSON.parse(await readFile(indexPath, "utf8"));
    assert.equal(stored.items.length, 2);
    assert.equal(
      await stat(path.join(c.root, "data", "resources")).then(() => true).catch(() => false),
      false,
      "旧库写路径不得创建/写入新资源目录",
    );

    // 重启仍是原 owner：不会重复迁移，也不会把 route 自动变 public。
    const second = new StickerLibrary({
      root: c.root,
      getConfig: async () => config(),
      logger,
      verifySources,
    });
    await second.init();
    assert.equal(second.status().count, 2);
    assert.equal((await second.list()).some((entry) => entry.id === legacy.id), true);
    assert.equal((await second.list()).some((entry) => entry.id === uploaded.entry.id), true);
    assert.equal((await second.verifyResource({ id: legacy.id })).ok, false);
  } finally {
    await c.close();
  }
});

test("② 撤源、TTL 清理与下载后版本提交：不可复活、可重复清理", async (t) => {
  const c = await createCase(t, "governance");
  try {
    const resources = new ResourceRepository({
      storage: c.storage,
      root: c.root,
      sourceRecords: sourceRecords(c.sources),
      now: () => NOW,
      logger,
    });
    await resources.init();
    const key = await observeSource(c.sources, "revoke-source");
    const created = await resources.register({
      bytes: PNG,
      kind: "image",
      visibility: "route",
      routeId: ROUTE_ID,
      sourceKeys: [key],
      ttlMs: null,
      metadata: { summary: "撤源样本" },
    });
    assert.equal(created.ok, true, created.reason);
    assert.equal((await resources.verifyResource({ id: created.id, access: { routeId: ROUTE_ID } })).ok, true);

    const revoked = await c.sources.invalidate({
      operationId: "revoke-s7b-resource",
      kind: "revoke",
      sourceKeys: [key],
    });
    assert.equal(revoked.ok, true, revoked.message);
    const afterRevoke = await resources.verifyResource({
      id: created.id,
      access: { routeId: ROUTE_ID },
    });
    assert.equal(afterRevoke.ok, false);
    assert.equal(afterRevoke.reason, "source_stale");
    assert.equal(
      (await resources.hydrate({ id: created.id, access: { routeId: ROUTE_ID } })).ok,
      false,
      "撤源后不得再 hydrate",
    );

    // 可注入时钟验证 TTL 与幂等清理。
    let clock = NOW + 10_000;
    const ttlKey = await observeSource(c.sources, "ttl-source");
    const ttl = new ResourceRepository({
      storage: c.storage,
      root: c.root,
      sourceRecords: sourceRecords(c.sources),
      now: () => clock,
      logger,
    });
    await ttl.init();
    const ttlCreated = await ttl.register({
      id: "res_ttlcleanup",
      bytes: PNG_PUBLIC,
      visibility: "route",
      routeId: ROUTE_ID,
      sourceKeys: [ttlKey],
      ttlMs: 1_000,
    });
    assert.equal(ttlCreated.ok, true, ttlCreated.reason);
    assert.equal((await ttl.verifyResource({ id: ttlCreated.id, access: { routeId: ROUTE_ID } })).ok, true);
    clock += 2_000;
    assert.deepEqual(await ttl.cleanupExpired(), { ok: true, cleaned: 1 });
    assert.deepEqual(await ttl.cleanupExpired(), { ok: true, cleaned: 0 });
    assert.equal((await ttl.verifyResource({ id: ttlCreated.id, access: { routeId: ROUTE_ID } })).reason, "resource_expired");
    const filesAfterCleanup = await readdir(path.join(c.root, "data", "resources", "files"));
    assert.equal(filesAfterCleanup.includes("res_ttlcleanup.png"), false);

    // 下载完成后才提交；下载期间撤源必须拒绝落库/落盘。
    const lateKey = await observeSource(c.sources, "late-source");
    let releaseFetch;
    let fetchStarted;
    const started = new Promise((resolve) => {
      fetchStarted = resolve;
    });
    const fetchImpl = () => {
      fetchStarted();
      return new Promise((resolve) => {
        releaseFetch = resolve;
      });
    };
    const late = new ResourceRepository({
      storage: c.storage,
      root: c.root,
      sourceRecords: sourceRecords(c.sources),
      fetchImpl,
      now: () => NOW,
      logger,
    });
    const filesBeforeLate = await readdir(path.join(c.root, "data", "resources", "files"));
    const pending = late.registerDownload({
      url: "https://93.184.216.34/late.png",
      bytes: undefined,
      kind: "image",
      visibility: "route",
      routeId: ROUTE_ID,
      sourceKeys: [lateKey],
      ttlMs: null,
    });
    await started;
    await c.sources.invalidate({
      operationId: "revoke-during-download",
      kind: "revoke",
      sourceKeys: [lateKey],
    });
    releaseFetch(new Response(PNG, { status: 200, headers: { "content-length": String(PNG.length) } }));
    const lateResult = await pending;
    assert.equal(lateResult.ok, false);
    assert.equal(lateResult.reason, "source_stale");
    const lateFiles = await readdir(path.join(c.root, "data", "resources", "files"));
    assert.deepEqual(lateFiles.sort(), filesBeforeLate.sort(), "撤销后的晚到下载不得产生文件");
  } finally {
    await c.close();
  }
});

test("③ 真实 ExpressionPlan/Gateway/Sticker：只存 resourceId，逐单元复核与短时 hydrate", async (t) => {
  const c = await createCase(t, "gateway");
  try {
    const key = await observeSource(c.sources, "gateway-source");
    const legacy = {
      id: "st_gatewayroute",
      file: "st_gatewayroute.png",
      sha256: null,
      sourceKey: "gateway-source-tuple",
      visibility: "route",
      routeId: ROUTE_ID,
      sourceKeys: [key],
      sourceEventIds: ["event-gateway"],
      summary: "gateway 路由表情",
      tags: ["网关"],
      category: "cute",
      cuteness: 0.8,
      interestingness: 0.4,
      createdAt: new Date(NOW).toISOString(),
      lastUsedAt: null,
      useCount: 0,
      size: PNG.length,
    };
    await writeLegacySticker(c.root, legacy);
    const resources = new ResourceRepository({
      storage: c.storage,
      root: c.root,
      sourceRecords: sourceRecords(c.sources),
      now: () => NOW,
      logger,
    });
    await resources.init();
    // 旧表情库不注入新资源库：index.json 与旧文件仍是它的唯一权威；
    // 只通过 verifySources 复核旧 route 来源，再经只读桥接发送。
    const library = new StickerLibrary({
      root: c.root,
      getConfig: async () => config(),
      logger,
      verifySources: async (keys) => {
        const result = await c.sources.sourceRecords(keys);
        if (!result?.ok) return { ok: false };
        return {
          ok: true,
          activeKeys: new Set(
            (result.value?.sources ?? [])
              .filter((row) => row?.status === "active")
              .map((row) => row.key),
          ),
        };
      },
    });
    await library.init();
    const authority = createResourceAuthority({ stickers: library, resources });
    const claimed = await library.claim({
      conversationKey: "c3",
      id: legacy.id,
      config: config(),
      access: { routeId: ROUTE_ID },
    });
    assert.equal(claimed.ok, true, claimed.reason);
    assert.equal(claimed.resource.visibility, "route");
    assert.deepEqual(claimed.resource.sourceKeys, [key]);

    const access = { routeId: ROUTE_ID, route: ROUTE };
    const plan = buildExpressionPlan({
      text: "一",
      media: [{ dataUrl: claimed.dataUrl, resource: claimed.resource }],
      route: ROUTE,
      access,
      sourceEventIds: [],
      now: NOW,
    });
    const imageUnit = plan.units.find((unit) => unit.kind === "image");
    assert.ok(imageUnit);
    assert.deepEqual(plan.units.map((unit) => unit.kind), ["text", "image"]);
    assert.match(imageUnit.payload.dataUrl, /^data:image\/png;base64,/u);

    const journal = new DeliveryRepository(c.storage);
    const queue = new ConversationDeliveryQueue();
    const event = {
      id: "gateway-event",
      channel: "onebot",
      scope: "private",
      userId: ROUTE.conversationId,
      conversationId: ROUTE.conversationId,
      text: "一",
      attachments: [],
      timestamp: NOW,
    };
    const sent = [];
    let revoked = false;
    let revokeResult = null;
    const imageChecks = [];
    const outcome = await deliverExpressionPlan({
      queue,
      key: "s7b-resource-stream",
      event,
      reply: { text: "" },
      plan,
      capabilities: deliveryCapabilities(event.channel),
      journal,
      routeId: ROUTE_ID,
      sourceEventIds: [],
      now: () => NOW,
      verifyResource: async (unit) => {
        const allowed = await authority.verifyResource(unit, access);
        if (unit.kind === "image") {
          imageChecks.push(allowed ? "ok" : "denied");
        }
        return allowed;
      },
      hydrateResource: async (unit) => authority.hydrateResource(unit, access),
      afterUnitSent: async (unit) => {
        if (unit.kind === "text" && !revoked) {
          revoked = true;
          revokeResult = await c.sources.invalidate({
            operationId: "revoke-between-units",
            kind: "revoke",
            sourceKeys: [key],
          });
        }
      },
      send: async (_event, reply) => {
        sent.push(reply);
        return { message_id: `platform-${sent.length}` };
      },
    });
    assert.equal(revokeResult?.ok, true, revokeResult?.message);
    assert.deepEqual(imageChecks, ["denied"]);
    assert.equal(outcome.status, "partial", "第二单元在撤源后必须被阻止");
    assert.equal(outcome.reason, "untrusted_media");
    assert.equal(outcome.sentUnits.length, 1);
    assert.equal(sent.length, 1);
    const rows = c.storage.main
      .prepare("SELECT kind, payload_json, status FROM delivery_units ORDER BY ordinal")
      .all();
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.payload_json.includes("data:image"), false, "账本不得保存正文/base64");
      assert.equal(row.payload_json.includes("base64"), false);
    }
    assert.deepEqual(JSON.parse(rows[1].payload_json), { resourceId: legacy.id });
    assert.equal(rows[1].status, "cancelled");

    // 新资源域：public image 由 ResourceRepository 注册并发送；adapter 收到
    // 当次 hydrate 的 data URL，账本仍只落 resourceId。
    const created = await resources.register({
      bytes: PNG_PUBLIC,
      kind: "image",
      visibility: "public",
      ttlMs: null,
      metadata: { summary: "新资源公开图" },
    });
    assert.equal(created.ok, true, created.reason);
    const legalPlan = buildExpressionPlan({
      text: "二",
      media: [
        {
          dataUrl: `data:image/png;base64,${PNG_PUBLIC.toString("base64")}`,
          resource: {
            kind: "image",
            id: created.id,
            visibility: "public",
            routeId: null,
            sourceKeys: [],
          },
        },
      ],
      route: ROUTE,
      access,
      sourceEventIds: [],
      now: NOW,
    });
    assert.equal(legalPlan.units.find((unit) => unit.kind === "image").resource.kind, "image");
    const legalSent = [];
    const legalOutcome = await deliverExpressionPlan({
      queue,
      key: "s7b-resource-stream-2",
      event,
      reply: { text: "" },
      plan: legalPlan,
      capabilities: deliveryCapabilities(event.channel),
      journal,
      routeId: ROUTE_ID,
      sourceEventIds: [],
      now: () => NOW,
      verifyResource: async (unit) => authority.verifyResource(unit, access),
      hydrateResource: async (unit) => authority.hydrateResource(unit, access),
      send: async (_event, reply) => {
        legalSent.push(reply);
        return { message_id: `legal-${legalSent.length}` };
      },
    });
    assert.equal(legalOutcome.status, "sent", legalOutcome.reason);
    assert.equal(legalSent.length, 2);
    assert.match(legalSent[1].images[0], /^data:image\/png;base64,/u);
    const legalRows = c.storage.main
      .prepare(
        `SELECT u.payload_json FROM delivery_units u
          JOIN delivery_plans p ON p.id = u.plan_id
         WHERE p.route_id = ? AND u.kind = 'image'
         ORDER BY u.rowid DESC LIMIT 1`,
      )
      .all(ROUTE_ID);
    assert.equal(legalRows[0].payload_json.includes("data:image"), false);
    assert.equal(legalRows[0].payload_json.includes("base64"), false);
    assert.deepEqual(JSON.parse(legalRows[0].payload_json), { resourceId: created.id });
  } finally {
    await c.close();
  }
});

test("④ 受控下载拒绝非法 URL/大小/格式，导出元数据不含路径或正文", async (t) => {
  let fetchCalls = 0;
  const fetchImpl = async (url) => {
    fetchCalls += 1;
    if (String(url).includes("not-image")) {
      return new Response("not an image", {
        status: 200,
        headers: { "content-length": "12" },
      });
    }
    return new Response(PNG, { status: 200, headers: { "content-length": String(PNG.length) } });
  };
  const root = await mkdtemp(path.join(tmpdir(), "qqbot-s7b-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new SqliteStorage(root);
  await storage.init();
  const repository = new ResourceRepository({
    storage,
    root,
    fetchImpl,
    sourceRecords: async () => ({ ok: true, sources: [] }),
    now: () => NOW,
    logger,
  });
  try {
    for (const [url, reason] of [
      ["http://93.184.216.34/x.png", "https_required"],
      ["file:///etc/passwd", "https_required"],
      ["https://localhost/x.png", "blocked_host"],
      ["https://127.0.0.1/x.png", "blocked_address"],
      ["https://user:pass@93.184.216.34/x.png", "url_credentials"],
      ["not a url", "invalid_url"],
    ]) {
      await assert.rejects(assertPublicHttpsUrl(url), (error) => error.code === reason, url);
    }
    await assert.rejects(
      assertPublicHttpsUrl("https://example.test/x.png", {
        lookupImpl: async () => [{ address: "10.1.2.3", family: 4 }],
      }),
      (error) => error.code === "blocked_address",
    );
    assert.equal(fetchCalls, 0, "非法 URL 不得发起 fetch");

    const redirected = await downloadBytes("https://93.184.216.34/start.png", {
      fetchImpl: async () => {
        fetchCalls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://93.184.216.34/evil.png" },
        });
      },
    });
    assert.equal(redirected.reason, "https_required");
    assert.equal(fetchCalls, 1, "重定向每一跳都要重新检查");

    const tooLarge = await downloadBytes("https://93.184.216.34/big.png", {
      fetchImpl: async () =>
        new Response(Buffer.alloc(32), {
          status: 200,
          headers: { "content-length": "32" },
        }),
      maxBytes: 8,
    });
    assert.equal(tooLarge.reason, "too_large");

    const nonImage = await repository.registerDownload({
      url: "https://93.184.216.34/not-image.png",
      kind: "image",
      visibility: "public",
      ttlMs: null,
    });
    assert.equal(nonImage.ok, false);
    assert.equal(nonImage.reason, "unsupported_type");
    const files = await readdir(path.join(root, "data", "resources", "files")).catch(() => []);
    assert.equal(files.filter((name) => !name.startsWith(".")).length, 0, "拒绝的下载不得落盘");

    const created = await repository.register({
      bytes: PNG,
      kind: "image",
      visibility: "public",
      ttlMs: null,
      metadata: { summary: "元数据" },
    });
    assert.equal(created.ok, true, created.reason);
    const metadata = await repository.getMetadata({ id: created.id });
    assert.equal(metadata.ok, true, metadata.reason);
    const serialized = JSON.stringify(metadata.resource);
    assert.equal(serialized.includes(root), false);
    assert.equal(serialized.includes("data/resources"), false);
    assert.equal(serialized.includes("base64"), false);
    assert.equal(serialized.includes("dataUrl"), false);
    for (const key of ["fileRel", "fileName", "filePath", "localPath", "bytes"]) {
      assert.equal(Object.hasOwn(metadata.resource, key), false, key);
    }
    const listed = await repository.listVisible();
    assert.equal(JSON.stringify(listed).includes(root), false);
    assert.equal(JSON.stringify(listed).includes("dataUrl"), false);
  } finally {
    await storage.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
