// 阶段2 恢复治理定向测试：缺最新撤权日志时读/发关闭；完整日志可重放身份与共享事实。
// 只使用合成状态根；不启动应用、不读真实 data/、不连接 QQ/OneBot。
import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { routeKey } from "../src/core/keys.js";
import { applyRestoreGovernance } from "../src/hub/restore-governance.js";
import { loadRuntimeGate } from "../src/hub/runtime-policy.js";
import { readRestoreMarker } from "../src/hub/restore-state.js";
import { IdentityService } from "../src/identity/service.js";
import { SourceService } from "../src/sources/service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const outputRoot = path.resolve(
  testDir,
  "../.harness/stage2-runtime/RUNTIME-RETRY/tmp/restore-governance-tests",
);
const NOW = Date.parse("2026-11-08T03:00:00Z");
const ROUTE = Object.freeze({
  platform: "onebot",
  namespace: "default",
  botAccountId: "bot-1",
  conversationType: "private",
  conversationId: "user-1",
});
const ROUTE_ID = routeKey(ROUTE);

let caseSeq = 0;

async function caseRoot(label) {
  caseSeq += 1;
  const dir = path.join(
    outputRoot,
    `case-${String(caseSeq).padStart(2, "0")}-${label}`,
  );
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

function journalLine(record) {
  return `${JSON.stringify(record)}\n`;
}

test("缺最新撤权日志：marker 保持 pending，普通读与外发都关闭", async (t) => {
  const root = await caseRoot("missing-journal");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const result = await applyRestoreGovernance({
    targetRoot: root,
    revocationsPath: path.join(root, "latest-revocations.jsonl"),
    now: () => NOW,
    logger: { error() {} },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "REVOCATIONS_MISSING");

  const marker = await readRestoreMarker(root);
  assert.equal(marker.version, 2);
  assert.equal(marker.outboundDisabled, true);
  assert.equal(marker.governance.status, "pending");
  assert.equal(marker.governance.error, "REVOCATIONS_MISSING");

  const gate = await loadRuntimeGate(root);
  gate.setReady(true);
  assert.equal(gate.isBusinessReadEnabled(), false);
  assert.equal(gate.isOutboundEnabled({ policy: { paused: false } }), false);
  assert.equal(
    gate.effectiveConfig({ policy: { paused: false } }).policy.paused,
    true,
  );
  assert.deepEqual(gate.restoreState(), {
    restored: true,
    markerVersion: 2,
    governanceComplete: false,
  });
});

test("完整撤权日志重放共享撤销与身份拆分，marker 完成后才开读", async (t) => {
  const root = await caseRoot("replay");
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  const storage = new SqliteStorage(root);
  await storage.init();
  const identity = new IdentityService(storage, { now: () => NOW });
  const sources = new SourceService(storage, {
    journalPath: path.join(storage.dataDir, "revocations.jsonl"),
    now: () => NOW,
  });
  const initialized = await sources.init();
  assert.equal(initialized.ok, true, initialized.message);

  storage.main
    .prepare(
      `INSERT INTO routes
         (id, platform, namespace, bot_account_id, kind, external_id, enabled)
       VALUES (?, ?, ?, ?, 'private', ?, 1)`,
    )
    .run(
      ROUTE_ID,
      ROUTE.platform,
      ROUTE.namespace,
      ROUTE.botAccountId,
      ROUTE.conversationId,
    );

  const imported = await identity.importLegacy(
    { "onebot:user-1": "alice", "onebot:user-2": "alice" },
    { operationId: "legacy-identity-links-v1" },
  );
  assert.equal(imported.ok, true, imported.message);
  const owner = await identity.resolve({
    platform: "onebot",
    namespace: "default",
    externalId: "user-1",
  });
  const peer = await identity.resolve({
    platform: "onebot",
    namespace: "default",
    externalId: "user-2",
  });
  const identityId = owner.value.identityId;
  const shared = await identity.setSharing(identityId, [ROUTE_ID], {
    operationId: "seed-share",
  });
  assert.equal(shared.ok, true, shared.message);
  await storage.close();

  const journalPath = path.join(root, "latest-revocations.jsonl");
  await writeFile(
    journalPath,
    journalLine({
      seq: 1,
      operationId: "restore-share-revoke",
      kind: "revoke",
      sourceKeys: [],
      routeIds: [],
      metadata: {
        reason: "test",
        actions: [{ type: "identity-share-remove", identityId, routeId: ROUTE_ID }],
      },
      createdAt: NOW,
    }) +
      journalLine({
        seq: 2,
        operationId: "restore-identity-split",
        kind: "revoke",
        sourceKeys: [],
        routeIds: [],
        metadata: {
          reason: "test",
          actions: [
            {
              type: "identity-split",
              linkId: peer.value.linkId,
              fromIdentityId: identityId,
            },
          ],
        },
        createdAt: NOW + 1,
      }),
    { encoding: "utf8", mode: 0o600 },
  );

  const applied = await applyRestoreGovernance({
    targetRoot: root,
    revocationsPath: journalPath,
    now: () => NOW + 2,
    logger: { error() {} },
  });
  assert.equal(applied.ok, true, applied.message);
  assert.equal(applied.value.markerVersion, 2);
  assert.equal(applied.value.lastSeq, 2);

  const marker = await readRestoreMarker(root);
  assert.equal(marker.governance.status, "complete");
  assert.equal(marker.governance.lastSeq, 2);

  const reopened = new SqliteStorage(root);
  await reopened.init();
  try {
    const after = new IdentityService(reopened, { now: () => NOW + 3 });
    const sharing = await after.getSharing(identityId);
    assert.equal(sharing.ok, true, sharing.message);
    assert.deepEqual(sharing.value.routeIds, []);

    const ownerAfter = await after.resolve({
      platform: "onebot",
      namespace: "default",
      externalId: "user-1",
    });
    const peerAfter = await after.resolve({
      platform: "onebot",
      namespace: "default",
      externalId: "user-2",
    });
    assert.notEqual(ownerAfter.value.identityId, peerAfter.value.identityId);
    assert.equal(ownerAfter.value.identityId, identityId);
  } finally {
    await reopened.close();
  }

  const gate = await loadRuntimeGate(root);
  gate.setReady(true);
  assert.equal(gate.isBusinessReadEnabled(), true);
  assert.equal(gate.isOutboundEnabled({ policy: { paused: false } }), false);
  assert.deepEqual(gate.restoreState(), {
    restored: true,
    markerVersion: 2,
    governanceComplete: true,
  });
});
