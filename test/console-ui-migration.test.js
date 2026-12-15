// Stage 11 console UI migration: static wiring assertions plus one fake-DOM smoke test.
// No browser, no network, no dependencies: every fetch is faked in-process.

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";

const testDir = path.dirname(new URL(import.meta.url).pathname);
const projectRoot = path.resolve(testDir, "..");
const indexPath = path.join(projectRoot, "public", "index.html");
const appPath = path.join(projectRoot, "public", "app.js");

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

test("profile read/write panel and read-only candidate panel live in existing robot and maintenance pages", () => {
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
  // Both panels are inside existing task pages, not new routes or top-level views.
  const robotIndex = html.indexOf('id="view-robot"');
  const maintenanceIndex = html.indexOf('id="view-maintenance"');
  assert.ok(html.indexOf('id="profilePanel"') > robotIndex);
  assert.ok(html.indexOf('id="candidateTasksPanel"') > maintenanceIndex);
  assert.ok(html.indexOf('id="profilePanel"') < maintenanceIndex);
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
    if (target === "/api/console/persona") return jsonResponse({ ok: true, ...states.persona });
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
    if (target === "/api/console") return jsonResponse(states.console);
    if (target === "/api/status") return jsonResponse(states.status);
    if (target === "/api/runtime") return jsonResponse(states.runtime);
    if (target.startsWith("/api/settings")) return jsonResponse(states.settings);
    if (target.includes("/api/bridges")) return jsonResponse(states.bridges);
    return jsonResponse({ ok: true });
  };

  await import(new URL(`file://${appPath}?console-ui-migration=1`).href);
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
});
