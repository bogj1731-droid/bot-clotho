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
});

test("new read-only panels live in existing robot and maintenance pages", () => {
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  for (const id of [
    "profilePanel",
    "profileSubjectKey",
    "profileReadButton",
    "profileError",
    "profileReason",
    "profileRendered",
    "profileList",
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
    1,
    "profile panel must only contain the read button",
  );
  assert.ok(!/写入|发布|删除/.test(profilePanel.replace(/没有[^<]*/g, "")), "profile panel must not expose write actions");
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
  return {
    listeners,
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
    setAttribute() {},
    removeAttribute() {},
    getAttribute() {
      return null;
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
  let profileUnavailable = false;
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
    createElement() {
      return makeStubNode();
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
    confirm() {
      return true;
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
  extensionsUnavailable = true;
  await click("#refreshExtensionsButton");
  assert.match(nodes.get("#extensionsConsoleError").textContent, /扩展能力视图不可用/);
  assert.match(listText("#extensionsConsoleList"), /sticker-pack/, "failed refresh must keep prior extension rows");
  extensionsUnavailable = false;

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
});
