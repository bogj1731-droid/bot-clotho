// Stage 11 console UI migration: static wiring assertions plus one fake-DOM smoke test.
// No browser, no network, no dependencies: every fetch is faked in-process.

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, "..");
const indexPath = path.join(projectRoot, "public", "index.html");
const appPath = path.join(projectRoot, "public", "app.js");

function appModuleUrl(query = "") {
  const url = pathToFileURL(appPath);
  if (query) url.search = query.startsWith("?") ? query : `?${query}`;
  return url.href;
}

const html = await readFile(indexPath, "utf8");
const app = await readFile(appPath, "utf8");

function sliceBetween(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `missing ${endMarker}`);
  return source.slice(start, end);
}

test("console UI uses unified memory, persona, extension, profile and task endpoints", () => {
  assert.ok(!app.includes("/api/memories"), "app.js must not call legacy /api/memories");
  assert.ok(
    !app.includes("/api/console/persona/effective"),
    "app.js must not call legacy persona effective endpoint",
  );
  for (const endpoint of [
    "/api/console/memory",
    "/api/console/persona",
    "/api/console/extensions",
    "/api/console/profiles?subjectKey=",
    "/api/console/tasks",
  ]) {
    assert.ok(app.includes(endpoint), `app.js must call ${endpoint}`);
  }
  assert.match(
    app,
    /\/api\/console\/memory\/\$\{encodeURIComponent\(String\(memory\.id\)\)\}/,
    "memory delete must target /api/console/memory/:id",
  );
  assert.match(app, /EXTENSION_UNAVAILABLE/, "extensions must handle 503 EXTENSION_UNAVAILABLE");
  assert.match(app, /CANDIDATE_UNAVAILABLE/, "candidate tasks must handle 503 CANDIDATE_UNAVAILABLE");
  assert.ok(!app.includes("innerHTML"), "server text must stay rendered with textContent");
  const toggleIdsBlock = app.match(
    /const EXTENSION_TOGGLE_IDS = new Set\(\[([\s\S]*?)\]\);/,
  );
  assert.ok(toggleIdsBlock, "app.js must declare the known extension toggle IDs");
  assert.deepEqual(
    [...toggleIdsBlock[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]),
    ["vector", "qzone-space", "media-input", "media-generation"],
    "only the four known extension IDs may be toggled",
  );
  const toggleSource = sliceBetween(
    app,
    "async function toggleExtension(item)",
    "async function loadExtensions",
  );
  assert.match(toggleSource, /method: "PATCH"/, "extension toggle must PATCH the extensions endpoint");
  assert.match(
    toggleSource,
    /expectedVersion: state\.settingsVersion/,
    "extension toggle must send the current settings version",
  );
  assert.match(toggleSource, /extensionId,/, "extension toggle must send extensionId");
  assert.match(
    toggleSource,
    /const enabled = !item\.enabled/,
    "extension toggle must invert the displayed enabled flag",
  );
  assert.match(toggleSource, /VERSION_CONFLICT/, "extension toggle must handle stale versions");
  assert.match(toggleSource, /DEBUG_CONFIG_LOCKED/, "extension toggle must surface debug locks");
  assert.match(toggleSource, /state\.settingsDirty/, "extension toggle must refuse unsaved drafts");
  assert.match(toggleSource, /extensionToggleRefusal\(\)/, "extension toggle must check drafts and locks before PATCH");
  const refusalSource = sliceBetween(
    app,
    "function extensionToggleRefusal()",
    "async function toggleExtension",
  );
  assert.match(refusalSource, /state\.settingsDirty/, "refusal must cover unsaved drafts");
  assert.match(refusalSource, /state\.settingsLocked/, "refusal must cover debug locks");
  assert.match(
    refusalSource,
    /taskState\.reviewConflict\?\.entries\?\.length/,
    "refusal must cover unresolved review conflicts",
  );
  assert.ok(!toggleSource.includes("innerHTML"), "extension toggle must not use innerHTML");
});

test("profile read/write panel and read-only candidate panel live in existing objects and maintenance workspaces", () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const id of [
    "profilePanel",
    "profileSubjectKey",
    "profileReadButton",
    "profileError",
    "profileReason",
    "profileRendered",
    "profileList",
    "profileWriteDetails",
    "profileWriteForm",
    "profileAction",
    "profileIngestFields",
    "profileKind",
    "profileFieldKey",
    "profileCategory",
    "profileTargetFields",
    "profileFieldId",
    "profileExpectedRev",
    "profileIntentField",
    "profileIntent",
    "profileContentFields",
    "profileLabel",
    "profileValue",
    "profileWriteReason",
    "profileWriteError",
    "profileWriteResult",
    "profileWriteSubmit",
    "candidateTasksPanel",
    "refreshCandidateTasksButton",
    "candidateTasksError",
    "candidateTasksReason",
    "candidateTasksList",
  ]) {
    assert.ok(ids.has(id), `index.html must contain #${id}`);
  }
  const profilePanel = sliceBetween(html, 'id="profilePanel"', "</section>");
  assert.equal(
    [...profilePanel.matchAll(/<button\b/g)].length,
    2,
    "profile panel must contain exactly the read and write submit buttons",
  );
  const profileWriteForm = sliceBetween(html, 'id="profileWriteForm"', "</form>");
  for (const label of ["profileAction", "profileKind", "profileFieldKey", "profileCategory", "profileFieldId", "profileExpectedRev", "profileIntent", "profileLabel", "profileValue", "profileWriteReason"]) {
    assert.match(
      profileWriteForm,
      new RegExp(`<label[^>]*for="${label}"`),
      `profile write form must label ${label}`,
    );
  }
  for (const action of ["ingest", "correct", "forget"]) {
    assert.match(
      profileWriteForm,
      new RegExp(`<option value="${action}"`),
      `profile write form must offer ${action}`,
    );
  }
  const expectedRevInput = profileWriteForm.match(
    /<input[^>]*id="profileExpectedRev"[^>]*>/,
  );
  assert.ok(expectedRevInput, "profile write form must render the expectedRev input");
  assert.ok(
    !/\bvalue=/.test(expectedRevInput[0]),
    "expectedRev must be entered explicitly instead of pre-filled from a snapshot",
  );
  assert.ok(
    !/name="access"|\baccess\b\s*[:=]/.test(profileWriteForm),
    "profile write form must not expose an access field",
  );
  assert.ok(
    !/发布|删除/.test(profilePanel.replace(/没有[^<]*/g, "")),
    "profile panel must not expose publish or delete actions",
  );
  const candidatePanel = sliceBetween(html, 'id="candidateTasksPanel"', "</section>");
  assert.equal(
    [...candidatePanel.matchAll(/<button\b/g)].length,
    1,
    "candidate panel must only contain the refresh button",
  );
  assert.ok(
    !/<button[^>]*(执行|发送|取消)/.test(candidatePanel),
    "candidate panel must not expose execute, send or cancel buttons",
  );
  // Both panels live inside their semantic workspaces (#view-objects and #view-maintenance).
  const objectsIndex = html.indexOf('id="view-objects"');
  const configIndex = html.indexOf('id="view-config"');
  const maintenanceIndex = html.indexOf('id="view-maintenance"');
  assert.ok(objectsIndex >= 0 && configIndex > objectsIndex && maintenanceIndex > configIndex);
  assert.ok(html.indexOf('id="profilePanel"') > objectsIndex);
  assert.ok(html.indexOf('id="profilePanel"') < configIndex);
  assert.ok(html.indexOf('id="candidateTasksPanel"') > maintenanceIndex);
});

test("persona draft panel is collapsed by default in the config persona page and uses only existing draft APIs", () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const id of [
    "personaDraftPanel",
    "personaDraftFilter",
    "personaDraftLoadButton",
    "personaDraftListError",
    "personaDraftListReason",
    "personaDraftList",
    "personaDraftCreateForm",
    "personaDraftCreateId",
    "personaDraftCreatePersonaId",
    "personaDraftCreateMaterials",
    "personaDraftCreateError",
    "personaDraftCreateResult",
    "personaDraftCreateSubmit",
    "personaDraftFields",
    "personaDraftDetailError",
    "personaDraftDetailReason",
    "personaDraftMaterialsError",
    "personaDraftMaterials",
    "personaDraftEditForm",
    "personaDraftEditPath",
    "personaDraftEditAction",
    "personaDraftEditValue",
    "personaDraftEditExpectedRev",
    "personaDraftEditError",
    "personaDraftEditResult",
    "personaDraftEditSubmit",
    "personaDraftApproveForm",
    "personaDraftApproveExpectedRev",
    "personaDraftApproveNote",
    "personaDraftApproveError",
    "personaDraftApproveResult",
    "personaDraftApproveSubmit",
    "personaDraftPublishForm",
    "personaDraftPublishDraftId",
    "personaDraftPublishExpectedVersion",
    "personaDraftPublishExpectedDraftRev",
    "personaDraftPublishError",
    "personaDraftPublishResult",
    "personaDraftPublishSubmit",
  ]) {
    assert.ok(ids.has(id), `index.html must contain #${id}`);
  }
  const panelTag = html.match(/<details[^>]*id="personaDraftPanel"[^>]*>/);
  assert.ok(panelTag, "persona draft panel must be a details element");
  assert.ok(!/\sopen(?:\s|=|>)/.test(panelTag[0]), "persona draft panel must be collapsed by default");
  const objectsIndex = html.indexOf('id="view-objects"');
  const configIndex = html.indexOf('id="view-config"');
  const toolsIndex = html.indexOf('id="view-tools"');
  const draftPanelIndex = html.indexOf('id="personaDraftPanel"');
  assert.ok(
    draftPanelIndex > configIndex && draftPanelIndex < toolsIndex,
    "persona draft panel must stay in the config workspace",
  );
  assert.ok(
    html.indexOf('id="profilePanel"') > objectsIndex &&
      html.indexOf('id="profilePanel"') < configIndex,
    "profile panel must live in the objects workspace while persona stays in config",
  );
  const personaHost = sliceBetween(html, 'id="purposePersonaHost"', 'id="purposeInteractionHost"');
  assert.match(
    personaHost,
    /href="#\/objects\/profile"/,
    "config persona page must link directly to #/objects/profile",
  );
  const draftPanel = sliceBetween(html, 'id="personaDraftPanel"', "</details>");
  const draftButtons = [...draftPanel.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)];
  assert.equal(
    draftButtons.filter((match) => /删除/.test(match[1])).length,
    0,
    "persona draft panel must not expose delete buttons",
  );
  const publishButtons = draftButtons.filter((match) => /发布/.test(match[1]));
  assert.equal(
    publishButtons.length,
    1,
    "persona draft panel must expose exactly one explicit publish button",
  );
  assert.match(publishButtons[0][0], /id="personaDraftPublishSubmit"/);
  assert.match(publishButtons[0][0], /type="submit"/);
  for (const label of [
    "personaDraftFilter",
    "personaDraftCreateId",
    "personaDraftCreatePersonaId",
    "personaDraftCreateMaterials",
    "personaDraftEditPath",
    "personaDraftEditAction",
    "personaDraftEditValue",
    "personaDraftEditExpectedRev",
    "personaDraftApproveExpectedRev",
    "personaDraftApproveNote",
    "personaDraftPublishDraftId",
    "personaDraftPublishExpectedVersion",
    "personaDraftPublishExpectedDraftRev",
  ]) {
    assert.match(draftPanel, new RegExp(`<label[^>]*for="${label}"`), `persona draft panel must label ${label}`);
  }
  for (const action of ["accept", "reject", "unknown", "edit"]) {
    assert.match(
      draftPanel,
      new RegExp(`<option value="${action}"`),
      `persona draft edit form must offer ${action}`,
    );
  }
  for (const id of [
    "personaDraftEditExpectedRev",
    "personaDraftApproveExpectedRev",
    "personaDraftPublishExpectedVersion",
    "personaDraftPublishExpectedDraftRev",
  ]) {
    const input = draftPanel.match(new RegExp(`<input[^>]*id="${id}"[^>]*>`));
    assert.ok(input, `${id} must be rendered as an explicit input`);
    assert.ok(!/\bvalue=/.test(input[0]), `${id} must not be pre-filled from a previous view`);
  }
  const publishDraftIdInput = draftPanel.match(
    /<input[^>]*id="personaDraftPublishDraftId"[^>]*>/,
  );
  assert.ok(publishDraftIdInput, "publish draft id must be rendered as an explicit input");
  assert.match(publishDraftIdInput[0], /\breadonly\b/, "publish draft id must be read-only");
  assert.ok(!/\bvalue=/.test(publishDraftIdInput[0]), "publish draft id must start empty");
  const draftSource = sliceBetween(
    app,
    "const PERSONA_DRAFT_EDIT_ACTIONS",
    "function candidateLabel",
  );
  for (const endpoint of [
    "/api/console/persona/drafts",
    "/api/console/persona/drafts/${encodeURIComponent(built.draftId)}",
    "/approve",
    "/materials",
  ]) {
    assert.ok(draftSource.includes(endpoint), `persona draft UI must use ${endpoint}`);
  }
  assert.match(
    draftSource,
    /requestJson\("\/api\/console\/persona",\s*\{\s*method: "POST"/,
    "publish must reuse POST /api/console/persona",
  );
  assert.match(draftSource, /method: "POST"/, "persona draft create/approve/publish must POST");
  assert.match(draftSource, /method: "PATCH"/, "persona draft edit must PATCH");
  assert.match(draftSource, /window\.confirm/, "persona draft approval and publish must confirm first");
  assert.match(
    draftSource,
    /不会自动发布会话人格/,
    "persona draft UI must state approval does not publish",
  );
  assert.match(
    draftSource,
    /发布会改变当前生效人格/,
    "publish confirmation must say it changes the effective persona",
  );
  assert.ok(!draftSource.includes("/publish"), "persona draft UI must not call a publish endpoint");
  assert.ok(!draftSource.includes("innerHTML"), "persona draft UI must not use innerHTML");
  assert.match(draftSource, /personaDraftFailureText/, "draft UI must handle structured API errors");
});

