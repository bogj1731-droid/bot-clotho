// Clotho 05 PersonaStudio 定向测试（T05）。
// 仅使用 T05/tmp 下的临时 SQLite、合成人格包与合成素材；不触碰真实 data/
// napcat/账号/凭据，不访问网络，不启动服务。
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import test from "node:test";

import { PersonaService } from "../src/persona/identity-service.js";
import { loadPersonaSnapshot } from "../src/persona/loader.js";
import { DEFAULT_PERSONA } from "../src/persona/default-persona.js";
import { PersonaPublishService } from "../src/persona/publish-service.js";
import { PersonaDraftService } from "../src/persona/studio/draft-service.js";
import {
  DRAFT_FIELD_PATHS,
  compileDraftFields,
  contentDigest,
  diffDraftFields,
  effectiveFieldValue,
  validateV2PersonaPackage,
} from "../src/persona/studio/package-format.js";
import { PersonaSnapshotService } from "../src/persona/studio/snapshot-service.js";
import { SqliteStorage } from "../src/storage/sqlite.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const TEST_TMP_ROOT = path.join(
  REPO_ROOT,
  ".harness",
  "runs",
  "clotho-development-v1.0",
  "T05",
  "tmp",
);
const NOW = Date.UTC(2026, 5, 1, 0, 0, 0);

function makeTempDir() {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, "clotho05-"));
}

function valueOf(result, label = "result") {
  assert.equal(
    result.ok,
    true,
    `${label} 失败: ${result.code ?? "UNKNOWN"}: ${result.message ?? ""}`,
  );
  return result.value;
}

function expectConflict(result, code) {
  assert.equal(result.ok, false, `期望冲突 ${code}`);
  assert.equal(result.code, code);
  assert.equal(result.status, 409, `${code} 必须带 409 状态`);
}

function fieldOf(draft, fieldPath) {
  const field = draft.fields.find((item) => item.path === fieldPath);
  assert.ok(field, `字段不存在: ${fieldPath}`);
  return field;
}

