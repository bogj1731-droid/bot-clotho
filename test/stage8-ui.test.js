// Stage 8 console UI: static wiring assertions plus one DOM smoke test.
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

const ROOT_VIEWS = ["run", "objects", "robot", "maintenance"];
const ROOT_LABELS = {
  run: "运行",
  objects: "会话与对象",
  robot: "机器人",
  maintenance: "维护",
};
const LEGACY_VIEWS = [
  "overview",
  "settings",
  "diagnostics",
  "ledger",
  "identities",
  "groups",
  "memories",
  "persona",
  "extensions",
];

function htmlIds() {
  const ids = new Set();
  for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
    ids.add(match[1]);
  }
  return ids;
}

function queriedIds(source) {
  const ids = new Set();
  for (const match of source.matchAll(/querySelector\(\s*"#([A-Za-z][\w-]*)"/g)) {
    ids.add(match[1]);
  }
  return ids;
}

test("navigation renders exactly the four task roots with run active", () => {
  const nav = [
    ...html.matchAll(
      /<(?:button|a)\b[^>]*\bdata-view="([^"]+)"[^>]*>([\s\S]*?)<\/(?:button|a)>/g,
    ),
  ].map((match) => ({ view: match[1], tag: match[0], inner: match[2] }));
  assert.deepEqual(
    nav.map((item) => item.view),
    ROOT_VIEWS,
    "top-level navigation must be the four task roots in order",
  );
  assert.equal(new Set(nav.map((item) => item.view)).size, ROOT_VIEWS.length);
  for (const item of nav) {
    const label = ROOT_LABELS[item.view];
    assert.ok(
      item.inner.includes(label) || item.tag.includes(`aria-label="${label}"`),
      `${item.view} nav must show label ${label}`,
    );
    assert.ok(
      !LEGACY_VIEWS.includes(item.view),
      "the retired nine views must not stay top-level navigation",
    );
  }

  // Each task root owns exactly one tab panel bearing the same frozen name.
  const sectionTags = [...html.matchAll(/<section\b[^>]*>/g)].map((match) => match[0]);
  for (const view of ROOT_VIEWS) {
    const owned = sectionTags.filter(
      (tag) =>
        tag.includes(`data-tabpanel="${view}"`) && tag.includes(`data-view="${view}"`),
    );
    assert.equal(owned.length, 1, `${view} must own exactly one data-tabpanel`);
  }

  assert.ok(htmlIds().has("viewTitle"), "a single page title must exist");
  const runPanel = html.match(/<section\b[^>]*\bdata-tabpanel="run"[^>]*>/)?.[0] ?? "";
  assert.match(runPanel, /class="[^"]*\bis-active\b/, "run panel must be active on load");
  const runNav = nav.find((item) => item.view === "run")?.tag ?? "";
  assert.match(runNav, /aria-current="page"/, "run nav must be current on load");
  for (const legacy of LEGACY_VIEWS) {
    assert.ok(
      !new RegExp(`\\bdata-view="${legacy}"`).test(html),
      `retired ${legacy} must not remain a data-view root`,
    );
  }
});

test("production local-chat surface is gone from both files", () => {
  const retiredIds = [
    "chatForm",
    "chatInput",
    "chatMessages",
    "chatImageUrl",
    "addImageButton",
    "sendChatButton",
    "refreshChatButton",
    "chatAttachmentTray",
    "chatAttachments",
    "voiceInputButton",
    "speakReplyButton",
  ];
  for (const id of retiredIds) {
    assert.ok(!html.includes(`id="${id}"`), `index.html must not keep #${id}`);
    assert.ok(!app.includes(`"#${id}"`), `app.js must not query #${id}`);
  }
  for (const endpoint of ["/api/chat", "/api/export", "/api/import"]) {
    assert.ok(!app.includes(endpoint), `app.js must not call ${endpoint}`);
    assert.ok(!html.includes(endpoint), `index.html must not reference ${endpoint}`);
  }
});

test("every queried element id exists in index.html", () => {
  const ids = htmlIds();
  const missing = [...queriedIds(app)].filter((id) => !ids.has(id));
  assert.deepEqual(missing, [], `missing ids in index.html: ${missing.join(", ")}`);
});