function makeStubNode() {
  const listeners = new Map();
  const attributes = new Map();
  return {
    listeners,
    attributes,
    addEventListener(type, handler) {
      const list = listeners.get(type) || [];
      list.push(handler);
      listeners.set(type, list);
    },
    removeEventListener() {},
    classList: {
      add() {},
      remove() {},
      toggle() {},
      contains() {
        return false;
      },
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    append(...items) {
      this.children.push(...items);
    },
    prepend(...items) {
      this.children.unshift(...items);
    },
    appendChild(node) {
      this.children.push(node);
      return node;
    },
    removeChild(node) {
      this.children = this.children.filter((child) => child !== node);
      return node;
    },
    insertBefore(node) {
      this.children.push(node);
      return node;
    },
    replaceChildren(...items) {
      this.children = [...items];
    },
    remove() {},
    focus() {},
    click() {},
    scrollIntoView() {},
    querySelector() {
      return makeStubNode();
    },
    querySelectorAll() {
      return [];
    },
    showModal() {},
    close() {},
    reset() {},
    submit() {},
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    tagName: "",
    className: "",
    title: "",
    src: "",
    alt: "",
    name: "",
    type: "",
    dataset: {},
    files: [],
    style: {},
    children: [],
  };
}

function flattenText(node) {
  return [node.textContent ?? "", ...(node.children ?? []).map(flattenText)].join(" ");
}

test("fake DOM reads profile/candidates/extensions and performs memory CRUD via unified APIs", async () => {
  const nodes = new Map();
  const nodeFor = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, makeStubNode());
    return nodes.get(selector);
  };
  const jsonResponse = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  });
  const requests = [];
  const hashHandlers = [];
  let tasksUnavailable = false;
  let extensionsUnavailable = false;
  let extensionLocked = false;
  let profileUnavailable = false;
  let profileWriteFailure = null;
  let profileWriteGate = null;
  let confirmResult = true;
  const confirmCalls = [];
  let memoryItems = [
    { id: "memory-1", text: "测试记忆", type: "fact", importance: 8 },
  ];
  const states = {
    status: { ok: true, status: { running: false } },
    runtime: { ok: true },
    settings: { ok: true, version: 1, config: {} },
    bridges: { ok: true, instances: [] },
    console: { ok: true, sections: {} },
    memory: {
      key: "scope-1",
      scope: { key: "scope-1", label: "测试范围", kind: "private" },
      scopes: [{ key: "scope-1", label: "测试范围", kind: "private", count: 1 }],
      memories: memoryItems,
      count: 1,
      maxPerKey: 20,
      maxInjected: 8,
      enabled: true,
      autoExtract: false,
    },
    persona: {
      available: true,
      name: "汐",
      source: "package",
      package: "fallback/xi.json",
      packageRev: 2,
      packageLoaded: true,
      configVersion: 1,
      warnings: [],
    },
    profile: {
      fields: [
        {
          fieldId: "profile-1",
          rev: 3,
          fieldKey: "preferred_name",
          label: "称呼",
          kind: "identity",
          validity: "active",
          value: "测试对象",
        },
      ],
      rendered: "称呼：测试对象",
      snapshot: { staleFieldIds: ["stale-1"] },
    },
    extensions: {
      extensions: [
        {
          id: "vector",
          kind: "vector",
          enabled: false,
          available: true,
          status: "off",
          reason: "未启用",
          cost: { paid: false, known: true },
          degrade: "无",
          message: "合成向量扩展",
        },
        {
          id: "sticker-pack",
          kind: "sticker",
          enabled: true,
          available: true,
          status: "ready",
          reason: "已装配",
          cost: { paid: false, known: true },
          degrade: "无",
          message: "仅本地能力",
        },
      ],
    },
    tasks: {
      at: "2026-12-15T12:00:00.000Z",
      producers: [
        {
          producerId: "producer-1",
          capability: "message",
          produced: 2,
          error: null,
          candidates: [
            {
              candidate: { id: "candidate-1", kind: "reply" },
              allowed: false,
              reason: "缺少来源授权",
              code: "SOURCE_DENIED",
            },
            {
              candidate: { id: "candidate-2", kind: "reply" },
              allowed: true,
              reason: "受控门禁通过",
            },
          ],
        },
        {
          producerId: "producer-2",
          capability: "timeline",
          produced: 0,
          error: { code: "PRODUCER_FAILED", message: "生产者读取失败" },
          candidates: [],
        },
      ],
    },
  };
  let personaDraftItems = [
    {
      id: "draft-1",
      personaId: "fallback/xi.json",
      baseRev: 2,
      draftRev: 1,
      state: "draft",
      packageId: "fallback/xi.json",
      fields: [
        { path: "core.name", value: "汐", origin: "package", decision: "pending" },
        { path: "core.tone", value: { style: "温和" }, origin: "package", decision: "pending" },
      ],
      materialsRef: [{ id: "draft-1-m1", kind: "text" }],
      createdAt: "2026-12-15T11:00:00.000Z",
      updatedAt: "2026-12-15T11:00:00.000Z",
    },
  ];
  const personaDraftMaterialItems = {
    "draft-1": [
      {
        id: "draft-1-m1",
        kind: "text",
        content: "素材一\n<script>不应执行</script>",
        createdAt: "2026-12-15T11:01:00.000Z",
      },
    ],
  };
  let draftFailure = null;
  let draftGate = null;
  let publishFailure = null;
  let publishGate = null;
  const storage = {
    getItem(key) {
      return key === "clotho.console.token" ? "test-token" : null;
    },
    setItem() {},
    removeItem() {},
  };
  const documentStub = {
    querySelector: nodeFor,
    querySelectorAll() {
      return [];
    },
    getElementById(id) {
      return nodeFor(`#${id}`);
    },
    createElement(tag) {
      const node = makeStubNode();
      node.tagName = tag ? String(tag).toUpperCase() : "";
      return node;
    },
    createDocumentFragment() {
      return makeStubNode();
    },
    addEventListener() {},
    body: makeStubNode(),
    documentElement: makeStubNode(),
    title: "",
    activeElement: null,
  };
  const windowStub = {
    location: {
      hash: "#/robot/persona",
      pathname: "/",
      search: "",
      href: "http://127.0.0.1:3210/",
    },
    addEventListener(type, handler) {
      if (type === "hashchange") hashHandlers.push(handler);
    },
    removeEventListener() {},
    matchMedia() {
      return { matches: false, addEventListener() {} };
    },
    history: { replaceState() {} },
    confirm(message) {
      confirmCalls.push(String(message));
      return confirmResult;
    },
    setInterval() {
      return 1;
    },
    clearInterval() {},
    setTimeout(callback) {
      return globalThis.setTimeout(callback, 0);
    },
    clearTimeout() {},
  };
  globalThis.document = documentStub;
  globalThis.window = windowStub;
  globalThis.history = windowStub.history;
  globalThis.sessionStorage = storage;
  globalThis.localStorage = storage;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? "GET").toUpperCase();
    requests.push({ url: target, method, body: init.body });
    if (target.startsWith("/api/console/memory")) {
      if (method === "POST") {
        const body = JSON.parse(init.body);
        memoryItems = [
          { id: "memory-2", text: body.text, type: body.type, importance: body.importance },
          ...memoryItems,
        ];
        return jsonResponse({ ok: true, key: "scope-1", memory: memoryItems[0] });
      }
      if (method === "DELETE") {
        memoryItems = [];
        return jsonResponse({ ok: true, key: "scope-1" });
      }
      return jsonResponse({ ok: true, ...states.memory, memories: memoryItems, count: memoryItems.length });
    }
    if (target === "/api/console/persona") {
      if (method === "POST") {
        const body = JSON.parse(init.body);
        if (publishGate) await publishGate;
        if (publishFailure) {
          if (publishFailure.network) throw new TypeError("Failed to fetch");
          return jsonResponse(publishFailure.payload, publishFailure.status);
        }
        const draft = personaDraftItems.find((item) => item.id === body.draftId);
        if (!draft) {
          return jsonResponse(
            { ok: false, code: "DRAFT_NOT_FOUND", message: "草稿不存在" },
            404,
          );
        }
        if (draft.state !== "approved") {
          return jsonResponse(
            { ok: false, code: "PUBLISH_NOT_APPROVED", message: "草稿尚未批准" },
            409,
          );
        }
        if (
          !Number.isSafeInteger(body.expectedVersion) ||
          body.expectedVersion < 0
        ) {
          return jsonResponse(
            { ok: false, code: "INVALID_PUBLISH", message: "expectedVersion 必须是非负整数" },
            400,
          );
        }
        const previousVersion = states.persona.packageRev ?? 0;
        if (body.expectedVersion !== previousVersion) {
          return jsonResponse(
            {
              ok: false,
              code: "PERSONA_VERSION_CONFLICT",
              message: `生效人格版本已变化：期望 ${body.expectedVersion}，当前 ${previousVersion}`,
            },
            409,
          );
        }
        if (
          body.expectedDraftRev !== undefined &&
          body.expectedDraftRev !== draft.draftRev
        ) {
          return jsonResponse(
            {
              ok: false,
              code: "DRAFT_VERSION_CONFLICT",
              message: `草稿版本已变化：期望 ${body.expectedDraftRev}，当前 ${draft.draftRev}`,
            },
            409,
          );
        }
        const packageRev = previousVersion + 1;
        draft.state = "published";
        draft.baseRev = packageRev;
        draft.updatedAt = "2026-12-15T12:40:00.000Z";
        states.persona = {
          ...states.persona,
          name: `已发布·${draft.id}`,
          package: draft.packageId,
          packageRev,
        };
        return jsonResponse({
          ok: true,
          createdPersona: false,
          personaId: draft.personaId,
          displayName: `已发布·${draft.id}`,
          packageId: draft.packageId,
          packageRev,
          previousVersion,
          contentHash: "hash-synthetic",
          approvalHash: "approval-synthetic",
          draftId: draft.id,
          draftRev: draft.draftRev,
          affectedAccounts: ["account-synthetic"],
        });
      }
      return jsonResponse({ ok: true, ...states.persona });
    }
    if (target.startsWith("/api/console/profiles")) {
      if (method === "POST") {
        const body = JSON.parse(init.body);
        if (profileWriteGate) await profileWriteGate;
        if (profileWriteFailure) {
          return jsonResponse(profileWriteFailure.payload, profileWriteFailure.status);
        }
        const fieldId = body.action === "ingest" ? "profile-2" : body.fieldId;
        const rev = body.action === "ingest" ? 1 : Number(body.expectedRev) + 1;
        if (body.action === "ingest") {
          states.profile.fields.push({
            fieldId,
            rev,
            fieldKey: body.fieldKey,
            label: body.label ?? body.fieldKey,
            kind: body.kind,
            validity: "active",
            value: body.value ?? "",
          });
        } else if (body.action === "correct") {
          const field = states.profile.fields.find((item) => item.fieldId === body.fieldId);
          if (!field) {
            return jsonResponse({ ok: false, error: "画像字段不存在", code: "NOT_FOUND" }, 404);
          }
          field.rev = rev;
          if (body.label !== undefined) field.label = body.label;
          if (body.value !== undefined) field.value = body.value;
        } else if (body.action === "forget") {
          states.profile.fields = states.profile.fields.filter(
            (item) => item.fieldId !== body.fieldId,
          );
        } else {
          return jsonResponse({ ok: false, error: "画像操作无效", code: "PROFILE_INVALID" }, 400);
        }
        const outcome =
          body.action === "ingest"
            ? "ingested"
            : body.action === "correct"
              ? "corrected"
              : "forgotten";
        return jsonResponse({
          ok: true,
          outcome,
          fieldId,
          rev,
          status: body.action === "forget" ? "forgotten" : "active",
        });
      }
      if (profileUnavailable) {
        return jsonResponse({ ok: false, error: "画像服务不可用", code: "PROFILE_UNAVAILABLE" }, 503);
      }
      return jsonResponse({ ok: true, ...states.profile });
    }
    if (target === "/api/console/tasks") {
      if (tasksUnavailable) {
        return jsonResponse({ ok: false, error: "候选任务服务不可用", code: "CANDIDATE_UNAVAILABLE" }, 503);
      }
      return jsonResponse({ ok: true, ...states.tasks });
    }
    if (target === "/api/console/extensions") {
      if (method === "PATCH") {
        const body = JSON.parse(init.body);
        if (extensionLocked) {
          return jsonResponse(
            {
              ok: false,
              code: "DEBUG_CONFIG_LOCKED",
              message: "debug 会话期间正常配置只读；请先停止 debug",
            },
            409,
          );
        }
        if (body.expectedVersion !== states.settings.version) {
          return jsonResponse(
            { ok: false, code: "VERSION_CONFLICT", message: "配置版本已过期，请刷新后重试" },
            409,
          );
        }
        const item = states.extensions.extensions.find((entry) => entry.id === body.extensionId);
        if (!item) {
          return jsonResponse(
            { ok: false, code: "VALIDATION_ERROR", message: "extensionId 必须是已知扩展" },
            400,
          );
        }
        item.enabled = body.enabled;
        item.status = body.enabled ? "ready" : "off";
        item.reason = body.enabled ? "已启用（合成）" : "未启用（合成）";
        states.settings = { ...states.settings, version: states.settings.version + 1 };
        return jsonResponse({
          ok: true,
          extensionId: body.extensionId,
          enabled: body.enabled,
          version: states.settings.version,
          config: {},
          effectiveAt: "2026-12-15T12:00:00.000Z",
        });
      }
      if (extensionsUnavailable) {
        return jsonResponse({ ok: false, error: "扩展能力服务不可用", code: "EXTENSION_UNAVAILABLE" }, 503);
      }
      return jsonResponse({ ok: true, ...states.extensions });
    }
    if (target.startsWith("/api/console/persona/drafts")) {
      const parsed = new URL(target, "http://127.0.0.1");
      const suffix = parsed.pathname
        .slice("/api/console/persona/drafts".length)
        .split("/")
        .filter(Boolean);
      const op =
        suffix.length === 0
          ? method === "GET" ? "list" : "create"
          : suffix.length === 1
            ? method === "PATCH" ? "edit" : "detail"
            : suffix[1] === "materials" ? "materials" : "approve";
      const draftId = suffix[0] ? decodeURIComponent(suffix[0]) : "";
      const draft = personaDraftItems.find((item) => item.id === draftId);
      if (draftGate && draftGate.op === op) await draftGate.promise;
      if (draftFailure && draftFailure.op === op) {
        if (draftFailure.network) throw new TypeError("Failed to fetch");
        return jsonResponse(draftFailure.payload, draftFailure.status);
      }
      if (op === "list") {
        const personaId = parsed.searchParams.get("personaId");
        return jsonResponse({
          ok: true,
          value: personaDraftItems
            .filter((item) => !personaId || item.personaId === personaId)
            .map((item) => ({
              id: item.id,
              personaId: item.personaId,
              baseRev: item.baseRev,
              draftRev: item.draftRev,
              state: item.state,
              createdAt: item.createdAt,
              updatedAt: item.updatedAt,
            })),
        });
      }
      if (op === "create") {
        const body = JSON.parse(init.body);
        const id = body.id ?? "draft-2";
        if (personaDraftItems.some((item) => item.id === id)) {
          return jsonResponse(
            { ok: false, code: "DRAFT_DUPLICATE", message: "草稿已存在" },
            409,
          );
        }
        const materials = Array.isArray(body.materials) ? body.materials : [];
        if (materials.some((entry) => typeof entry !== "string" || !entry.trim())) {
          return jsonResponse(
            { ok: false, code: "DRAFT_INVALID", message: "素材文本无效" },
            400,
          );
        }
        const created = {
          id,
          personaId: body.personaId ?? "fallback/xi.json",
          baseRev: 1,
          draftRev: 1,
          state: "draft",
          packageId: body.personaId ?? "fallback/xi.json",
          fields: [],
          materialsRef: materials.map((_, index) => ({
            id: `${id}-m${index + 1}`,
            kind: "text",
          })),
          createdAt: "2026-12-15T12:30:00.000Z",
          updatedAt: "2026-12-15T12:30:00.000Z",
        };
        personaDraftItems.push(created);
        personaDraftMaterialItems[id] = materials.map((content, index) => ({
          id: `${id}-m${index + 1}`,
          kind: "text",
          content,
          createdAt: "2026-12-15T12:30:01.000Z",
        }));
        return jsonResponse({ ok: true, ...created });
      }
      if (!draft) {
        return jsonResponse(
          { ok: false, code: "DRAFT_NOT_FOUND", message: "草稿不存在" },
          404,
        );
      }
      if (op === "detail") return jsonResponse({ ok: true, ...draft });
      if (op === "materials") {
        return jsonResponse({
          ok: true,
          value: personaDraftMaterialItems[draft.id] ?? [],
        });
      }
      if (op === "edit") {
        const body = JSON.parse(init.body);
        if (body.expectedRev !== draft.draftRev) {
          return jsonResponse(
            {
              ok: false,
              code: "DRAFT_VERSION_CONFLICT",
              message: `草稿版本已变化：期望 ${body.expectedRev}，当前 ${draft.draftRev}`,
            },
            409,
          );
        }
        const edits = Array.isArray(body.edits) ? body.edits : [];
        for (const edit of edits) {
          const field = draft.fields.find((item) => item.path === edit.path);
          if (edit.action === "edit") {
            if (!field) {
              return jsonResponse(
                { ok: false, code: "DRAFT_INVALID", message: "字段不存在" },
                400,
              );
            }
            field.value = edit.value;
            field.decision = "edited";
          } else if (["accept", "reject", "unknown"].includes(edit.action)) {
            if (!field) {
              return jsonResponse(
                { ok: false, code: "DRAFT_INVALID", message: "字段不存在" },
                400,
              );
            }
            field.decision = edit.action;
          } else {
            return jsonResponse(
              { ok: false, code: "DRAFT_INVALID", message: "未知 action" },
              400,
            );
          }
        }
        draft.draftRev += 1;
        draft.updatedAt = "2026-12-15T12:31:00.000Z";
        return jsonResponse({ ok: true, ...draft });
      }
      if (op === "approve") {
        const body = JSON.parse(init.body);
        if (body.expectedRev !== draft.draftRev) {
          return jsonResponse(
            {
              ok: false,
              code: "DRAFT_VERSION_CONFLICT",
              message: `草稿版本已变化：期望 ${body.expectedRev}，当前 ${draft.draftRev}`,
            },
            409,
          );
        }
        draft.state = "approved";
        draft.draftRev += 1;
        return jsonResponse({
          ok: true,
          draftId: draft.id,
          draftRev: draft.draftRev,
          state: draft.state,
          contentHash: "hash-synthetic",
          compiledPackage: { id: draft.packageId, fields: draft.fields },
        });
      }
      return jsonResponse(
        { ok: false, code: "DRAFT_INVALID", message: "unsupported" },
        400,
      );
    }
    if (target === "/api/console") return jsonResponse(states.console);
    if (target === "/api/status") return jsonResponse(states.status);
    if (target === "/api/runtime") return jsonResponse(states.runtime);
    if (target.startsWith("/api/settings")) return jsonResponse(states.settings);
    if (target.includes("/api/bridges")) return jsonResponse(states.bridges);
    return jsonResponse({ ok: true });
  };

  await import(appModuleUrl("console-ui-migration=1"));
  const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
  await tick(80);

  const fireRoute = async (hash) => {
    windowStub.location.hash = hash;
    for (const handler of hashHandlers) handler();
    await tick();
  };
  const click = async (selector) => {
    const node = nodes.get(selector);
    const handler = node?.listeners.get("click")?.[0];
    assert.ok(handler, `${selector} must have a click handler`);
    handler();
    await tick();
  };
  const lastRequest = (predicate) => [...requests].reverse().find(predicate);
  const listText = (selector) => flattenText(nodes.get(selector));
  const profilePostCount = () =>
    requests.filter(
      (entry) => entry.url === "/api/console/profiles" && entry.method === "POST",
    ).length;
  const submitProfileForm = async () => {
    const handler = nodes.get("#profileWriteForm")?.listeners.get("submit")?.[0];
    assert.ok(handler, "#profileWriteForm must have a submit handler");
    handler({ preventDefault() {} });
    await tick();
  };
  const setProfileAction = async (value) => {
    nodes.get("#profileAction").value = value;
    const handler = nodes.get("#profileAction")?.listeners.get("change")?.[0];
    assert.ok(handler, "#profileAction must have a change handler");
    handler();
    await tick();
  };
  const walk = (node, visit) => {
    visit(node);
    for (const child of node.children ?? []) walk(child, visit);
  };
  const findExtensionButton = (label) => {
    let found = null;
    walk(nodes.get("#extensionsConsoleList"), (node) => {
      if (!found && node.tagName === "BUTTON" && node.getAttribute("aria-label") === label) {
        found = node;
      }
    });
    return found;
  };
  const extensionButtons = () => {
    const buttons = [];
    walk(nodes.get("#extensionsConsoleList"), (node) => {
      if (node.tagName === "BUTTON") buttons.push(node);
    });
    return buttons;
  };
  const extensionRow = (needle) => {
    let found = null;
    walk(nodes.get("#extensionsConsoleList"), (node) => {
      if (!found && node.tagName === "ARTICLE" && flattenText(node).includes(needle)) found = node;
    });
    return found;
  };
  const submitDraftForm = async (selector) => {
    const handler = nodes.get(selector)?.listeners.get("submit")?.[0];
    assert.ok(handler, `${selector} must have a submit handler`);
    handler({ preventDefault() {} });
    await tick(80);
  };
  const publishPostCount = () =>
    requests.filter(
      (entry) =>
        entry.method === "POST" && entry.url === "/api/console/persona",
    ).length;
  const personaGetCount = () =>
    requests.filter(
      (entry) =>
        entry.method === "GET" && entry.url === "/api/console/persona",
    ).length;
  const draftDetailReadCount = () =>
    requests.filter(
      (entry) =>
        entry.method === "GET" &&
        entry.url === "/api/console/persona/drafts/draft-1",
    ).length;
  const clickDraftNode = async (node, label) => {
    assert.ok(node, `${label} must exist`);
    const handler = node.listeners?.get("click")?.[0];
    assert.ok(handler, `${label} must have a click handler`);
    handler();
    await tick(80);
  };
  const draftSelectButton = (draftId) => {
    let button = null;
    walk(nodes.get("#personaDraftList"), (node) => {
      if (
        !button &&
        node.tagName === "ARTICLE" &&
        flattenText(node).includes(draftId)
      ) {
        walk(node, (child) => {
          if (!button && child.tagName === "BUTTON") button = child;
        });
      }
    });
    return button;
  };
  const openDraftPanel = async () => {
    const panel = nodes.get("#personaDraftPanel");
    panel.open = true;
    const handler = panel.listeners.get("toggle")?.[0];
    assert.ok(handler, "personaDraftPanel must have a toggle handler");
    handler();
    await tick(100);
  };

  // 1) Persona route loads the unified persona snapshot and shows the empty read-only profile panel.
  assert.ok(
    lastRequest((entry) => entry.url === "/api/console/persona"),
    "robot persona page must call /api/console/persona",
  );
  assert.ok(!requests.some((entry) => entry.url.includes("/api/console/persona/effective")));
  assert.match(
    flattenText(nodes.get("#personaEffectiveHost")),
    /当前生效人格/,
    "persona snapshot must render",
  );
  assert.match(
    flattenText(nodes.get("#profileList")),
    /尚未读取用户画像/,
  );

  // 2) Profile read: exact subjectKey query, plain-text fields, rendered snapshot and stale count.
  nodes.get("#profileSubjectKey").value = "user:42";
  await click("#profileReadButton");
  const profileRequest = lastRequest((entry) => entry.url.startsWith("/api/console/profiles"));
  assert.ok(profileRequest, "profile read must call /api/console/profiles");
  assert.equal(profileRequest.url, "/api/console/profiles?subjectKey=user%3A42");
  assert.match(flattenText(nodes.get("#profileList")), /称呼/);
  assert.match(flattenText(nodes.get("#profileList")), /测试对象/);
  assert.match(flattenText(nodes.get("#profileList")), /fieldId：profile-1/);
  assert.match(flattenText(nodes.get("#profileList")), /rev：3/);
  assert.match(flattenText(nodes.get("#profileRendered")), /称呼：测试对象/);
  assert.match(nodes.get("#profileReason").textContent, /失效来源字段 1 条/);
  assert.equal(nodes.get("#profileError").hidden, true, "profile empty error must stay hidden");

  // 3) Profile errors are readable and clear prior rendered content.
  profileUnavailable = true;
  await click("#profileReadButton");
  assert.match(nodes.get("#profileError").textContent, /画像服务不可用/);
  assert.equal(flattenText(nodes.get("#profileRendered")).trim(), "");
  assert.match(flattenText(nodes.get("#profileList")), /无法读取用户画像/);
  profileUnavailable = false;

  // 3a) Profile write UI: action-dependent fields, explicit expectedRev validation, no request on invalid input.
  assert.ok(nodes.get("#profileWriteForm").listeners.get("submit")?.length, "profile write form must bind submit");
  assert.equal(nodes.get("#profileIngestFields").hidden, false);
  assert.equal(nodes.get("#profileTargetFields").hidden, true);
  assert.equal(nodes.get("#profileContentFields").hidden, false);
  assert.equal(nodes.get("#profileIntentField").hidden, true);
  await setProfileAction("correct");
  assert.equal(nodes.get("#profileIngestFields").hidden, true);
  assert.equal(nodes.get("#profileTargetFields").hidden, false);
  assert.equal(nodes.get("#profileContentFields").hidden, false);
  assert.equal(nodes.get("#profileIntentField").hidden, false);
  await setProfileAction("forget");
  assert.equal(nodes.get("#profileIngestFields").hidden, true);
  assert.equal(nodes.get("#profileTargetFields").hidden, false);
  assert.equal(nodes.get("#profileContentFields").hidden, true);
  assert.equal(nodes.get("#profileIntentField").hidden, true);
  await setProfileAction("ingest");
  assert.equal(nodes.get("#profileIngestFields").hidden, false);
  assert.equal(nodes.get("#profileTargetFields").hidden, true);
  assert.equal(nodes.get("#profileContentFields").hidden, false);
  assert.equal(nodes.get("#profileIntentField").hidden, true);

  nodes.get("#profileKind").value = "personal";
  nodes.get("#profileCategory").value = "self_report";
  nodes.get("#profileFieldKey").value = "";
  let postsBefore = profilePostCount();
  await submitProfileForm();
  assert.equal(profilePostCount(), postsBefore, "missing fieldKey must not POST");
  assert.match(nodes.get("#profileWriteError").textContent, /fieldKey/);
  assert.equal(nodes.get("#profileWriteError").hidden, false);

  await setProfileAction("correct");
  nodes.get("#profileFieldId").value = "";
  nodes.get("#profileExpectedRev").value = "3";
  nodes.get("#profileIntent").value = "change";
  await submitProfileForm();
  assert.equal(profilePostCount(), postsBefore, "missing fieldId must not POST");
  assert.match(nodes.get("#profileWriteError").textContent, /fieldId/);
  nodes.get("#profileFieldId").value = "profile-1";
  for (const invalidRev of ["", "0", "-1", "abc", "1.5"]) {
    nodes.get("#profileExpectedRev").value = invalidRev;
    await submitProfileForm();
    assert.equal(profilePostCount(), postsBefore, `invalid expectedRev ${invalidRev} must not POST`);
    assert.match(nodes.get("#profileWriteError").textContent, /expectedRev 必须是正整数/);
    assert.equal(nodes.get("#profileExpectedRev").value, invalidRev, "invalid rev must stay for correction");
  }
  assert.equal(confirmCalls.length, 0, "validation failures must not ask for confirmation");

  // 3b) Ingest: busy disables submit, duplicate submit is ignored, success refreshes the current subject.
  await setProfileAction("ingest");
  nodes.get("#profileKind").value = "personal";
  nodes.get("#profileCategory").value = "self_report";
  nodes.get("#profileFieldKey").value = "preferred_language";
  nodes.get("#profileLabel").value = "常驻语言";
  nodes.get("#profileValue").value = "中文";
  nodes.get("#profileWriteReason").value = "用户自述";
  let releaseProfileGate;
  profileWriteGate = new Promise((resolve) => {
    releaseProfileGate = resolve;
  });
  const ingestPostsBefore = profilePostCount();
  await submitProfileForm();
  assert.equal(profilePostCount(), ingestPostsBefore + 1, "ingest must POST once");
  assert.equal(nodes.get("#profileWriteSubmit").disabled, true, "submit must be disabled while busy");
  await submitProfileForm();
  assert.equal(
    profilePostCount(),
    ingestPostsBefore + 1,
    "a duplicate submit while busy must not send another request",
  );
  releaseProfileGate();
  profileWriteGate = null;
  await tick(80);
  assert.equal(nodes.get("#profileWriteSubmit").disabled, false, "submit must re-enable after completion");
  const ingestPost = lastRequest(
    (entry) => entry.url === "/api/console/profiles" && entry.method === "POST",
  );
  assert.ok(ingestPost, "ingest must use the existing profile endpoint");
  assert.deepEqual(JSON.parse(ingestPost.body), {
    action: "ingest",
    kind: "personal",
    subjectKey: "user:42",
    fieldKey: "preferred_language",
    category: "self_report",
    label: "常驻语言",
    value: "中文",
    reason: "用户自述",
  });
  assert.ok(!Object.hasOwn(JSON.parse(ingestPost.body), "access"), "write body must not carry access");
  assert.match(nodes.get("#profileWriteResult").textContent, /outcome=ingested/);
  assert.match(nodes.get("#profileWriteResult").textContent, /fieldId=profile-2/);
  assert.match(nodes.get("#profileWriteResult").textContent, /rev=1/);
  assert.match(nodes.get("#profileWriteResult").textContent, /status=active/);
  assert.equal(nodes.get("#profileWriteResult").hidden, false);
  assert.equal(nodes.get("#profileWriteError").hidden, true);
  const ingestIndex = requests.lastIndexOf(ingestPost);
  assert.ok(
    requests.findIndex(
      (entry, index) =>
        index > ingestIndex &&
        entry.method === "GET" &&
        entry.url === "/api/console/profiles?subjectKey=user%3A42",
    ) > ingestIndex,
    "successful write must refresh the current subject via the read flow",
  );
  assert.match(listText("#profileList"), /fieldId：profile-2/);
  assert.match(listText("#profileList"), /rev：1/);
  assert.match(listText("#profileList"), /常驻语言/);

  // 3c) Correct with explicit rev, readable success, then refresh shows the new rev.
  await setProfileAction("correct");
  nodes.get("#profileFieldId").value = "profile-1";
  nodes.get("#profileExpectedRev").value = "3";
  nodes.get("#profileIntent").value = "change";
  nodes.get("#profileLabel").value = "称呼";
  nodes.get("#profileValue").value = "新称呼";
  nodes.get("#profileWriteReason").value = "用户更正";
  const correctPostsBefore = profilePostCount();
  await submitProfileForm();
  assert.equal(profilePostCount(), correctPostsBefore + 1, "correct must POST once");
  const correctPost = lastRequest(
    (entry) => entry.url === "/api/console/profiles" && entry.method === "POST",
  );
  assert.deepEqual(JSON.parse(correctPost.body), {
    action: "correct",
    fieldId: "profile-1",
    expectedRev: 3,
    intent: "change",
    label: "称呼",
    value: "新称呼",
    reason: "用户更正",
  });
  const correctBody = JSON.parse(correctPost.body);
  assert.ok(!Object.hasOwn(correctBody, "access"));
  assert.ok(!Object.hasOwn(correctBody, "subjectKey"));
  assert.match(nodes.get("#profileWriteResult").textContent, /outcome=corrected/);
  assert.match(nodes.get("#profileWriteResult").textContent, /fieldId=profile-1/);
  assert.match(nodes.get("#profileWriteResult").textContent, /rev=4/);
  assert.match(nodes.get("#profileWriteResult").textContent, /status=active/);
  const correctIndex = requests.lastIndexOf(correctPost);
  assert.ok(
    requests.findIndex(
      (entry, index) =>
        index > correctIndex &&
        entry.method === "GET" &&
        entry.url === "/api/console/profiles?subjectKey=user%3A42",
    ) > correctIndex,
    "successful correct must refresh the current subject",
  );
  assert.match(listText("#profileList"), /fieldId：profile-1/);
  assert.match(listText("#profileList"), /rev：4/);
  assert.match(listText("#profileList"), /新称呼/);

  // 3d) Retract intent asks for confirmation; cancel sends nothing and keeps inputs.
  nodes.get("#profileIntent").value = "retract";
  confirmResult = false;
  const retractConfirmBefore = confirmCalls.length;
  const retractPostsBefore = profilePostCount();
  await submitProfileForm();
  assert.equal(confirmCalls.length, retractConfirmBefore + 1, "retract intent must confirm");
  assert.match(confirmCalls.at(-1), /撤回/);
  assert.match(confirmCalls.at(-1), /profile-1/);
  assert.equal(profilePostCount(), retractPostsBefore, "canceled retract must not POST");
  assert.match(nodes.get("#profileWriteResult").textContent, /已取消提交/);
  assert.equal(nodes.get("#profileFieldId").value, "profile-1");
  assert.equal(nodes.get("#profileExpectedRev").value, "3");
  assert.equal(nodes.get("#profileIntent").value, "retract");
  confirmResult = true;

  // 3e) Forget requires confirmation; cancel sends nothing, confirm sends forget and refreshes.
  await setProfileAction("forget");
  nodes.get("#profileFieldId").value = "profile-1";
  nodes.get("#profileExpectedRev").value = "4";
  nodes.get("#profileWriteReason").value = "不再需要";
  confirmResult = false;
  const forgetConfirmBefore = confirmCalls.length;
  const forgetPostsBefore = profilePostCount();
  await submitProfileForm();
  assert.equal(confirmCalls.length, forgetConfirmBefore + 1, "forget must confirm");
  assert.match(confirmCalls.at(-1), /遗忘画像字段/);
  assert.match(confirmCalls.at(-1), /profile-1/);
  assert.match(confirmCalls.at(-1), /4/);
  assert.equal(profilePostCount(), forgetPostsBefore, "canceled forget must not POST");
  assert.match(nodes.get("#profileWriteResult").textContent, /已取消提交/);
  assert.equal(nodes.get("#profileFieldId").value, "profile-1");
  assert.equal(nodes.get("#profileExpectedRev").value, "4");
  confirmResult = true;
  await submitProfileForm();
  assert.equal(profilePostCount(), forgetPostsBefore + 1, "confirmed forget must POST once");
  const forgetPost = lastRequest(
    (entry) => entry.url === "/api/console/profiles" && entry.method === "POST",
  );
  assert.deepEqual(JSON.parse(forgetPost.body), {
    action: "forget",
    fieldId: "profile-1",
    expectedRev: 4,
    reason: "不再需要",
  });
  const forgetBody = JSON.parse(forgetPost.body);
  assert.ok(!Object.hasOwn(forgetBody, "access"));
  assert.ok(!Object.hasOwn(forgetBody, "subjectKey"));
  assert.ok(!Object.hasOwn(forgetBody, "intent"));
  assert.match(nodes.get("#profileWriteResult").textContent, /outcome=forgotten/);
  assert.match(nodes.get("#profileWriteResult").textContent, /fieldId=profile-1/);
  assert.match(nodes.get("#profileWriteResult").textContent, /rev=5/);
  assert.match(nodes.get("#profileWriteResult").textContent, /status=forgotten/);
  const forgetIndex = requests.lastIndexOf(forgetPost);
  assert.ok(
    requests.findIndex(
      (entry, index) =>
        index > forgetIndex &&
        entry.method === "GET" &&
        entry.url === "/api/console/profiles?subjectKey=user%3A42",
    ) > forgetIndex,
    "successful forget must refresh the current subject",
  );
  assert.doesNotMatch(listText("#profileList"), /fieldId：profile-1/);

  // 3f) 400/409/503 failures show readable errors, retain inputs, and do not refresh or resend.
  await setProfileAction("correct");
  nodes.get("#profileFieldId").value = "profile-2";
  nodes.get("#profileExpectedRev").value = "1";
  nodes.get("#profileIntent").value = "change";
  nodes.get("#profileLabel").value = "常驻语言";
  nodes.get("#profileValue").value = "英文";
  nodes.get("#profileWriteReason").value = "服务失败保留";
  const failures = [
    {
      status: 400,
      payload: { ok: false, error: "画像操作无效", code: "PROFILE_INVALID" },
      expected: /画像操作无效/,
    },
    {
      status: 409,
      payload: { ok: false, error: "画像版本冲突", code: "REVISION_MISMATCH" },
      expected: /画像版本冲突/,
    },
    {
      status: 503,
      payload: { ok: false, error: "画像服务不可用", code: "PROFILE_UNAVAILABLE" },
      expected: /画像服务不可用/,
    },
  ];
  for (const failure of failures) {
    profileWriteFailure = failure;
    const requestStart = requests.length;
    await submitProfileForm();
    const issued = requests.slice(requestStart);
    assert.ok(
      issued.some(
        (entry) => entry.url === "/api/console/profiles" && entry.method === "POST",
      ),
      `${failure.status} test must issue one profile POST`,
    );
    assert.ok(
      !issued.some(
        (entry) =>
          entry.method === "GET" &&
          entry.url.startsWith("/api/console/profiles?"),
      ),
      "failed write must not refresh the profile",
    );
    assert.match(nodes.get("#profileWriteError").textContent, failure.expected);
    assert.equal(nodes.get("#profileWriteError").hidden, false);
    if (failure.status === 409) {
      assert.match(nodes.get("#profileWriteError").textContent, /重新读取/);
    }
    assert.equal(nodes.get("#profileWriteResult").hidden, true);
    assert.equal(nodes.get("#profileWriteSubmit").disabled, false);
    assert.equal(nodes.get("#profileFieldId").value, "profile-2");
    assert.equal(nodes.get("#profileExpectedRev").value, "1");
    assert.equal(nodes.get("#profileIntent").value, "change");
    assert.equal(nodes.get("#profileLabel").value, "常驻语言");
    assert.equal(nodes.get("#profileValue").value, "英文");
    assert.equal(nodes.get("#profileWriteReason").value, "服务失败保留");
  }
  profileWriteFailure = null;

  // 4) Candidate tasks route: read-only producers/candidates with allowed + reason, no action buttons.
  await fireRoute("#/maintenance");
  const tasksRequest = lastRequest((entry) => entry.url === "/api/console/tasks");
  assert.ok(tasksRequest, "maintenance directory must call /api/console/tasks");
  const candidateText = listText("#candidateTasksList");
  assert.match(candidateText, /producer-1/);
  assert.match(candidateText, /message/);
  assert.match(candidateText, /candidate-1/);
  assert.match(candidateText, /allowed=false/);
  assert.match(candidateText, /缺少来源授权/);
  assert.match(candidateText, /allowed=true/);
  assert.match(candidateText, /PRODUCER_FAILED/);
  assert.ok(
    nodes.get("#candidateTasksPanel").children.every((child) => child.tagName !== "BUTTON"),
    "candidate panel must not render action buttons",
  );
  tasksUnavailable = true;
  await click("#refreshCandidateTasksButton");
  assert.match(nodes.get("#candidateTasksError").textContent, /候选任务只读视图不可用/);
  assert.match(listText("#candidateTasksList"), /producer-1/, "failed refresh must keep prior read-only rows");
  tasksUnavailable = false;

  // 5) Extensions: real fields render; 503 EXTENSION_UNAVAILABLE keeps the old list visible.
  await fireRoute("#/robot/space");
  const extensionRequest = lastRequest((entry) => entry.url === "/api/console/extensions");
  assert.ok(extensionRequest, "robot space page must call /api/console/extensions");
  const extensionText = listText("#extensionsConsoleList");
  assert.match(extensionText, /sticker-pack/);
  assert.match(extensionText, /就绪/);
  assert.match(extensionText, /已装配/);
  assert.match(extensionText, /免费/);
  assert.match(extensionText, /无/);
  assert.match(extensionText, /vector/);
  assert.match(extensionText, /已关闭/);
  const stickerRow = extensionRow("sticker-pack");
  assert.ok(stickerRow, "sticker-pack row must render");
  assert.ok(
    !stickerRow.children.some((child) => child.tagName === "BUTTON"),
    "unknown extension rows must stay read-only",
  );
  assert.ok(
    !flattenText(stickerRow).includes("扩展 sticker-pack"),
    "unknown extension rows must not expose a toggle label",
  );
  assert.equal(
    extensionButtons().length,
    1,
    "only the known vector row may render a toggle button",
  );
  const enableVector = findExtensionButton("启用扩展 vector");
  assert.ok(enableVector, "known disabled extension must render an enable button");
  assert.equal(enableVector.type, "button");
  assert.equal(enableVector.textContent, "启用");
  assert.equal(enableVector.getAttribute("aria-busy"), "false");
  const patchCount = () =>
    requests.filter(
      (entry) => entry.url === "/api/console/extensions" && entry.method === "PATCH",
    ).length;

  // 5a) An unsaved settings draft refuses the toggle before any PATCH is sent.
  const configInputListener = nodes.get("#configForm").listeners.get("input")?.[0];
  assert.ok(configInputListener, "settings form must have its dirty listener");
  configInputListener();
  const draftPatchCount = patchCount();
  const draftTarget = findExtensionButton("启用扩展 vector");
  assert.ok(draftTarget, "draft refusal must leave the toggle available for a later retry");
  draftTarget.listeners.get("click")?.[0]?.();
  await tick();
  assert.equal(patchCount(), draftPatchCount, "draft refusal must not send a PATCH");
  assert.match(
    nodes.get("#extensionsConsoleError").textContent,
    /未保存的设置草稿/,
  );
  assert.match(
    listText("#extensionsConsoleList"),
    /启用：否/,
    "draft refusal must not invent an extension state",
  );
  await click("#discardConfigButton");
  extensionsUnavailable = true;
  await click("#refreshExtensionsButton");
  assert.match(nodes.get("#extensionsConsoleError").textContent, /扩展能力视图不可用/);
  assert.match(listText("#extensionsConsoleList"), /sticker-pack/, "failed refresh must keep prior extension rows");
  extensionsUnavailable = false;

  // 5b) Enable sends PATCH {expectedVersion, extensionId, enabled} and reloads settings then extensions.
  const initialVersion = states.settings.version;
  const beforeToggle = requests.length;
  const enableAfterRefresh = findExtensionButton("启用扩展 vector");
  assert.ok(enableAfterRefresh, "failed refresh must keep the known toggle button available");
  enableAfterRefresh.listeners.get("click")?.[0]?.();
  await tick(120);
  const patchRequest = lastRequest(
    (entry) => entry.url === "/api/console/extensions" && entry.method === "PATCH",
  );
  assert.ok(patchRequest, "extension toggle must PATCH /api/console/extensions");
  assert.deepEqual(JSON.parse(patchRequest.body), {
    expectedVersion: initialVersion,
    extensionId: "vector",
    enabled: true,
  });
  const patchIndex = requests.lastIndexOf(patchRequest);
  assert.ok(patchIndex >= beforeToggle, "toggle must issue a fresh PATCH request");
  const settingsReloadIndex = requests.findIndex(
    (entry, index) =>
      index > patchIndex && entry.url.startsWith("/api/settings") && entry.method === "GET",
  );
  const extensionsReloadIndex = requests.findIndex(
    (entry, index) =>
      index > patchIndex &&
      entry.url === "/api/console/extensions" &&
      entry.method === "GET",
  );
  assert.ok(settingsReloadIndex > patchIndex, "successful toggle must reload the settings baseline");
  assert.ok(
    extensionsReloadIndex > settingsReloadIndex,
    "successful toggle must reload extensions after settings",
  );
  assert.match(listText("#extensionsConsoleList"), /启用：是/, "refreshed list must show the new state");
  assert.ok(
    findExtensionButton("停用扩展 vector"),
    "enabled known extension must offer 停用",
  );
  assert.equal(
    nodes.get("#extensionsConsoleError").hidden,
    true,
    "successful toggle must clear the action error",
  );

  // 5c) A server-side debug lock keeps the previous rows and surfaces the server message.
  extensionLocked = true;
  const lockTarget = findExtensionButton("停用扩展 vector");
  assert.ok(lockTarget, "enabled extension must remain toggleable before the lock error");
  lockTarget.listeners.get("click")?.[0]?.();
  await tick(120);
  assert.match(
    nodes.get("#extensionsConsoleError").textContent,
    /debug 会话期间正常配置只读/,
  );
  assert.match(
    listText("#extensionsConsoleList"),
    /启用：是/,
    "server lock must keep the previous extension state",
  );
  assert.ok(
    findExtensionButton("停用扩展 vector"),
    "server lock must leave a retryable toggle",
  );
  extensionLocked = false;

  // 5d) VERSION_CONFLICT refreshes settings and extensions, and a retry uses the refreshed version.
  states.settings = { ...states.settings, version: states.settings.version + 3 };
  const staleServerVersion = states.settings.version;
  const conflictTarget = findExtensionButton("停用扩展 vector");
  assert.ok(conflictTarget);
  conflictTarget.listeners.get("click")?.[0]?.();
  await tick(160);
  assert.match(nodes.get("#extensionsConsoleError").textContent, /VERSION_CONFLICT/);
  assert.match(nodes.get("#extensionsConsoleError").textContent, /配置版本已过期/);
  assert.match(
    listText("#extensionsConsoleList"),
    /启用：是/,
    "version conflict must keep the previous extension rows",
  );
  const patchesBeforeRetry = requests.filter(
    (entry) => entry.url === "/api/console/extensions" && entry.method === "PATCH",
  ).length;
  const retryTarget = findExtensionButton("停用扩展 vector");
  assert.ok(retryTarget, "version conflict must leave a retryable toggle");
  retryTarget.listeners.get("click")?.[0]?.();
  await tick(160);
  const retryPatch = lastRequest(
    (entry) => entry.url === "/api/console/extensions" && entry.method === "PATCH",
  );
  assert.equal(
    requests.filter(
      (entry) => entry.url === "/api/console/extensions" && entry.method === "PATCH",
    ).length,
    patchesBeforeRetry + 1,
    "retry must send a new PATCH request",
  );
  assert.deepEqual(JSON.parse(retryPatch.body), {
    expectedVersion: staleServerVersion,
    extensionId: "vector",
    enabled: false,
  });
  assert.match(listText("#extensionsConsoleList"), /启用：否/);
  assert.ok(
    findExtensionButton("启用扩展 vector"),
    "disabled known extension must offer 启用 again",
  );
  assert.equal(
    nodes.get("#extensionsConsoleError").hidden,
    true,
    "successful retry must clear the action error",
  );

  // 6) Memory read/create/clear use /api/console/memory and keep scope + confirm behavior.
  await click("#refreshMemoriesButton");
  assert.equal(
    lastRequest((entry) => entry.url.startsWith("/api/console/memory"))?.method,
    "GET",
  );
  assert.match(flattenText(nodes.get("#memoryList")), /测试记忆/);
  nodes.get("#memoryInput").value = "新增记忆";
  nodes.get("#memoryImportance").value = "8";
  nodes.get("#memoryType").value = "fact";
  nodes.get("#memoryForm").listeners.get("submit")[0]({ preventDefault() {} });
  await tick();
  const post = lastRequest((entry) => entry.method === "POST");
  assert.ok(post, "memory form must POST");
  assert.equal(post.url, "/api/console/memory");
  assert.deepEqual(JSON.parse(post.body), {
    key: "scope-1",
    text: "新增记忆",
    type: "fact",
    importance: 8,
  });
  assert.match(flattenText(nodes.get("#memoryList")), /新增记忆/);
  await click("#clearMemoriesButton");
  const clear = lastRequest((entry) => entry.method === "DELETE");
  assert.ok(clear, "clear button must DELETE");
  assert.equal(clear.url, "/api/console/memory?key=scope-1");
  await tick();
  assert.ok(!requests.some((entry) => entry.url.startsWith("/api/memories")), "no legacy memory calls");

  // 6b) Persona draft panel: default collapsed, manual read, detail/materials, create/edit/approve.
  await fireRoute("#/robot/persona");
  const draftPanel = nodes.get("#personaDraftPanel");
  assert.equal(draftPanel.hidden, false, "persona draft panel must be visible on the persona page");
  assert.ok(!draftPanel.open, "persona draft panel must start collapsed");
  assert.ok(
    !requests.some((entry) => entry.url.startsWith("/api/console/persona/drafts")),
    "a collapsed panel must not request drafts automatically",
  );
  await openDraftPanel();
  assert.equal(draftPanel.open, true);
  const initialDraftList = lastRequest(
    (entry) =>
      entry.method === "GET" &&
      entry.url === "/api/console/persona/drafts",
  );
  assert.ok(initialDraftList, "expanding the panel must GET the draft list");
  assert.match(listText("#personaDraftList"), /draft-1/);
  assert.match(listText("#personaDraftList"), /draftRev=1/);
  assert.match(listText("#personaDraftList"), /fallback\/xi\.json/);
  assert.doesNotMatch(
    flattenText(nodes.get("#personaDraftFields")),
    /core\.name/,
    "list rendering must not fetch or show a draft detail",
  );
  assert.equal(
    nodes.get("#personaDraftPublishDraftId").value,
    "",
    "publish draft id must start empty before any draft is selected",
  );
  nodes.get("#personaDraftPublishExpectedVersion").value = "2";
  const unselectedPublishPosts = publishPostCount();
  const unselectedPublishConfirms = confirmCalls.length;
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    unselectedPublishPosts,
    "publish without a selected draft must not POST",
  );
  assert.equal(
    confirmCalls.length,
    unselectedPublishConfirms,
    "publish without a selected draft must not ask for confirmation",
  );
  assert.match(
    nodes.get("#personaDraftPublishError").textContent,
    /未选择草稿/,
    "publish without a selected draft must prompt the user to select one first",
  );
  assert.equal(nodes.get("#personaDraftPublishResult").hidden, true);
  assert.equal(nodes.get("#personaDraftPublishExpectedVersion").value, "2");
  nodes.get("#personaDraftPublishExpectedVersion").value = "";

  nodes.get("#personaDraftFilter").value = "fallback/xi.json";
  await click("#personaDraftLoadButton");
  assert.equal(
    lastRequest((entry) => entry.url.startsWith("/api/console/persona/drafts?")).url,
    "/api/console/persona/drafts?personaId=fallback%2Fxi.json",
  );
  nodes.get("#personaDraftFilter").value = "";
  await click("#personaDraftLoadButton");

  await clickDraftNode(draftSelectButton("draft-1"), "draft-1 select button");
  assert.ok(
    lastRequest((entry) => entry.url === "/api/console/persona/drafts/draft-1"),
    "selecting a draft must GET its detail",
  );
  assert.ok(
    lastRequest((entry) => entry.url === "/api/console/persona/drafts/draft-1/materials"),
    "selecting a draft must GET its materials",
  );
  assert.match(flattenText(nodes.get("#personaDraftFields")), /path=core\.name/);
  assert.match(flattenText(nodes.get("#personaDraftFields")), /value=汐/);
  assert.match(flattenText(nodes.get("#personaDraftFields")), /decision=pending/);
  assert.match(flattenText(nodes.get("#personaDraftMaterials")), /draft-1-m1/);
  assert.match(flattenText(nodes.get("#personaDraftMaterials")), /素材一/);
  assert.match(
    flattenText(nodes.get("#personaDraftMaterials")),
    /<script>不应执行<\/script>/,
    "material text must stay plain text",
  );
  assert.equal(nodes.get("#personaDraftDetailReason").textContent, "已选择草稿：draft-1");
  assert.equal(
    nodes.get("#personaDraftPublishDraftId").value,
    "draft-1",
    "publish draft id must mirror the selected draft",
  );

  draftFailure = {
    op: "list",
    status: 503,
    payload: { ok: false, code: "DRAFT_UNAVAILABLE", message: "人格草稿服务不可用" },
  };
  await click("#personaDraftLoadButton");
  assert.match(nodes.get("#personaDraftListError").textContent, /人格草稿服务不可用/);
  assert.match(nodes.get("#personaDraftListError").textContent, /DRAFT_UNAVAILABLE/);
  assert.equal(nodes.get("#personaDraftListError").hidden, false);
  assert.match(
    listText("#personaDraftList"),
    /draft-1/,
    "a failed refresh must keep prior draft rows",
  );
  draftFailure = null;

  draftFailure = {
    op: "materials",
    status: 503,
    payload: { ok: false, code: "DRAFT_MATERIALS_UNAVAILABLE", message: "草稿素材暂时不可用" },
  };
  await clickDraftNode(draftSelectButton("draft-1"), "draft-1 retry select button");
  assert.match(nodes.get("#personaDraftMaterialsError").textContent, /草稿素材暂时不可用/);
  assert.equal(nodes.get("#personaDraftMaterialsError").hidden, false);
  assert.match(nodes.get("#personaDraftDetailReason").textContent, /draft-1/);
  assert.match(
    flattenText(nodes.get("#personaDraftFields")),
    /path=core\.name/,
    "detail must still load when only materials fail",
  );
  draftFailure = null;

  const createCount = () =>
    requests.filter(
      (entry) =>
        entry.url === "/api/console/persona/drafts" && entry.method === "POST",
    ).length;
  const personaPatchCount = () =>
    requests.filter(
      (entry) =>
        entry.method === "PATCH" &&
        entry.url.startsWith("/api/console/persona/drafts/"),
    ).length;
  const approveCount = () =>
    requests.filter(
      (entry) =>
        entry.method === "POST" && entry.url.endsWith("/approve"),
    ).length;

  nodes.get("#personaDraftCreateId").value = "";
  nodes.get("#personaDraftCreatePersonaId").value = "fallback/xi.json";
  nodes.get("#personaDraftCreateMaterials").value = "素材甲\n\n 素材乙 \n";
  let releaseCreateGate;
  draftGate = {
    op: "create",
    promise: new Promise((resolve) => {
      releaseCreateGate = resolve;
    }),
  };
  const createsBefore = createCount();
  await submitDraftForm("#personaDraftCreateForm");
  assert.equal(createCount(), createsBefore + 1, "create must POST once");
  assert.equal(nodes.get("#personaDraftCreateSubmit").disabled, true, "create must disable while busy");
  await submitDraftForm("#personaDraftCreateForm");
  assert.equal(
    createCount(),
    createsBefore + 1,
    "a duplicate create submit while busy must not send another request",
  );
  releaseCreateGate();
  draftGate = null;
  await tick(160);
  assert.equal(nodes.get("#personaDraftCreateSubmit").disabled, false, "create must re-enable after completion");
  const createRequest = lastRequest(
    (entry) => entry.url === "/api/console/persona/drafts" && entry.method === "POST",
  );
  assert.deepEqual(JSON.parse(createRequest.body), {
    personaId: "fallback/xi.json",
    materials: ["素材甲", "素材乙"],
  });
  assert.ok(!Object.hasOwn(JSON.parse(createRequest.body), "access"));
  assert.equal(nodes.get("#personaDraftCreateId").value, "");
  assert.equal(nodes.get("#personaDraftCreatePersonaId").value, "fallback/xi.json");
  assert.equal(nodes.get("#personaDraftCreateMaterials").value, "素材甲\n\n 素材乙 \n");
  assert.match(nodes.get("#personaDraftCreateResult").textContent, /id=draft-2/);
  assert.match(nodes.get("#personaDraftDetailReason").textContent, /draft-2/);
  assert.match(listText("#personaDraftList"), /draft-2/);
  assert.match(flattenText(nodes.get("#personaDraftMaterials")), /素材甲/);
  assert.match(flattenText(nodes.get("#personaDraftMaterials")), /素材乙/);

  nodes.get("#personaDraftCreateId").value = "draft-bad";
  nodes.get("#personaDraftCreatePersonaId").value = "fallback/xi.json";
  nodes.get("#personaDraftCreateMaterials").value = "失败保留";
  draftFailure = {
    op: "create",
    status: 400,
    payload: { ok: false, code: "DRAFT_INVALID", message: "素材文本无效" },
  };
  let createsBeforeFailure = createCount();
  await submitDraftForm("#personaDraftCreateForm");
  assert.equal(createCount(), createsBeforeFailure + 1);
  assert.match(nodes.get("#personaDraftCreateError").textContent, /素材文本无效/);
  assert.match(nodes.get("#personaDraftCreateError").textContent, /DRAFT_INVALID/);
  assert.equal(nodes.get("#personaDraftCreateResult").hidden, true);
  assert.equal(nodes.get("#personaDraftCreateSubmit").disabled, false);
  assert.equal(nodes.get("#personaDraftCreateId").value, "draft-bad");
  assert.equal(nodes.get("#personaDraftCreatePersonaId").value, "fallback/xi.json");
  assert.equal(nodes.get("#personaDraftCreateMaterials").value, "失败保留");
  draftFailure = { op: "create", network: true };
  createsBeforeFailure = createCount();
  await submitDraftForm("#personaDraftCreateForm");
  assert.equal(createCount(), createsBeforeFailure + 1);
  assert.match(nodes.get("#personaDraftCreateError").textContent, /无法连接本地控制台/);
  assert.match(nodes.get("#personaDraftCreateError").textContent, /NETWORK_ERROR/);
  assert.equal(nodes.get("#personaDraftCreateId").value, "draft-bad");
  assert.equal(nodes.get("#personaDraftCreateMaterials").value, "失败保留");
  draftFailure = null;

  await clickDraftNode(draftSelectButton("draft-1"), "draft-1 select button for editing");
  nodes.get("#personaDraftEditPath").value = "core.name";
  nodes.get("#personaDraftEditAction").value = "edit";
  nodes.get("#personaDraftEditValue").value = "";
  nodes.get("#personaDraftEditExpectedRev").value = "1";
  let patchesBefore = personaPatchCount();
  await submitDraftForm("#personaDraftEditForm");
  assert.equal(personaPatchCount(), patchesBefore, "edit with an empty value must not PATCH");
  assert.match(nodes.get("#personaDraftEditError").textContent, /value 必填/);
  nodes.get("#personaDraftEditValue").value = "新名字";
  for (const invalid of ["", "0", "-1", "abc", "1.5"]) {
    nodes.get("#personaDraftEditExpectedRev").value = invalid;
    await submitDraftForm("#personaDraftEditForm");
    assert.equal(personaPatchCount(), patchesBefore, `invalid expectedRev ${invalid} must not PATCH`);
    assert.match(nodes.get("#personaDraftEditError").textContent, /expectedRev 必须是正整数/);
    assert.equal(nodes.get("#personaDraftEditValue").value, "新名字");
    assert.equal(nodes.get("#personaDraftEditPath").value, "core.name");
  }
  nodes.get("#personaDraftEditExpectedRev").value = "1";
  await submitDraftForm("#personaDraftEditForm");
  assert.equal(personaPatchCount(), patchesBefore + 1, "edit must PATCH once");
  const editRequest = lastRequest(
    (entry) =>
      entry.method === "PATCH" &&
      entry.url.startsWith("/api/console/persona/drafts/"),
  );
  assert.equal(editRequest.url, "/api/console/persona/drafts/draft-1");
  assert.deepEqual(JSON.parse(editRequest.body), {
    expectedRev: 1,
    edits: [{ path: "core.name", action: "edit", value: "新名字" }],
  });
  assert.match(nodes.get("#personaDraftEditResult").textContent, /draftRev=2/);
  assert.match(flattenText(nodes.get("#personaDraftFields")), /value=新名字/);
  assert.match(listText("#personaDraftList"), /draftRev=2/);
  assert.equal(nodes.get("#personaDraftEditPath").value, "core.name");
  assert.equal(nodes.get("#personaDraftEditValue").value, "新名字");
  assert.equal(nodes.get("#personaDraftEditSubmit").disabled, false);

  nodes.get("#personaDraftEditAction").value = "reject";
  nodes.get("#personaDraftEditPath").value = "core.tone";
  nodes.get("#personaDraftEditValue").value = "should-not-send";
  nodes.get("#personaDraftEditExpectedRev").value = "2";
  patchesBefore = personaPatchCount();
  await submitDraftForm("#personaDraftEditForm");
  assert.equal(personaPatchCount(), patchesBefore + 1, "reject must PATCH once");
  const rejectRequest = lastRequest(
    (entry) =>
      entry.method === "PATCH" &&
      entry.url.startsWith("/api/console/persona/drafts/"),
  );
  assert.deepEqual(JSON.parse(rejectRequest.body), {
    expectedRev: 2,
    edits: [{ path: "core.tone", action: "reject" }],
  });
  assert.ok(!Object.hasOwn(JSON.parse(rejectRequest.body).edits[0], "value"));
  assert.match(nodes.get("#personaDraftEditResult").textContent, /draftRev=3/);
  nodes.get("#personaDraftEditExpectedRev").value = "3";

  draftFailure = {
    op: "edit",
    status: 409,
    payload: {
      ok: false,
      code: "DRAFT_VERSION_CONFLICT",
      message: "草稿版本已变化：期望 3，当前 3",
    },
  };
  const editReadsBeforeConflict = requests.filter(
    (entry) =>
      entry.method === "GET" &&
      entry.url === "/api/console/persona/drafts/draft-1",
  ).length;
  patchesBefore = personaPatchCount();
  await submitDraftForm("#personaDraftEditForm");
  assert.equal(personaPatchCount(), patchesBefore + 1);
  assert.match(nodes.get("#personaDraftEditError").textContent, /草稿版本已变化/);
  assert.match(nodes.get("#personaDraftEditError").textContent, /DRAFT_VERSION_CONFLICT/);
  assert.match(nodes.get("#personaDraftEditError").textContent, /重新读取/);
  assert.match(nodes.get("#personaDraftEditError").textContent, /不会自动覆盖或重试/);
  assert.equal(nodes.get("#personaDraftEditResult").hidden, true);
  assert.equal(nodes.get("#personaDraftEditSubmit").disabled, false);
  assert.equal(nodes.get("#personaDraftEditPath").value, "core.tone");
  assert.equal(nodes.get("#personaDraftEditAction").value, "reject");
  assert.equal(nodes.get("#personaDraftEditExpectedRev").value, "3");
  assert.equal(
    requests.filter(
      (entry) =>
        entry.method === "GET" &&
        entry.url === "/api/console/persona/drafts/draft-1",
    ).length,
    editReadsBeforeConflict,
    "409 must preserve inputs and not auto-refresh or retry",
  );
  draftFailure = null;

  nodes.get("#personaDraftApproveExpectedRev").value = "0";
  nodes.get("#personaDraftApproveNote").value = "人工确认";
  let approvesBefore = approveCount();
  let confirmsBefore = confirmCalls.length;
  await submitDraftForm("#personaDraftApproveForm");
  assert.equal(approvesBefore, approveCount(), "invalid expectedRev must not POST approve");
  assert.equal(confirmCalls.length, confirmsBefore, "invalid rev must not ask for confirmation");
  assert.match(nodes.get("#personaDraftApproveError").textContent, /expectedRev 必须是正整数/);

  nodes.get("#personaDraftApproveExpectedRev").value = "3";
  draftFailure = {
    op: "approve",
    status: 503,
    payload: { ok: false, code: "DRAFT_APPROVE_UNAVAILABLE", message: "批准服务暂不可用" },
  };
  confirmResult = true;
  confirmsBefore = confirmCalls.length;
  await submitDraftForm("#personaDraftApproveForm");
  assert.equal(approveCount(), approvesBefore + 1, "503 test must POST approve once");
  assert.equal(confirmCalls.length, confirmsBefore + 1, "approve must confirm before POST");
  assert.match(confirmCalls.at(-1), /draft-1/);
  assert.match(confirmCalls.at(-1), /publish/);
  assert.match(nodes.get("#personaDraftApproveError").textContent, /批准服务暂不可用/);
  assert.match(nodes.get("#personaDraftApproveError").textContent, /DRAFT_APPROVE_UNAVAILABLE/);
  assert.equal(nodes.get("#personaDraftApproveError").hidden, false);
  assert.equal(nodes.get("#personaDraftApproveResult").hidden, true);
  assert.equal(nodes.get("#personaDraftApproveSubmit").disabled, false);
  assert.equal(nodes.get("#personaDraftApproveExpectedRev").value, "3");
  assert.equal(nodes.get("#personaDraftApproveNote").value, "人工确认");
  assert.match(nodes.get("#personaDraftDetailReason").textContent, /draft-1/);
  assert.match(listText("#personaDraftList"), /draftRev=3/);
  assert.doesNotMatch(listText("#personaDraftList"), /approved/);
  draftFailure = null;
  approvesBefore = approveCount();

  confirmResult = false;
  const cancelsBefore = confirmCalls.length;
  await submitDraftForm("#personaDraftApproveForm");
  assert.equal(confirmCalls.length, cancelsBefore + 1);
  assert.equal(approveCount(), approvesBefore, "canceled approval must not POST");
  assert.match(nodes.get("#personaDraftApproveResult").textContent, /已取消批准，未发送请求/);
  assert.equal(nodes.get("#personaDraftApproveError").hidden, true);
  assert.equal(nodes.get("#personaDraftApproveExpectedRev").value, "3");
  assert.equal(nodes.get("#personaDraftApproveNote").value, "人工确认");
  confirmResult = true;

  let releaseApproveGate;
  draftGate = {
    op: "approve",
    promise: new Promise((resolve) => {
      releaseApproveGate = resolve;
    }),
  };
  await submitDraftForm("#personaDraftApproveForm");
  assert.equal(approveCount(), approvesBefore + 1, "approve must POST once");
  assert.equal(nodes.get("#personaDraftApproveSubmit").disabled, true, "approve must disable while busy");
  const confirmsWhileBusy = confirmCalls.length;
  await submitDraftForm("#personaDraftApproveForm");
  assert.equal(
    approveCount(),
    approvesBefore + 1,
    "a duplicate approve submit while busy must not send another request",
  );
  assert.equal(confirmCalls.length, confirmsWhileBusy, "busy approve must not ask to confirm again");
  releaseApproveGate();
  draftGate = null;
  await tick(160);
  assert.equal(nodes.get("#personaDraftApproveSubmit").disabled, false, "approve must re-enable after completion");
  const approveRequest = lastRequest(
    (entry) => entry.method === "POST" && entry.url.endsWith("/approve"),
  );
  assert.equal(approveRequest.url, "/api/console/persona/drafts/draft-1/approve");
  assert.deepEqual(JSON.parse(approveRequest.body), {
    expectedRev: 3,
    note: "人工确认",
  });
  assert.match(nodes.get("#personaDraftApproveResult").textContent, /draftId=draft-1/);
  assert.match(nodes.get("#personaDraftApproveResult").textContent, /draftRev=4/);
  assert.match(nodes.get("#personaDraftApproveResult").textContent, /state=approved/);
  assert.match(
    nodes.get("#personaDraftApproveResult").textContent,
    /不会自动发布会话人格/,
  );
  assert.match(listText("#personaDraftList"), /approved/);
  assert.match(listText("#personaDraftList"), /draftRev=4/);
  assert.equal(nodes.get("#personaDraftApproveExpectedRev").value, "3");
  assert.equal(nodes.get("#personaDraftApproveNote").value, "人工确认");
  assert.ok(
    !requests.some((entry) => entry.url.includes("/publish")),
    "persona draft UI must never call a publish endpoint",
  );
  assert.equal(
    publishPostCount(),
    0,
    "approving a draft must not automatically publish it",
  );

  const publishDraftIdNode = nodes.get("#personaDraftPublishDraftId");
  const publishVersionNode = nodes.get("#personaDraftPublishExpectedVersion");
  const publishDraftRevNode = nodes.get("#personaDraftPublishExpectedDraftRev");
  const publishErrorNode = nodes.get("#personaDraftPublishError");
  const publishResultNode = nodes.get("#personaDraftPublishResult");
  const publishSubmitNode = nodes.get("#personaDraftPublishSubmit");
  let publishPostsBefore = publishPostCount();
  let publishConfirmsBefore = confirmCalls.length;

  publishDraftRevNode.value = "4";
  for (const invalid of ["", "-1", "1.5", "abc", "9007199254740992"]) {
    publishVersionNode.value = invalid;
    publishPostsBefore = publishPostCount();
    publishConfirmsBefore = confirmCalls.length;
    await submitDraftForm("#personaDraftPublishForm");
    assert.equal(
      publishPostCount(),
      publishPostsBefore,
      `invalid expectedVersion ${invalid} must not POST publish`,
    );
    assert.equal(
      confirmCalls.length,
      publishConfirmsBefore,
      `invalid expectedVersion ${invalid} must not ask for confirmation`,
    );
    assert.match(
      publishErrorNode.textContent,
      /expectedVersion 必须是非负整数/,
      "invalid expectedVersion must show a readable validation error",
    );
    assert.equal(publishErrorNode.hidden, false);
    assert.equal(publishResultNode.hidden, true);
    assert.equal(publishVersionNode.value, invalid);
    assert.equal(publishDraftRevNode.value, "4");
    assert.equal(publishDraftIdNode.value, "draft-1");
  }

  publishVersionNode.value = "2";
  for (const invalid of ["0", "-1", "1.5", "abc", "9007199254740992"]) {
    publishDraftRevNode.value = invalid;
    publishPostsBefore = publishPostCount();
    publishConfirmsBefore = confirmCalls.length;
    await submitDraftForm("#personaDraftPublishForm");
    assert.equal(
      publishPostCount(),
      publishPostsBefore,
      `invalid expectedDraftRev ${invalid} must not POST publish`,
    );
    assert.equal(
      confirmCalls.length,
      publishConfirmsBefore,
      `invalid expectedDraftRev ${invalid} must not ask for confirmation`,
    );
    assert.match(
      publishErrorNode.textContent,
      /expectedDraftRev 必须是正整数/,
      "invalid expectedDraftRev must show a readable validation error",
    );
    assert.equal(publishErrorNode.hidden, false);
    assert.equal(publishResultNode.hidden, true);
    assert.equal(publishVersionNode.value, "2");
    assert.equal(publishDraftRevNode.value, invalid);
    assert.equal(publishDraftIdNode.value, "draft-1");
  }
  publishDraftRevNode.value = "4";

  publishFailure = {
    status: 400,
    payload: {
      ok: false,
      code: "PUBLISH_INVALID",
      message: "发布参数无效",
    },
  };
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  let publishReadsBefore = personaGetCount();
  let publishDraftReadsBefore = draftDetailReadCount();
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    publishPostsBefore + 1,
    "a valid publish form must POST once",
  );
  assert.equal(
    confirmCalls.length,
    publishConfirmsBefore + 1,
    "publish must ask for confirmation before POST",
  );
  assert.match(confirmCalls.at(-1), /draftId=draft-1/);
  assert.match(confirmCalls.at(-1), /expectedVersion=2/);
  assert.match(confirmCalls.at(-1), /expectedDraftRev=4/);
  assert.match(confirmCalls.at(-1), /发布会改变当前生效人格/);
  assert.match(publishErrorNode.textContent, /发布参数无效/);
  assert.match(publishErrorNode.textContent, /PUBLISH_INVALID/);
  assert.equal(publishErrorNode.hidden, false);
  assert.equal(publishResultNode.hidden, true);
  assert.equal(publishSubmitNode.disabled, false);
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "4");
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(
    personaGetCount(),
    publishReadsBefore,
    "400 publish failure must not refresh effective persona",
  );
  assert.equal(
    draftDetailReadCount(),
    publishDraftReadsBefore,
    "400 publish failure must not refresh draft detail",
  );
  assert.doesNotMatch(listText("#personaDraftList"), /published/);
  publishFailure = null;

  publishVersionNode.value = "0";
  publishDraftRevNode.value = "";
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  publishReadsBefore = personaGetCount();
  publishDraftReadsBefore = draftDetailReadCount();
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    publishPostsBefore + 1,
    "expectedVersion 0 is valid client input and must reach the server",
  );
  assert.equal(
    confirmCalls.length,
    publishConfirmsBefore + 1,
    "expectedVersion 0 must confirm before POST",
  );
  assert.doesNotMatch(confirmCalls.at(-1), /expectedDraftRev=/);
  const zeroVersionRequest = lastRequest(
    (entry) =>
      entry.method === "POST" && entry.url === "/api/console/persona",
  );
  assert.equal(zeroVersionRequest.url, "/api/console/persona");
  assert.deepEqual(JSON.parse(zeroVersionRequest.body), {
    draftId: "draft-1",
    expectedVersion: 0,
  });
  assert.ok(
    !Object.hasOwn(JSON.parse(zeroVersionRequest.body), "expectedDraftRev"),
    "an empty expectedDraftRev must not be sent",
  );
  assert.ok(
    !Object.hasOwn(JSON.parse(zeroVersionRequest.body), "access"),
    "publish must not send access",
  );
  assert.match(publishErrorNode.textContent, /生效人格版本已变化/);
  assert.match(publishErrorNode.textContent, /PERSONA_VERSION_CONFLICT/);
  assert.match(publishErrorNode.textContent, /重新读取/);
  assert.match(publishErrorNode.textContent, /不会自动覆盖或重试/);
  assert.equal(publishErrorNode.hidden, false);
  assert.equal(publishResultNode.hidden, true);
  assert.equal(publishSubmitNode.disabled, false);
  assert.equal(publishVersionNode.value, "0");
  assert.equal(publishDraftRevNode.value, "");
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(
    personaGetCount(),
    publishReadsBefore,
    "409 publish failure must not refresh effective persona",
  );
  assert.equal(
    draftDetailReadCount(),
    publishDraftReadsBefore,
    "409 publish failure must not refresh draft detail",
  );
  assert.doesNotMatch(listText("#personaDraftList"), /published/);

  publishVersionNode.value = "2";
  publishDraftRevNode.value = "5";
  publishFailure = {
    status: 409,
    payload: {
      ok: false,
      code: "DRAFT_VERSION_CONFLICT",
      message: "草稿版本已变化：期望 5，当前 4",
    },
  };
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  publishReadsBefore = personaGetCount();
  publishDraftReadsBefore = draftDetailReadCount();
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    publishPostsBefore + 1,
    "expectedDraftRev mismatch must reach the server and must not retry",
  );
  assert.equal(confirmCalls.length, publishConfirmsBefore + 1);
  assert.match(publishErrorNode.textContent, /草稿版本已变化/);
  assert.match(publishErrorNode.textContent, /DRAFT_VERSION_CONFLICT/);
  assert.match(publishErrorNode.textContent, /不会自动覆盖或重试/);
  assert.equal(publishErrorNode.hidden, false);
  assert.equal(publishResultNode.hidden, true);
  assert.equal(publishSubmitNode.disabled, false);
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "5");
  assert.equal(
    personaGetCount(),
    publishReadsBefore,
    "draft-version 409 must not refresh effective persona",
  );
  assert.equal(
    draftDetailReadCount(),
    publishDraftReadsBefore,
    "draft-version 409 must not refresh draft detail",
  );
  assert.doesNotMatch(listText("#personaDraftList"), /published/);
  publishFailure = null;

  publishVersionNode.value = "2";
  publishDraftRevNode.value = "4";
  publishFailure = {
    status: 503,
    payload: {
      ok: false,
      code: "PERSONA_PUBLISH_UNAVAILABLE",
      message: "人格发布暂不可用",
    },
  };
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  publishReadsBefore = personaGetCount();
  publishDraftReadsBefore = draftDetailReadCount();
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    publishPostsBefore + 1,
    "503 test must POST publish once without retrying",
  );
  assert.equal(confirmCalls.length, publishConfirmsBefore + 1);
  assert.match(publishErrorNode.textContent, /人格发布暂不可用/);
  assert.match(publishErrorNode.textContent, /PERSONA_PUBLISH_UNAVAILABLE/);
  assert.equal(publishErrorNode.hidden, false);
  assert.equal(publishResultNode.hidden, true);
  assert.equal(publishSubmitNode.disabled, false);
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "4");
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(
    personaGetCount(),
    publishReadsBefore,
    "503 publish failure must not refresh effective persona",
  );
  assert.equal(
    draftDetailReadCount(),
    publishDraftReadsBefore,
    "503 publish failure must not refresh draft detail",
  );
  assert.doesNotMatch(listText("#personaDraftList"), /published/);
  publishFailure = null;

  publishFailure = { network: true };
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  publishReadsBefore = personaGetCount();
  publishDraftReadsBefore = draftDetailReadCount();
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    publishPostsBefore + 1,
    "network failure must POST once without automatic retry",
  );
  assert.equal(confirmCalls.length, publishConfirmsBefore + 1);
  assert.match(publishErrorNode.textContent, /无法连接本地控制台/);
  assert.match(publishErrorNode.textContent, /NETWORK_ERROR/);
  assert.equal(publishErrorNode.hidden, false);
  assert.equal(publishResultNode.hidden, true);
  assert.equal(publishSubmitNode.disabled, false);
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "4");
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(personaGetCount(), publishReadsBefore);
  assert.equal(draftDetailReadCount(), publishDraftReadsBefore);
  assert.doesNotMatch(listText("#personaDraftList"), /published/);
  publishFailure = null;

  confirmResult = false;
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(confirmCalls.length, publishConfirmsBefore + 1);
  assert.equal(
    publishPostCount(),
    publishPostsBefore,
    "a canceled publish confirmation must not POST",
  );
  assert.match(publishResultNode.textContent, /已取消发布，未发送请求/);
  assert.equal(publishErrorNode.hidden, true);
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "4");
  assert.equal(publishDraftIdNode.value, "draft-1");
  confirmResult = true;

  publishReadsBefore = personaGetCount();
  publishDraftReadsBefore = draftDetailReadCount();
  let releasePublishGate;
  publishGate = new Promise((resolve) => {
    releasePublishGate = resolve;
  });
  publishPostsBefore = publishPostCount();
  publishConfirmsBefore = confirmCalls.length;
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(publishPostCount(), publishPostsBefore + 1, "publish must POST once");
  assert.equal(confirmCalls.length, publishConfirmsBefore + 1);
  assert.equal(
    publishSubmitNode.disabled,
    true,
    "publish must disable its submit button while busy",
  );
  const publishConfirmsWhileBusy = confirmCalls.length;
  await submitDraftForm("#personaDraftPublishForm");
  assert.equal(
    publishPostCount(),
    publishPostsBefore + 1,
    "a duplicate publish submit while busy must not POST again",
  );
  assert.equal(
    confirmCalls.length,
    publishConfirmsWhileBusy,
    "a duplicate publish submit while busy must not confirm again",
  );
  releasePublishGate();
  publishGate = null;
  await tick(240);
  assert.equal(
    publishSubmitNode.disabled,
    false,
    "publish must re-enable its submit button after completion",
  );
  const publishRequest = lastRequest(
    (entry) =>
      entry.method === "POST" && entry.url === "/api/console/persona",
  );
  assert.equal(publishRequest.url, "/api/console/persona");
  const publishBody = JSON.parse(publishRequest.body);
  assert.deepEqual(publishBody, {
    draftId: "draft-1",
    expectedVersion: 2,
    expectedDraftRev: 4,
  });
  assert.ok(!Object.hasOwn(publishBody, "access"));
  assert.match(publishResultNode.textContent, /草稿已发布/);
  assert.match(publishResultNode.textContent, /createdPersona=否/);
  assert.match(publishResultNode.textContent, /personaId=fallback\/xi\.json/);
  assert.match(publishResultNode.textContent, /packageRev=3/);
  assert.match(publishResultNode.textContent, /previousVersion=2/);
  assert.match(publishResultNode.textContent, /draftId=draft-1/);
  assert.match(publishResultNode.textContent, /draftRev=4/);
  assert.equal(publishResultNode.hidden, false);
  assert.equal(publishErrorNode.hidden, true);
  assert.equal(
    personaGetCount(),
    publishReadsBefore + 1,
    "publish success must refresh the effective persona once",
  );
  assert.match(
    flattenText(nodes.get("#personaEffectiveHost")),
    /已发布·draft-1/,
    "publish success must render the refreshed effective persona",
  );
  assert.ok(
    draftDetailReadCount() > publishDraftReadsBefore,
    "publish success must refresh the selected draft detail",
  );
  assert.match(listText("#personaDraftList"), /published/);
  assert.match(listText("#personaDraftList"), /draftRev=4/);
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "4");

  // 7) A 403 profile write surfaces the readable token message and retains inputs.
  // This runs last because requestResponse clears the console token on 401/403.
  await fireRoute("#/robot/persona");
  nodes.get("#profileSubjectKey").value = "user:42";
  await click("#profileReadButton");
  assert.match(flattenText(nodes.get("#profileList")), /fieldId：profile-2/);
  profileWriteFailure = {
    status: 403,
    payload: { ok: false, error: "forbidden", code: "FORBIDDEN" },
  };
  const forbiddenPostsBefore = profilePostCount();

  // A 403 clears the session token, so start the draft edit, publish, and
  // profile write in the same turn while the token is still valid; all must
  // fail cleanly.
  assert.match(listText("#personaDraftList"), /published/);
  assert.match(listText("#personaDraftList"), /draftRev=4/);
  nodes.get("#personaDraftEditAction").value = "edit";
  nodes.get("#personaDraftEditPath").value = "core.tone";
  nodes.get("#personaDraftEditValue").value = "保留的权限失败值";
  nodes.get("#personaDraftEditExpectedRev").value = "4";
  draftFailure = {
    op: "edit",
    status: 403,
    payload: {
      ok: false,
      code: "FORBIDDEN_SCOPE",
      message: "当前控制台令牌不具备该操作权限",
    },
  };
  const forbiddenEditReadsBefore = requests.filter(
    (entry) =>
      entry.method === "GET" &&
      entry.url === "/api/console/persona/drafts/draft-1",
  ).length;
  const forbiddenEditPatchesBefore = personaPatchCount();
  const forbiddenEditHandler = nodes
    .get("#personaDraftEditForm")
    ?.listeners.get("submit")?.[0];
  assert.ok(forbiddenEditHandler, "#personaDraftEditForm must have a submit handler");
  forbiddenEditHandler({ preventDefault() {} });

  publishFailure = {
    status: 403,
    payload: {
      ok: false,
      code: "FORBIDDEN_SCOPE",
      message: "当前控制台令牌不具备该操作权限",
    },
  };
  const forbiddenPublishPostsBefore = publishPostCount();
  publishVersionNode.value = "2";
  publishDraftRevNode.value = "4";
  const forbiddenPublishHandler = nodes
    .get("#personaDraftPublishForm")
    ?.listeners.get("submit")?.[0];
  assert.ok(
    forbiddenPublishHandler,
    "#personaDraftPublishForm must have a submit handler",
  );
  forbiddenPublishHandler({ preventDefault() {} });

  await submitProfileForm();
  assert.equal(profilePostCount(), forbiddenPostsBefore + 1, "403 test must issue a profile POST");
  assert.match(
    nodes.get("#profileWriteError").textContent,
    /token 已过期或无效/,
    "403 must show the readable token error",
  );
  assert.equal(nodes.get("#profileWriteError").hidden, false);
  assert.equal(nodes.get("#profileFieldId").value, "profile-2");
  assert.equal(nodes.get("#profileExpectedRev").value, "1");
  assert.equal(nodes.get("#profileIntent").value, "change");
  assert.equal(nodes.get("#profileLabel").value, "常驻语言");
  assert.equal(nodes.get("#profileValue").value, "英文");
  assert.equal(nodes.get("#profileWriteReason").value, "服务失败保留");
  assert.equal(nodes.get("#profileWriteSubmit").disabled, false);
  assert.ok(
    requests
      .filter(
        (entry) =>
          entry.url.startsWith("/api/console/profiles") && entry.method !== "GET",
      )
      .every(
        (entry) =>
          entry.url === "/api/console/profiles" && entry.method === "POST",
      ),
    "profile writes must use only POST /api/console/profiles",
  );

  assert.equal(
    publishPostCount(),
    forbiddenPublishPostsBefore + 1,
    "403 publish must issue one POST without automatic retry",
  );
  assert.match(
    publishErrorNode.textContent,
    /控制台 token 已过期或无效/,
  );
  assert.match(publishErrorNode.textContent, /FORBIDDEN_SCOPE/);
  assert.equal(publishErrorNode.hidden, false);
  assert.equal(publishResultNode.hidden, true);
  assert.equal(publishSubmitNode.disabled, false);
  assert.equal(publishDraftIdNode.value, "draft-1");
  assert.equal(publishVersionNode.value, "2");
  assert.equal(publishDraftRevNode.value, "4");
  assert.match(listText("#personaDraftList"), /published/);
  assert.match(listText("#personaDraftList"), /draftRev=4/);
  assert.equal(
    publishPostCount(),
    forbiddenPublishPostsBefore + 1,
    "403 publish failure must not be retried automatically",
  );

  assert.equal(
    personaPatchCount(),
    forbiddenEditPatchesBefore + 1,
    "403 draft edit must issue one PATCH",
  );
  assert.match(
    nodes.get("#personaDraftEditError").textContent,
    /控制台 token 已过期或无效/,
  );
  assert.match(nodes.get("#personaDraftEditError").textContent, /FORBIDDEN_SCOPE/);
  assert.equal(nodes.get("#personaDraftEditResult").hidden, true);
  assert.equal(nodes.get("#personaDraftEditSubmit").disabled, false);
  assert.equal(nodes.get("#personaDraftEditAction").value, "edit");
  assert.equal(nodes.get("#personaDraftEditPath").value, "core.tone");
  assert.equal(nodes.get("#personaDraftEditValue").value, "保留的权限失败值");
  assert.equal(nodes.get("#personaDraftEditExpectedRev").value, "4");
  assert.match(nodes.get("#personaDraftDetailReason").textContent, /draft-1/);
  assert.match(listText("#personaDraftList"), /published/);
  assert.match(listText("#personaDraftList"), /draftRev=4/);
  assert.equal(
    requests.filter(
      (entry) =>
        entry.method === "GET" &&
        entry.url === "/api/console/persona/drafts/draft-1",
    ).length,
    forbiddenEditReadsBefore,
    "403 must preserve draft inputs and selection without an automatic refresh",
  );
  draftFailure = null;
  publishFailure = null;
});