async function openCase(t) {
  const dir = makeTempDir();
  const dataDir = path.join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const clock = { now: NOW };
  const storage = new SqliteStorage(dir, { dataDir });
  await storage.init();
  const personaService = new PersonaService(storage, {
    now: () => clock.now,
  });
  const drafts = new PersonaDraftService(storage, { now: () => clock.now });
  const snapshots = new PersonaSnapshotService(storage, { now: () => clock.now });
  const publish = new PersonaPublishService(storage, {
    now: () => clock.now,
    personaService,
    snapshotService: snapshots,
  });
  t.after(async () => {
    try {
      await storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  return { dir, clock, storage, personaService, drafts, snapshots, publish };
}

let seedSequence = 0;

async function createPublishedPersona(
  c,
  { name = "测试汐", identity = "这是测试人格的身份描述。", humor = "medium" } = {},
) {
  seedSequence += 1;
  const draftId = `draft-seed-${seedSequence}`;
  const created = valueOf(
    await c.drafts.createDraft({
      id: draftId,
      materials: [{ id: "m1", kind: "text", content: `素材：${identity}` }],
    }),
    "createDraft",
  );
  assert.equal(created.fields.length, DRAFT_FIELD_PATHS.length);
  const edited = valueOf(
    await c.drafts.updateDraft(draftId, {
      expectedRev: created.draftRev,
      edits: [
        {
          path: "displayName",
          action: "edit",
          value: name,
          decision: "accepted",
        },
        {
          path: "sections.identity",
          action: "edit",
          value: identity,
          decision: "accepted",
        },
        {
          path: "language",
          action: "edit",
          value: "zh",
          decision: "accepted",
        },
        {
          path: "behavior.humor",
          action: "edit",
          value: humor,
          decision: "accepted",
        },
      ],
    }),
    "updateDraft",
  );
  valueOf(
    await c.drafts.approveDraft(draftId, { expectedRev: edited.draftRev }),
    "approveDraft",
  );
  const published = valueOf(
    await c.publish.publish({ draftId, expectedVersion: 0 }),
    "publish",
  );
  assert.equal(published.createdPersona, true);
  assert.equal(published.packageRev, 1);
  return {
    personaId: published.personaId,
    draftId,
    published,
  };
}

test("未知项保持未知：草稿不补默认值，逐字段差异只标真实变化，自动补丁不越权", async (t) => {
  const c = await openCase(t);

  // v2 规范拒绝框架控制字段。
  for (const value of [
    { permissions: { tools: true } },
    { budget: 100 },
    { scripts: ["rm -rf /"] },
    { bindings: [] },
  ]) {
    const result = validateV2PersonaPackage(
      {
        schemaVersion: 2,
        packageId: "pkg-forbidden",
        revision: 1,
        displayName: "禁",
        sections: { identity: "身份" },
        ...value,
      },
      { label: "人格包", strictUnknown: true },
    );
    assert.equal(result.ok, false, `应拒绝 ${Object.keys(value)[0]}`);
    assert.match(result.error, /禁止|框架控制/);
  }

  const draft = valueOf(
    await c.drafts.createDraft({
      id: "draft-unknown",
      materials: [
        { id: "m1", kind: "text", content: "我是汐，喜欢夜晚聊天。" },
      ],
    }),
    "createDraft",
  );
  assert.equal(draft.state, "draft");
  assert.equal(draft.draftRev, 1);
  assert.equal(draft.personaId, null);
  assert.equal(draft.fields.length, DRAFT_FIELD_PATHS.length);
  for (const field of draft.fields) {
    assert.equal(field.value, null, `${field.path} 应保持未知`);
    assert.equal(field.missing, true);
    assert.equal(field.origin, "missing");
    assert.equal(field.decision, "unknown");
  }
  assert.equal(
    effectiveFieldValue(fieldOf(draft, "behavior.likeAffinity")),
    "unspecified",
    "行为维度未知以 unspecified 展示，而不是编造档位",
  );

  const edited = valueOf(
    await c.drafts.updateDraft(draft.id, {
      expectedRev: draft.draftRev,
      edits: [
        {
          path: "displayName",
          action: "edit",
          value: "小汐",
          decision: "pending",
        },
        {
          path: "sections.voice",
          action: "edit",
          value: "声音柔软",
          refs: [{ materialId: "m1", quote: "喜欢夜晚聊天" }],
          uncertainty: { level: "medium", reason: "只有一句材料" },
          decision: "pending",
        },
        {
          path: "behavior.humor",
          action: "edit",
          value: "high",
          decision: "pending",
        },
      ],
    }),
    "updateDraft",
  );
  assert.equal(edited.draftRev, 2);
  assert.equal(fieldOf(edited, "displayName").value, "小汐");
  assert.equal(
    fieldOf(edited, "sections.voice").refs[0].materialId,
    "m1",
  );
  assert.equal(fieldOf(edited, "sections.identity").missing, true);
  assert.equal(fieldOf(edited, "sections.character").missing, true);

  // 逐字段差异：只有三个被修改的字段标记 changed。
  const diff = diffDraftFields(draft.fields, edited.fields);
  assert.equal(diff.length, DRAFT_FIELD_PATHS.length);
  const changed = diff.filter((entry) => entry.changed).map((entry) => entry.path);
  assert.deepEqual(changed, [
    "displayName",
    "sections.voice",
    "behavior.humor",
  ]);
  const voiceDiff = diff.find((entry) => entry.path === "sections.voice");
  assert.equal(voiceDiff.beforeValue, null);
  assert.equal(
    voiceDiff.afterValue,
    null,
    "待审字段尚不是有效值，展示值仍按未知处理",
  );
  assert.equal(voiceDiff.after.value, "声音柔软");
  assert.equal(voiceDiff.beforeDecision, "unknown");
  assert.equal(voiceDiff.afterDecision, "pending");

  // 自动补丁不能改已锁定字段，只能补未锁定推断字段。
  const patched = valueOf(
    await c.drafts.submitAutoPatches(draft.id, {
      expectedRev: edited.draftRev,
      patches: [
        {
          path: "displayName",
          value: "被覆盖的名字",
          origin: "inferred",
        },
        {
          path: "sections.character",
          value: "冷静但直接",
          origin: "inferred",
          uncertainty: { level: "high", reason: "弱推断" },
          decision: "pending",
        },
      ],
    }),
    "submitAutoPatches",
  );
  assert.deepEqual(
    patched.skipped.map((item) => item.path),
    ["displayName"],
  );
  assert.equal(fieldOf(patched.draft, "displayName").value, "小汐");
  assert.equal(fieldOf(patched.draft, "sections.character").origin, "inferred");
  assert.equal(patched.draft.draftRev, 3);

  // 定向舍弃高不确定性推断只影响该推断字段。
  const discarded = valueOf(
    await c.drafts.discardHighUncertainty(draft.id, {
      expectedRev: patched.draft.draftRev,
    }),
    "discardHighUncertainty",
  );
  assert.deepEqual(discarded.removedPaths, ["sections.character"]);
  assert.equal(fieldOf(discarded.draft, "sections.character").missing, true);
  assert.equal(fieldOf(discarded.draft, "sections.voice").value, "声音柔软");
  assert.equal(discarded.draft.draftRev, 4);

  // 接受待审字段后审核；未接受的未知字段不进入编译包。
  const accepted = valueOf(
    await c.drafts.updateDraft(draft.id, {
      expectedRev: discarded.draft.draftRev,
      edits: [
        { path: "displayName", action: "accept" },
        { path: "sections.voice", action: "accept" },
        { path: "behavior.humor", action: "accept" },
      ],
    }),
    "accept",
  );
  const approval = valueOf(
    await c.drafts.approveDraft(draft.id, { expectedRev: accepted.draftRev }),
    "approveDraft",
  );
  assert.equal(approval.state, "approved");
  const current = valueOf(await c.drafts.getDraft(draft.id), "getDraft");
  const compiled = compileDraftFields(current.fields, {
    packageId: current.packageId,
    revision: 1,
  });
  assert.equal(compiled.ok, true, compiled.error);
  assert.equal(compiled.value.displayName, "小汐");
  assert.deepEqual(compiled.value.sections, { voice: "声音柔软" });
  assert.equal(compiled.value.language, null, "未知语言保持 null");
  assert.equal(compiled.value.behavior.humor, "high");
  assert.equal(compiled.value.behavior.initiative, "unspecified");
  assert.equal(compiled.value.behavior.likeAffinity, "unspecified");
  assert.equal(Object.hasOwn(compiled.value, "preferences"), false);
  assert.equal(Object.hasOwn(compiled.value, "opinions"), false);
});

test("发布必须使用已批准草稿与 expectedVersion；旧批准、旧版本与重放返回 409", async (t) => {
  const c = await openCase(t);
  const { personaId } = await createPublishedPersona(c);
  const beforeSnapshot = valueOf(
    await c.snapshots.current(personaId),
    "snapshot-before",
  );
  assert.equal(beforeSnapshot.packageRev, 1);
  assert.equal(beforeSnapshot.sections.identity, "这是测试人格的身份描述。");

  // 从已发布版本创建的草稿自带已接受锁定字段，但仍是未批准草稿。
  const draft = valueOf(
    await c.drafts.createDraft({ id: "draft-v2", personaId }),
    "createDraft-existing",
  );
  assert.equal(draft.baseRev, 1);
  assert.equal(fieldOf(draft, "displayName").value, "测试汐");
  assert.equal(fieldOf(draft, "displayName").decision, "accepted");
  assert.equal(fieldOf(draft, "displayName").locked, true);
  assert.equal(fieldOf(draft, "language").decision, "accepted");

  expectConflict(
    await c.publish.publish({ draftId: draft.id, expectedVersion: 1 }),
    "APPROVAL_STALE",
  );
  assert.equal(
    valueOf(await c.drafts.getDraft(draft.id)).state,
    "draft",
    "失败发布不得改变草稿状态",
  );

  const edited = valueOf(
    await c.drafts.updateDraft(draft.id, {
      expectedRev: draft.draftRev,
      edits: [
        {
          path: "sections.voice",
          action: "edit",
          value: "新的声音设定",
          decision: "accepted",
        },
        {
          path: "preferences",
          action: "edit",
          value: ["喜欢安静"],
          decision: "accepted",
        },
        {
          path: "behavior.humor",
          action: "edit",
          value: "high",
          decision: "accepted",
        },
      ],
    }),
    "updateDraft",
  );
  assert.equal(edited.draftRev, 2);

  // 草稿已批准但预期在线版本过期：409，且在线版本保持不变。
  const approved = valueOf(
    await c.drafts.approveDraft(draft.id, { expectedRev: edited.draftRev }),
    "approveDraft",
  );
  assert.equal(approved.contentHash, contentDigest(edited.fields));
  expectConflict(
    await c.publish.publish({ draftId: draft.id, expectedVersion: 0 }),
    "PERSONA_VERSION_CONFLICT",
  );
  expectConflict(
    await c.publish.publish({
      draftId: draft.id,
      expectedVersion: 1,
      expectedDraftRev: edited.draftRev - 1,
    }),
    "DRAFT_VERSION_CONFLICT",
  );
  assert.equal(
    valueOf(await c.snapshots.current(personaId)).packageRev,
    1,
    "冲突发布不能改变在线版本",
  );

  const published = valueOf(
    await c.publish.publish({
      draftId: draft.id,
      expectedVersion: 1,
      expectedDraftRev: edited.draftRev,
    }),
    "publish-v2",
  );
  assert.equal(published.personaId, personaId);
  assert.equal(published.packageRev, 2);
  assert.equal(published.previousVersion, 1);
  assert.equal(published.displayName, "测试汐");
  assert.equal(published.approvalHash, approved.contentHash);
  assert.equal(JSON.parse(JSON.stringify(published.affectedAccounts)).length, 0);

  const after = valueOf(await c.snapshots.current(personaId), "snapshot-after");
  assert.equal(after.packageRev, 2);
  assert.equal(after.sections.identity, "这是测试人格的身份描述。");
  assert.equal(after.sections.voice, "新的声音设定");
  assert.deepEqual(after.preferences, ["喜欢安静"]);
  assert.equal(after.behavior.humor, "high");
  assert.equal(after.language, "zh");

  // 旧修订仍可按版本读取，不被覆盖。
  const historical = valueOf(
    await c.snapshots.current(personaId, { packageRev: 1 }),
    "snapshot-rev1",
  );
  assert.equal(historical.packageRev, 1);
  assert.equal(historical.sections.voice, undefined);

  // 重放同一草稿/旧批准：409，版本不前进。
  // 草稿发布后状态已是 published，重放按批准过期处理。
  expectConflict(
    await c.publish.publish({ draftId: draft.id, expectedVersion: 1 }),
    "APPROVAL_STALE",
  );
  expectConflict(
    await c.publish.publish({ draftId: draft.id, expectedVersion: 2 }),
    "APPROVAL_STALE",
  );
  assert.equal(
    valueOf(await c.snapshots.current(personaId)).packageRev,
    2,
    "重放旧发布不得生成新版本",
  );

  // 批准后再次编辑使批准失效，发布被拒绝。
  const draft3 = valueOf(
    await c.drafts.createDraft({ id: "draft-stale", personaId }),
    "createDraft-stale",
  );
  const approved3 = valueOf(
    await c.drafts.approveDraft(draft3.id, { expectedRev: draft3.draftRev }),
    "approveDraft3",
  );
  assert.ok(approved3.contentHash);
  valueOf(
    await c.drafts.updateDraft(draft3.id, {
      expectedRev: draft3.draftRev,
      edits: [
        {
          path: "displayName",
          action: "edit",
          value: "改动后的名字",
          decision: "accepted",
        },
      ],
    }),
    "edit-after-approval",
  );
  expectConflict(
    await c.publish.publish({ draftId: draft3.id, expectedVersion: 2 }),
    "APPROVAL_STALE",
  );
  assert.equal(
    valueOf(await c.snapshots.current(personaId)).packageRev,
    2,
    "旧批准不能发布新内容",
  );
  assert.equal(
    valueOf(await c.personaService.getPersona(personaId)).activePackageRev,
    2,
  );
});

test("新人格发布、绑定反馈、回到旧包生成新修订，以及复制不带绑定/记忆/草稿", async (t) => {
  const c = await openCase(t);
  const { personaId } = await createPublishedPersona(c, {
    name: "新汐",
    identity: "第一版身份。",
    humor: "medium",
  });

  // 绑定一个合成账号，供发布结果与复制边界核对。
  const db = c.storage.main;
  const now = c.clock.now;
  db.prepare(
    `INSERT INTO platform_accounts (
       id, platform, namespace, native_id, display_name, connection_instance_id,
       created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("acc-1", "qq", "default", "native-1", "合成账号", null, now, now);
  db.prepare(
    `INSERT INTO account_bindings (
       account_id, binding_rev, persona_id, valid_from, valid_to
     ) VALUES (?, 1, ?, ?, NULL)`,
  ).run("acc-1", personaId, now);

  // 第二版：新增声音与偏好，发布结果报告受影响账号。
  const draft2 = valueOf(
    await c.drafts.createDraft({ id: "draft-v2", personaId }),
    "createDraft-v2",
  );
  const edited2 = valueOf(
    await c.drafts.updateDraft(draft2.id, {
      expectedRev: draft2.draftRev,
      edits: [
        {
          path: "sections.voice",
          action: "edit",
          value: "第二版声音。",
          decision: "accepted",
        },
        {
          path: "behavior.humor",
          action: "edit",
          value: "high",
          decision: "accepted",
        },
      ],
    }),
    "edit-v2",
  );
  valueOf(
    await c.drafts.approveDraft(draft2.id, { expectedRev: edited2.draftRev }),
    "approve-v2",
  );
  const publish2 = valueOf(
    await c.publish.publish({ draftId: draft2.id, expectedVersion: 1 }),
    "publish-v2",
  );
  assert.equal(publish2.packageRev, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(publish2.affectedAccounts)), ["acc-1"]);

  // 回到旧包：生成第 3 个修订，内容与第 1 版一致（除 revision）。
  const restored = valueOf(
    await c.publish.restoreVersion(personaId, {
      sourceRev: 1,
      expectedVersion: 2,
    }),
    "restoreVersion",
  );
  assert.equal(restored.packageRev, 3);
  assert.equal(restored.previousVersion, 2);
  assert.equal(restored.sourceRev, 1);
  expectConflict(
    await c.publish.restoreVersion(personaId, {
      sourceRev: 1,
      expectedVersion: 1,
    }),
    "PERSONA_VERSION_CONFLICT",
  );

  const rev1 = valueOf(
    await c.publish.exportPackage(personaId, { rev: 1 }),
    "export-rev1",
  );
  const rev3 = valueOf(
    await c.publish.exportPackage(personaId),
    "export-rev3",
  );
  assert.equal(rev3.packageRev, 3);
  assert.equal(rev3.package.revision, 3);
  assert.equal(rev1.package.revision, 1);
  const { revision: _r1, ...rev1Rest } = rev1.package;
  const { revision: _r3, ...rev3Rest } = rev3.package;
  assert.deepEqual(rev3Rest, rev1Rest);
  assert.equal(rev3.package.sections.voice, undefined);
  assert.equal(rev3.package.behavior.humor, "medium");

  const versions = valueOf(
    await c.publish.listPackages(personaId),
    "listPackages",
  );
  assert.equal(versions.activePackageRev, 3);
  assert.deepEqual(
    versions.versions.map((item) => item.rev),
    [1, 2, 3],
  );
  const snapshot3 = valueOf(await c.snapshots.current(personaId));
  assert.equal(snapshot3.packageRev, 3);
  assert.equal(snapshot3.sections.identity, "第一版身份。");
  assert.equal(snapshot3.sections.voice, undefined);
  assert.equal(snapshot3.behavior.humor, "medium");

  // 复制：只带当前已发布定义；新 personaId/packageId，不带绑定/草稿/素材/记忆。
  const countsBefore = {
    bindings: db.prepare("SELECT COUNT(*) AS n FROM account_bindings").get().n,
    drafts: db.prepare("SELECT COUNT(*) AS n FROM persona_drafts").get().n,
    materials: db.prepare("SELECT COUNT(*) AS n FROM persona_draft_materials").get().n,
    routes: db.prepare("SELECT COUNT(*) AS n FROM session_routes").get().n,
  };
  const copy = valueOf(
    await c.publish.copyPersona(personaId, { displayName: "副本汐" }),
    "copyPersona",
  );
  assert.notEqual(copy.personaId, personaId);
  assert.equal(copy.packageRev, 1);
  assert.equal(copy.displayName, "副本汐");
  assert.match(copy.packageId, /-copy-[0-9a-f]{8}$/u);
  assert.notEqual(copy.packageId, snapshot3.packageId);
  assert.equal(copy.sourcePersonaId, personaId);
  assert.equal(copy.sourcePackageRev, 3);
  assert.equal(copy.sourcePackageId, snapshot3.packageId);

  const countsAfter = {
    bindings: db.prepare("SELECT COUNT(*) AS n FROM account_bindings").get().n,
    drafts: db.prepare("SELECT COUNT(*) AS n FROM persona_drafts").get().n,
    materials: db.prepare("SELECT COUNT(*) AS n FROM persona_draft_materials").get().n,
    routes: db.prepare("SELECT COUNT(*) AS n FROM session_routes").get().n,
  };
  assert.deepEqual(countsAfter, countsBefore, "复制不得新增绑定/草稿/素材/路由");
  const copyDrafts = db
    .prepare("SELECT COUNT(*) AS n FROM persona_drafts WHERE persona_id = ?")
    .get(copy.personaId).n;
  assert.equal(copyDrafts, 0);
  const copyBindings = db
    .prepare("SELECT COUNT(*) AS n FROM account_bindings WHERE persona_id = ?")
    .get(copy.personaId).n;
  assert.equal(copyBindings, 0);

  const copySnapshot = valueOf(await c.snapshots.current(copy.personaId));
  assert.equal(copySnapshot.displayName, "副本汐");
  assert.equal(copySnapshot.packageRev, 1);
  assert.equal(copySnapshot.packageId, copy.packageId);
  assert.equal(copySnapshot.sections.identity, snapshot3.sections.identity);
  assert.equal(copySnapshot.behavior.humor, snapshot3.behavior.humor);
  assert.equal(copySnapshot.preferences.length, 0);

  // 导出只含白名单包字段，不含绑定/记忆/草稿/运行数据。
  const exported = valueOf(
    await c.publish.exportPackage(copy.personaId, { rev: 1 }),
    "export-copy",
  );
  const serialized = JSON.stringify(exported);
  for (const forbidden of [
    "account_bindings",
    "acc-1",
    "persona_drafts",
    "materials_ref",
    "session_routes",
    "permissions",
    "tools",
    "budget",
    "memory",
  ]) {
    assert.equal(
      serialized.includes(forbidden),
      false,
      `导出不应包含 ${forbidden}`,
    );
  }
  assert.equal(exported.package.packageId, copy.packageId);
  assert.equal(exported.package.displayName, "副本汐");
});

test("manager 覆盖只允许行为倾向；能力门关闭时倾向为 0 且零外发；可选演化缺失可降级", async (t) => {
  const c = await openCase(t);
  const { personaId } = await createPublishedPersona(c, {
    name: "倾向汐",
    identity: "倾向测试身份。",
    humor: "medium",
  });

  // 能力门默认关闭：权重全 0，行为未知项保持 unspecified/0。
  const closed = valueOf(
    await c.snapshots.current(personaId),
    "snapshot-closed",
  );
  assert.equal(closed.tendencies.humor.value, "medium");
  assert.equal(closed.tendencies.humor.base, 0.5);
  assert.equal(closed.tendencies.humor.weight, 0);
  assert.equal(closed.tendencies.humor.gateOpen, false);
  assert.equal(closed.tendencies.humor.source, "package");
  assert.equal(closed.tendencies.initiative.value, "unspecified");
  assert.equal(closed.tendencies.initiative.base, null);
  assert.equal(closed.tendencies.initiative.weight, 0);
  assert.equal(closed.tendencies.initiative.source, "unspecified");
  assert.equal(closed.evolution.available, false);
  assert.equal(closed.evolution.reason, "not-configured");

  // manager 只改快照倾向，不改包正文/身份。
  const overridden = valueOf(
    await c.snapshots.current(personaId, {
      managerOverrides: { "behavior.humor": "high" },
      gates: { humor: true },
    }),
    "snapshot-overridden",
  );
  assert.equal(overridden.tendencies.humor.value, "high");
  assert.equal(overridden.tendencies.humor.source, "manager");
  assert.equal(overridden.tendencies.humor.weight, 0.75);
  assert.equal(overridden.tendencies.humor.gateOpen, true);
  assert.equal(overridden.tendencies.expressiveness.weight, 0);
  assert.equal(overridden.behavior.humor, "medium", "manager 覆盖不改包正文");
  assert.equal(overridden.displayName, "倾向汐");
  assert.equal(Object.isFrozen(overridden), true);
  assert.equal(Object.isFrozen(overridden.tendencies.humor), true);
  assert.equal(Object.isFrozen(overridden.sections), true);

  for (const badOverrides of [
    { "sections.identity": "覆盖身份" },
    { displayName: "换名" },
    { "behavior.humor": "null" },
    { "behavior.humor": null },
  ]) {
    const rejected = await c.snapshots.current(personaId, {
      managerOverrides: badOverrides,
    });
    assert.equal(rejected.ok, false, `应拒绝 manager 覆盖: ${JSON.stringify(badOverrides)}`);
    assert.equal(rejected.code, "INVALID_MANAGER_OVERRIDE");
  }

  // 关闭能力时零外发：全程不调用 fetch，倾向权重全 0。
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = () => {
    fetchCalls += 1;
    throw new Error("测试期间禁止网络外发");
  };
  try {
    const noCapability = valueOf(
      await c.snapshots.current(personaId, {
        gates: { humor: false, initiative: false },
      }),
      "snapshot-no-capability",
    );
    for (const tendency of Object.values(noCapability.tendencies)) {
      assert.equal(tendency.weight, 0);
      assert.equal(tendency.gateOpen, false);
    }
    const draft = valueOf(
      await c.drafts.createDraft({ id: "draft-offline", personaId }),
      "createDraft-offline",
    );
    assert.equal(draft.state, "draft");
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(fetchCalls, 0, "能力关闭/草稿草稿操作期间不得发起网络请求");

  // 注入 T06 演化只读服务时可降级/可用两种路径。
  const calls = [];
  const evolutionService = {
    current(pid, rev) {
      calls.push([pid, rev]);
      return {
        ok: true,
        value: {
          personaId: pid,
          packageRev: rev,
          generatedAt: 1234,
          traits: {
            initiative: {
              traitType: "initiative",
              original: 0.3,
              stable: 0.4,
              current: 0.4,
              effective: 0.4,
              paused: false,
            },
          },
        },
      };
    },
  };
  const withEvolution = new PersonaSnapshotService(c.storage, {
    now: () => c.clock.now,
    evolutionService,
  });
  const evolved = valueOf(
    await withEvolution.current(personaId),
    "snapshot-evolution",
  );
  assert.deepEqual(calls, [[personaId, "1"]]);
  assert.equal(evolved.evolution.available, true);
  assert.equal(evolved.evolution.traits.initiative.effective, 0.4);
  assert.equal(evolved.evolution.available, true);
  assert.equal(Object.isFrozen(evolved.evolution.traits.initiative), true);

  const failingEvolution = {
    current() {
      return { ok: false, code: "EVOLUTION_DOWN" };
    },
  };
  const degraded = new PersonaSnapshotService(c.storage, {
    now: () => c.clock.now,
    evolutionService: failingEvolution,
  });
  const fallback = valueOf(
    await degraded.current(personaId),
    "snapshot-evolution-down",
  );
  assert.equal(fallback.evolution.available, false);
  assert.equal(fallback.evolution.reason, "EVOLUTION_DOWN");
  assert.equal(fallback.tendencies.humor.weight, 0);
  assert.equal(fallback.displayName, "倾向汐");
});

test("loader 支持 v2 人格包与旧 v1 包，拒绝框架字段并回退默认汐，默认内容不变", async (t) => {
  const c = await openCase(t);
  const personasDir = path.join(c.dir, "personas");
  mkdirSync(personasDir, { recursive: true });

  assert.equal(DEFAULT_PERSONA.name, "汐");

  // 仍可从正式 fallback 包读取默认汐，未改内容。
  const defaultSnapshot = await loadPersonaSnapshot({
    config: { persona: { package: "fallback/xi.json" } },
  });
  assert.equal(defaultSnapshot.name, "汐");
  assert.equal(defaultSnapshot.source, "package");
  assert.equal(defaultSnapshot.studio, null);

  // v2 包：未知字段忽略并给出警告；行为/分段进入 studio 元数据。
  writeFileSync(
    path.join(personasDir, "studio-v2.json"),
    JSON.stringify({
      schemaVersion: 2,
      packageId: "studio-v2-test",
      revision: 3,
      language: "zh",
      displayName: "测试汐",
      sections: {
        identity: "身份分段A",
        voice: "声音分段B",
        examples: ["示例一句"],
      },
      behavior: {
        humor: "high",
        unknownBehavior: "ignored",
      },
      preferences: ["偏好一"],
      opinions: ["观点一"],
      notes: "未识别字段应忽略",
    }),
  );
  const warnings = [];
  const snapshot = await loadPersonaSnapshot({
    config: { persona: { package: "studio-v2.json" } },
    personasDir,
    warn: (message) => warnings.push(message),
  });
  assert.equal(snapshot.source, "package");
  assert.equal(snapshot.name, "测试汐");
  assert.equal(
    snapshot.systemPrompt,
    "身份分段A\n\n声音分段B\n\n语气参考示例（仅参考语感，不要照抄原句）：\n- 示例一句",
  );
  assert.deepEqual(snapshot.preferences, ["偏好一"]);
  assert.deepEqual(snapshot.opinions, ["观点一"]);
  assert.equal(snapshot.firstContactTemplates, null);
  assert.equal(snapshot.goodnightTemplates, null);
  assert.equal(snapshot.studio.schemaVersion, 2);
  assert.equal(snapshot.studio.packageId, "studio-v2-test");
  assert.equal(snapshot.studio.revision, 3);
  assert.equal(snapshot.studio.language, "zh");
  assert.equal(snapshot.studio.sections.identity, "身份分段A");
  assert.equal(snapshot.studio.behavior.humor, "high");
  assert.equal(snapshot.studio.behavior.initiative, "unspecified");
  assert.ok(snapshot.studio.warnings.length >= 1);
  assert.equal(snapshot.studio.warnings.some((item) => item.includes("notes")), true);
  assert.equal(Object.isFrozen(snapshot), true);
  assert.equal(Object.isFrozen(snapshot.studio), true);
  assert.equal(Object.isFrozen(snapshot.studio.sections), true);
  assert.equal(Object.isFrozen(snapshot.studio.sections.examples), true);
  assert.equal(Object.isFrozen(snapshot.studio.behavior), true);
  assert.equal(warnings.length >= 1, true);

  // v1 旧包继续可用，studio 为 null。
  writeFileSync(
    path.join(personasDir, "legacy-v1.json"),
    JSON.stringify({ name: "旧包汐", systemPrompt: "旧版提示词" }),
  );
  const legacy = await loadPersonaSnapshot({
    config: { persona: { package: "legacy-v1.json" } },
    personasDir,
  });
  assert.equal(legacy.source, "package");
  assert.equal(legacy.name, "旧包汐");
  assert.equal(legacy.systemPrompt, "旧版提示词");
  assert.equal(legacy.studio, null);

  // v2 含框架控制字段时必须拒绝并回退内置默认汐。
  writeFileSync(
    path.join(personasDir, "forbidden-v2.json"),
    JSON.stringify({
      schemaVersion: 2,
      packageId: "forbidden-v2",
      revision: 1,
      displayName: "越界汐",
      sections: { identity: "身份" },
      permissions: { tools: true },
    }),
  );
  const fallback = await loadPersonaSnapshot({
    config: { persona: { package: "forbidden-v2.json" } },
    personasDir,
  });
  assert.equal(fallback.fallback, true);
  assert.equal(fallback.name, "汐");
  assert.equal(fallback.source, "builtin");
  assert.match(fallback.warning, /不可用/);

  // v2 缺少有效 schemaVersion 时也回退，不把未知结构当 v1 接受。
  writeFileSync(
    path.join(personasDir, "bad-version.json"),
    JSON.stringify({
      schemaVersion: 3,
      packageId: "bad",
      revision: 1,
      displayName: "坏版本",
      sections: { identity: "身份" },
    }),
  );
  const badVersion = await loadPersonaSnapshot({
    config: { persona: { package: "bad-version.json" } },
    personasDir,
  });
  assert.equal(badVersion.fallback, true);
  assert.equal(badVersion.name, "汐");

  // 确认未修改默认包正文：fallback/xi.json 仍是 v1 纯数据包。
  const xiText = readFileSync(
    path.join(REPO_ROOT, "personas", "fallback", "xi.json"),
    "utf8",
  );
  const xi = JSON.parse(xiText);
  assert.equal(xi.name, "汐");
  assert.equal(Object.hasOwn(xi, "schemaVersion"), false);
});