test("every elements.<name> reference is declared in the elements map", () => {
  const start = app.indexOf("const elements = {");
  assert.ok(start >= 0, "elements map must exist");
  const end = app.indexOf("\n};", start);
  assert.ok(end > start, "elements map must be closed");
  const body = app.slice(start, end);
  const declared = new Set(
    [...body.matchAll(/^\s{2}([A-Za-z0-9_]+):/gm)].map((match) => match[1]),
  );
  const referenced = new Set(
    [...app.matchAll(/\belements\.([A-Za-z0-9_]+)/g)].map((match) => match[1]),
  );
  const missing = [...referenced].filter((key) => !declared.has(key));
  assert.deepEqual(missing, [], `undeclared elements keys: ${missing.join(", ")}`);
});

test("console, ledger, settings, debug and backup wiring targets contract endpoints", () => {
  const required = [
    "/api/runtime",
    "/api/settings",
    "/api/console",
    "/api/ledger",
    "/api/ledger/export",
    "/api/backups",
    "/api/backup",
    "/api/backup/uploads",
    "/api/restore/validate",
    "/api/debug/status",
    "/api/debug/start",
  ];
  for (const endpoint of required) {
    assert.ok(app.includes(endpoint), `app.js must use ${endpoint}`);
  }
  assert.match(app, /\/api\/debug\/\$\{[^}]+\}\/stop/, "stop must target a real debug session id");
  assert.match(app, /expectedVersion/, "settings patch must send expectedVersion");
  assert.match(app, /PATCH/, "settings updates must use PATCH");
  assert.match(app, /textContent/, "server text must be rendered with textContent");
  assert.ok(!app.includes("innerHTML"), "app.js must not build DOM from innerHTML");
  assert.match(app, /retracted/, "ledger must handle retracted entries");
  assert.match(app, /lastSuccess/, "backups must wait for a real lastSuccess/job completion");

  // F3: restore verdict must come from the nested manager result, not the outer HTTP ok.
  assert.match(app, /const result = isPlainObject\(data\.result\) \? data\.result : data;/);
  assert.match(app, /result\.valid/);
  assert.match(app, /服务返回未通过/);
  assert.match(app, /校验错误 \$\{safeServerText\(item\.code/);

  // F4: debug updates must reuse PATCH /api/debug/:id with the real session version.
  assert.match(app, /async function updateDebugSession\(/);
  assert.match(app, /\/api\/debug\/\$\{encodeURIComponent\(String\(sessionId\)\)\}/);
  assert.match(app, /method: "PATCH"/);
  assert.match(app, /expectedVersion: version/);
  assert.match(app, /error\.status === 409/);
  assert.match(app, /已刷新调试状态；新值未被覆盖/);
  assert.match(app, /setSettingsLocked\(active\)/);
  const debugIds = htmlIds();
  assert.ok(debugIds.has("updateDebugButton"), "debug update button must exist");
  assert.ok(debugIds.has("debugUpdateNote"), "debug update note must exist");
});

test("task roots keep visible labels and a single page title", () => {
  for (const [view, label] of Object.entries(ROOT_LABELS)) {
    const nav =
      html.match(
        new RegExp(
          `<(?:button|a)\\b[^>]*\\bdata-view="${view}"[^>]*>[\\s\\S]*?<\\/(?:button|a)>`,
        ),
      )?.[0] ?? "";
    assert.ok(nav, `missing navigation entry for ${view}`);
    assert.ok(
      nav.includes(label) || nav.includes(`aria-label="${label}"`),
      `navigation must show ${label}`,
    );
  }
  assert.match(html, /<h1 id="viewTitle"/, "page title must exist");
  assert.ok(!/chat:\s*"/.test(app), "viewTitles must not keep a chat view");
});

test("stage-8 panels expose their required containers", () => {
  const requiredIds = [
    "identityList",
    "groupsConsoleList",
    "personaList",
    "extensionsConsoleList",
    "ledgerBody",
    "ledgerCursorInfo",
    "exportLedgerButton",
    "settingsVersion",
    "settingsMetaSummary",
    "presetPreview",
    "applyPresetButton",
    "debugLockNote",
    "debugState",
    "debugOverrideBody",
    "backupLinesBody",
    "backupJobsBody",
    "backupOffsite",
    "backupLastValidation",
    "backupUploadFiles",
    "validateRestoreButton",
    "backupCliNote",
  ];
  const ids = htmlIds();
  const missing = requiredIds.filter((id) => !ids.has(id));
  assert.deepEqual(missing, [], `missing stage-8 containers: ${missing.join(", ")}`);
  // 运行根摘要允许沿用 overview* 旧 id，或随任务根改名为 run*；两者至少存在其一。
  for (const suffix of [
    "Rhythm",
    "Budget",
    "Actions",
    "Debug",
    "Backup",
    "CapabilityList",
  ]) {
    assert.ok(
      ids.has(`overview${suffix}`) || ids.has(`run${suffix}`),
      `missing run summary container ${suffix}`,
    );
  }
  assert.match(html, /data-preset="quiet"/);
  assert.match(html, /data-preset="balanced"/);
  assert.match(html, /data-preset="active"/);
  assert.match(html, /id="settingsAdvanced"/);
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

test("app.js boots on a fake DOM, renders nested restore verdicts and versioned debug updates", async () => {
  const calls = [];
  const requests = [];
  let restoreResult = {
    ok: false,
    valid: false,
    errors: [{ code: "UPLOAD_EXPIRED", message: "上传资源已过期" }],
  };
  let debugPatchConflict = false;
  const jsonResponse = (payload, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  });
  const nodes = new Map();
  const nodeFor = (selector) => {
    if (!nodes.has(selector)) nodes.set(selector, makeStubNode());
    return nodes.get(selector);
  };
  const storedValues = new Map();
  const storageWrites = [];
  const storage = {
    getItem(key) {
      return storedValues.has(key) ? storedValues.get(key) : null;
    },
    setItem(key, value) {
      storedValues.set(key, String(value));
      storageWrites.push(`set ${key}`);
    },
    removeItem(key) {
      storedValues.delete(key);
      storageWrites.push(`remove ${key}`);
    },
  };
  // A stale legacy key must never beat the token carried by the page URL.
  storedValues.set("xiaoyu.console.token", "stale-token");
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
  };
  const windowStub = {
    location: {
      hash: "#token=test-token",
      pathname: "/",
      search: "",
      href: "http://127.0.0.1:3210/",
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia() {
      return { matches: false, addEventListener() {} };
    },
    history: {
      replaceState() {},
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
  const fetcher = async (url, init = {}) => {
    const target = String(url);
    calls.push(target);
    requests.push({
      url: target,
      method: init.method ?? "GET",
      body: init.body ?? null,
      headers: init.headers ?? null,
    });
    if (target === "/api/restore/validate") {
      return jsonResponse({ ok: true, result: restoreResult });
    }
    if (target === "/api/debug/start") {
      return jsonResponse({ ok: true, session: { id: "dbg-1" }, version: 7 });
    }
    if (target === "/api/debug/status") {
      return jsonResponse({ ok: true, session: { id: "dbg-1" }, version: 7 });
    }
    if (target === "/api/debug/dbg-1" && init.method === "PATCH") {
      if (debugPatchConflict) {
        return jsonResponse(
          { ok: false, code: "VERSION_CONFLICT", message: "调试会话版本冲突" },
          409,
        );
      }
      return jsonResponse({ ok: true });
    }
    return jsonResponse({});
  };

  globalThis.document = documentStub;
  globalThis.window = windowStub;
  globalThis.history = windowStub.history;
  globalThis.sessionStorage = storage;
  globalThis.localStorage = storage;
  globalThis.fetch = fetcher;

  await import(new URL(`file://${appPath}`).href);
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.ok(calls.includes("/api/status"), `boot calls: ${calls.join(", ")}`);
  assert.ok(calls.includes("/api/settings"), `boot calls: ${calls.join(", ")}`);
  assert.ok(calls.includes("/api/runtime"), `boot calls: ${calls.join(", ")}`);
  assert.ok(!calls.some((url) => url.startsWith("/api/chat")), "no chat endpoint may be called");

  // A2: the URL token still has top priority; it migrates to the new key and
  // removes the stale legacy key on the same boot.
  assert.equal(storedValues.get("clotho.console.token"), "test-token");
  assert.ok(!storedValues.has("xiaoyu.console.token"));
  const bootStatus = requests.find((entry) => entry.url === "/api/status");
  assert.equal(
    bootStatus?.headers?.Authorization,
    "Bearer test-token",
    "the page URL token must win over the legacy session token",
  );

  // F3: manager verdict is nested under result; the outer HTTP ok must not win.
  const restoreButton = nodes.get("#validateRestoreButton");
  const restoreTarget = nodes.get("#validateRestoreResult");
  nodes.get("#backupResourceId").value = "upload-1";
  assert.ok(restoreButton.listeners.get("click")?.length, "restore button must be wired");
  await restoreButton.listeners.get("click")[0]();
  let rendered = restoreTarget.children.map((child) => child.textContent).join("\n");
  assert.match(rendered, /服务返回未通过/);
  assert.match(rendered, /UPLOAD_EXPIRED/);
  assert.ok(!rendered.includes("服务返回通过"), rendered);

  restoreResult = { ok: true, valid: true, summary: { entries: 1 } };
  await restoreButton.listeners.get("click")[0]();
  rendered = restoreTarget.children.map((child) => child.textContent).join("\n");
  assert.match(rendered, /服务返回通过/);

  // F4: update uses the real session version and a 409 refreshes instead of overwriting.
  nodes.get("#debugScope").value = "ai.model";
  nodes.get("#debugDurationMinutes").value = "5";
  nodes.get("#debugConfirmed").checked = true;
  nodes.get("#debugOverridesInput").value = '{"ai":{"temperature":0.2}}';
  const startButton = nodes.get("#startDebugButton");
  assert.ok(startButton.listeners.get("click")?.length, "debug start must be wired");
  await startButton.listeners.get("click")[0]();
  assert.equal(
    nodes.get("#saveConfigButton").disabled,
    true,
    "active debug must keep ordinary settings read-only",
  );
  assert.equal(
    nodes.get("#stopDebugButton").disabled,
    false,
    "stop must stay available while debugging",
  );

  const updateButton = nodes.get("#updateDebugButton");
  assert.ok(updateButton.listeners.get("click")?.length, "debug update must be wired");
  await updateButton.listeners.get("click")[0]();
  const patches = () =>
    requests.filter((entry) => entry.url === "/api/debug/dbg-1" && entry.method === "PATCH");
  const firstPatch = patches()[0];
  assert.ok(firstPatch, JSON.stringify(requests));
  assert.deepEqual(JSON.parse(firstPatch.body), {
    expectedVersion: 7,
    overrides: { ai: { temperature: 0.2 } },
    ignoreCost: false,
  });

  debugPatchConflict = true;
  const before = patches().length;
  await updateButton.listeners.get("click")[0]();
  assert.equal(patches().length, before + 1, "409 must not be retried with a stale version");
  const debugError = nodes.get("#debugError");
  assert.match(debugError.textContent, /已刷新调试状态；新值未被覆盖/);

  // A2: replay the sessionStorage compatibility contract through real boots of
  // the same fake DOM fixture (one boot per scenario, no second browser stub).
  const bootTokenCase = async (label, reply) => {
    const seen = [];
    globalThis.fetch = async (url, init = {}) => {
      seen.push({
        url: String(url),
        authorization: init.headers?.Authorization ?? "",
      });
      return reply(String(url), init);
    };
    await import(new URL(`file://${appPath}?token-case=${label}`).href);
    await new Promise((resolve) => setTimeout(resolve, 50));
    return seen;
  };

  storedValues.clear();
  storageWrites.length = 0;
  storedValues.set("xiaoyu.console.token", "legacy-token");
  windowStub.location.hash = "";
  let tokenRequests = await bootTokenCase("legacy-only", () => jsonResponse({}));
  assert.deepEqual(storageWrites.slice(0, 2), [
    "set clotho.console.token",
    "remove xiaoyu.console.token",
  ]);
  assert.equal(storedValues.get("clotho.console.token"), "legacy-token");
  assert.ok(!storedValues.has("xiaoyu.console.token"));
  assert.equal(tokenRequests[0]?.authorization, "Bearer legacy-token");

  storedValues.clear();
  storageWrites.length = 0;
  storedValues.set("clotho.console.token", "new-token");
  storedValues.set("xiaoyu.console.token", "legacy-token");
  windowStub.location.hash = "";
  tokenRequests = await bootTokenCase("both-keys", () => jsonResponse({}));
  assert.equal(tokenRequests[0]?.authorization, "Bearer new-token");
  assert.equal(storedValues.get("clotho.console.token"), "new-token");
  assert.ok(!storedValues.has("xiaoyu.console.token"));

  storedValues.clear();
  storageWrites.length = 0;
  storedValues.set("clotho.console.token", "");
  storedValues.set("xiaoyu.console.token", "legacy-token");
  windowStub.location.hash = "";
  tokenRequests = await bootTokenCase("empty-new-key", () => jsonResponse({}));
  assert.equal(
    tokenRequests.length,
    0,
    "an existing empty new key must not fall back to the legacy token",
  );
  assert.equal(storedValues.get("clotho.console.token"), "");
  assert.ok(!storedValues.has("xiaoyu.console.token"));

  storedValues.clear();
  storageWrites.length = 0;
  storedValues.set("xiaoyu.console.token", "legacy-token");
  windowStub.location.hash = "";
  tokenRequests = await bootTokenCase("invalid-401", (url) =>
    url === "/api/status"
      ? jsonResponse({ ok: false, message: "token 无效" }, 401)
      : jsonResponse({}),
  );
  assert.equal(tokenRequests[0]?.authorization, "Bearer legacy-token");
  assert.equal(
    tokenRequests.length,
    1,
    "a 401 must not retry or revive the legacy token",
  );
  assert.ok(!storedValues.has("clotho.console.token"));
  assert.ok(!storedValues.has("xiaoyu.console.token"));
});

test("ledger paging keeps the server cursor across refresh, filters, failures and in-flight clicks", async () => {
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
  const ledgerRequests = [];
  let nextReply = { items: [], nextCursor: null };
  let failNext = false;
  let holdNext = false;
  let releaseHold = null;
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
  };
  const windowStub = {
    location: {
      hash: "#token=test-token",
      pathname: "/",
      search: "",
      href: "http://127.0.0.1:3210/",
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia() {
      return { matches: false, addEventListener() {} };
    },
    history: { replaceState() {} },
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
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.startsWith("/api/ledger?")) {
      ledgerRequests.push(target);
      if (holdNext) {
        holdNext = false;
        await new Promise((resolve) => {
          releaseHold = resolve;
        });
      }
      if (failNext) {
        failNext = false;
        return jsonResponse({ ok: false, message: "记录查询失败" }, 500);
      }
      return jsonResponse({ ok: true, ...nextReply });
    }
    return jsonResponse({});
  };
  await import(new URL(`file://${appPath}?ledger-case=1`).href);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  const page = (label, count, nextCursor = null) => ({
    items: Array.from({ length: count }, (_, index) => ({
      occurredAt: "2026-11-19T03:00:00.000Z",
      routeId: `route-${label}`,
      userId: "user-1",
      role: "user",
      source: "test",
      body: `${label}-${index + 1}`,
    })),
    nextCursor,
  });
  const lastUrl = () => ledgerRequests[ledgerRequests.length - 1] || "";
  const rows = () =>
    nodes
      .get("#ledgerBody")
      .children.map((row) => row.children.map((cell) => cell.textContent).join("|"));
  const cursorInfo = () => nodes.get("#ledgerCursorInfo").textContent;
  const submit = async () => {
    nodes.get("#ledgerForm").listeners.get("submit")[0]({ preventDefault() {} });
    await tick();
  };
  const click = async (selector) => {
    nodes.get(selector).listeners.get("click")[0]();
    await tick();
  };
  nodes.get("#ledgerLimit").value = "50";
  nodes.get("#ledgerRouteId").value = "";

  // 1) 新查询从第一页开始：不带游标，结果与分页状态就地更新。
  nextReply = page("first", 2, "c2");
  await submit();
  assert.equal(ledgerRequests.length, 1, ledgerRequests.join(", "));
  assert.ok(!lastUrl().includes("cursor="), lastUrl());
  assert.equal(nodes.get("#ledgerNextButton").disabled, false);
  assert.equal(nodes.get("#ledgerPrevButton").disabled, true);
  assert.equal(nodes.get("#ledgerFirstButton").disabled, true);
  assert.match(cursorInfo(), /本页 2 条/);
  assert.match(cursorInfo(), /还有下一页/);
  assert.equal(rows().length, 2);

  // 2) 下一页使用服务器返回的游标。
  nextReply = page("second", 1, "c3");
  await click("#ledgerNextButton");
  assert.match(lastUrl(), /cursor=c2/);
  assert.equal(nodes.get("#ledgerPrevButton").disabled, false);
  assert.equal(nodes.get("#ledgerFirstButton").disabled, false);
  assert.match(rows()[0], /second-1/);

  // 3) 翻页失败：保留原结果、游标与返回栈，错误就地显示。
  const beforeRows = rows();
  const beforeInfo = cursorInfo();
  failNext = true;
  await click("#ledgerNextButton");
  assert.match(lastUrl(), /cursor=c3/);
  assert.match(nodes.get("#ledgerError").textContent, /失败/);
  assert.deepEqual(rows(), beforeRows);
  assert.equal(cursorInfo(), beforeInfo);
  assert.equal(nodes.get("#ledgerPrevButton").disabled, false);

  // 4) 刷新保持当前页：仍带当前页游标，而不是回到第一页。
  nextReply = page("refreshed", 2, "c4");
  await click("#ledgerRefreshButton");
  assert.match(lastUrl(), /cursor=c2/);
  assert.match(rows()[0], /refreshed-1/);
  assert.match(cursorInfo(), /还有下一页/);

  // 5) 走到末页后下一页禁用，文案说明已到末页。
  nextReply = page("last", 1, null);
  await click("#ledgerNextButton");
  assert.match(lastUrl(), /cursor=c4/);
  assert.equal(nodes.get("#ledgerNextButton").disabled, true);
  assert.match(cursorInfo(), /已到当前查询末页/);

  // 6) 显式回第一页：请求不得携带游标（回归 cursor ?? current 缺陷）。
  nextReply = page("first-again", 2, "c2b");
  await click("#ledgerFirstButton");
  assert.ok(!lastUrl().includes("cursor="), lastUrl());
  assert.equal(nodes.get("#ledgerFirstButton").disabled, true);
  assert.equal(nodes.get("#ledgerPrevButton").disabled, true);
  assert.match(rows()[0], /first-again-1/);

  // 7) 新筛选（提交表单）同样从第一页开始，并带上筛选参数。
  nodes.get("#ledgerRouteId").value = "route-9";
  nextReply = page("filtered", 1, "c8");
  await submit();
  assert.ok(!lastUrl().includes("cursor="), lastUrl());
  assert.match(lastUrl(), /routeId=route-9/);
  assert.equal(nodes.get("#ledgerPrevButton").disabled, true);

  // 8) 同一分页请求进行中时，重复点击不会发出第二个请求。
  nextReply = page("final", 1, null);
  holdNext = true;
  const beforeHold = ledgerRequests.length;
  nodes.get("#ledgerNextButton").listeners.get("click")[0]();
  await tick();
  assert.equal(ledgerRequests.length, beforeHold + 1, ledgerRequests.join(", "));
  assert.equal(nodes.get("#ledgerNextButton").disabled, true, "pending paging must disable paging");
  nodes.get("#ledgerNextButton").listeners.get("click")[0]();
  await tick();
  assert.equal(ledgerRequests.length, beforeHold + 1, "duplicate click must not page twice");
  releaseHold();
  await tick();
  assert.match(rows()[0], /final-1/);
  assert.equal(nodes.get("#ledgerNextButton").disabled, true);
});

test("ledger keeps applied conditions separate from edited fields and retries the same failed action", async () => {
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
  const ledgerRequests = [];
  let nextReply = { items: [], nextCursor: null };
  let failNext = false;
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
  };
  const windowStub = {
    location: {
      hash: "#token=test-token",
      pathname: "/",
      search: "",
      href: "http://127.0.0.1:3210/",
    },
    addEventListener() {},
    removeEventListener() {},
    matchMedia() {
      return { matches: false, addEventListener() {} };
    },
    history: { replaceState() {} },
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
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.startsWith("/api/ledger?")) {
      ledgerRequests.push(target);
      if (failNext) {
        failNext = false;
        return jsonResponse({ ok: false, message: "记录查询失败" }, 500);
      }
      return jsonResponse({ ok: true, ...nextReply });
    }
    return jsonResponse({});
  };
  await import(new URL(`file://${appPath}?ledger-applied-case=1`).href);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));
  const page = (label, count, nextCursor = null) => ({
    items: Array.from({ length: count }, (_, index) => ({
      occurredAt: "2026-11-19T03:00:00.000Z",
      routeId: `route-${label}`,
      userId: "user-1",
      role: "user",
      source: "test",
      body: `${label}-${index + 1}`,
    })),
    nextCursor,
  });
  const lastUrl = () => ledgerRequests[ledgerRequests.length - 1] || "";
  const cursorInfo = () => nodes.get("#ledgerCursorInfo").textContent;
  const submit = async () => {
    nodes.get("#ledgerForm").listeners.get("submit")[0]({ preventDefault() {} });
    await tick();
  };
  const click = async (selector) => {
    nodes.get(selector).listeners.get("click")[0]();
    await tick();
  };
  nodes.get("#ledgerLimit").value = "50";
  nodes.get("#ledgerRouteId").value = "route-1";

  // 1) 查询后显示本地页次，请求使用刚提交的条件。
  nextReply = page("applied-first", 2, "c2");
  await submit();
  assert.match(lastUrl(), /routeId=route-1/);
  assert.match(cursorInfo(), /第 1 页/);

  // 2) 只改表单不查询：翻页仍用已应用条件，不被未提交输入污染。
  nodes.get("#ledgerRouteId").value = "route-edited";
  nextReply = page("applied-second", 1, "c3");
  await click("#ledgerNextButton");
  assert.match(lastUrl(), /routeId=route-1/);
  assert.ok(!lastUrl().includes("route-edited"), lastUrl());
  assert.match(lastUrl(), /cursor=c2/);
  assert.match(cursorInfo(), /第 2 页/);
  assert.match(cursorInfo(), /本页 1 条/);

  // 3) 刷新使用已应用条件与当前页游标，而不是回到第一页。
  nextReply = page("applied-refresh", 2, "c3");
  await click("#ledgerRefreshButton");
  assert.match(lastUrl(), /routeId=route-1/);
  assert.match(lastUrl(), /cursor=c2/);
  assert.match(cursorInfo(), /第 2 页/);

  // 4) 失败保留已显示页，并能重试同一动作（同一游标与条件）。
  failNext = true;
  await click("#ledgerNextButton");
  const failedUrl = lastUrl();
  assert.match(failedUrl, /cursor=c3/);
  assert.match(nodes.get("#ledgerError").textContent, /失败/);
  assert.match(nodes.get("#ledgerRetryHint").textContent, /重试同一请求/);
  nextReply = page("retried", 1, null);
  await click("#ledgerRetryButton");
  assert.equal(lastUrl(), failedUrl);
  assert.equal(nodes.get("#ledgerRetryRow").hidden, true);
  assert.match(nodes.get("#ledgerBody").children[0].children.map((cell) => cell.textContent).join("|"), /retried-1/);
  assert.match(cursorInfo(), /第 3 页/);
});
